/**
 * Electron-only persistent cache for GPT chat roster + recent messages.
 * Uses IndexedDB in the Electron Chromium renderer (not used in plain browser).
 */

const DB_NAME = 'searchable-desktop-chat-cache';
const DB_VERSION = 1;
const STORE_ROSTER = 'roster';
const STORE_MSGS = 'messages';
const ROSTER_KEY = 'chats';

export function isDesktopApp() {
  return typeof window !== 'undefined' && window.desktopApp?.isDesktop === true;
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (!isDesktopApp() || typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error || new Error('idb open failed'));
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ROSTER)) {
        db.createObjectStore(STORE_ROSTER);
      }
      if (!db.objectStoreNames.contains(STORE_MSGS)) {
        db.createObjectStore(STORE_MSGS, { keyPath: 'chatJid' });
      }
    };
    req.onsuccess = () => resolve(req.result);
  });
}

function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb request failed'));
  });
}

export async function loadCachedRoster() {
  if (!isDesktopApp()) return null;
  let db;
  try {
    db = await openDb();
    if (!db) return null;
    const tx = db.transaction(STORE_ROSTER, 'readonly');
    const row = await idbReq(tx.objectStore(STORE_ROSTER).get(ROSTER_KEY));
    await new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    if (!row || !Array.isArray(row.chats)) return null;
    return { chats: row.chats, savedAt: row.savedAt || 0 };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export async function saveCachedRoster(chats) {
  if (!isDesktopApp() || !Array.isArray(chats)) return;
  let db;
  try {
    db = await openDb();
    if (!db) return;
    const tx = db.transaction(STORE_ROSTER, 'readwrite');
    tx.objectStore(STORE_ROSTER).put({ chats, savedAt: Date.now() }, ROSTER_KEY);
    await new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch { /* non-fatal */ }
  finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export async function loadCachedMessages(chatJid) {
  if (!isDesktopApp() || !chatJid) return null;
  let db;
  try {
    db = await openDb();
    if (!db) return null;
    const tx = db.transaction(STORE_MSGS, 'readonly');
    const row = await idbReq(tx.objectStore(STORE_MSGS).get(chatJid));
    await new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    if (!row || !Array.isArray(row.messages)) return null;
    return row.messages;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export async function saveCachedMessages(chatJid, messages) {
  if (!isDesktopApp() || !chatJid || !Array.isArray(messages)) return;
  let db;
  try {
    db = await openDb();
    if (!db) return;
    const trimmed = messages.length > 120 ? messages.slice(-120) : messages;
    const tx = db.transaction(STORE_MSGS, 'readwrite');
    tx.objectStore(STORE_MSGS).put({ chatJid, messages: trimmed, savedAt: Date.now() });
    await new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  } catch { /* non-fatal */ }
  finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
