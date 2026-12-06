/**
 * Per-tenant in-memory cache for GET /api/chats (getChatStats + overlays).
 * Avoids re-aggregating the messages table on every sidebar refresh / WS tick.
 */
import { chatListPreview } from '../whatsapp/message-receipt.js';

const DEFAULT_TTL_IDLE_MS = 8_000;
const DEFAULT_TTL_BUSY_MS = 2_000;

/**
 * Build sidebar patch rows from raw inserted message rows (for incremental WS).
 * @param {object[]} rows
 * @returns {object[]}
 */
export function buildChatTouchesFromMessageRows(rows) {
  const map = new Map();
  for (const r of rows || []) {
    const chatJid = r?.chatJid;
    if (!chatJid) continue;
    const ts = Number(r.timestamp) || 0;
    let entry = map.get(chatJid);
    if (!entry || ts >= (entry.lastMessageTs || 0)) {
      const isGroup = String(chatJid).endsWith('@g.us');
      const fromMe = r.sender === 'You';
      entry = {
        chatJid,
        lastMessageTs: Math.max(ts, entry?.lastMessageTs || 0),
        count: (entry?.count || 0) + 1,
        chatName: r.chatName || entry?.chatName || null,
        lastMessageId: r.messageId || entry?.lastMessageId || null,
        lastMessagePreview: chatListPreview({
          text: r.text,
          mediaType: r.mediaType,
          sender: r.sender,
          isGroup,
        }),
        lastMessageFromMe: fromMe,
        lastMessageReceipt: fromMe ? (r.receiptStatus || null) : null,
      };
      map.set(chatJid, entry);
    } else {
      entry.count = (entry.count || 0) + 1;
    }
  }
  return [...map.values()];
}

/**
 * @param {Map<string, object>} tenantStateMap — WebServer `_tenants` or per-tenant state bag
 */
export function getChatListCacheBucket(tenantState) {
  if (!tenantState._chatListCache) {
    tenantState._chatListCache = {
      rows: null,
      at: 0,
      rev: 0,
    };
  }
  return tenantState._chatListCache;
}

export function readChatListCache(tenantState, { busy = false, ttlIdleMs = DEFAULT_TTL_IDLE_MS, ttlBusyMs = DEFAULT_TTL_BUSY_MS } = {}) {
  const bucket = getChatListCacheBucket(tenantState);
  if (!bucket.rows) return null;
  const ttl = busy ? ttlBusyMs : ttlIdleMs;
  if (Date.now() - (bucket.at || 0) > ttl) return null;
  return bucket.rows;
}

export function writeChatListCache(tenantState, rows) {
  const bucket = getChatListCacheBucket(tenantState);
  bucket.rows = Array.isArray(rows) ? rows : [];
  bucket.at = Date.now();
  bucket.rev = (bucket.rev || 0) + 1;
  return bucket.rows;
}

export function invalidateChatListCache(tenantState) {
  if (!tenantState) return;
  const bucket = getChatListCacheBucket(tenantState);
  bucket.rows = null;
  bucket.at = 0;
}

/**
 * Patch cached roster rows in place from WS-style touches (keeps cache warm).
 * @returns {boolean} true if every touch matched a known chat
 */
export function patchChatListCache(tenantState, touches) {
  const bucket = getChatListCacheBucket(tenantState);
  if (!bucket.rows?.length || !Array.isArray(touches) || !touches.length) return false;
  const byJid = new Map(bucket.rows.map((r) => [r.chatJid, r]));
  let allKnown = true;
  for (const t of touches) {
    const jid = t?.chatJid;
    if (!jid) continue;
    const row = byJid.get(jid);
    if (!row) {
      allKnown = false;
      continue;
    }
    const ts = Number(t.lastMessageTs) || 0;
    const prevTs = row.lastMessageTs || 0;
    const isNewer = ts >= prevTs || !row.lastMessagePreview;
    const delta = Number(t.count) || 0;
    if (ts > 0) row.lastMessageTs = Math.max(prevTs, ts);
    if (delta > 0) row.messageCount = (row.messageCount || 0) + delta;
    if (isNewer) {
      if (t.lastMessagePreview != null) row.lastMessagePreview = t.lastMessagePreview;
      if (t.lastMessageFromMe != null) row.lastMessageFromMe = !!t.lastMessageFromMe;
      if (t.lastMessageReceipt !== undefined) row.lastMessageReceipt = t.lastMessageReceipt;
      if (t.lastMessageId != null) row.lastMessageId = t.lastMessageId;
    }
    if (t.chatName && !row.chatName) row.chatName = t.chatName;
    if (t.unreadCount != null) row.unreadCount = Math.max(0, Number(t.unreadCount) || 0);
  }
  bucket.rows.sort((a, b) => (b.lastMessageTs || 0) - (a.lastMessageTs || 0));
  bucket.at = Date.now();
  return allKnown;
}
