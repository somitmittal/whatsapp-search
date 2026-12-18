import { randomUUID } from 'node:crypto';
import { getCurrentTenantId, runWithTenant } from '../storage/tenant-context.js';
import ChatDirectory from './chat-directory.js';
import { ContextEngine, buildChatOverview, buildHistory, buildSystemPrompt, expenseHistoryBlocks, isFollowUpTransformQuery } from './context.js';
import { isBroadQuery } from './retrieval.js';
import { runAgent, toSource } from './agent.js';
import { createToolbox } from './tools.js';
import { budgetsForProvider, GPT_LIMITS, estimateTokens } from './limits.js';
import { listModelCatalog, providerForSelection, setProviderKey } from './model-registry.js';
import { detectWebSearchIntent, extractWebSearchQuery } from './web-search.js';
import {
  addMemory,
  deleteMemory,
  extractMemoryFromExchange,
  isMemoryEnabled,
  listMemory as listUserMemory,
  saveClarificationFromTurn,
  setMemoryEnabled,
  shouldConsiderMemory,
} from './user-memory.js';
import {
  listManagedSkills,
  normalizeSkillIdentity,
  skillFromUserRow,
  skillKey,
} from '../skills/catalog.js';
import { createSkillRunner, skillPromptBlock } from '../skills/skill-runner.js';
import { contextualizeQuery } from './query-decomposer.js';
import { resolveQualityTier } from './quality-tier.js';
import { parseSkillInvocation, skillCommand } from '../skills/parse-invocation.js';
import { naturalExpenseSkillCommand } from '../skills/expense-inputs.js';
import { SYSTEM_SKILLS } from '../skills/system-skills.js';

const LOCAL_COMPACTION_IDLE_MS = 20_000;

function titleFrom(text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  return t.length <= 72 ? t : `${t.slice(0, 69)}…`;
}

function mergePins(existing, incoming) {
  const out = [...(existing || [])];
  for (const p of incoming || []) {
    if (p?.type === 'chat' && p.chatJid && !out.some((x) => x.type === 'chat' && x.chatJid === p.chatJid)) {
      out.push({ type: 'chat', chatJid: p.chatJid, chatName: p.chatName || null });
    }
  }
  return out;
}

/**
 * Cursor-style turn scope: @mentions on this message only.
 * When the message names no chat, the thread's home chat is the default.
 * Mentions are not merged into persistent conversation pins.
 */
export function turnScopePins(scopeChatJid, scopeChatName, mentions = []) {
  if (mentions.length) return mentions;
  if (scopeChatJid) {
    return [{ type: 'chat', chatJid: scopeChatJid, chatName: scopeChatName || null }];
  }
  return [];
}

function resolveMentionPins(mentions, directory) {
  return (mentions || []).map((p) => (p?.chatJid
    ? { type: 'chat', chatJid: p.chatJid, chatName: p.chatName || directory.name(p.chatJid) }
    : null)).filter(Boolean);
}

const EXPLICIT_GLOBAL_SCOPE_RE = /\b(?:across\s+(?:all\s+)?chats?|in\s+(?:all|other|every)\s+chats?|all\s+chats|all\s+messages|anywhere\s+in\s+(?:my\s+)?chats?)\b/i;

/**
 * When a thread was started via "New chat" (no home chatJid) and Turn 1 scoped via @mention,
 * keep that @mention scope sticky on subsequent turns unless the user @mentions another chat
 * or explicitly asks to search across all chats.
 */
export function resolveEffectiveMentions({ text, prior = [], scopeChatJid = null, resolvedMentions = [] }) {
  if (resolvedMentions.length > 0) return resolvedMentions;
  if (scopeChatJid || EXPLICIT_GLOBAL_SCOPE_RE.test(String(text || ''))) return [];
  for (let i = prior.length - 1; i >= 0; i--) {
    const msg = prior[i];
    if (msg?.role !== 'user') continue;
    const prevMentions = Array.isArray(msg?.payload?.mentions) ? msg.payload.mentions.filter((p) => p?.chatJid) : [];
    if (prevMentions.length > 0) return prevMentions;
  }
  return [];
}

/** Keep the thread home chat as the only durable pin (UI identity). */
function ensureScopePin(db, conversationId, scopeChatJid, scopeChatName, memoryPins) {
  if (!scopeChatJid) return memoryPins || [];
  const home = [{ type: 'chat', chatJid: scopeChatJid, chatName: scopeChatName || null }];
  if (JSON.stringify(memoryPins) !== JSON.stringify(home)) {
    db.setConversationPins(conversationId, home);
    return home;
  }
  return memoryPins;
}

/**
 * WhatsApp GPT turn orchestration: pins (@chat mentions), auto-context, agent loop with tools,
 * persistence, and background memory compaction of older turns.
 */
export default class GptService {
  constructor({
    db, getProvider, embeddings = null, expenseService = null, resolveProvider = providerForSelection,
    onMemorySaved = null, mediaIndexService = null, webSearchService = null,
  }) {
    this.db = db;
    this.getProvider = getProvider;
    this._resolveProvider = resolveProvider;
    this._onMemorySaved = onMemorySaved;
    this.mediaIndexService = mediaIndexService;
    this.webSearchService = webSearchService;
    this.directory = new ChatDirectory(db);
    this.context = new ContextEngine({ db, embeddings, directory: this.directory, mediaIndexService });
    this.expenseService = expenseService;
    this.skills = createSkillRunner({ db, directory: this.directory, expenseService });
    this.toolbox = createToolbox({
      db,
      embeddings,
      directory: this.directory,
      runSkill: (opts) => this.skills.run(opts),
      mediaIndexService,
      getProvider,
      webSearchService,
    });
    this._compacting = new Set();
    this._activeTurns = 0;
  }

  listConversations(limit = 50) {
    return this.db.listSearchConversations(limit);
  }

  getConversation(id) {
    const conversation = this.db.getSearchConversation(id);
    if (!conversation) return null;
    const memory = this.db.getConversationMemory(id);
    return {
      conversation: { ...conversation, pins: memory?.pins || [], model: this.db.getConversationModel(id) },
      messages: this.db.listSearchMessages(id),
    };
  }

  listModels() {
    return listModelCatalog(this.db);
  }

  /** Saved ("Memory updated") entries. */
  listUserMemory() {
    return listUserMemory(this.db);
  }

  addUserMemory(text) {
    return addMemory(this.db, text);
  }

  deleteUserMemory(id) {
    return deleteMemory(this.db, id);
  }

  setUserMemoryEnabled(enabled) {
    setMemoryEnabled(this.db, enabled);
    return { enabled: !!enabled };
  }

  setProviderKey(provider, apiKey) {
    setProviderKey(this.db, provider, apiKey);
  }

  deleteConversation(id) {
    return this.db.deleteSearchConversation(id);
  }

  setPins(id, pins) {
    if (!this.db.getSearchConversation(id)) return null;
    this.db.setConversationPins(id, mergePins([], pins));
    return this.db.getConversationMemory(id).pins;
  }

  skillCandidates(query, limit = 12) {
    return this.skills.list(query, limit);
  }

  listManagedSkills() {
    return listManagedSkills(this.db);
  }

  saveUserSkill({
    namespace, slug, name, description = '', body = '', version,
    needsCompleteness = false, inputs = undefined,
  }) {
    const id = normalizeSkillIdentity(namespace, slug);
    const title = String(name || '').trim() || id.slug;
    const builtin = SYSTEM_SKILLS.find((s) => skillKey(s) === skillKey(id));
    const existing = this.db.listUserSkills()
      .map(skillFromUserRow)
      .find((s) => s && skillKey(s) === skillKey(id));
    let nextVersion = Number(version);
    if (!(nextVersion > 0)) {
      nextVersion = existing ? (Number(existing.version) || 1) + 1 : (Number(builtin?.version) || 1);
    }
    const frontmatter = {
      name: title,
      description: String(description || '').trim(),
      needsCompleteness: needsCompleteness != null
        ? !!needsCompleteness
        : !!(existing?.needsCompleteness ?? builtin?.needsCompleteness),
      inputs: inputs && typeof inputs === 'object'
        ? inputs
        : (existing?.inputs || builtin?.inputs || {}),
    };
    const row = this.db.upsertUserSkill({
      namespace: id.namespace,
      slug: id.slug,
      version: nextVersion,
      frontmatter,
      body: String(body || ''),
    });
    return listManagedSkills(this.db).find((s) => s.path === skillKey(id))
      || skillFromUserRow(row);
  }

  deleteUserSkill(namespace, slug) {
    const id = normalizeSkillIdentity(namespace, slug);
    if (!this.db.deleteUserSkill(id.namespace, id.slug)) {
      throw new Error('No custom skill to remove at that path');
    }
    return { ok: true, path: skillKey(id), restored: SYSTEM_SKILLS.some((s) => skillKey(s) === skillKey(id)) };
  }

  mentionCandidates(query, limit = 12) {
    return this.directory.search(query, limit).map((c) => ({
      type: 'chat', chatJid: c.chatJid, chatName: c.chatName, messageCount: c.messageCount, lastMessageTs: c.lastMessageTs,
    }));
  }

  async handleTurn(args) {
    this._activeTurns += 1;
    try {
      return await this._handleTurn(args);
    } finally {
      this._activeTurns -= 1;
    }
  }

  async _handleTurn({
    conversationId = null, createConversationIfMissing = false, message, scopeChatJid = null, mentions = [], businessContext = false, model = undefined,
    emit = null, signal = null,
  }) {
    const text = String(message || '').trim();
    if (!text) throw new Error('message is required');
    if (parseSkillInvocation(text)) {
      return this._handleSkillTurn({
        conversationId, createConversationIfMissing, message: text, scopeChatJid, mentions, model, emit, signal,
      });
    }
    // "Please do expense reconciliation for 10th Oct" → same skill path as the slash command.
    const naturalSkill = naturalExpenseSkillCommand(text);
    if (naturalSkill) {
      return this._handleSkillTurn({
        conversationId, createConversationIfMissing, message: text, skillText: naturalSkill,
        scopeChatJid, mentions, model, emit, signal,
      });
    }
    let conversation = conversationId ? this.db.getSearchConversation(conversationId) : null;
    const isNew = !conversation;
    if (!conversation) {
      conversation = this.db.createSearchConversation({ id: conversationId || randomUUID(), title: titleFrom(text), chatJid: scopeChatJid });
    }
    const effectiveScopeChatJid = scopeChatJid || conversation.chatJid || null;
    const scopeChatName = effectiveScopeChatJid ? this.directory.name(effectiveScopeChatJid) : null;
    // Let the tab persist the conversation before context gathering or a skill run
    // starts. The user may switch tabs while that work is still in progress.
    emit?.({ type: 'conversation', conversationId: conversation.id, newConversation: isNew || createConversationIfMissing });

    // `model` undefined → keep the thread's choice; null → back to Auto; object → explicit pick.
    const existingModel = this.db.getConversationModel(conversation.id);
    const selection = model === undefined ? existingModel : model;
    const resolved = await this._resolveProvider(this.db, selection, this.getProvider());
    const provider = resolved.provider;

    const memory = this.db.getConversationMemory(conversation.id);
    const prior = this.db.listSearchMessages(conversation.id);
    const resolvedMentions = resolveMentionPins(mentions, this.directory);
    const effectiveMentions = resolveEffectiveMentions({
      text,
      prior,
      scopeChatJid: effectiveScopeChatJid,
      resolvedMentions,
    });
    const turnPins = turnScopePins(effectiveScopeChatJid, scopeChatName, effectiveMentions);
    ensureScopePin(this.db, conversation.id, effectiveScopeChatJid, scopeChatName, memory.pins);

    if (model !== undefined && JSON.stringify(existingModel) !== JSON.stringify(resolved.selection)) {
      this.db.setConversationModel(conversation.id, resolved.selection);
    }

    this.db.addSearchMessage({
      id: randomUUID(), conversationId: conversation.id, role: 'user', content: text,
      payload: { scopeChatJid: effectiveScopeChatJid, mentions: resolvedMentions },
    });

    if (!provider) {
      this._saveInterruptedTurn(conversation.id, {
        error: 'No AI provider configured — pick a model from the picker or Settings.',
      });
      throw new Error('No AI provider configured — pick a model from the picker or Settings.');
    }

    const steps = [];
    let partial = '';
    const sink = emit;
    emit = (event) => {
      if (event?.type === 'tool' && event.text) steps.push(event.text);
      else if (event?.type === 'delta') partial += event.text || '';
      else if (event?.type === 'reset') partial = '';
      sink?.(event);
    };
    const status = (line) => emit?.({ type: 'status', text: line });
    status('Gathering context…');

    const resolveExpenseProvider = async () => {
      const next = await this._resolveProvider(this.db, selection, this.getProvider());
      return next.provider;
    };

    try {
    const scopeJids = turnPins.map((p) => p.chatJid);
    // Only inject comparisons for chats in scope this turn — not the thread home by default
    // when the user @mentioned other sites.
    const expenseHistory = expenseHistoryBlocks(prior, { chatJids: scopeJids });
    const qualityTier = resolveQualityTier(provider);
    const contextualized = contextualizeQuery(text, {
      prior,
      scopeChatName,
      scopeChatJid: effectiveScopeChatJid,
      directory: this.directory,
    });
    const effectiveQuery = contextualized.effectiveQuery;

    // Implicit negative feedback: if user retries or corrects the previous turn, down-rank its surfaced sources.
    const isCorrective = contextualized.isRetry
      || /\b(no,?\s*i\s*meant|wrong\s*chat|not\s*that|check\s*another|different\s*chat|actually\s*i\s*meant)\b/i.test(text);
    if (isCorrective && typeof this.db.recordImplicitFeedback === 'function') {
      const lastAssistant = [...prior].reverse().find((m) => m.role === 'assistant');
      const lastUser = [...prior].reverse().find((m) => m.role === 'user');
      const prevSources = lastAssistant?.payload?.sources;
      if (lastUser?.content && Array.isArray(prevSources) && prevSources.length) {
        const seenChats = new Set();
        for (const src of prevSources.slice(0, 6)) {
          if (!src?.chatJid && src?.messageId == null) continue;
          const key = `${src.chatJid || ''}:${src.messageId ?? ''}`;
          if (seenChats.has(key)) continue;
          seenChats.add(key);
          try {
            this.db.recordImplicitFeedback({
              conversationId: conversation.id,
              messageId: lastAssistant.id,
              queryText: lastUser.content,
              chatJid: src.chatJid || null,
              waMessageId: src.messageId ?? null,
              signalType: 'rephrase_negative',
              weight: -0.6,
            });
          } catch { /* non-fatal */ }
        }
      }
    }

    const learnedAffinityHint = (() => {
      if (scopeJids.length > 0 || typeof this.db.getImplicitBoostsForQuery !== 'function') return '';
      try {
        const boosts = this.db.getImplicitBoostsForQuery(effectiveQuery);
        const top = boosts?.topChatAffinities?.[0];
        if (!top || top.score < 0.45) return '';
        const name = this.directory?.name?.(top.chatJid) || top.chatJid;
        return `# Learned affinity from past usage: similar queries previously matched "${name}"`;
      } catch {
        return '';
      }
    })();

    const budgets = budgetsForProvider(provider, this.db);
    const hasPriorAnswer = prior.some((m) => m.role === 'assistant' && String(m.content || '').trim().length > 20);
    const isFollowUpTransform = hasPriorAnswer && isFollowUpTransformQuery(text);
    const lastSources = (() => {
      if (!contextualized.isFollowUp && !contextualized.isRetry) return [];
      const lastAssistant = [...prior].reverse().find((m) => m.role === 'assistant' && Array.isArray(m?.payload?.sources) && m.payload.sources.length);
      return lastAssistant ? lastAssistant.payload.sources : [];
    })();
    const priorSourceJids = scopeJids.length > 0
      ? []
      : [...new Set(lastSources.map((s) => s?.chatJid).filter(Boolean))];
    const priorCitedRowIds = lastSources
      .map((s) => Number(String(s?.ref || '').replace(/^m/i, '')))
      .filter((n) => Number.isFinite(n) && n > 0);
    const priorCitedMessages = (priorCitedRowIds.length && typeof this.db.getMessagesByRowIds === 'function')
      ? this.db.getMessagesByRowIds(priorCitedRowIds.slice(0, 6))
      : [];
    const focusPriorOnly = Boolean(
      priorCitedMessages.length > 0
      && contextualized.isFollowUp
      && scopeJids.length === 0
      && !/\b(?:else|other|others|more|another|all|besides|apart)\b/i.test(text),
    );
    const [pre] = await Promise.all([
      this.context.prefetch({
        query: effectiveQuery,
        scopeJids,
        intent: contextualized.intent,
        provider,
        skipSearch: isFollowUpTransform,
        priorSourceJids,
        priorCitedMessages,
        focusPriorOnly,
        qualityTier,
      }),
    ]);
    // Prefetch may have upgraded intent via Tier B/C LLM decompose.
    const turnIntent = pre?.intent || contextualized.intent;
    const wantsWeb = detectWebSearchIntent(text) || detectWebSearchIntent(effectiveQuery);
    let webSearchBlock = '';
    let webSearchPayload = null;
    if (wantsWeb) {
      const webQuery = extractWebSearchQuery(effectiveQuery || text);
      emit({ type: 'tool', text: `Searching the web for “${webQuery}”…` });
      status(`Searching the web for “${webQuery}”…`);
      try {
        const webOut = await this.toolbox.web_search(
          { query: webQuery },
          Math.floor(budgets.contextTokens / 2),
          { prefetched: pre.messages, directory: this.directory, status },
        );
        webSearchBlock = webOut?.text ? `# Web search\n${webOut.text}` : '';
        if (webOut?.payload) webSearchPayload = webOut.payload;
      } catch (err) {
        webSearchBlock = `# Web search\nWeb search failed: ${err?.message || 'unknown error'}`;
      }
    }

    const contextText = [
      turnPins.length
        ? `# Active chats this turn: ${turnPins.map((p) => p.chatName || p.chatJid).join(', ')}`
        : '',
      effectiveScopeChatJid
        ? `# Thread home chat: ${scopeChatName || effectiveScopeChatJid}`
        : '',
      learnedAffinityHint,
      expenseHistory,
      // Prefer web evidence ahead of chat hits when the user asked for a live lookup.
      wantsWeb ? webSearchBlock : '',
      pre.text,
      wantsWeb ? '' : webSearchBlock,
    ].filter(Boolean).join('\n\n');
    if (pre.messages.length) {
      const chats = new Set(pre.messages.map((m) => m.chatJid)).size;
      emit({ type: 'tool', text: `Pulled ${pre.messages.length} relevant messages from ${chats} chat${chats === 1 ? '' : 's'}${pre.range ? ` (${pre.range.label})` : ''}` });
      if (turnIntent?.modality || turnIntent?.fileExt) {
        const previewMedia = pre.messages
          .filter((m) => m && (m.mediaType || m.hasMediaFile || m.mediaPath))
          .slice(0, 4);
        if (previewMedia.length) {
          emit({
            type: 'preview-sources',
            sources: previewMedia.map((m) => toSource(m, { directory: this.directory })),
          });
        }
      }
    }
    status(qualityTier.letter === 'C' ? 'Thinking (deep)…' : 'Thinking…');

    const { messages: history } = buildHistory(prior, memory, budgets.historyTokens);
    const defaultChat = turnPins[0] || null;
    const overview = provider.name === 'ollama'
      && /\b1b\b/i.test(String(provider.model || ''))
      && isBroadQuery(text) && scopeJids.length === 1 && !pre.range
      ? buildChatOverview(defaultChat?.chatName || this.directory.name(scopeJids[0]), pre.messages)
      : null;
    const asksReconcile = /\b(reconcil|expense|sheet|ledger|tally|hisab|khata|discrepanc|book\s*keep)\b/i.test(`${text} ${effectiveQuery}`);
    const mentionHint = resolvedMentions.length
      ? `\n\n(@mentioned this turn: ${resolvedMentions.map((p) => p.chatName || p.chatJid).join(', ')}.${
        asksReconcile ? ' If they asked to reconcile, CALL reconcile with no chat arg so each mentioned site runs.' : ''
      })`
      : '';
    const webHint = wantsWeb
      ? '\n\n(User asked for a live web lookup. A "# Web search" section is already in context — answer from those results. Do not invent schedules/operators missing from that section. Do not CALL web_search again unless results are empty.)'
      : '';
    const agentQuery = contextualized.isRetry
      ? `${text} (Retrying previous question: "${effectiveQuery}")${mentionHint}${webHint}`
      : contextualized.isFollowUp
        ? `${text} (Checking for: "${effectiveQuery}")${mentionHint}${webHint}`
        : `${text}${mentionHint}${webHint}`;
    const hasDirectMediaHits = Boolean(turnIntent?.modality || turnIntent?.fileExt)
      && pre.messages.filter((m) => m && (m.mediaType || m.hasMediaFile || m.mediaPath)).length >= 2;
    const singlePass = Boolean(
      hasDirectMediaHits
      && !asksReconcile
      && !wantsWeb
      && /^\s*(?:find|show|get|list|fetch|pull|give)\b/i.test(text),
    );
    const result = overview || await runAgent({
      provider,
      system: buildSystemPrompt({
        db: this.db,
        businessContext,
        includeReconcileHint: asksReconcile || Boolean(expenseHistory),
        compact: budgets.compactPrompt,
        includeGlobalMemory: scopeJids.length === 0,
        memoryQuery: effectiveQuery || text,
        intent: turnIntent,
      }),
      history,
      contextText,
      query: agentQuery,
      toolbox: this.toolbox,
      ctx: {
        status,
        scopeChatJid: defaultChat?.chatJid || effectiveScopeChatJid || null,
        scopeChatName: defaultChat?.chatName || scopeChatName || null,
        turnMentions: effectiveMentions,
        conversationId: conversation.id,
        resolveProvider: resolveExpenseProvider,
        prefetched: pre.messages,
        focusMessageId: pre.focusMessageId,
        directory: this.directory,
        intent: turnIntent,
        singlePass,
        contextTokens: budgets.contextTokens,
        maxSteps: budgets.maxSteps,
        answerTokens: budgets.answerTokens,
        numCtx: budgets.numCtx,
        qualityTier,
        isFollowUpTransform,
        webSearchPrefetched: wantsWeb,
      },
      emit,
      signal,
    });
    if (overview) emit?.({ type: 'delta', text: overview.answer });
    if (webSearchPayload) {
      result.payload = { ...(result.payload || {}), ...webSearchPayload };
    }

    const expenseDiff = result.payload.expenseDiff || null;
    const skillRun = result.payload.skillRun || null;
    const choices = result.payload.choices || [];
    if (Array.isArray(result.payload.skillSteps)) steps.push(...result.payload.skillSteps);
    const assistant = this.db.addSearchMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      role: 'assistant',
      content: result.answer,
      payload: {
        kind: expenseDiff ? 'expense_diff' : (skillRun ? 'skill' : 'gpt'),
        sources: result.sources,
        refs: result.refs,
        steps,
        model: { provider: provider.name, model: provider.model },
        ...(choices.length ? { choices } : {}),
        ...(result.payload.followUpPrompt ? { followUpPrompt: result.payload.followUpPrompt } : {}),
        ...(skillRun ? { skillRun } : {}),
        ...(expenseDiff ? { expenseDiff } : {}),
      },
    });
    if (skillRun?.id) this.db.updateSkillRun(skillRun.id, { messageId: assistant.id });

    this._scheduleCompaction(conversation.id, provider);
    const priorAssistantText = [...prior].reverse().find((m) => m.role === 'assistant')?.content || '';
    const memoryPromise = this._scheduleUserMemory(provider, {
      userText: text,
      answerText: result.answer,
      priorAssistantText,
      emit,
    });
    const fresh = this.getConversation(conversation.id);
    return {
      conversationId: conversation.id,
      conversation: fresh.conversation,
      messages: fresh.messages,
      message: assistant,
      answer: result.answer,
      sources: result.sources,
      expenseDiff,
      model: { provider: provider.name, model: provider.model },
      memoryPromise,
    };
    } catch (err) {
      this._saveInterruptedTurn(conversation.id, {
        content: partial.trim(),
        steps,
        stopped: err?.name === 'AbortedError',
        error: err?.name === 'AbortedError' ? null : (err?.message || 'The answer stopped early'),
        model: { provider: provider.name, model: provider.model },
      });
      throw err;
    }
  }

  /**
   * Slash command. Coded skills (e.g. expense reconciliation) run as dry-runs.
   * Other catalog skills inject their body into the model (Cursor-style prompts).
   */
  async _handleSkillTurn({
    conversationId = null, createConversationIfMissing = false, message, skillText = null,
    scopeChatJid = null, mentions = [], model = undefined, emit = null, signal = null,
  }) {
    const text = String(message || '').trim();
    const runText = String(skillText || text).trim();
    const progress = [];
    let partial = '';
    const sink = emit;
    const status = (line) => {
      if (line) progress.push(line);
      sink?.({ type: 'status', text: line });
    };
    emit = (event) => {
      if (event?.type === 'tool' && event.text) progress.push(event.text);
      else if (event?.type === 'delta') partial += event.text || '';
      else if (event?.type === 'reset') partial = '';
      sink?.(event);
    };
    let conversation = conversationId ? this.db.getSearchConversation(conversationId) : null;
    const isNew = !conversation;
    if (!conversation) {
      conversation = this.db.createSearchConversation({ id: conversationId || randomUUID(), title: titleFrom(text), chatJid: scopeChatJid });
    }
    const effectiveScopeChatJid = scopeChatJid || conversation.chatJid || null;
    const scopeChatName = effectiveScopeChatJid ? this.directory.name(effectiveScopeChatJid) : null;
    // Slash commands can take long enough for the user to navigate away. Publish
    // the durable ID first so the draft tab is recoverable even if its stream closes.
    emit?.({ type: 'conversation', conversationId: conversation.id, newConversation: isNew || createConversationIfMissing });
    const existingModel = this.db.getConversationModel(conversation.id);
    const selection = model === undefined ? existingModel : model;
    const resolveExpenseProvider = async () => {
      const resolved = await this._resolveProvider(this.db, selection, this.getProvider());
      if (model !== undefined && JSON.stringify(existingModel) !== JSON.stringify(resolved.selection)) {
        this.db.setConversationModel(conversation.id, resolved.selection);
      }
      return resolved.provider;
    };
    const memory = this.db.getConversationMemory(conversation.id);
    const resolvedMentions = resolveMentionPins(mentions, this.directory);
    const turnPins = turnScopePins(effectiveScopeChatJid, scopeChatName, resolvedMentions);
    ensureScopePin(this.db, conversation.id, effectiveScopeChatJid, scopeChatName, memory.pins);

    this.db.addSearchMessage({
      id: randomUUID(), conversationId: conversation.id, role: 'user', content: text,
      payload: {
        scopeChatJid: effectiveScopeChatJid,
        mentions: resolvedMentions,
        skill: true,
        ...(skillText && skillText !== text ? { skillText } : {}),
      },
    });

    let outcome;
    try {
      outcome = await this.skills.run({
        text: runText,
        mentions: turnPins,
        scopeChatJid: turnPins[0]?.chatJid || effectiveScopeChatJid || null,
        scopeChatName: turnPins[0]?.chatName || scopeChatName || null,
        conversationId: conversation.id,
        status,
        resolveProvider: resolveExpenseProvider,
      });
    } catch (err) {
      this._saveInterruptedTurn(conversation.id, {
        content: '',
        steps: progress,
        stopped: err?.name === 'AbortedError',
        error: err?.name === 'AbortedError' ? null : (err?.message || 'The skill stopped early'),
        model: null,
        kind: 'skill',
      });
      throw err;
    }

    if (outcome.deferToModel && outcome.skill) {
      return this._runPromptSkillTurn({
        conversation,
        skill: outcome.skill,
        rest: outcome.rest || '',
        effectiveScopeChatJid,
        scopeChatName,
        turnPins,
        resolvedMentions,
        memory,
        selection,
        resolveExpenseProvider,
        emit,
        status,
        signal,
        progress,
        getPartial: () => partial,
      });
    }

    const assistant = this.db.addSearchMessage({
      id: randomUUID(),
      conversationId: conversation.id,
      role: 'assistant',
      content: outcome.answer,
      payload: {
        kind: outcome.expenseDiff ? 'expense_diff' : 'skill',
        steps: outcome.steps || [],
        choices: outcome.choices || [],
        ...(outcome.followUpPrompt ? { followUpPrompt: outcome.followUpPrompt } : {}),
        ...(outcome.skillRun ? { skillRun: outcome.skillRun } : {}),
        ...(outcome.expenseDiff ? { expenseDiff: outcome.expenseDiff } : {}),
      },
    });
    if (outcome.skillRun?.id) this.db.updateSkillRun(outcome.skillRun.id, { messageId: assistant.id });

    const fresh = this.getConversation(conversation.id);
    return {
      conversationId: conversation.id,
      conversation: fresh.conversation,
      messages: fresh.messages,
      message: assistant,
      answer: outcome.answer,
      sources: [],
      expenseDiff: outcome.expenseDiff || null,
      model: null,
    };
  }

  /**
   * Cursor-style skill: inject catalog body into context and run the normal agent.
   * User message (the /command) is already stored by `_handleSkillTurn`.
   */
  async _runPromptSkillTurn({
    conversation,
    skill,
    rest,
    effectiveScopeChatJid,
    scopeChatName,
    turnPins,
    resolvedMentions,
    memory,
    selection,
    resolveExpenseProvider,
    emit,
    status,
    signal,
    progress,
    getPartial,
  }) {
    const resolved = await this._resolveProvider(this.db, selection, this.getProvider());
    const provider = resolved.provider;
    if (!provider) throw new Error('No AI provider configured — pick a model from the picker or Settings.');

    const skillPath = skillCommand(skill);
    const query = String(rest || '').trim()
      || `Apply ${skillPath} to the chats in scope and answer helpfully.`;
    const scopeJids = turnPins.map((p) => p.chatJid).filter(Boolean);
    const prior = this.db.listSearchMessages(conversation.id);
    // Drop the slash user turn from history — it is this turn's query (via skill + rest).
    const historyPrior = prior.slice(0, -1);

    status('Gathering context…');
    try {
      const expenseHistory = expenseHistoryBlocks(historyPrior, { chatJids: scopeJids });
      const [pre] = await Promise.all([this.context.prefetch({ query, scopeJids, provider })]);
      const contextText = [
        skillPromptBlock(skill),
        turnPins.length
          ? `# Active chats this turn: ${turnPins.map((p) => p.chatName || p.chatJid).join(', ')}`
          : '',
        effectiveScopeChatJid
          ? `# Thread home chat: ${scopeChatName || effectiveScopeChatJid}`
          : '',
        expenseHistory,
        pre.text,
      ].filter(Boolean).join('\n\n');
      if (pre.messages.length) {
        const chats = new Set(pre.messages.map((m) => m.chatJid)).size;
        emit?.({ type: 'tool', text: `Pulled ${pre.messages.length} relevant messages from ${chats} chat${chats === 1 ? '' : 's'}${pre.range ? ` (${pre.range.label})` : ''}` });
      }
      emit?.({ type: 'tool', text: `Running skill ${skillPath}` });
      status('Thinking…');

      const skillBudgets = budgetsForProvider(provider, this.db);
      const { messages: history } = buildHistory(historyPrior, memory, skillBudgets.historyTokens);
      const defaultChat = turnPins[0] || null;
      const mentionHint = resolvedMentions.length
        ? `\n\n(@mentioned this turn: ${resolvedMentions.map((p) => p.chatName || p.chatJid).join(', ')}.)`
        : '';
      const result = await runAgent({
        provider,
        system: buildSystemPrompt({ db: this.db, businessContext: false, compact: skillBudgets.compactPrompt }),
        history,
        contextText,
        query: `${query}${mentionHint}`,
        toolbox: this.toolbox,
        ctx: {
          status,
          scopeChatJid: defaultChat?.chatJid || effectiveScopeChatJid || null,
          scopeChatName: defaultChat?.chatName || scopeChatName || null,
          turnMentions: resolvedMentions,
          conversationId: conversation.id,
          resolveProvider: resolveExpenseProvider,
          prefetched: pre.messages,
          focusMessageId: pre.focusMessageId,
          contextTokens: skillBudgets.contextTokens,
          answerTokens: skillBudgets.answerTokens,
          numCtx: skillBudgets.numCtx,
        },
        emit,
        signal,
      });

      const assistant = this.db.addSearchMessage({
        id: randomUUID(),
        conversationId: conversation.id,
        role: 'assistant',
        content: result.answer,
        payload: {
          kind: 'skill',
          skill: {
            path: skillPath,
            namespace: skill.namespace,
            slug: skill.slug,
            name: skill.name || null,
          },
          sources: result.sources,
          refs: result.refs,
          steps: progress,
          model: { provider: provider.name, model: provider.model },
        },
      });

      this._scheduleCompaction(conversation.id, provider);
      const memoryPromise = this._scheduleUserMemory(provider, {
        userText: query,
        answerText: result.answer,
        priorAssistantText: '',
        emit,
      });
      const fresh = this.getConversation(conversation.id);
      return {
        conversationId: conversation.id,
        conversation: fresh.conversation,
        messages: fresh.messages,
        message: assistant,
        answer: result.answer,
        sources: result.sources || [],
        expenseDiff: null,
        model: { provider: provider.name, model: provider.model },
        memoryPromise,
      };
    } catch (err) {
      this._saveInterruptedTurn(conversation.id, {
        content: String(getPartial?.() || '').trim(),
        steps: progress,
        stopped: err?.name === 'AbortedError',
        error: err?.name === 'AbortedError' ? null : (err?.message || 'The skill stopped early'),
        model: { provider: provider.name, model: provider.model },
        kind: 'skill',
      });
      throw err;
    }
  }

  /** Keep a stopped or failed turn, including the steps already streamed. */
  _saveInterruptedTurn(conversationId, { content = '', steps = [], stopped = false, error = null, model = null, kind = 'gpt' }) {
    try {
      this.db.addSearchMessage({
        id: randomUUID(),
        conversationId,
        role: 'assistant',
        content,
        payload: {
          kind,
          incomplete: true,
          stopped: !!stopped,
          ...(error ? { error } : {}),
          steps,
          ...(model ? { model } : {}),
        },
      });
    } catch (err) {
      console.error('Could not save interrupted GPT turn:', err.message);
    }
  }

  /** Confirm a dry run: post the report that was already written. */
  async sendSkillReport(skillRunId) {
    const run = this.db.getSkillRun(skillRunId);
    if (!run) throw new Error('Skill run not found');
    if (run.status === 'sent') return { skillRun: run, alreadySent: true };
    if (run.status !== 'dry_run' || !run.expenseRunId) throw new Error('This run has no report to send');
    if (String(run.inputs?.chatJid || '').endsWith('@imported')) {
      throw new Error('Imported chats cannot receive WhatsApp messages — download the Excel sheet instead');
    }
    if (!this.expenseService?.sendCompletedReport) throw new Error('Expense reconciliation is not enabled on this install.');
    await this.expenseService.sendCompletedReport(run.expenseRunId);
    const updated = this.db.updateSkillRun(run.id, { status: 'sent' });
    if (run.messageId) {
      const msg = this.db.getSearchMessage(run.messageId);
      if (msg?.payload?.skillRun) {
        msg.payload.skillRun = { ...msg.payload.skillRun, status: 'sent', canSend: false };
        this.db.updateSearchMessagePayload(run.messageId, msg.payload);
      }
    }
    return { skillRun: updated };
  }

  /**
   * ChatGPT-style auto-memory: after a completed turn, decide in the background
   * whether the exchange revealed something durable about the user worth
   * saving (never blocks or alters the answer itself).
   */
  _scheduleUserMemory(provider, { userText, answerText, priorAssistantText = '', emit = null }) {
    if (!isMemoryEnabled(this.db)) return null;
    const tenant = getCurrentTenantId();
    // Clarifying-question replies are saved immediately (no LLM) so the next turn
    // can reuse which chat/person/date without re-asking.
    const clarification = saveClarificationFromTurn(this.db, { priorAssistantText, userText });
    if (clarification?.added) {
      try { emit?.({ type: 'memory-updated', text: clarification.entry.text }); } catch { /* stream closed */ }
      try { this._onMemorySaved?.({ added: true, entry: clarification.entry, memories: clarification.memories }, tenant); } catch { /* */ }
    }
    if (!shouldConsiderMemory(userText, answerText, { priorAssistantText })) return clarification?.added ? Promise.resolve() : null;
    // Skip background memory extraction on small local Ollama models unless user explicitly asks to remember.
    if (provider?.name === 'ollama' && /(?:^|:)[1-4]b\b/i.test(String(provider?.model || '')) && !/\bremember\b/i.test(userText)) {
      return clarification?.added ? Promise.resolve() : null;
    }
    // Resolves once the background decision/save is done so the SSE stream can
    // stay open long enough to deliver {type:'memory-updated'} before closing.
    return new Promise((resolve) => {
      setImmediate(() => runWithTenant(tenant, async () => {
        try {
          const fact = await extractMemoryFromExchange(provider, { userText, answerText });
          if (!fact) return;
          const res = addMemory(this.db, fact);
          if (res.added) {
            try { emit?.({ type: 'memory-updated', text: res.entry.text }); } catch { /* stream closed */ }
            try { this._onMemorySaved?.({ added: true, entry: res.entry, memories: res.memories }, tenant); } catch { /* */ }
          }
        } catch (err) {
          console.warn('[GPT] user memory:', err?.message || err);
        } finally {
          resolve();
        }
      }));
    });
  }

  /**
   * Folds turns that no longer fit the history budget into the rolling memory, off the hot path.
   * On a local model it waits for a quiet moment: the fold shares the GPU with the next question.
   */
  _scheduleCompaction(conversationId, provider) {
    if (this._compacting.has(conversationId)) return;
    const tenant = getCurrentTenantId();
    this._compacting.add(conversationId);
    const isLocal = provider?.name === 'ollama';
    const whenIdle = (fn) => {
      if (!isLocal) {
        setImmediate(fn);
        return;
      }
      const wait = () => {
        setTimeout(() => (this._activeTurns > 0 ? wait() : fn()), LOCAL_COMPACTION_IDLE_MS).unref?.();
      };
      wait();
    };
    whenIdle(() => runWithTenant(tenant, async () => {
      try {
        const memory = this.db.getConversationMemory(conversationId);
        const prior = this.db.listSearchMessages(conversationId);
        const { overflow } = buildHistory(prior, memory);
        if (overflow <= 0) return;
        const start = memory.memoryUpto || 0;
        const fold = prior.slice(start, start + overflow);
        const transcript = fold.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`).join('\n\n');
        const budgetChars = GPT_LIMITS.historyTokens * 2;
        const next = await provider.chat([
          {
            role: 'system',
            content: 'Maintain a compact memory of a conversation about the user\'s WhatsApp chats. Keep: what was asked, '
              + 'conclusions reached, exact names/amounts/dates and [m123] handles, open threads. Drop pleasantries. Plain bullets.',
          },
          {
            role: 'user',
            content: `${memory.memory ? `Current memory:\n${memory.memory}\n\n` : ''}New turns to fold in:\n${transcript}\n\nReturn the updated memory only.`,
          },
        ], { maxTokens: Math.ceil(budgetChars / 4), temperature: 0 });
        const trimmed = String(next || '').trim();
        if (trimmed && estimateTokens(trimmed) <= GPT_LIMITS.historyTokens) {
          this.db.setConversationMemory(conversationId, { memory: trimmed, memoryUpto: start + overflow });
        }
      } catch (err) {
        console.warn('[GPT] memory compaction:', err.message);
      } finally {
        this._compacting.delete(conversationId);
      }
    }));
  }
}
