import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WaClient from '../src/whatsapp/wa-client.js';
import { MEDIA_TOO_LARGE_PATH } from '../src/whatsapp/media-constants.js';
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
  test('continues draining remaining history chunks when one chunk throws', async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(received).toEqual(['m3', 'm4', 'm5']);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(client._pendingHistoryRows).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('History chunk insert failed'), 'SQLITE_BUSY');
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

  test('post-sync media requeue covers the 30-day CDN window instead of only 5 days', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const tenDaysAgo = nowSec - 10 * 24 * 60 * 60;
    const fortyDaysAgo = nowSec - 40 * 24 * 60 * 60;
    const client = makeClient({
      onLoadPendingMediaStubs: () => [
        { msg: { key: { id: 'recent10d', remoteJid: 'a@g.us' }, message: {} }, row: { messageId: 'recent10d', chatJid: 'a@g.us', mediaType: 'image', timestamp: tenDaysAgo } },
        { msg: { key: { id: 'old40d', remoteJid: 'a@g.us' }, message: {} }, row: { messageId: 'old40d', chatJid: 'a@g.us', mediaType: 'image', timestamp: fortyDaysAgo } },
      ],
    });
    client._sock = {};
    client._historyEventsSeen = 1;
    client._totalMsgs = 10;
    client._historyProgress = 100;
    jest.spyOn(client, '_drainMediaQueue').mockResolvedValue();
    try {
      client._finishSync();
      expect(client._queuedMediaIds.has('recent10d')).toBe(true);
      expect(client._queuedMediaIds.has('old40d')).toBe(false);
    } finally {
      await client.destroy();
    }
  });

  test('close handler clears _syncDoneTimer in source', () => {
    const src = readFileSync(new URL('../src/whatsapp/wa-client.js', import.meta.url), 'utf8');
    const closeIdx = src.indexOf("if (connection === 'close')");
    const openIdx = src.indexOf("if (connection === 'open')", closeIdx);
    const closeBlock = src.slice(closeIdx, openIdx);
    expect(closeBlock).toContain('clearTimeout(this._syncDoneTimer)');
  });
});

describe('WaClient media download queue resilience', () => {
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
