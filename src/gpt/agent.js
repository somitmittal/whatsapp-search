import { streamChat } from '../llm/stream-chat.js';
import {
  enforceGroundedAnswer,
  UNGROUNDED_NOTICE,
  NO_GROUNDED_ANSWER,
  dropUnsupportedMessageQuotes,
  verifyCitedClaims,
} from '../search/grounding.js';
import { estimateTokens, GPT_LIMITS } from './limits.js';
import { messageBody } from './retrieval.js';
import { resolveQualityTier } from './quality-tier.js';

const CALL_RE = /^\s*(?:Tools\s+)?CALL\s+(\{.*\})\s*$/i;
const REF_RE = /\[m(\d+)\]/g;
const KNOWN_TOOLS = new Set(['search', 'read', 'chats', 'summaries', 'reconcile', 'web_search', 'inspect_document']);

function stripToolCallLines(text) {
  return String(text || '')
    .replace(/<(?:dots_function_call|tool_call|function_call)[\s\S]*?>/gi, '')
    .split('\n')
    .filter((l) => !CALL_RE.test(l) && !/^\s*Tools\s+CALL\b/i.test(l))
    .join('\n')
    .trim();
}

/** Below this a tool result is too thin to help; answer from what is already in context. */
const MIN_TOOL_RESULT_TOKENS = 200;

/**
 * Tokens still free in a managed context window after the prompt so far and the answer
 * reserve. Unmanaged windows (cloud providers) report Infinity.
 */
export function windowRoom(messages, numCtx, answerTokens) {
  if (!numCtx) return Infinity;
  const used = estimateTokens((messages || []).map((m) => m.content).join('\n'));
  return Math.max(0, numCtx - used - answerTokens);
}

export class AbortedError extends Error {
  constructor() { super('aborted'); this.name = 'AbortedError'; }
}

function normalizeCallObj(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const name = String(obj.tool || obj.name || obj.function || '').trim();
  if (!name) return null;
  const rawArgs = obj.args || obj.arguments || obj.parameters || {};
  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try { args = JSON.parse(rawArgs); } catch { args = {}; }
  }
  return { name, args: args && typeof args === 'object' ? args : {} };
}

/**
 * Robust tool-call parser (Runtime Harness).
 * Handles single-line CALL {...}, multi-line CALL {...}, markdown-wrapped JSON,
 * and direct JSON function calls from small local models (Ollama).
 */
export function parseToolCalls(text) {
  const str = String(text || '').trim();
  if (!str) return [];

  const calls = [];

  // 1. Line-by-line CALL_RE check (fast path & legacy format)
  const lines = str.replace(/```(?:json)?/g, '').split('\n');
  for (const line of lines) {
    const m = line.match(CALL_RE);
    if (!m) continue;
    try {
      const call = normalizeCallObj(JSON.parse(m[1]));
      if (call) calls.push(call);
    } catch { /* model wrote a malformed call; ignore that line */ }
  }
  if (calls.length > 0) return calls;

  // 2. Multi-line CALL { ... } blocks
  const multiCallRe = /CALL\s*(\{[\s\S]*?\})(?=\s*(?:CALL|$))/g;
  let match;
  while ((match = multiCallRe.exec(str)) !== null) {
    try {
      const call = normalizeCallObj(JSON.parse(match[1]));
      if (call) calls.push(call);
    } catch { /* ignore malformed segment */ }
  }
  if (calls.length > 0) return calls;

  // 3. Markdown code blocks ```(?:json)? ... ```
  const codeBlockRe = /```(?:json)?\s*([\s\S]*?)\s*```/g;
  while ((match = codeBlockRe.exec(str)) !== null) {
    const blockContent = match[1].trim();
    try {
      const parsed = JSON.parse(blockContent);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const call = normalizeCallObj(item);
          if (call) calls.push(call);
        }
      } else {
        const call = normalizeCallObj(parsed);
        if (call && (KNOWN_TOOLS.has(call.name) || parsed.tool)) calls.push(call);
      }
    } catch {
      // Check if code block contains CALL lines
      for (const line of blockContent.split('\n')) {
        const m = line.match(CALL_RE);
        if (m) {
          try {
            const call = normalizeCallObj(JSON.parse(m[1]));
            if (call) calls.push(call);
          } catch { /* ignore */ }
        }
      }
    }
  }
  if (calls.length > 0) return calls;

  // 3b. XML / pseudo-token tags: <dots_function_call> ... </dots_function_call>
  const xmlRe = /<(?:dots_function_call|tool_call|function_call)>\s*(\{[\s\S]*?\})\s*<\/(?:dots_function_call|tool_call|function_call)>/gi;
  while ((match = xmlRe.exec(str)) !== null) {
    try {
      const call = normalizeCallObj(JSON.parse(match[1]));
      if (call) calls.push(call);
    } catch { /* ignore */ }
  }
  if (calls.length > 0) return calls;

  // 4. Standalone JSON tool calls (common in Ollama outputs)
  if (str.startsWith('{') || str.startsWith('[') || str.includes('{"tool"') || str.includes('{"name"')) {
    try {
      const jsonStart = str.indexOf('{');
      const jsonEnd = str.lastIndexOf('}');
      if (jsonStart !== -1 && jsonEnd > jsonStart) {
        const candidate = str.slice(jsonStart, jsonEnd + 1);
        const obj = JSON.parse(candidate);
        const call = normalizeCallObj(obj);
        if (call && (KNOWN_TOOLS.has(call.name) || obj.tool)) {
          calls.push(call);
          return calls;
        }
      }
    } catch { /* not valid JSON */ }
  }

  return calls;
}

function describeCall({ name, args }) {
  const where = args.chat ? ` in ${args.chat}` : ' across all chats';
  switch (name) {
    case 'search': return `Searching “${args.query || ''}”${where}…`;
    case 'read': return `Reading ${args.chat || 'chat'}${args.date ? ` on ${args.date}` : ''}…`;
    case 'chats': return `Looking up chats${args.query ? ` matching “${args.query}”` : ''}…`;
    case 'summaries': return `Scanning summaries${where}…`;
    case 'reconcile': return `Reconciling expenses${where}…`;
    case 'web_search': return `Searching the web for “${args.query || ''}”…`;
    case 'inspect_document': return `Inspecting document ${args.file || args.message || ''}${where}…`;
    default: return `Running ${name}…`;
  }
}

/**
 * Streams one model step. Text that starts like a tool call is held back so the user
 * never sees raw CALL lines; ordinary prose streams token by token.
 */
async function streamStep(provider, messages, { emit, signal, maxTokens = GPT_LIMITS.answerTokens }) {
  let buf = '';
  let mode = null;
  try {
    const text = await streamChat(provider, messages, {
      maxTokens,
      temperature: 0.2,
      signal,
    }, (delta) => {
      if (signal?.aborted) throw new AbortedError();
      buf += delta;
      if (mode === 'text') {
        emit?.({ type: 'delta', text: delta });
        return;
      }
      if (mode === 'tool') return;
      const head = buf.trimStart();
      if (head.length < 10 && !head.includes('\n')) return;
      mode = /^((?:Tools\s+)?CALL\b|```|<(?:dots_function_call|tool_call|function_call)|\{\s*"(?:tool|name)")/i.test(head) ? 'tool' : 'text';
      if (mode === 'text') emit?.({ type: 'delta', text: buf });
    });
    return { text: String(text || buf).trim(), streamed: mode === 'text' };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || /aborted/i.test(String(err?.message || ''))) {
      throw new AbortedError();
    }
    throw err;
  }
}

/**
 * Agent loop: the model either answers or asks for tools; tool calls in one step run in
 * parallel; results are appended and the loop continues until an answer or the step cap.
 */
export async function runAgent({
  provider, system, history, contextText, query, toolbox, ctx, emit, signal,
}) {
  const sources = new Map();
  const transcriptParts = [contextText];
  const register = (rows) => { for (const m of rows || []) if (m?.id != null) sources.set(m.id, m); };
  register(ctx.prefetched);

  const qualityTier = ctx?.qualityTier || resolveQualityTier(provider);
  const maxSteps = Number.isFinite(ctx?.maxSteps) ? ctx.maxSteps : GPT_LIMITS.maxSteps;
  const answerTokens = Number.isFinite(ctx?.answerTokens) ? ctx.answerTokens : GPT_LIMITS.answerTokens;

  const messages = [
    { role: 'system', content: system },
    ...history,
    {
      role: 'user',
      content: `${contextText ? `${contextText}\n\n---\n` : '# No matching WhatsApp messages were found up front — use search/read/chats for archive questions, or web_search for live/public info.\n\n---\n'}Question: ${query}`,
    },
  ];

  let payload = {};
  let answer = '';
  let prevCallSig = '';
  const seenCallSigs = new Set();
  for (let step = 0; step <= maxSteps; step++) {
    if (signal?.aborted) throw new AbortedError();
    const last = step === maxSteps;
    if (last) messages.push({ role: 'user', content: 'Tool budget used up. Answer now from what you have — no CALL lines.' });
    if (step > 0) emit?.({ type: 'status', text: 'Writing the answer…' });

    const { text, streamed } = await streamStep(provider, messages, { emit, signal, maxTokens: answerTokens });
    const calls = (last || ctx?.isFollowUpTransform || ctx?.singlePass) ? [] : parseToolCalls(text);
    const callSig = JSON.stringify(calls);
    if (calls.length && (callSig === prevCallSig || seenCallSigs.has(callSig))) {
      messages.push({ role: 'user', content: 'You repeated tool calls you already ran. Answer now from what you already have.' });
      const finalStep = await streamStep(provider, messages, { emit, signal, maxTokens: answerTokens });
      answer = stripToolCallLines(finalStep.text);
      if (!finalStep.streamed && answer) emit?.({ type: 'delta', text: answer });
      break;
    }
    prevCallSig = callSig;
    if (calls.length) seenCallSigs.add(callSig);

    if (!calls.length) {
      answer = stripToolCallLines(text);
      if (!streamed && answer) emit?.({ type: 'delta', text: answer });
      break;
    }
    if (streamed) emit?.({ type: 'reset' });

    messages.push({ role: 'assistant', content: calls.map((c) => `CALL ${JSON.stringify({ tool: c.name, args: c.args })}`).join('\n') });
    const room = windowRoom(messages, ctx?.numCtx, answerTokens);
    const budget = Math.floor(Math.min(ctx?.contextTokens || GPT_LIMITS.contextTokens, room) / calls.length);
    if (budget < MIN_TOOL_RESULT_TOKENS) {
      messages.push({ role: 'user', content: 'The context window is full. Answer now from what you already have — no CALL lines.' });
      const finalStep = await streamStep(provider, messages, { emit, signal, maxTokens: answerTokens });
      answer = stripToolCallLines(finalStep.text);
      if (!finalStep.streamed && answer) emit?.({ type: 'delta', text: answer });
      break;
    }
    const results = await Promise.all(calls.map(async (call) => {
      if (ctx?.scopeChatName && (call.name === 'search' || call.name === 'read' || call.name === 'summaries')) {
        if (!call.args) call.args = {};
        const allowedNames = (ctx.turnMentions || []).map((p) => String(p.chatName || '').toLowerCase()).filter(Boolean);
        const requested = String(call.args.chat || '').trim().toLowerCase();
        // Hard-enforce scope on single-chat threads so small models cannot drift to unrelated chats.
        if (!requested || (allowedNames.length <= 1 && requested !== ctx.scopeChatName.toLowerCase())) {
          call.args.chat = ctx.scopeChatName;
        }
      }
      const fn = toolbox[call.name];
      emit?.({ type: 'tool', name: call.name, args: call.args, text: describeCall(call) });
      emit?.({ type: 'status', text: describeCall(call) });
      if (!fn) return `## ${call.name}\nUnknown tool.`;
      try {
        const out = await fn(call.args, budget, ctx);
        register(out.messages);
        if (out.payload) payload = { ...payload, ...out.payload };
        transcriptParts.push(out.text);

        let outText = out.text;
        if (GPT_LIMITS.supervisorNudge && call.name === 'search' && (!out.messages || out.messages.length === 0)) {
          outText += '\n[Supervisor note: 0 messages matched this query. If looking for a person or group, call `chats` to check exact chat names or search with broader keywords.]';
        }
        return `## ${call.name} ${JSON.stringify(call.args)}\n${outText}`;
      } catch (err) {
        return `## ${call.name}\nFailed: ${err.message}`;
      }
    }));
    messages.push({ role: 'user', content: `Tool results:\n\n${results.join('\n\n')}\n\nAnswer the question now, or CALL more tools if truly needed.` });
  }

  const historyText = history.map((m) => m.content).join('\n');
  const userQueries = [query, ...history.filter((m) => m.role === 'user').map((m) => m.content)].join('\n');
  const chatNames = [...new Set([...sources.values()].map((m) => m.chatName).concat(ctx?.scopeChatName || []))].filter(Boolean).join(' ');
  // Chat evidence only — do not put the user question into the transcript index (that
  // lets "is X his wife?" ground the word "wife" from the question alone).
  const sourceText = [chatNames, ...transcriptParts, historyText, ...[...sources.values()].map(messageBody)].join('\n');
  const textsById = new Map([...sources.entries()].map(([id, m]) => [id, messageBody(m)]));
  const quoted = dropUnsupportedMessageQuotes(answer, textsById);
  // Tier B (and C): rule-based cited-claim overlap check — no extra LLM latency.
  const claimChecked = (qualityTier.ruleClaimVerify !== false)
    ? verifyCitedClaims(quoted.text, textsById)
    : { text: quoted.text, removed: [] };
  const grounded = enforceGroundedAnswer(claimChecked.text, sourceText, userQueries);
  let removed = [...quoted.removed, ...claimChecked.removed, ...grounded.removed];
  if (removed.length) {
    console.log(`[GPT] Dropped ${removed.length} ungrounded fragment(s): ${removed.slice(0, 5).join(' | ')}`);
  }
  let finalAnswer = grounded.text;

  // Tier C: optional LLM verify/rewrite pass against cited evidence.
  if (
    qualityTier.useLlmVerify
    && finalAnswer
    && finalAnswer !== NO_GROUNDED_ANSWER
    && typeof provider?.chat === 'function'
    && sources.size > 0
    && !signal?.aborted
  ) {
    try {
      emit?.({ type: 'status', text: 'Verifying answer against messages…' });
      const evidence = [...sources.values()]
        .slice(0, 12)
        .map((m) => `[m${m.id}] ${messageBody(m)}`.slice(0, 280))
        .join('\n');
      const verified = await Promise.race([
        provider.chat(
          [
            {
              role: 'system',
              content:
                'You verify WhatsApp archive answers. Keep only claims supported by the evidence. '
                + 'Preserve [m123] citations that match. Do not invent facts. '
                + 'If the draft is already correct, return it unchanged. Output the final answer only.',
            },
            {
              role: 'user',
              content: `Question: ${query}\n\nEvidence:\n${evidence}\n\nDraft answer:\n${finalAnswer}`,
            },
          ],
          { maxTokens: Math.min(answerTokens, 1200), temperature: 0 },
        ),
        new Promise((_, reject) => setTimeout(() => reject(new Error('verify timeout')), 8000)),
      ]);
      const cleaned = stripToolCallLines(String(verified || '').trim());
      if (cleaned && /[\p{L}\p{N}]/u.test(cleaned) && cleaned.length >= 8) {
        // Re-ground the verified text so the verifier cannot reintroduce hallucinations.
        const reQuoted = dropUnsupportedMessageQuotes(cleaned, textsById);
        const reClaims = verifyCitedClaims(reQuoted.text, textsById);
        const reGrounded = enforceGroundedAnswer(reClaims.text, sourceText, userQueries);
        if (reGrounded.text && reGrounded.text !== NO_GROUNDED_ANSWER) {
          const before = finalAnswer;
          finalAnswer = reGrounded.text;
          removed.push(...reQuoted.removed, ...reClaims.removed, ...reGrounded.removed);
          if (finalAnswer !== before) {
            emit?.({ type: 'reset' });
            emit?.({ type: 'delta', text: finalAnswer });
          }
        }
      }
    } catch (err) {
      console.warn('[GPT] Tier C verify skipped:', err?.message || err);
    }
  }
  const isNegativeOrMeta = /\b(?:no\s+(?:messages?|mentions?|results?|records?|chats?|details?)|zero\s+matches|not\s+found|could\s*(?:n't|not)\s+find|couldn't\s+find|don't\s+see|did\s+not\s+find|didn't\s+find|never\s+(?:messaged|mentioned|sent)|none\s+found|nothing\s+found|no\s+relevant|does\s+not\s+exist|if\s+you\s+need|you'd\s+need|you\s+would\s+need|which\s+chat|which\s+person|should\s+i\s+look)\b/i.test(finalAnswer);
  if (!/[\p{L}\p{N}]/u.test(finalAnswer)) {
    finalAnswer = NO_GROUNDED_ANSWER;
  } else if (removed.length && !isNegativeOrMeta) {
    finalAnswer = `${finalAnswer}\n\n${UNGROUNDED_NOTICE}`;
  }

  const cited = [...finalAnswer.matchAll(REF_RE)].map((m) => Number(m[1]));
  const unknown = cited.filter((id) => !sources.has(id));
  if (unknown.length) {
    finalAnswer = finalAnswer.replace(REF_RE, (full, id) => (sources.has(Number(id)) ? full : ''));
  }
  let citedIds = [...new Set(cited.filter((id) => sources.has(id)))];
  // The document the question named is the answer's source even when the model forgets [m…].
  const focusId = ctx?.focusMessageId;
  if (focusId != null && sources.has(focusId) && !citedIds.includes(focusId)
    && !isNegativeOrMeta && finalAnswer !== NO_GROUNDED_ANSWER) {
    citedIds.unshift(focusId);
  }

  // Speculative auto-cite only on strong evidence — never fall back to "first prefetch"
  // (wrong "View in chat" destroys trust faster than a missing citation).
  if (citedIds.length === 0 && finalAnswer !== NO_GROUNDED_ANSWER && !isNegativeOrMeta && sources.size > 0) {
    const lowerAnswer = finalAnswer.toLowerCase();
    const tokenizeForMatch = (s) => [...new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3),
    )];
    const answerTokens = tokenizeForMatch(finalAnswer);
    let bestId = null;
    let bestScore = 0;
    for (const [id, s] of sources.entries()) {
      const fn = s.mediaPath ? s.mediaPath.split('/').pop().toLowerCase() : '';
      const bodyStr = `${messageBody(s)} ${s.chatName || ''} ${s.sender || ''}`.toLowerCase();
      const textSample = String(s.text || s.mediaCaption || '').trim().toLowerCase();
      if ((fn && lowerAnswer.includes(fn)) || (textSample && textSample.length >= 10 && lowerAnswer.includes(textSample.slice(0, 40)))) {
        citedIds.push(id);
        continue;
      }
      let overlap = 0;
      for (const tok of answerTokens) {
        if (bodyStr.includes(tok)) overlap += 1;
      }
      if (overlap > bestScore) {
        bestScore = overlap;
        bestId = id;
      }
    }
    // Require solid overlap against the answer body (not the user query).
    if (citedIds.length === 0 && bestId != null && bestScore >= 4 && answerTokens.length > 0) {
      const ratio = bestScore / answerTokens.length;
      if (ratio >= 0.35) citedIds.push(bestId);
    }
  }

  // Accompanying media discovery: if a message is cited, and its sender sent accompanying media
  // (photo, document, menu, receipt) in the same chat segment within 5 minutes, include that media in sources
  // so the media card is rendered directly for the user.
  const extraMedia = [];
  if (!isNegativeOrMeta && finalAnswer !== NO_GROUNDED_ANSWER) {
    for (const id of citedIds) {
      const citedMsg = sources.get(id);
      if (!citedMsg) continue;
      for (const other of sources.values()) {
        if (other && other.id !== id && (other.mediaType || other.hasMediaFile || other.mediaPath) &&
            other.chatJid === citedMsg.chatJid &&
            other.sender === citedMsg.sender &&
            Math.abs(other.timestamp - citedMsg.timestamp) <= 300) {
          if (!citedIds.includes(other.id) && !extraMedia.some((m) => m.id === other.id)) {
            extraMedia.push(other);
          }
        }
      }
    }
  }

  const allSourceRows = [...citedIds.map((id) => sources.get(id)), ...extraMedia];
  if ((ctx?.intent?.modality || ctx?.intent?.fileExt) && !isNegativeOrMeta && finalAnswer !== NO_GROUNDED_ANSWER && Array.isArray(ctx?.prefetched)) {
    const existingIds = new Set(allSourceRows.filter(Boolean).map((m) => m.id));
    const prefetchedMedia = ctx.prefetched
      .filter((m) => m && !existingIds.has(m.id) && (m.mediaType || m.hasMediaFile || m.mediaPath))
      .sort((a, b) => Number(Boolean(b.hasMediaFile || b.mediaPath)) - Number(Boolean(a.hasMediaFile || a.mediaPath)))
      .slice(0, 4);
    for (const m of prefetchedMedia) {
      if (allSourceRows.length >= 6) break;
      allSourceRows.push(m);
    }
  }
  return {
    answer: finalAnswer,
    sources: allSourceRows.map((m) => toSource(m, ctx)),
    refs: Object.fromEntries(allSourceRows.map((m) => [m.id, toSource(m, ctx)])),
    payload,
  };
}

export function toSource(m, ctx = null) {
  const dirName = m.chatJid && ctx?.directory?.name ? ctx.directory.name(m.chatJid) : null;
  const isRawLabel = (v) => {
    const s = String(v || '').trim();
    return !s || s.includes('@') || /^\+?\d[\d\s()-]{6,}$/.test(s);
  };
  const resolvedName = (!isRawLabel(dirName))
    ? dirName
    : (!isRawLabel(m.chatName) ? m.chatName : (dirName || m.chatName || m.chatJid));
  return {
    ref: `m${m.id}`,
    text: messageBody(m),
    chatName: resolvedName,
    chatJid: m.chatJid || null,
    messageId: m.messageId || null,
    sender: m.sender || 'Unknown',
    timestamp: m.timestamp,
    mediaType: m.mediaType || null,
    hasMediaFile: Boolean(m.hasMediaFile || m.mediaPath),
    mediaCaption: m.mediaCaption || null,
    mediaAiIndex: m.mediaAiIndex || null,
  };
}
