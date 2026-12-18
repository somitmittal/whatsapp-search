import { describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from '../src/storage/database.js';
import { runWithTenant } from '../src/storage/tenant-context.js';
import { documentNamedInQuery, hybridSearch, packMessages, senderNamedInQuery } from '../src/gpt/retrieval.js';
import { documentTokenBudget } from '../src/gpt/context.js';
import { GPT_LIMITS } from '../src/gpt/limits.js';
import MediaIndexService, { isUnsupportedProviderOutput } from '../src/search/media-index-service.js';
import { defaultPaddleOcr } from '../src/ocr/paddle-ocr.js';

const OCR_PAGE = Array.from({ length: 60 }, (_, i) => `line ${i} of the book page about fear`).join(' · ');

const STORED_JUNK = [
  "I'm happy to help you with your question, but I need more information about the image you'd like me to describe. Can you please provide the URL",
  "I'm happy to help you with your request, but I don't see an image attached to your message.",
  "I'm happy to help you with your question! However, I need more information from you. You haven't provided the image you'd like me to describe.",
];

describe('packMessages media expansion', () => {
  const image = { id: 1, chatJid: 'c@g.us', chatName: 'Bhaiyao', sender: 'Divyam', timestamp: 1, mediaType: 'image', text: '[image]', mediaAiIndex: OCR_PAGE };
  const chat = { id: 2, chatJid: 'c@g.us', chatName: 'Bhaiyao', sender: 'Divyam', timestamp: 2, text: 'see this' };

  test('clips OCR to messageChars by default', () => {
    const { text } = packMessages([image, chat], 5000);
    const line = text.split('\n').find((l) => l.startsWith('[m1]'));
    expect(line.length).toBeLessThan(GPT_LIMITS.messageChars + 60);
  });

  test('keeps the OCR text of the top media hits on media questions', () => {
    const { text, expanded } = packMessages([image, chat], 5000, new Set(), { expandMedia: 1 });
    const line = text.split('\n').find((l) => l.startsWith('[m1]'));
    expect(expanded).toBe(1);
    expect(line.length).toBeGreaterThan(GPT_LIMITS.messageChars + 500);
    expect(line).toContain('line 40 of the book page');
  });

  test('falls back to the short line when the expanded one does not fit the budget', () => {
    const { count, expanded } = packMessages([image], 150, new Set(), { expandMedia: 1 });
    expect(count).toBe(1);
    expect(expanded).toBe(0);
  });
});

describe('latest media from a named person', () => {
  test('senderNamedInQuery matches whole name tokens, not honorifics', () => {
    const senders = ['Himanshu Mittal', 'Divyam Mittal'];
    expect(senderNamedInQuery(senders, 'what has divyam bhaiya shared in the last image')).toBe('Divyam Mittal');
    expect(senderNamedInQuery(senders, 'what did bhaiya share')).toBeNull();
    expect(senderNamedInQuery(senders, 'show the last image')).toBeNull();
  });

  test('hybridSearch puts that person\'s newest image first, even with many older images', async () => {
    const db = new Database({ inMemory: true });
    const jid = '120363000000000001@g.us';
    await runWithTenant('t1', async () => {
      const rows = [];
      for (let i = 0; i < 60; i++) {
        rows.push({ messageId: `OLD${i}`, chatJid: jid, sender: i % 2 ? 'Divyam Mittal' : 'Himanshu Mittal', text: '[image]', mediaType: 'image', mediaPath: `/x/${i}.jpg`, timestamp: 1000 + i * 60 });
      }
      rows.push({ messageId: 'NEWEST', chatJid: jid, sender: 'Divyam Mittal', text: '[image]', mediaType: 'image', mediaPath: '/x/new.jpg', timestamp: 999999 });
      db.insertMessageBatch(rows);
      db.updateMediaIndexResult('NEWEST', { text: OCR_PAGE, status: 'indexed' });
      const res = await hybridSearch({ db, embeddings: null, query: 'can u tell me what divyam bhaiya has shared in the last image', chatJid: jid });
      expect(res.hits[0].messageId).toBe('NEWEST');
      expect(res.messages[0].messageId).toBe('NEWEST');
    });
  });
});

describe('documents named in the question', () => {
  const docs = [
    { id: 3, text: 'Invoice_Dec.pdf', mediaPath: '/m/3A1.pdf' },
    { id: 2, text: 'Puffy_Pen_Business_Guide.pdf', mediaPath: '/m/4AD74C008AFBA16E27DB.pdf' },
    { id: 1, text: 'Business_Plan_Final.pdf', mediaPath: '/m/4A1.pdf' },
  ];

  test('matches the filename the question names', () => {
    expect(documentNamedInQuery(docs, 'can u summarise puffy pen business guide?')?.id).toBe(2);
    expect(documentNamedInQuery(docs, 'what does the business plan say about funding')?.id).toBe(1);
  });

  test('ignores questions that only share a generic word with a filename', () => {
    expect(documentNamedInQuery(docs, 'how is the business doing')).toBeNull();
    expect(documentNamedInQuery(docs, 'summarise this chat')).toBeNull();
  });

  test('document budget uses the window left after system, history, answer and chat share', () => {
    const local = { numCtx: 8192, compactPrompt: true, historyTokens: 800, answerTokens: 1000 };
    expect(documentTokenBudget(local, 2000)).toBe(8192 - 1600 - 800 - 1000 - 600);
    const cloud = { numCtx: 1_000_000, compactPrompt: false, historyTokens: 6000, answerTokens: 3000 };
    expect(documentTokenBudget(cloud, 16000)).toBe(GPT_LIMITS.documentTokens);
  });
});

describe('no-image model replies', () => {
  test('flags the replies text-only models stored as captions', () => {
    for (const junk of STORED_JUNK) expect(isUnsupportedProviderOutput(junk)).toBe(true);
  });

  test('keeps real captions', () => {
    expect(isUnsupportedProviderOutput('A printed book page titled "How to Outwit the Six Ghosts of Fear".')).toBe(false);
  });

  test('resetJunkMediaCaptions re-queues junk rows and clears junk cache transcripts', () => {
    const db = new Database({ inMemory: true });
    runWithTenant('t1', () => {
      db.insertMessageBatch([
        { messageId: 'JUNK', chatJid: 'c@g.us', text: '[image]', mediaType: 'image', mediaPath: '/x/a.jpg', timestamp: 10 },
        { messageId: 'GOOD', chatJid: 'c@g.us', text: '[image]', mediaType: 'image', mediaPath: '/x/b.jpg', timestamp: 11 },
      ]);
      db.updateMediaIndexResult('JUNK', { text: `HEX123\n${STORED_JUNK[1]}`, status: 'indexed' });
      db.updateMediaIndexResult('GOOD', { text: OCR_PAGE, status: 'indexed' });
      db.saveCachedMediaContent('sha-junk', { ocrText: 'page text', transcript: STORED_JUNK[0], mediaType: 'image' });
    });
    expect(db.resetJunkMediaCaptions(isUnsupportedProviderOutput)).toBe(1);
    const rows = db._db.prepare('SELECT message_id, media_ai_index, media_index_status FROM messages ORDER BY message_id').all();
    expect(rows).toEqual([
      { message_id: 'GOOD', media_ai_index: OCR_PAGE, media_index_status: 'indexed' },
      { message_id: 'JUNK', media_ai_index: null, media_index_status: 'pending' },
    ]);
    expect(db.getCachedMediaContent('sha-junk')).toMatchObject({ ocrText: 'page text' });
    expect(db.getCachedMediaContent('sha-junk').transcript || '').toBe('');
    expect(db.resetJunkMediaCaptions(isUnsupportedProviderOutput)).toBe(0);
  });
});

describe('MediaIndexService captioning', () => {
  test('stores OCR only and never asks a text-only model to caption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-ocr-'));
    const path = join(dir, 'page.jpg');
    writeFileSync(path, Buffer.from('fake image bytes'));
    const results = [];
    const db = {
      updateMediaIndexResult: (id, r) => results.push({ id, ...r }),
      getCachedMediaContent: () => null,
      saveCachedMediaContent: () => {},
    };
    const provider = {
      name: 'ollama',
      supportsVision: jest.fn(async () => false),
      caption: jest.fn(async () => STORED_JUNK[1]),
    };
    const ocr = jest.spyOn(defaultPaddleOcr, 'extractText').mockResolvedValue('How To Outwit The Six Ghosts Of Fear');
    try {
      const svc = new MediaIndexService({ db, getProvider: () => provider });
      await svc._indexOne({ messageId: 'M1', mediaType: 'image', mediaPath: path, text: '[image]' });
    } finally {
      ocr.mockRestore();
    }
    expect(provider.caption).not.toHaveBeenCalled();
    const final = results.at(-1);
    expect(final.status).toBe('indexed');
    expect(final.text).toContain('Six Ghosts Of Fear');
    expect(final.text).not.toMatch(/happy to help/i);
  });
});
