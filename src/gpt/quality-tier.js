/**
 * Ask AI quality tiers — balance latency (small local models) vs depth (cloud/large).
 *
 * Tier A (everyone): cheap deterministic upgrades (entity routing, window pack, gated prompt, Hinglish).
 * Tier B (local/small): heuristic decompose only + rule-based claim verify.
 * Tier C (cloud/large): always LLM decompose + LLM verify pass + larger budgets.
 */

const SMALL_OLLAMA_RE = /(?:^|[:/\s-])(?:[1-8]b|1b|2b|3b|4b|7b|8b)(?:\b|$)/i;
const LARGE_MODEL_RE = /(?:^|[:/\s-])(?:9b|1[0-9]b|2[0-9]b|3[0-9]b|4[0-9]b|7[0-9]b|70b|72b|405b|large|ultra)(?:\b|$)/i;

const CLOUD_PROVIDERS = new Set([
  'gemini',
  'groq',
  'openai',
  'claude',
  'openrouter',
  'grok',
  'munito',
  'ollama_cloud',
]);

/**
 * @param {{ name?: string, model?: string } | null} provider
 * @returns {'B' | 'C'}  (Tier A always applies; B vs C chooses expensive path)
 */
export function resolveQualityTier(provider) {
  const name = String(provider?.name || '').toLowerCase();
  const model = String(provider?.model || '');

  if (CLOUD_PROVIDERS.has(name)) {
    return { letter: 'C', label: 'cloud', useLlmDecompose: 'always', useLlmVerify: true, ruleClaimVerify: true };
  }

  if (name === 'ollama') {
    if (LARGE_MODEL_RE.test(model) && !SMALL_OLLAMA_RE.test(model)) {
      return { letter: 'C', label: 'local-large', useLlmDecompose: 'always', useLlmVerify: true, ruleClaimVerify: true };
    }
    // A small local model needs 5-8s for the ~250-token decompose JSON — always past the
    // decompose timeout, and the orphaned generation then slows the real answer.
    return {
      letter: 'B',
      label: 'local-small',
      useLlmDecompose: 'never',
      useLlmVerify: false,
      ruleClaimVerify: true,
    };
  }

  // Unknown / missing provider → treat as local-small (safe/fast default).
  return {
    letter: 'B',
    label: 'default-local',
    useLlmDecompose: 'conditional',
    useLlmVerify: false,
    ruleClaimVerify: true,
  };
}

export function isCloudOrLarge(provider) {
  return resolveQualityTier(provider).letter === 'C';
}
