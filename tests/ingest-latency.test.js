import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import Database from '../src/storage/database.js';
import { startEventBufferPump } from '../src/whatsapp/event-buffer-pump.js';
import {
  historyMessageTimestampSec,
  shouldHealPopulatedArchive,
  sortHistoryMessagesNewestFirst,
} from '../src/whatsapp/history-sync-policy.js';
import {
  BUSY_DIRTY_REBUILD_MS,
  markChatListCacheDirty,
  readChatListCache,
  writeChatListCache,
} from '../src/web/chat-list-cache.js';

describe('startEventBufferPump', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('releases Baileys buffer while it is buffering, and stops cleanly', () => {
    let buffering = true;
    const ev = {
      isBuffering: () => buffering,
      flush: jest.fn(() => { buffering = false; return true; }),
    };
    const onFlush = jest.fn();
    const stop = startEventBufferPump(ev, { intervalMs: 1000, onFlush });
    jest.advanceTimersByTime(1000);
    expect(ev.flush).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(3000);
    expect(ev.flush).toHaveBeenCalledTimes(1);
    buffering = true;
    stop();
    jest.advanceTimersByTime(5000);
    expect(ev.flush).toHaveBeenCalledTimes(1);
  });

  test('is a no-op for emitters without buffer controls', () => {
    expect(() => startEventBufferPump({})()).not.toThrow();
  });
});

describe('sortHistoryMessagesNewestFirst', () => {
  test('orders by messageTimestamp desc, accepting numbers, strings and Long-like values', () => {
    const msgs = [
      { key: { id: 'a' }, messageTimestamp: 100 },
      { key: { id: 'b' }, messageTimestamp: { toNumber: () => 300 } },
      { key: { id: 'c' }, messageTimestamp: '200' },
      { key: { id: 'd' } },
    ];
    expect(sortHistoryMessagesNewestFirst(msgs).map((m) => m.key.id)).toEqual(['b', 'c', 'a', 'd']);
    expect(msgs.map((m) => m.key.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  test('keeps arrival order for equal timestamps', () => {
    const msgs = [1, 2, 3].map((i) => ({ key: { id: String(i) }, messageTimestamp: 50 }));
    expect(sortHistoryMessagesNewestFirst(msgs).map((m) => m.key.id)).toEqual(['1', '2', '3']);
  });

  test('normalizes millisecond timestamps to seconds', () => {
    expect(historyMessageTimestampSec({ messageTimestamp: 1_700_000_000_000 })).toBe(1_700_000_000);
  });
});

describe('shouldHealPopulatedArchive', () => {
  const linked = { hasSavedCreds: true, totalMessages: 500 };

  test('heals a linked device with a populated archive and no flags', () => {
    expect(shouldHealPopulatedArchive(linked)).toBe(true);
  });

  test('never heals a fresh pairing, even if imports populated the DB', () => {
    expect(shouldHealPopulatedArchive({ ...linked, hasSavedCreds: false })).toBe(false);
  });

  test('never heals while the first sync is still in flight (restart mid-dump)', () => {
    expect(shouldHealPopulatedArchive({ ...linked, initialHistorySyncInProgress: true })).toBe(false);
  });

  test('respects explicit resync and small archives', () => {
    expect(shouldHealPopulatedArchive({ ...linked, acceptHistoryOnce: true })).toBe(false);
    expect(shouldHealPopulatedArchive({ ...linked, forceFullHistoryOnce: true })).toBe(false);
    expect(shouldHealPopulatedArchive({ ...linked, totalMessages: 10 })).toBe(false);
  });
});

describe('chat list cache dirty marking', () => {
  test('idle: a dirty cache rebuilds on next read', () => {
    const st = {};
    writeChatListCache(st, [{ chatJid: 'a' }]);
    markChatListCacheDirty(st);
    expect(readChatListCache(st, { busy: false })).toBeNull();
  });

  test('busy: a dirty cache is served until the rebuild interval passes', () => {
    const st = {};
    writeChatListCache(st, [{ chatJid: 'a' }]);
    markChatListCacheDirty(st);
    expect(readChatListCache(st, { busy: true })).toEqual([{ chatJid: 'a' }]);
    st._chatListCache.builtAt = Date.now() - BUSY_DIRTY_REBUILD_MS - 1;
    expect(readChatListCache(st, { busy: true })).toBeNull();
  });

  test('a rebuild clears the dirty flag', () => {
    const st = {};
    writeChatListCache(st, [{ chatJid: 'a' }]);
    markChatListCacheDirty(st);
    writeChatListCache(st, [{ chatJid: 'b' }]);
    expect(readChatListCache(st, { busy: false })).toEqual([{ chatJid: 'b' }]);
  });
});

describe('saveLidPnMappings', () => {
  test('writes many pairs in one call and skips invalid ones', () => {
    const db = new Database({ inMemory: true });
    const n = db.saveLidPnMappings([
      ['1@lid', '91@s.whatsapp.net'],
      ['2@lid', '92@s.whatsapp.net'],
      ['3@lid', '3@lid'],
      [null, '94@s.whatsapp.net'],
    ]);
    expect(n).toBe(2);
    expect(db.saveLidPnMapping('1@lid', '95@s.whatsapp.net')).toBe(true);
    const rows = db._db.prepare('SELECT lid, pn_jid FROM lid_pn_mappings ORDER BY lid').all();
    expect(rows).toEqual([
      { lid: '1@lid', pn_jid: '95@s.whatsapp.net' },
      { lid: '2@lid', pn_jid: '92@s.whatsapp.net' },
    ]);
  });
});
