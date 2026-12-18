/**
 * Budgets for the WhatsApp GPT harness. Values that mirror SmartSearch reuse its constants
 * (synthesis caps were already tuned for small local models); the rest are env-overridable
 * starting points until we have latency / token telemetry per provider.
 *
 * Quality tiers (see quality-tier.js):
 *   A+B local/small → tight budgets, fast TTFT
 *   C cloud/large → roomier context, more tool steps, wider neighbors
 */
import { resolveQualityTier } from './quality-tier.js';
import { contextWindowFor, LONG_CONTEXT_MIN_TOKENS } from './context-window.js';

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envBool(name, fallback) {
  const val = process.env[name];
  if (val === undefined || val === '') return fallback;
  return val === '1' || val === 'true' || val === 'yes';
}

export const GPT_LIMITS = Object.freeze({
  /** SmartSearch MAX_MSGS_FOR_SYNTHESIS */
  maxMessagesInContext: envNum('GPT_MAX_CONTEXT_MESSAGES', 50),
  /** SmartSearch MAX_SYNTH_MESSAGE_CHARS */
  messageChars: envNum('GPT_MESSAGE_CHARS', 420),
  /** OCR/extracted text kept for the top media hits when the question is about media. */
  mediaChars: envNum('GPT_MEDIA_CHARS', 1600),
  /** How many media hits get `mediaChars` on a media question. */
  expandedMediaHits: envNum('GPT_EXPANDED_MEDIA_HITS', 3),
  /** Most document text put in context when a question names a document. */
  documentTokens: envNum('GPT_DOCUMENT_TOKENS', 12000),
  /** SmartSearch synthesis maxTokens */
  answerTokens: envNum('GPT_ANSWER_TOKENS', 1500),
  /** SmartSearch MAX_SUMMARY_LINE_CHARS */
  summaryChars: envNum('GPT_SUMMARY_CHARS', 400),
  /** SmartSearch MAX_CANDIDATES_FOR_LLM */
  maxSummaries: envNum('GPT_MAX_SUMMARIES', 36),

  /** Agent loop: tool rounds before forcing a final answer. */
  maxSteps: envNum('GPT_MAX_STEPS', 4),
  /** Retrieved WhatsApp context per LLM call (≈ maxMessagesInContext × messageChars / 4). */
  contextTokens: envNum('GPT_CONTEXT_TOKENS', 6000),
  /** Verbatim conversation history before older turns fold into memory. */
  historyTokens: envNum('GPT_HISTORY_TOKENS', 2500),
  /** Messages on each side of a search hit, so replies like "ok done" keep their question. */
  neighborRadius: envNum('GPT_NEIGHBOR_RADIUS', 2),
  /** Wider window around top hit when chat-scoped (Tier A, SQLite only). */
  scopedWindowRadius: envNum('GPT_SCOPED_WINDOW_RADIUS', 10),
  /** Chat directory cache for name → chat resolution. */
  directoryTtlMs: envNum('GPT_DIRECTORY_TTL_MS', 60_000),
  /** Runtime Harness: supervisor guidance on empty tool results */
  supervisorNudge: envBool('GPT_SUPERVISOR_NUDGE', true),

  /** Tier C overrides (cloud / large local). */
  tierC: Object.freeze({
    maxSteps: envNum('GPT_TIER_C_MAX_STEPS', 6),
    contextTokens: envNum('GPT_TIER_C_CONTEXT_TOKENS', 9000),
    historyTokens: envNum('GPT_TIER_C_HISTORY_TOKENS', 3500),
    neighborRadius: envNum('GPT_TIER_C_NEIGHBOR_RADIUS', 4),
    scopedWindowRadius: envNum('GPT_TIER_C_SCOPED_WINDOW_RADIUS', 16),
    answerTokens: envNum('GPT_TIER_C_ANSWER_TOKENS', 2000),
  }),

  /** Tier C on a long-context hosted model (window ≥ LONG_CONTEXT_MIN_TOKENS). */
  tierCLong: Object.freeze({
    maxSteps: envNum('GPT_TIER_C_MAX_STEPS', 6),
    contextTokens: envNum('GPT_LONG_CONTEXT_TOKENS', 16000),
    historyTokens: envNum('GPT_LONG_HISTORY_TOKENS', 6000),
    neighborRadius: envNum('GPT_TIER_C_NEIGHBOR_RADIUS', 4),
    scopedWindowRadius: envNum('GPT_LONG_SCOPED_WINDOW_RADIUS', 24),
    answerTokens: envNum('GPT_LONG_ANSWER_TOKENS', 3000),
  }),

  /**
   * Local Ollama models, any size. Sized for time-to-first-token, not the window:
   * prefill runs at a few hundred tokens/s on laptop GPUs, so every 1k context tokens is
   * roughly +2.5s before the first word.
   */
  local: Object.freeze({
    contextTokens: envNum('GPT_LOCAL_CONTEXT_TOKENS', 2000),
    historyTokens: envNum('GPT_LOCAL_HISTORY_TOKENS', 800),
    answerTokens: envNum('GPT_LOCAL_ANSWER_TOKENS', 1000),
  }),
});

/**
 * Upper bounds for `buildSystemPrompt` output: worst-case per-question notes (≈1.25k
 * compact / ≈2.1k full) plus the saved-memory cap (≈300 / ≈1000 tokens).
 */
export const SYSTEM_PROMPT_TOKENS = Object.freeze({ compact: 1600, full: 3200 });

/** ~4 chars per token (OpenAI rule of thumb); good enough for budget packing. */
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

/**
 * Provider-aware token budgets, all scaled from the model's real window (`contextWindowFor`)
 * so system prompt + context + history + answer always fit — Ollama silently drops the
 * head of an oversized prompt, and hosted APIs reject it.
 *
 * Caps on top of the window fractions:
 *   local Ollama        → latency caps (prefill speed dominates time-to-first-token)
 *   cloud, ≥64k window  → long-context caps
 *   cloud / Tier C      → tierC caps
 * `numCtx` is the window the agent loop fits tool results into.
 */
export function budgetsForProvider(provider, _db = null) {
  const tier = resolveQualityTier(provider);
  const isTierC = tier.letter === 'C';
  const isLocal = provider?.name === 'ollama';
  const { tokens: window } = contextWindowFor(provider);
  const base = isLocal || !isTierC
    ? GPT_LIMITS.local
    : (window >= LONG_CONTEXT_MIN_TOKENS ? GPT_LIMITS.tierCLong : GPT_LIMITS.tierC);
  const steps = isTierC ? (base.maxSteps || GPT_LIMITS.tierC.maxSteps) : GPT_LIMITS.maxSteps;
  // Small models follow short prompts better; small windows cannot afford the long one.
  const compactPrompt = !isTierC || window <= 8192;
  // Split what is left after the system prompt: 50% evidence, 20% history, 25% answer.
  const avail = Math.max(400, window - (compactPrompt ? SYSTEM_PROMPT_TOKENS.compact : SYSTEM_PROMPT_TOKENS.full));
  return {
    contextTokens: Math.min(base.contextTokens, Math.floor(avail * 0.5)),
    historyTokens: Math.min(base.historyTokens, Math.floor(avail * 0.2)),
    answerTokens: Math.min(base.answerTokens, Math.floor(avail * 0.25)),
    compactPrompt,
    maxSteps: steps,
    neighborRadius: isTierC ? (base.neighborRadius || GPT_LIMITS.tierC.neighborRadius) : GPT_LIMITS.neighborRadius,
    scopedWindowRadius: isTierC
      ? (base.scopedWindowRadius || GPT_LIMITS.tierC.scopedWindowRadius)
      : GPT_LIMITS.scopedWindowRadius,
    numCtx: window,
    qualityTier: tier,
  };
}
