import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from '../src/storage/database.js';
import { runWithTenant } from '../src/storage/tenant-context.js';
import { ContextEngine } from '../src/gpt/context.js';
import { hybridSearch } from '../src/gpt/retrieval.js';
import EmbeddingIndexService from '../src/search/embedding-index-service.js';
import MediaIndexService from '../src/search/media-index-service.js';
import { defaultPaddleOcr } from '../src/ocr/paddle-ocr.js';
import config from '../src/config.js';

let db;
let dir;
const chatJid = 'team@g.us';
const row = (messageId, text, extra = {}) => ({ messageId, chatJid, text, timestamp: 1700000000, ...extra });
const encode = texts => texts.map(t => new Float32Array(t.includes('blue') ? [1, 0] : [0, 1]));
const ids = rows => rows.map(r => r.messageId);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ask-index-test-'));
  db = new Database(join(dir, 'index.db'));
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('exact code hits and misses exclude longer codes and unrelated semantic matches', async () => {
  db.insertMessageBatch([
    row('near', 'Reference AX57890'), row('exact', 'Reference AX5789'),
    row('ocr', '[image]', { mediaType: 'image', mediaAiIndex: 'UTR 456789123456' }),
    row('nearOCR', '[image]', { mediaType: 'image', mediaAiIndex: 'UTR 4567891234567' }),
    row('other', 'AX5789', { chatJid: 'other@g.us' }),
  ]);
  const embeddings = { searchSimilar: jest.fn(async () => [{ id: 1, score: 1 }]) };
  for (const [query, expected] of [['ax5789', ['exact']], ['456789123456', ['ocr']], ['AX578', []]]) {
    const result = await hybridSearch({ db, query, chatJid, embeddings });
    expect(ids(result.hits)).toEqual(expected);
  }
  expect(embeddings.searchSimilar).not.toHaveBeenCalled();
  await hybridSearch({ db, query: 'Which reference did we discuss?', chatJid, embeddings });
  expect(embeddings.searchSimilar).toHaveBeenCalledTimes(1);
});

test('FTS preserves non-Latin terms in text and OCR, and same-time neighbors are stable', () => {
  db.insertMessageBatch([
    row('a', 'कल भुगतान होगा'), row('b', 'Central station', { contactPayload: '{"name":"Sam"}' }),
    row('c', '[image]', { mediaType: 'image', mediaAiIndex: '发票号码' }),
  ]);
  expect(ids(db.searchMessages('भुगतान'))).toEqual(['a']);
  expect(ids(db.searchMessages('发票号码'))).toEqual(['c']);
  const [hit] = db.searchMessages('station');
  expect(db.searchMessages('station')).toEqual([hit]);
  expect(ids(db.getChatNeighbors(chatJid, hit.timestamp, hit.id, 1))).toEqual(['a', 'c']);
});

test('cached hits respect tenant, linked chat, edits, deletes, rollback and other connections', () => {
  const item = row('a', 'blue ticket');
  db.insertMessage(item);
  expect(ids(db.searchMessages('blue'))).toEqual(['a']);
  runWithTenant('another', () => expect(db.searchMessages('blue')).toEqual([]));
  expect(db.searchMessages('blue', 'other@g.us')).toEqual([]);
  expect(() => db._db.transaction(() => {
    db.updateMessageBody(chatJid, 'a', 'yellow ticket');
    expect(db.searchMessages('blue')).toEqual([]);
    throw new Error('rollback');
  })()).toThrow('rollback');
  expect(ids(db.searchMessages('blue'))).toEqual(['a']);
  const writer = new Database(join(dir, 'index.db'));
  try {
    writer.updateMessageBody(chatJid, 'a', 'green ticket');
    expect(db.searchMessages('blue')).toEqual([]);
    expect(ids(db.searchMessages('green'))).toEqual(['a']);
    db.deleteMessage(chatJid, 'a');
    expect(db.searchMessages('green')).toEqual([]);
  } finally { writer.close(); }
});

test('date range and chat scope hold for hydrated vector hits and surrounding messages', async () => {
  db.insertMessageBatch([
    row('before', 'ticket', { timestamp: 1699999999 }), row('right', 'ticket'),
    row('after', 'ticket', { timestamp: 1700000001 }), row('outside', 'ticket', { chatJid: 'other@g.us' }),
  ]);
  const embeddings = { searchSimilar: async () => [{ id: 4, score: 1 }] };
  const result = await hybridSearch({ db, query: 'ticket', chatJid, startTs: 1700000000, endTs: 1700000000, embeddings });
  expect(ids(result.hits)).toEqual(['right']);
  expect(ids(result.messages)).toEqual(['right']);
});

test('deduplicates inference, invalidates rankings and drops a stale OCR write during encoding', async () => {
  db.setChatIndexEnabled(chatJid, true);
  db.insertMessageBatch([row('a', 'blue'), row('b', 'blue'), row('c', '[image]')]);
  const encoder = jest.fn(async texts => encode(texts));
  const svc = new EmbeddingIndexService({ db, encode: encoder });
  expect(await svc.searchSimilar('blue')).toEqual([]);
  expect(encoder).not.toHaveBeenCalled();
  expect(await svc.processPending()).toBe(2);
  expect(encoder).toHaveBeenCalledWith(['blue']);
  const [a, b] = await Promise.all([svc.searchSimilar('blue sky'), svc.searchSimilar('blue sky')]);
  expect(a).toEqual(b);
  expect(a).toHaveLength(2);
  expect(encoder).toHaveBeenCalledTimes(2);
  db.updateMessageBody(chatJid, 'a', 'red');
  db.deleteMessage(chatJid, 'b');
  db.updateMediaIndexResult('c', { text: 'old OCR' });
  expect(await svc.searchSimilar('blue sky')).toEqual([]);
  encoder.mockImplementationOnce(async texts => {
    db.updateMediaIndexResult('c', { text: 'blue receipt' });
    return encode(texts);
  });
  expect(await svc.processPending()).toBe(1);
  expect(ids(db.getPendingEmbeddingJobs(12, null, svc._modelId))).toEqual(['c']);
  expect(await svc.processPending()).toBe(1);
  expect((await svc.searchSimilar('blue sky'))[0].id).toBe(3);
  expect(await runWithTenant('another', () => svc.searchSimilar('blue sky'))).toEqual([]);
});

test('scheduled batches drain placeholders, then live and imported jobs without polling', async () => {
  jest.useFakeTimers();
  db.setChatIndexEnabled(chatJid, true);
  db.setChatIndexEnabled('backup@imported', true);
  db.insertMessageBatch([
    row('live', 'blue'), row('import', 'archive', { chatJid: 'backup@imported' }),
    ...Array.from({ length: 12 }, (_, i) => row(String(i), '[image]', { timestamp: 1700000001 })),
  ]);
  const encoder = jest.fn(async texts => encode(texts));
  const svc = new EmbeddingIndexService({ db, encode: encoder });
  svc.scheduleProcess();
  await jest.advanceTimersByTimeAsync(500);
  expect(encoder.mock.calls).toEqual([[['blue']], [['archive']]]);
  expect(db.getPendingEmbeddingJobs(12, null, svc._modelId)).toEqual([]);
  expect(jest.getTimerCount()).toBe(0);
});

test('auto-index eligibility applies to embeddings and media and respects explicit priority', () => {
  const original = config.indexAutoEnabled;
  config.indexAutoEnabled = true;
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    db.insertMessageBatch(Array.from({ length: 52 }, (_, i) => row(String(i), 'hello', { timestamp, mediaPath: '/x', mediaType: 'image' })));
    db.insertMessage(row('hidden', 'hidden', { chatJid: 'small@g.us', timestamp }));
    db.insertMessage(row('priority', 'visible', { chatJid: 'old@g.us', mediaType: 'image', mediaPath: '/y' }));
    db.setChatIndexEnabled('old@g.us', true);
    for (const jobs of [db.getPendingEmbeddingJobs(12, 'old@g.us', 'model'), db.getPendingMediaIndexJobs(12, 'old@g.us')]) {
      expect(jobs).toHaveLength(12);
      expect(jobs[0].messageId).toBe('priority');
      expect(ids(jobs)).not.toContain('hidden');
    }
  } finally { config.indexAutoEnabled = original; }
});

test('on-demand media coalesces concurrent OCR and publishes only the final searchable text', async () => {
  const mediaPath = join(dir, 'ticket.jpg');
  writeFileSync(mediaPath, 'synthetic image');
  const job = row('pic', '[image]', { mediaPath, mediaType: 'image' });
  db.insertMessage(job);
  const ocr = jest.spyOn(defaultPaddleOcr, 'extractText').mockResolvedValue('Booking AB12345');
  const media = new MediaIndexService({ db });
  const writes = jest.spyOn(db, 'updateMediaIndexResult');
  await Promise.all([media.indexMessageNow(job), media.indexMessageNow(job)]);
  expect(ocr).toHaveBeenCalledTimes(1);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(ids(db.searchMessages('AB12345'))).toEqual(['pic']);
  expect(db.getUnindexedMediaGlobal()).toEqual([]);
});

test('failed and terminal media cannot block fresh items in a drain loop', async () => {
  jest.useFakeTimers();
  db.setChatIndexEnabled(chatJid, true);
  db.insertMessageBatch(['__too_large__', '__unavailable__', '/missing', '/ready'].map((mediaPath, i) =>
    row(String(i), '[image]', { mediaType: 'image', mediaPath })));
  const svc = new MediaIndexService({ db });
  svc._indexOne = jest.fn(async job => {
    db.updateMediaIndexResult(job.messageId, job.mediaPath === '/ready' ? { text: 'ready' } : { status: 'failed' });
    return true;
  });
  svc.scheduleProcess();
  await jest.advanceTimersByTimeAsync(500);
  expect(svc._indexOne).toHaveBeenCalledTimes(2);
  expect(ids(db.getPendingMediaIndexJobs())).toEqual(['2']);
  expect(jest.getTimerCount()).toBe(0);
});

test('an OCR result arriving after a revoke cannot restore the deleted content', async () => {
  const mediaPath = join(dir, 'statement.jpg');
  writeFileSync(mediaPath, 'synthetic receipt');
  const job = row('revoked', '[image]', { mediaPath, mediaType: 'image' });
  db.insertMessage(job);
  jest.spyOn(defaultPaddleOcr, 'extractText').mockImplementationOnce(async () => {
    db.markMessageRevoked(chatJid, 'revoked');
    return 'private AX123456';
  });
  const media = new MediaIndexService({ db });
  expect(await media.indexMessageNow(job)).toBe(false);
  expect(db.searchMessages('AX123456')).toEqual([]);
});

test('scoped exact lookups pack the matching OCR excerpt without recent unrelated evidence', async () => {
  db.insertMessageBatch([
    row('receipt', '[image]', { mediaType: 'image', mediaAiIndex: 'line item '.repeat(500) + 'AB654321' }),
    row('other', 'competing order AB654322'),
  ]);
  const provider = { name: 'groq', chat: jest.fn() };
  const context = new ContextEngine({ db, directory: { name: () => 'Team', resolve: () => null } });
  const found = await context.prefetch({ query: 'AB654321', scopeJids: [chatJid], provider });
  expect(ids(found.messages)).toEqual(['receipt']);
  expect(found.text).toContain('AB654321');
  expect(found.text).not.toContain('AB654322');
  const miss = await context.prefetch({ query: 'AB654323', scopeJids: [chatJid], provider });
  expect(miss.messages).toEqual([]);
  expect(provider.chat).not.toHaveBeenCalled();
});
