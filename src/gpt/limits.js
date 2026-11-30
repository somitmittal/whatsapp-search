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
});

/** ~4 chars per token (OpenAI rule of thumb); good enough for budget packing. */
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

/**
 * Provider-aware context/history token budgets.
 * Prevents local Ollama models (often configured with num_ctx 2048-4096) from
 * overflowing their context window and evicting system/scope instructions.
 * Tier C (cloud/large) gets roomier defaults.
 */
export function budgetsForProvider(provider, db = null) {
  const tier = resolveQualityTier(provider);
  const isTierC = tier.letter === 'C';

  if (provider?.name !== 'ollama') {
    return {
      contextTokens: isTierC ? GPT_LIMITS.tierC.contextTokens : GPT_LIMITS.contextTokens,
      historyTokens: isTierC ? GPT_LIMITS.tierC.historyTokens : GPT_LIMITS.historyTokens,
      compactPrompt: false,
      maxSteps: isTierC ? GPT_LIMITS.tierC.maxSteps : GPT_LIMITS.maxSteps,
      neighborRadius: isTierC ? GPT_LIMITS.tierC.neighborRadius : GPT_LIMITS.neighborRadius,
      scopedWindowRadius: isTierC ? GPT_LIMITS.tierC.scopedWindowRadius : GPT_LIMITS.scopedWindowRadius,
      answerTokens: isTierC ? GPT_LIMITS.tierC.answerTokens : GPT_LIMITS.answerTokens,
      qualityTier: tier,
    };
  }

  const rawCtx = Number(db?.getSetting?.('ollama_num_ctx')) || 2048;
  const numCtx = Math.max(1536, rawCtx);
  const baseContext = isTierC ? GPT_LIMITS.tierC.contextTokens : GPT_LIMITS.contextTokens;
  const baseHistory = isTierC ? GPT_LIMITS.tierC.historyTokens : GPT_LIMITS.historyTokens;
  const contextTokens = Math.min(baseContext, Math.max(900, Math.floor(numCtx * (isTierC ? 0.55 : 0.45))));
  const historyTokens = Math.min(baseHistory, Math.max(450, Math.floor(numCtx * (isTierC ? 0.25 : 0.2))));
  return {
    contextTokens,
    historyTokens,
    compactPrompt: !isTierC && numCtx <= 4096,
    maxSteps: isTierC ? GPT_LIMITS.tierC.maxSteps : GPT_LIMITS.maxSteps,
    neighborRadius: isTierC ? GPT_LIMITS.tierC.neighborRadius : GPT_LIMITS.neighborRadius,
    scopedWindowRadius: isTierC ? GPT_LIMITS.tierC.scopedWindowRadius : GPT_LIMITS.scopedWindowRadius,
    answerTokens: isTierC ? GPT_LIMITS.tierC.answerTokens : GPT_LIMITS.answerTokens,
    qualityTier: tier,
  };
}
