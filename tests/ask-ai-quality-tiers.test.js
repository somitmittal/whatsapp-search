import { describe, expect, it, test } from '@jest/globals';
import Database from '../src/storage/database.js';
import { runWithTenant } from '../src/storage/tenant-context.js';
import ChatDirectory from '../src/gpt/chat-directory.js';
import { ContextEngine } from '../src/gpt/context.js';
import { budgetsForProvider } from '../src/gpt/limits.js';
import {
  extractEntityCandidates,
  heuristicDecompose,
  hinglishSearchVariants,
  isAmbiguousOrThinIntent,
  shouldLlmDecompose,
} from '../src/gpt/query-decomposer.js';
import { resolveQualityTier } from '../src/gpt/quality-tier.js';
import { verifyCitedClaims } from '../src/search/grounding.js';
import { buildSystemPrompt } from '../src/gpt/context.js';

describe('Ask AI quality tiers', () => {
  test('local small → Tier B; cloud/large → Tier C', () => {
    expect(resolveQualityTier({ name: 'ollama', model: 'llama3.2:3b' }).letter).toBe('B');
    expect(resolveQualityTier({ name: 'ollama', model: 'llama3.2:3b' }).useLlmDecompose).toBe('never');
    expect(resolveQualityTier({ name: 'ollama', model: 'llama3.2:3b' }).useLlmVerify).toBe(false);

    expect(resolveQualityTier({ name: 'groq', model: 'llama-3.3-70b' }).letter).toBe('C');
    expect(resolveQualityTier({ name: 'gemini', model: 'gemini-2.0-flash' }).useLlmDecompose).toBe('always');
    expect(resolveQualityTier({ name: 'ollama', model: 'llama3.3:70b' }).letter).toBe('C');
  });

  test('Tier C budgets are roomier than local-small', () => {
    const local = budgetsForProvider({ name: 'ollama', model: '3b' }, { getSetting: () => '4096' });
    const cloud = budgetsForProvider({ name: 'openai', model: 'gpt-5-mini' });
    expect(cloud.contextTokens).toBeGreaterThan(local.contextTokens);
    expect(cloud.maxSteps).toBeGreaterThan(local.maxSteps);
    expect(cloud.neighborRadius).toBeGreaterThanOrEqual(local.neighborRadius);
    expect(cloud.compactPrompt).toBe(false);
  });

  test('shouldLlmDecompose is always for C, conditional when asked, never for local-small', () => {
    const thin = heuristicDecompose('it');
    const solid = heuristicDecompose('find the pdf invoice for cement delivery yesterday');
    const tierB = resolveQualityTier({ name: 'ollama', model: '3b' });
    const tierC = resolveQualityTier({ name: 'openai', model: 'gpt-4o' });
    const conditional = { ...tierB, useLlmDecompose: 'conditional' };
    expect(shouldLlmDecompose(tierC, solid, 'x')).toBe(true);
    expect(shouldLlmDecompose(tierB, thin, 'it', { thinHits: true })).toBe(false);
    expect(shouldLlmDecompose(conditional, solid, 'find the pdf invoice for cement delivery yesterday')).toBe(false);
    expect(shouldLlmDecompose(conditional, thin, 'it', { thinHits: false })).toBe(true);
    expect(shouldLlmDecompose(conditional, solid, 'find cement', { thinHits: true })).toBe(true);
  });
});

describe('Tier A: Hinglish + directory entities + gated prompt', () => {
  test('hinglishSearchVariants expands common slang', () => {
    const variants = hinglishSearchVariants('kal kitna paisa bheja');
    expect(variants.some((v) => /yesterday|amount|sent|rs/i.test(v))).toBe(true);
  });

  test('heuristicDecompose includes hinglish lexical variants', () => {
    const intent = heuristicDecompose('aaj kitna amount bheja');
    expect(intent.lexicalQueries.some((q) => /today|amount|sent|rs/i.test(q))).toBe(true);
  });

  test('extractEntityCandidates resolves against chat directory', () => {
    const db = new Database(':memory:');
    runWithTenant('t1', () => {
      db.insertMessage({
        chatJid: '919999000001@s.whatsapp.net',
        chatName: 'Rahul Traders',
        messageId: 'm1',
        sender: 'Rahul',
        text: 'deposit confirmed',
        timestamp: 1700000000,
      });
      const dir = new ChatDirectory(db);
      const ents = extractEntityCandidates('what did Rahul Traders say about the deposit?', dir);
      expect(ents.some((e) => /Rahul/i.test(e))).toBe(true);
    });
    db.close();
  });

  test('buildSystemPrompt omits UPI OCR essay unless payment-related', () => {
    const db = { getSetting: () => '' };
    const plain = buildSystemPrompt({ db, memoryQuery: 'summarize yesterday' });
    expect(plain).not.toMatch(/PAYMENT RECEIPTS & AMOUNTS/);
    const pay = buildSystemPrompt({ db, memoryQuery: 'how much upi payment was sent' });
    expect(pay).toMatch(/PAYMENT RECEIPTS & AMOUNTS|UPI OCR/);
  });

  test('scoped prefetch packs conversation window around top hit', async () => {
    const db = new Database(':memory:');
    await runWithTenant('t1', async () => {
      const jid = '120363@g.us';
      const base = 1700000100;
      for (let i = 0; i < 25; i += 1) {
        db.insertMessage({
          chatJid: jid,
          chatName: 'Site Crew',
          messageId: `msg-${i}`,
          sender: i % 2 ? 'You' : 'Boss',
          text: i === 12 ? 'cement delivery confirmed for gate 2' : `chatter line ${i} ok`,
          timestamp: base + i * 60,
        });
      }
      const dir = new ChatDirectory(db);
      const engine = new ContextEngine({ db, embeddings: null, directory: dir });
      const pre = await engine.prefetch({
        query: 'cement delivery gate',
        scopeJids: [jid],
        provider: { name: 'ollama', model: 'llama3.2:3b' },
      });
      expect(pre.text).toMatch(/Conversation around top match|Search results|Active conversation/i);
      expect(pre.messages.length).toBeGreaterThan(3);
    });
    db.close();
  });
});

describe('Tier B: rule claim verify', () => {
  test('verifyCitedClaims strips weak citation when claim does not overlap message', () => {
    const texts = new Map([
      [10, 'We agreed on ₹500 for the manicure package'],
      [11, 'See you tomorrow at the salon'],
    ]);
    const draft = 'They booked a private jet to Mars [m10]\nSalon meet is tomorrow [m11]';
    const out = verifyCitedClaims(draft, texts);
    expect(out.text).toMatch(/Salon meet is tomorrow/);
    expect(out.text).not.toMatch(/\[m10\]/);
    expect(out.removed.length).toBeGreaterThan(0);
  });

  test('isAmbiguousOrThinIntent detects underspecified queries', () => {
    expect(isAmbiguousOrThinIntent(heuristicDecompose('that'), 'that')).toBe(true);
    expect(isAmbiguousOrThinIntent(
      heuristicDecompose('find latest pdf invoice cement'),
      'find latest pdf invoice cement',
    )).toBe(false);
  });
});
