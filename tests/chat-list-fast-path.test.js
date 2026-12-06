import { describe, expect, it } from '@jest/globals';
import {
  buildChatTouchesFromMessageRows,
  invalidateChatListCache,
  patchChatListCache,
  readChatListCache,
  writeChatListCache,
} from '../src/web/chat-list-cache.js';

describe('chat list cache + touches', () => {
  it('buildChatTouchesFromMessageRows includes preview fields', () => {
    const touches = buildChatTouchesFromMessageRows([
      {
        chatJid: '120@g.us',
        chatName: 'Site 2',
        sender: 'You',
        text: 'Cement delivered',
        messageId: 'm1',
        timestamp: 1700000100,
        receiptStatus: 'READ',
      },
      {
        chatJid: '120@g.us',
        sender: 'Boss',
        text: 'ok',
        messageId: 'm2',
        timestamp: 1700000200,
      },
    ]);
    expect(touches).toHaveLength(1);
    expect(touches[0].chatJid).toBe('120@g.us');
    expect(touches[0].count).toBe(2);
    expect(touches[0].lastMessageTs).toBe(1700000200);
    expect(touches[0].lastMessagePreview).toMatch(/ok|Boss/i);
    expect(touches[0].lastMessageFromMe).toBe(false);
  });

  it('read/write/patch chat list cache without full recompute', () => {
    const st = {};
    writeChatListCache(st, [
      {
        chatJid: 'a@g.us',
        chatName: 'A',
        lastMessageTs: 100,
        messageCount: 5,
        lastMessagePreview: 'old',
      },
      {
        chatJid: 'b@g.us',
        chatName: 'B',
        lastMessageTs: 50,
        messageCount: 2,
        lastMessagePreview: 'x',
      },
    ]);
    expect(readChatListCache(st, { busy: false, ttlIdleMs: 60_000 })).toHaveLength(2);

    const ok = patchChatListCache(st, [{
      chatJid: 'a@g.us',
      lastMessageTs: 200,
      count: 1,
      lastMessagePreview: 'Cement delivered',
      lastMessageFromMe: true,
    }]);
    expect(ok).toBe(true);
    const rows = readChatListCache(st, { busy: false, ttlIdleMs: 60_000 });
    expect(rows[0].chatJid).toBe('a@g.us');
    expect(rows[0].lastMessageTs).toBe(200);
    expect(rows[0].messageCount).toBe(6);
    expect(rows[0].lastMessagePreview).toBe('Cement delivered');

    // Out-of-order older touch must not overwrite newer preview.
    patchChatListCache(st, [{
      chatJid: 'a@g.us',
      lastMessageTs: 150,
      count: 1,
      lastMessagePreview: 'Stale history msg',
      lastMessageFromMe: false,
    }]);
    expect(readChatListCache(st, { busy: false, ttlIdleMs: 60_000 })[0].lastMessagePreview).toBe('Cement delivered');
    expect(readChatListCache(st, { busy: false, ttlIdleMs: 60_000 })[0].lastMessageTs).toBe(200);

    const unknown = patchChatListCache(st, [{ chatJid: 'new@g.us', lastMessageTs: 300, count: 1 }]);
    expect(unknown).toBe(false);

    invalidateChatListCache(st);
    expect(readChatListCache(st)).toBeNull();
  });

  it('mergeLinkedPersonalChatStats keeps newest preview and sorts by lastMessageTs', async () => {
    const { default: WaClient } = await import('../src/whatsapp/wa-client.js');
    const fakeWa = {
      _sock: {
        signalRepository: {
          lidMapping: {
            getPNForLID: async (jid) => (jid === '123@lid' ? '919876543210@s.whatsapp.net' : null),
          },
        },
      },
    };
    const merged = await WaClient.prototype.mergeLinkedPersonalChatStats.call(fakeWa, [
      {
        chatJid: '919876543210@s.whatsapp.net',
        chatName: 'Alice',
        lastMessageTs: 100,
        messageCount: 500,
        lastMessagePreview: 'Old PN msg',
        lastMessageId: 'old1',
        lastMessageFromMe: false,
        unreadCount: 0,
      },
      {
        chatJid: '123@lid',
        chatName: 'Alice',
        lastMessageTs: 300,
        messageCount: 2,
        lastMessagePreview: 'Newest LID msg',
        lastMessageId: 'new1',
        lastMessageFromMe: true,
        lastMessageReceipt: 'read',
        unreadCount: 2,
      },
      {
        chatJid: 'heavy@g.us',
        chatName: 'Heavy Group',
        lastMessageTs: 200,
        messageCount: 10000,
        lastMessagePreview: 'Older group msg',
      },
    ]);
    expect(merged[0].chatJid).toBe('919876543210@s.whatsapp.net');
    expect(merged[0].lastMessageTs).toBe(300);
    expect(merged[0].lastMessagePreview).toBe('Newest LID msg');
    expect(merged[0].lastMessageId).toBe('new1');
    expect(merged[0].lastMessageFromMe).toBe(true);
    expect(merged[0].lastMessageReceipt).toBe('read');
    expect(merged[0].unreadCount).toBe(2);
    expect(merged[1].chatJid).toBe('heavy@g.us');
  });
});

describe('slim message sanitizer contract', () => {
  it('desktop-chat-cache isDesktopApp is false outside Electron', async () => {
    const mod = await import('../public/gpt-app/desktop-chat-cache.js');
    expect(mod.isDesktopApp()).toBe(false);
    expect(await mod.loadCachedRoster()).toBeNull();
  });
});
