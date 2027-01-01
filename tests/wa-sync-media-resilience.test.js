import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WaClient from '../src/whatsapp/wa-client.js';
import { MEDIA_TOO_LARGE_PATH } from '../src/whatsapp/media-constants.js';
import Database from '../src/storage/database.js';
import { buildMediaDownloadStub } from '../src/whatsapp/media-download-stub.js';
import config from '../src/config.js';

let scratchDir;

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'wa-sync-resilience-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  rmSync(scratchDir, { recursive: true, force: true });
});

function makeClient(extra = {}) {
  return new WaClient({
    configFile: join(scratchDir, 'wa-config.json'),
    authDir: join(scratchDir, '.baileys_auth'),
    ...extra,
  });
}

describe('WaClient history sync resilience', () => {
  test('retries locked chunks before completing history, without losing or duplicating rows', async () => {
    jest.useFakeTimers();
    const originalChunkSize = config.waHistoryChunkSize;
    config.waHistoryChunkSize = 2;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const received = [];
    let call = 0;
    const client = makeClient({
      onMessages: (chunk) => {
        call += 1;
        if (call === 1) throw new Error('SQLITE_BUSY');
        received.push(...chunk.map((r) => r.messageId));
      },
    });
    const onComplete = jest.fn();
    try {
      const rows = [1, 2, 3, 4, 5].map((n) => ({ messageId: `m${n}`, chatJid: 'a@s.whatsapp.net', timestamp: 1700000000 + n }));
      client._ingestHistoryRowsChunked(rows, { onComplete });
      client._finishSync();
      expect(client._historyDone).toBe(false);
      expect(client._pendingHistoryRows).toBe(5);
      await jest.advanceTimersByTimeAsync(100);
      expect(received).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
      expect(client._historyDone).toBe(true);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(client._pendingHistoryRows).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Message batch insert failed'), 'SQLITE_BUSY');
    } finally {
      config.waHistoryChunkSize = originalChunkSize;
      await client.destroy();
    }
  });

  test('extends idle wait while WhatsApp reports progress < 100 and leaves initialHistorySyncDone clear on stall', async () => {
    jest.useFakeTimers();
    const cfgFile = join(scratchDir, 'wa-config.json');
    const client = new WaClient({ configFile: cfgFile, authDir: join(scratchDir, '.baileys_auth') });
    client._acceptPhoneHistorySync = true;
    client._historyEventsSeen = 1;
    client._totalMsgs = 120;
    client._historyProgress = 45;
    client._onProgress = jest.fn();
    client._onStatus = jest.fn();
    client._onHistorySyncComplete = jest.fn();

    try {
      // First 3 invocations grant grace extensions instead of ending sync.
      for (let i = 1; i <= 3; i += 1) {
        client._finishSync();
        expect(client._historyDone).toBe(false);
        expect(client._incompleteProgressExtensions).toBe(i);
      }

      // After 3 grace windows, finish the current pass so UI unlocks,
      // but leave initialHistorySyncDone unset so the next sync can finish.
      client._finishSync();
      expect(client._historyDone).toBe(true);
      expect(client._incompleteProgressExtensions).toBe(0);
      const saved = (() => {
        try {
          return JSON.parse(readFileSync(cfgFile, 'utf8'));
        } catch {
          return {};
        }
      })();
      expect(saved.initialHistorySyncDone).toBeUndefined();
    } finally {
      await client.destroy();
    }
  });

  test('records initialHistorySyncDone when progress reaches 100', async () => {
    const cfgFile = join(scratchDir, 'wa-config.json');
    const client = new WaClient({ configFile: cfgFile, authDir: join(scratchDir, '.baileys_auth') });
    client._acceptPhoneHistorySync = true;
    client._historyEventsSeen = 2;
    client._totalMsgs = 250;
    client._historyProgress = 100;
    try {
      client._finishSync();
      expect(client._historyDone).toBe(true);
      const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
      expect(saved.initialHistorySyncDone).toBe(true);
    } finally {
      await client.destroy();
    }
  });

  test('stalled initial sync retries after the grace period and respects the sleep pause', async () => {
    jest.useFakeTimers();
    const client = makeClient();
    client._sock = {};
    client._acceptPhoneHistorySync = true;
    client._historyProgress = 45;
    client._historyEventsSeen = 1;
    client._incompleteProgressExtensions = 3;
    const retry = jest.spyOn(client, 'requestHistoryResync').mockResolvedValue();
    try {
      client.setPhoneHistoryPaused(true);
      client._finishSync();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(retry).not.toHaveBeenCalled();
      client.setPhoneHistoryPaused(false);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(retry).toHaveBeenCalledWith({ auto: true });
    } finally {
      await client.destroy();
    }
  });

  test('a locked live append delays completion and retries asynchronously', async () => {
    jest.useFakeTimers();
    const store = jest.fn().mockImplementationOnce(() => { throw new Error('SQLITE_LOCKED'); });
    const client = makeClient({ onMessages: store });
    try {
      client._enqueueBatch([{ messageId: 'live' }]);
      client._finishSync();
      expect(client._historyDone).toBe(false);
      await jest.advanceTimersByTimeAsync(100);
      expect(store).toHaveBeenCalledTimes(2);
      expect(store.mock.calls[1]).toEqual(store.mock.calls[0]);
      expect(client._historyDone).toBe(true);
    } finally {
      await client.destroy();
    }
  });

  test('post-sync backfill drains old and new SQLite pages, skipping failures until retry is due', async () => {
    const db = new Database(join(scratchDir, 'queue.db'));
    const chatJid = 'a@g.us';
    const now = Math.floor(Date.now() / 1000);
    const rows = Array.from({ length: 260 }, (_, n) => {
      const messageId = 'item' + n;
      return {
        chatJid, messageId, mediaType: 'image', text: '[image]',
        timestamp: n === 259 ? now : now - 40 * 86400,
        mediaDownloadJson: buildMediaDownloadStub({
          key: { id: messageId, remoteJid: chatJid }, message: { imageMessage: {} },
        }),
      };
    });
    db.insertMessageBatch(rows);
    const pages = [];
    const attempts = [];
    const client = makeClient({
      onLoadMediaPage: (before) => {
        const page = db.pendingMediaPage(before);
        pages.push(page.rows.length);
        return page;
      },
      onMediaPath: (id, path) => db.updateMessageMediaPath(id, path),
      onMediaSettled: (id, expired) => db.deferMediaDownload(id, expired),
      onClaimMediaDownload: (id) => db.claimMediaDownload(id),
      onReleaseMediaDownloadClaim: (id) => db.releaseMediaDownloadClaim(id),
    });
    client._sock = {};
    client._historyProgress = 100;
    client._historyEventsSeen = 1;
    client._phoneReuploadChatJids.add(chatJid);
    const drain = jest.spyOn(client, '_drainMediaQueue');
    jest.spyOn(client, '_enrichRowWithMedia').mockImplementation(async (_, row, opts) => {
      attempts.push([row.messageId, opts.allowPhoneReupload]);
      if (row.messageId === 'item250') return row;
      return { ...row, mediaPath: '/fixture/photo.jpg' };
    });
    try {
      client._finishSync();
      await drain.mock.results[0].value;
      expect(pages).toEqual([128, 128, 4]);
      expect(attempts[0][0]).toBe('item259');
      expect(new Set(attempts.map(([id]) => id)).size).toBe(260);
      expect(attempts).toHaveLength(260);
      expect(attempts.every(([, phone]) => !phone)).toBe(true);
      expect(db.pendingMediaPage().rows).toHaveLength(0);
      expect(db.getSyncCompletenessStats().pendingMediaDeferred).toBe(1);
      expect(db.listPendingMediaWithDownloadStub(chatJid).map(r => r.messageId)).toEqual(['item250']);
      expect(db.hasMediaDownloadClaim('item250')).toBe(false);
      db._db.prepare('UPDATE messages SET media_retry_at = unixepoch() - 1 WHERE message_id = ?').run('item250');
      expect(db.pendingMediaPage().rows.map(r => r.messageId)).toEqual(['item250']);
    } finally {
      await client.destroy();
      db.close();
    }
  }, 15000);

  test('close handler clears _syncDoneTimer in source', () => {
    const src = readFileSync(new URL('../src/whatsapp/wa-client.js', import.meta.url), 'utf8');
    const closeIdx = src.indexOf("if (connection === 'close')");
    const openIdx = src.indexOf("if (connection === 'open')", closeIdx);
    const closeBlock = src.slice(closeIdx, openIdx);
    expect(closeBlock).toContain('clearTimeout(this._syncDoneTimer)');
  });
});

describe('WaClient media download queue resilience', () => {
  test('an aborted CDN request releases its claim and the same worker continues', async () => {
    const controller = new AbortController();
    const originalDir = config.mediaDir;
    config.mediaDir = scratchDir;
    const released = [];
    const settled = [];
    const client = makeClient({
      onReleaseMediaDownloadClaim: id => released.push(id),
      onMediaSettled: (id, expired) => settled.push([id, expired]),
    });
    client._sock = {};
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const fetch = jest.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async (_, { signal }) => {
        controller.abort();
        signal.throwIfAborted();
      })
      .mockResolvedValueOnce({ ok: false, status: 410 });
    try {
      for (const id of ['stalled', 'expired']) {
        client._queueMediaDownload({
          key: { id, remoteJid: 'test@g.us' },
          message: { imageMessage: { url: 'https://example.invalid/test', mediaKey: Buffer.alloc(32) } },
        }, { chatJid: 'test@g.us', mediaType: 'image', messageId: id });
      }
      client._historyDone = true;
      await client._mediaDrainWorker();
      expect(timeout).toHaveBeenCalledWith(120000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(released).toEqual(['stalled', 'expired']);
      expect(settled).toEqual([['stalled', false], ['expired', true]]);
    } finally {
      config.mediaDir = originalDir;
      await client.destroy();
    }
  });

  test('low disk space pauses downloads without losing the queue and recovers on next sweep', async () => {
    const client = makeClient({ onLoadMediaPage: () => ({ rows: [], next: null }) });
    client._sock = {};
    client._queueMediaDownload({ key: { id: 'disk' }, message: {} },
      { messageId: 'disk', chatJid: 'a@g.us', mediaType: 'image' });
    client._historyDone = true;
    const space = jest.spyOn(client, '_hasMediaSpace').mockReturnValue(false);
    const download = jest.spyOn(client, '_enrichRowWithMedia').mockResolvedValue({ mediaPath: 'ok' });
    try {
      await client._drainMediaQueue();
      expect(client.isMediaStorageLow()).toBe(true);
      expect(client.isMediaDraining()).toBe(false);
      expect(client._mediaQueueLength()).toBe(1);
      expect(download).not.toHaveBeenCalled();
      space.mockReturnValue(true);
      const drain = jest.spyOn(client, '_drainMediaQueue');
      client._resumeMediaBackfill();
      await drain.mock.results[0].value;
      expect(client.isMediaStorageLow()).toBe(false);
      expect(download).toHaveBeenCalledTimes(1);
      expect(client._mediaQueueLength()).toBe(0);
    } finally {
      await client.destroy();
    }
  });

  test('stops draining without discarding queued items or spinning when disconnected', async () => {
    const settled = jest.fn();
    const client = makeClient({ onMediaSettled: settled });
    client._historyDone = false;
    client._sock = {};
    client._queueMediaDownload(
      { key: { id: 'm1', remoteJid: 'a@g.us' }, message: {} },
      { messageId: 'm1', chatJid: 'a@g.us', mediaType: 'image', timestamp: 1000 },
    );
    // Simulate socket disconnect before post-sync drain executes.
    client._historyDone = true;
    client._sock = null;
    try {
      await client._drainMediaQueue();
      expect(client._mediaQueueLength()).toBe(1);
      expect(client._queuedMediaIds.has('m1')).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      expect(client._mediaDraining).toBe(false);
    } finally {
      await client.destroy();
    }
  });

  test('requeues claimed item back to front if socket drops before download starts', async () => {
    const settled = jest.fn();
    const release = jest.fn();
    const client = makeClient({
      onClaimMediaDownload: () => true,
      onReleaseMediaDownloadClaim: release,
      onMediaSettled: settled,
      onMediaNeedsDownload: () => {
        client._sock = null;
        return true;
      },
    });
    client._historyDone = true;
    client._sock = {};
    client._queueMediaDownload(
      { key: { id: 'm2', remoteJid: 'a@g.us' }, message: {} },
      { messageId: 'm2', chatJid: 'a@g.us', mediaType: 'image', timestamp: 1000 },
    );
    try {
      await client._mediaDrainWorker();
      expect(client._mediaQueueLength()).toBe(1);
      expect(client._queuedMediaIds.has('m2')).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith('m2');
    } finally {
      await client.destroy();
    }
  });

  test('does not re-loop deferred videos that exceeded even the explicit cap until retried', async () => {
    const clearCalls = [];
    const client = makeClient({
      onLoadDeferredLargeVideos: () => [
        {
          msg: { key: { id: 'big1', remoteJid: 'c@g.us' }, message: {} },
          row: { messageId: 'big1', chatJid: 'c@g.us', mediaType: 'video', mediaPath: MEDIA_TOO_LARGE_PATH, timestamp: 1000 },
        },
      ],
      onClearDeferredVideoPath: (jid, mid) => clearCalls.push(`${jid}:${mid}`),
    });
    client._historyDone = true;
    client._sock = {};
    jest.spyOn(client, '_enrichRowWithMedia').mockResolvedValue({
      messageId: 'big1', chatJid: 'c@g.us', mediaType: 'video', mediaPath: MEDIA_TOO_LARGE_PATH,
    });
    try {
      await client._mediaDrainWorker();
      expect(client._skippedOversizeMediaIds.has('big1')).toBe(true);
      expect(clearCalls).toEqual(['c@g.us:big1']);

      // Subsequent drain must skip big1 instead of clearing and re-downloading forever.
      expect(client._pullNextDeferredLargeVideoItem()).toBeNull();
      expect(clearCalls).toEqual(['c@g.us:big1']);

      // Explicit retry clears the skip entry so user can retry manually.
      jest.spyOn(client, '_drainMediaQueue').mockResolvedValue();
      client.prioritizeChatMedia('c@g.us', { messageId: 'big1', allowPhoneReupload: true });
      expect(client._skippedOversizeMediaIds.has('big1')).toBe(false);
    } finally {
      await client.destroy();
    }
  });
});
