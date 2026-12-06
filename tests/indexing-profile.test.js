import { describe, expect, test } from '@jest/globals';
import { OLLAMA_DEFAULT_KEEP_ALIVE_SEC, ollamaServeEnv } from '../src/llm/ollama.js';
import {
  isSmallLocalModel,
  localSummaryNumCtx,
  resolveOllamaIndexingModel,
} from '../src/search/indexing-profile.js';

describe('isSmallLocalModel', () => {
  test('treats 4B and below as small', () => {
    expect(isSmallLocalModel('llama3.2:3b')).toBe(true);
    expect(isSmallLocalModel('llama3.2:1b')).toBe(true);
    expect(isSmallLocalModel('qwen3.5:4b')).toBe(true);
  });

  test('treats 9B as large', () => {
    expect(isSmallLocalModel('gemma2:9b')).toBe(false);
  });
});

describe('resolveOllamaIndexingModel', () => {
  test('keeps small models', () => {
    expect(resolveOllamaIndexingModel('llama3.2:1b')).toBe('llama3.2:1b');
  });

  test('downshifts large local models to the recommended 3B tier', () => {
    expect(resolveOllamaIndexingModel('gemma2:9b')).toBe('llama3.2:3b');
  });
});

describe('localSummaryNumCtx', () => {
  test('matches the window every other Ollama call uses (no reload between them)', () => {
    const prev = process.env.OLLAMA_NUM_CTX;
    process.env.OLLAMA_NUM_CTX = '8192';
    try {
      expect(localSummaryNumCtx()).toBe(8192);
    } finally {
      if (prev === undefined) delete process.env.OLLAMA_NUM_CTX;
      else process.env.OLLAMA_NUM_CTX = prev;
    }
  });

  test('does not raise a tighter existing budget', () => {
    const prev = process.env.OLLAMA_NUM_CTX;
    process.env.OLLAMA_NUM_CTX = '1536';
    try {
      expect(localSummaryNumCtx()).toBe(1536);
    } finally {
      if (prev === undefined) delete process.env.OLLAMA_NUM_CTX;
      else process.env.OLLAMA_NUM_CTX = prev;
    }
  });
});

describe('keep-alive constant', () => {
  test('keeps the model loaded for 30 minutes between questions', () => {
    expect(OLLAMA_DEFAULT_KEEP_ALIVE_SEC).toBe(1800);
  });
});

describe('ollamaServeEnv', () => {
  test('enables flash attention and 2 slots unless the user set them', () => {
    const env = ollamaServeEnv({});
    expect(env).toMatchObject({ OLLAMA_NUM_PARALLEL: '2', OLLAMA_FLASH_ATTENTION: '1' });
    expect(env.OLLAMA_KV_CACHE_TYPE).toBeUndefined();
    expect(ollamaServeEnv({ OLLAMA_NUM_PARALLEL: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0' })).toMatchObject({
      OLLAMA_NUM_PARALLEL: '1',
      OLLAMA_KV_CACHE_TYPE: 'q8_0',
    });
  });
});
