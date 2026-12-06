/**
 * Usable prompt+answer window per provider/model, the single input Ask AI budgets scale from.
 *
 * - Local Ollama / Ollama Cloud: the `num_ctx` we send. Ollama silently drops the head of
 *   a longer prompt, so this is a hard ceiling.
 * - Hosted APIs: the model's window, lowered where the provider enforces a smaller
 *   per-request token cap (Groq free tier counts prompt + max_tokens per request).
 */
import { resolveOllamaNumCtx } from '../llm/ollama.js';
import { OLLAMA_CLOUD_DEFAULT_NUM_CTX } from '../llm/ollama-cloud.js';

/** Windows at or above this get the long-context budget tier. */
export const LONG_CONTEXT_MIN_TOKENS = 64_000;

const DEFAULT_CLOUD_WINDOW = 32_768;

const PROVIDER_WINDOWS = {
  gemini: 1_000_000,
  openai: 128_000,
  claude: 200_000,
  grok: 128_000,
  // Free-tier per-request token caps (~6k-12k TPM), not the models' 128k windows.
  groq: 8_192,
  openrouter: DEFAULT_CLOUD_WINDOW,
  munito: DEFAULT_CLOUD_WINDOW,
};

/** Model-specific overrides where a provider's catalog mixes very different windows. */
const MODEL_WINDOWS = [
  [/^liquid\/lfm-/i, 8_192],
  [/^gpt-4\.1/i, 1_000_000],
  // Groq free tier: 6k tokens/minute on the 8B model.
  [/^llama-3\.1-8b-instant$/i, 6_000],
];

/**
 * @param {{ name?: string, model?: string } | null} provider
 * @returns {{ tokens: number, managed: boolean }} `managed` = we set the window ourselves
 */
export function contextWindowFor(provider) {
  const name = String(provider?.name || '').toLowerCase();
  const model = String(provider?.model || '');
  if (name === 'ollama') return { tokens: resolveOllamaNumCtx(), managed: true };
  if (name === 'ollama_cloud') return { tokens: OLLAMA_CLOUD_DEFAULT_NUM_CTX, managed: true };
  const override = MODEL_WINDOWS.find(([re]) => re.test(model));
  if (override) return { tokens: override[1], managed: false };
  return { tokens: PROVIDER_WINDOWS[name] || DEFAULT_CLOUD_WINDOW, managed: false };
}
