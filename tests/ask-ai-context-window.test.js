import { afterEach, describe, expect, test } from '@jest/globals';
import { contextWindowFor, LONG_CONTEXT_MIN_TOKENS } from '../src/gpt/context-window.js';
import { budgetsForProvider, GPT_LIMITS, SYSTEM_PROMPT_TOKENS as SYSTEM_TOKENS } from '../src/gpt/limits.js';
import { windowRoom } from '../src/gpt/agent.js';
import { PROVIDER_MODELS } from '../src/llm/provider-models.js';
import { OLLAMA_MODELS_BASE } from '../src/llm/ollama-model-lists.js';

const prevCtx = process.env.OLLAMA_NUM_CTX;
afterEach(() => {
  if (prevCtx === undefined) delete process.env.OLLAMA_NUM_CTX;
  else process.env.OLLAMA_NUM_CTX = prevCtx;
});

function allProviders() {
  const out = [];
  for (const [name, models] of Object.entries(PROVIDER_MODELS)) {
    for (const model of models) out.push({ name, model });
  }
  for (const model of OLLAMA_MODELS_BASE) {
    out.push({ name: 'ollama', model });
    out.push({ name: 'ollama_cloud', model });
  }
  return out;
}

describe('contextWindowFor', () => {
  test('local Ollama uses the num_ctx the provider sends', () => {
    process.env.OLLAMA_NUM_CTX = '8192';
    expect(contextWindowFor({ name: 'ollama', model: 'qwen2.5:3b' })).toEqual({ tokens: 8192, managed: true });
  });

  test('Ollama Cloud uses its fixed num_ctx; Groq is capped by per-request token limits', () => {
    expect(contextWindowFor({ name: 'ollama_cloud', model: 'qwen3.5:4b' }).tokens).toBe(16384);
    expect(contextWindowFor({ name: 'groq', model: 'llama-3.3-70b-versatile' }).tokens).toBe(8192);
    expect(contextWindowFor({ name: 'groq', model: 'llama-3.1-8b-instant' }).tokens).toBe(6000);
  });

  test('frontier hosted models report long windows', () => {
    expect(contextWindowFor({ name: 'gemini', model: 'gemini-3.8-flash' }).tokens).toBeGreaterThanOrEqual(LONG_CONTEXT_MIN_TOKENS);
    expect(contextWindowFor({ name: 'claude', model: 'claude-sonnet-5-5' }).tokens).toBeGreaterThanOrEqual(LONG_CONTEXT_MIN_TOKENS);
  });
});

describe('budgetsForProvider fits every model window', () => {
  for (const numCtx of ['2048', '4096', '8192']) {
    test(`system + context + history + answer ≤ window (local num_ctx ${numCtx})`, () => {
      process.env.OLLAMA_NUM_CTX = numCtx;
      for (const p of allProviders()) {
        const b = budgetsForProvider(p);
        const system = b.compactPrompt ? SYSTEM_TOKENS.compact : SYSTEM_TOKENS.full;
        const total = system + b.contextTokens + b.historyTokens + b.answerTokens;
        expect({ p, total, window: b.numCtx, fits: total <= b.numCtx }).toMatchObject({ fits: true });
      }
    });
  }

  test('local models get latency caps regardless of size; long-context cloud gets more', () => {
    process.env.OLLAMA_NUM_CTX = '8192';
    const local = budgetsForProvider({ name: 'ollama', model: 'qwen2.5:3b' });
    const localLarge = budgetsForProvider({ name: 'ollama', model: 'gemma2:9b' });
    const groq = budgetsForProvider({ name: 'groq', model: 'llama-3.3-70b-versatile' });
    const longCloud = budgetsForProvider({ name: 'gemini', model: 'gemini-3.8-flash' });
    expect(local.contextTokens).toBe(GPT_LIMITS.local.contextTokens);
    expect(localLarge.contextTokens).toBe(GPT_LIMITS.local.contextTokens);
    expect(localLarge.maxSteps).toBe(GPT_LIMITS.tierC.maxSteps);
    expect(groq.compactPrompt).toBe(true);
    expect(longCloud.contextTokens).toBe(GPT_LIMITS.tierCLong.contextTokens);
    expect(longCloud.contextTokens).toBeGreaterThan(groq.contextTokens);
  });
});

describe('SYSTEM_PROMPT_TOKENS', () => {
  test('stays an upper bound for the largest system prompt variant', async () => {
    const { buildSystemPrompt } = await import('../src/gpt/context.js');
    const { estimateTokens } = await import('../src/gpt/limits.js');
    const { MEMORY_SETTING } = await import('../src/gpt/user-memory.js');
    const worstQuery = 'upi payment receipt pdf menu document image invoice';
    const memories = Array.from({ length: 60 }, (_, i) => ({
      id: `m${i}`,
      text: `The upi payment receipt pdf menu document image invoice for vendor number ${i} is filed under the main site ledger`,
      createdAt: Date.now() - i,
    }));
    const settings = { [MEMORY_SETTING]: JSON.stringify(memories) };
    const db = { getSetting: (k) => settings[k] ?? '' };
    for (const compact of [true, false]) {
      const prompt = buildSystemPrompt({
        db, compact, includeReconcileHint: true, memoryQuery: worstQuery, intent: { modality: 'document' },
      });
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(SYSTEM_TOKENS[compact ? 'compact' : 'full']);
    }
  });
});

describe('windowRoom', () => {
  test('reports the tokens left after the prompt and answer reserve', () => {
    const messages = [{ content: 'x'.repeat(4000) }];
    expect(windowRoom(messages, 4096, 1000)).toBe(2096);
    expect(windowRoom(messages, 1500, 1000)).toBe(0);
    expect(windowRoom(messages, null, 1000)).toBe(Infinity);
  });
});
