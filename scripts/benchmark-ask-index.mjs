// node scripts/benchmark-ask-index.mjs [--minilm]
// Uses a disposable database. --minilm requires the local model in DATA_DIR/models.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '../src/storage/database.js';
import { ContextEngine } from '../src/gpt/context.js';
import { hybridSearch } from '../src/gpt/retrieval.js';
import EmbeddingIndexService from '../src/search/embedding-index-service.js';
import { terminateMiniLmEncoder } from '../src/search/minilm-encoder.js';

const dir = mkdtempSync(join(tmpdir(), 'ask-index-'));
const db = new Database(join(dir, 'bench.db'));
const now = Math.floor(Date.now() / 1000);
const jid = i => `team${i % 100}@g.us`;
const row = i => ({
  messageId: `m${i}`, chatJid: jid(i), chatName: `Team ${i % 100}`, sender: 'Neha',
  timestamp: now - 50000 + i,
  ...(i % 5 === 0 ? {
    text: '[image]', mediaType: 'image', mediaPath: `/fixture/${i}.jpg`,
    mediaAiIndex: `Receipt for stationery refcode${i} amount INR 720`,
  } : { text: `Meeting minutes for project milestone taskcode${i} agreed for Friday` }),
});
function report(name, samples) {
  samples.sort((a, b) => a - b);
  const pct = p => samples[Math.ceil(samples.length * p) - 1].toFixed(4);
  console.log(`${name} (n=${samples.length}) p50=${pct(.50)} ms p95=${pct(.95)} ms`);
}
async function bench(name, fn, count = 50) {
  const samples = [];
  for (let i = 0; i < count + 5; i++) {
    const start = performance.now();
    const result = await fn(i);
    if (i >= 5) samples.push(performance.now() - start);
    assert.ok(result?.hits?.length || result?.length || result > 0, name);
  }
  report(name, samples);
}
try {
  const batches = [];
  for (let i = 0; i < 50000; i += 500) {
    const rows = Array.from({ length: 500 }, (_, j) => row(i + j));
    const start = performance.now();
    assert.equal(db.insertMessageBatch(rows).count, rows.length);
    batches.push((performance.now() - start) / rows.length);
  }
  report('Mixed batch insert per row (500/batch)', batches);
  for (let i = 0; i < 10; i++) db.setChatIndexEnabled(jid(i), true);
  await bench('Single message insert', i => db.insertMessage(row(50001 + i * 5)));
  await bench('Single media insert with extracted text', i => db.insertMessage(row(50000 + i * 5)));
  await bench('Publish media OCR', i => db.updateMediaIndexResult('m' + (i * 5), { text: 'Receipt revised' + i }));
  await bench('Message FTS', i => db.searchMessages('taskcode' + (10001 + i * 5)));
  await bench('OCR FTS', i => db.searchMessages('refcode' + (10000 + i * 5)));
  await bench('Common OCR term FTS, uncached (vary limit)', i => db.searchMessages('stationery', null, 25 + i), 15);
  await bench('Common OCR term FTS, repeated', () => db.searchMessages('stationery'), 15);
  await bench('Latest images', () => db.getRecentMediaMessages({ mediaType: 'image' }));
  await bench('Global JIT queue (empty)', () => db.getUnindexedMediaGlobal().length === 0);
  for (let i = 0; i < 20; i++) db.insertMessage({ ...row(51000 + i * 100), mediaAiIndex: null });
  const opts = { sourceScope: 'live', recentCutoffTs: now - 86400 };
  await bench('Media queue (12)', () => db.getPendingMediaIndexJobs(12, null, opts));
  await bench('Embedding queue (12)', () => db.getPendingEmbeddingJobs(12, null, 'model', opts));
  await bench('Hybrid, unique identifier without encoder', i => hybridSearch({ db, query: 'taskcode' + (10001 + i * 5) }));
  let embeddings;
  if (process.argv.includes('--minilm')) {
    // Requires a locally installed checkpoint in DATA_DIR/models.
    embeddings = new EmbeddingIndexService({ db });
    assert.ok(await embeddings.processPending(12));
    await bench('Hybrid, fresh questions (12 MiniLM vectors)', i =>
      hybridSearch({ db, embeddings, query: 'What about taskcode' + (10001 + i * 5) + '?' }), 25);
    await bench('Hybrid, repeated question (12 MiniLM vectors)', () =>
      hybridSearch({ db, embeddings, query: 'What about refcode10000?' }), 25);
  }
  const context = new ContextEngine({ db, embeddings, directory: { name: jid => jid, resolve: () => null } });
  await bench('Scoped evidence packing, fresh references', async i => {
    const id = 20000 + i;
    const query = (i % 5 ? 'taskcode' : 'refcode') + id;
    const pre = await context.prefetch({ query, scopeJids: [jid(id)] });
    return pre.text.includes(query);
  });
  // Seeded ground truth. Measure retrieval and verify the full hit set including
  // negative controls, near-prefix collisions and deliberately wrong chat scopes.
  const samples = [];
  let correct = 0;
  for (let i = 0; i < 100; i++) {
    for (const media of [false, true]) {
      const id = 10000 + i * 5 + (media ? 0 : 1);
      const query = (media ? 'refcode' : 'taskcode') + id;
      const start = performance.now();
      const { hits } = await hybridSearch({ db, embeddings, query });
      samples.push(performance.now() - start);
      if (hits.length === 1 && hits[0].messageId === 'm' + id) correct++;
      const wrong = await hybridSearch({ db, embeddings, query, chatJid: jid(id + 1) });
      if (!wrong.hits.length) correct++;
    }
  }
  const missing = await hybridSearch({ db, embeddings, query: 'refcode999999' });
  if (!missing.hits.length) correct++;
  const near = await hybridSearch({ db, embeddings, query: 'taskcode1001' });
  if (near.hits.length === 1 && near.hits[0].messageId === 'm1001') correct++;
  report('Ask AI exact reference, messages and OCR', samples);
  console.log(`Exact reference checks: ${correct}/402 correct`);
  assert.equal(correct, 402);
} finally {
  await terminateMiniLmEncoder();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
