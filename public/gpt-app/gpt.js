import { initBusiness } from '/js/business.js';
import { chatRowHtml } from '/js/chat-row.js';
import {
    canSendMessageToJid,
    clearEditTarget,
    clearReplyTarget,
    initComposer,
    setEditTarget,
    setReplyTarget,
    updateComposerVisibility,
} from '/js/composer.js';
import { CHAT_PAGE, INITIAL_CHAT_MESSAGES_LIMIT } from '/js/constants.js';
import {
  isDesktopApp,
  loadCachedMessages,
  loadCachedRoster,
  saveCachedMessages,
  saveCachedRoster,
} from './desktop-chat-cache.js';
import { renderExpenseDiff } from '/js/expense-sheet-view.js';
import { initExpenses } from '/js/expenses.js';
import { initFetchShim } from '/js/fetch-shim.js';
import { displayChatTitle, formatPhoneLikeName, messageTimestampToDate } from '/js/format.js';
import { filterAndRankChats } from '/js/chat-list-filter.js';
import { initGmail } from '/js/gmail.js';
import { initImport } from '/js/import.js';
import { initMessageActions, openForwardOverlay, promptDeleteMessage } from '/js/message-actions.js';
import { mountMemoryWidget, showMemorySavedChip } from '/js/memory.js';
import { refreshActiveChatLinkedJids } from '/js/chat-view.js';
import { initMenus, priorityLoadChat, showSidebarContextMenu } from '/js/menus.js';
import {
  applyIncomingReactionToDom,
  applyResolvedSenderNamesToDom,
  closeReactionEmojiPickers,
  handleMessageCopyClick,
  messagesPaintFingerprint,
  openChatImageViewer,
  openChatPdfViewer,
  paintChatTranscript,
  postWaReaction,
  senderNeedsResolution,
  showMediaRetryNote,
  toggleMessageMenu,
  toggleReactionEmojiPicker,
} from '/js/messages-render.js';
import { openReactionDetailsModal } from '/js/reaction-details-modal.js';
import { initOverlays, openOverlay } from '/js/overlays.js';
import { downloadOllamaModel, initOllamaSetup, ollamaLocalHas } from '/js/ollama-setup.js';
import { initSettings, loadSettings } from '/js/settings.js';
import { initSkillsSettings, loadManagedSkills } from '/js/skills-settings.js';
import {
  autoSelectSidebarTab,
  renderSidebarTabCounts,
  scheduleChatKeywordFilter,
  setSidebarListTab,
  sidebarTabOf,
} from '/js/sidebar.js';
import { store } from '/js/store.js';
import { esc, escAttr, eventTouchesChat } from '/js/util.js';
import { initWaBootstrap } from '/js/wa-bootstrap.js';
import { initDesktopUpdates } from '/js/desktop-updates.js';
import { accountPlanSummary, shouldAutoLogout } from '/js/trial-status.js';
import { isWaUiReady, updateWaUI } from '/js/wa-connection.js';
import { setupInlineEmojiAutocomplete } from '/js/emoji-picker.js';

const gptInits = [
  ['fetchShim', initFetchShim],
  ['composer', initComposer],
  ['messageActions', initMessageActions],
  ['menus', initMenus],
  ['overlays', initOverlays],
  ['settings', initSettings],
  ['skillsSettings', initSkillsSettings],
  ['ollamaSetup', initOllamaSetup],
  ['business', initBusiness],
  ['expenses', initExpenses],
  ['gmail', initGmail],
  ['import', initImport],
  ['waBootstrap', initWaBootstrap],
  ['desktopUpdates', initDesktopUpdates],
];

for (const [name, fn] of gptInits) {
  try {
    fn();
  } catch (err) {
    console.error(`[gpt.js] init failed for ${name}:`, err);
  }
}

const $ = (sel) => document.querySelector(sel);
const els = {
  app: $('#gpt-app'),
  globalSearchInput: $('#gpt-global-search-input'),
  globalSearchBtn: $('#gpt-global-search-btn'),
  tabs: $('#gpt-tabs'),
  tabMenu: $('#gpt-tab-menu'),
  threads: $('#gpt-threads'),
  filter: $('#gpt-thread-filter'),
  threadSearch: $('#gpt-thread-search'),
  threadSearchBtn: $('#gpt-thread-search-btn'),
  settings: $('#gpt-settings'),
  settingsBtn: $('#gpt-settings-btn'),
  chatList: $('#gpt-chat-list'),
  chatFilter: $('#gpt-chat-filter'),
  thread: $('#gpt-thread'),
  scroll: $('#gpt-scroll'),
  empty: $('#gpt-empty'),
  waView: $('#gpt-wa-view'),
  waComposer: $('#gpt-wa-composer'),
  waComposerHint: $('#gpt-wa-composer-hint'),
  askAi: $('#gpt-ask-ai'),
  chatMenuWrap: $('#gpt-chat-menu-wrap'),
  refreshChats: $('#gpt-btn-refresh-chats'),
  suggest: $('#gpt-suggest'),
  input: $('#gpt-input'),
  send: $('#gpt-send'),
  pills: $('#gpt-pills'),
  mention: $('#gpt-mention'),
  title: $('#gpt-title'),
  model: $('#gpt-model'),
  modelBtn: $('#gpt-model-btn'),
  modelLabel: $('#gpt-model-label'),
  modelMenu: $('#gpt-model-menu'),
  modelFilter: $('#gpt-model-filter'),
  modelList: $('#gpt-model-list'),
  modelManage: $('#gpt-model-manage'),
  topSync: $('#gpt-top-sync-bar'),
  topSyncFill: $('#gpt-top-sync-fill'),
  topSyncText: $('#gpt-top-sync-text'),
  topSyncPct: $('#gpt-top-sync-pct'),
  waBanner: $('#gpt-wa-banner'),
  waBannerText: $('#gpt-wa-banner-text'),
  waBannerBtn: $('#gpt-wa-banner-btn'),
};

if (els.input) setupInlineEmojiAutocomplete(els.input);

const HIDDEN_MODELS_KEY = 'wgpt.hiddenModels';
const OPEN_TABS_KEY = 'wgpt.openTabs';
const ACTIVE_TAB_KEY = 'wgpt.activeTab';
const THEME_KEY = 'wgpt.theme';
const DRAFT = '__new__';

/** @typedef {{ kind: 'draft' } | { kind: 'gpt', id: string } | { kind: 'chat', jid: string, name?: string }} Tab */

function normalizeTab(item) {
  if (!item) return { kind: 'draft' };
  if (typeof item === 'string') {
    if (item === DRAFT || item === '__new__') return { kind: 'draft' };
    if (item.startsWith('chat:')) return { kind: 'chat', jid: item.slice(5) };
    return { kind: 'gpt', id: item };
  }
  if (item.kind === 'chat' && item.jid) return { kind: 'chat', jid: String(item.jid), name: item.name || '' };
  if (item.kind === 'gpt' && item.id) {
    return {
      kind: 'gpt',
      id: String(item.id),
      ...(item.scopeChatJid ? { scopeChatJid: String(item.scopeChatJid) } : {}),
      ...(item.name ? { name: String(item.name) } : {}),
    };
  }
  if (item.kind === 'draft') return {
    kind: 'draft',
    ...(item.scopeChatJid ? { scopeChatJid: String(item.scopeChatJid) } : {}),
    ...(item.name ? { name: String(item.name) } : {}),
  };
  return { kind: 'draft' };
}

function loadOpenTabs() {
  try {
    const raw = JSON.parse(localStorage.getItem(OPEN_TABS_KEY) || '[]');
    if (!Array.isArray(raw) || !raw.length) return [{ kind: 'draft' }];
    const tabs = raw.map(normalizeTab);
    const seen = new Set();
    return tabs.filter((t) => {
      const k = tabKey(t);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  } catch { return [{ kind: 'draft' }]; }
}

function tabKey(t) {
  if (!t) return DRAFT;
  if (t.kind === 'draft') return t.scopeChatJid ? `draft:${t.scopeChatJid}` : DRAFT;
  if (t.kind === 'chat') return `chat:${t.jid}`;
  return t.id;
}

const state = {
  conversationId: null,
  /** Active WhatsApp chat tab jid (null when a GPT tab is focused). */
  activeChatJid: null,
  /** When set (e.g. Ask AI from a chat), retrieval/tools prefer this single chat. */
  scopeChatJid: null,
  pins: [],
  conversations: [],
  chats: [],
  /** @type {Tab[]} */
  openTabs: loadOpenTabs(),
  /** Cached messages for open chat tabs: jid → rows */
  chatMessages: new Map(),
  chatListLimit: 150,
  chatListScopeKey: '',
  streaming: null,
  mention: { open: false, kind: 'chat', items: [], index: 0, ctrl: null },
  /** null = Auto (app default); { provider, model } = explicit pick for this thread. */
  model: null,
  /** True once the user changed the picker since the thread loaded, so the next send carries it. */
  modelDirty: false,
  catalog: null,
  manageModels: false,
  hiddenModels: new Set(JSON.parse(localStorage.getItem(HIDDEN_MODELS_KEY) || '[]')),
  /** Ollama tags currently being pulled — keeps Download → Downloading… across menu re-renders. */
  downloadingModels: new Set(),
  settingsTab: 'general',
  accountStatus: null,
  trialNudgeDismissed: false,
};
if (typeof window !== 'undefined') window.__gptState = state;

// A stream belongs to its conversation, not to whichever tab is currently visible.
const activeStreams = new Map();

function persistTabs() {
  localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(state.openTabs));
}

function activeTabKey() {
  if (state.activeChatJid) return `chat:${state.activeChatJid}`;
  return state.conversationId || (state.scopeChatJid ? `draft:${state.scopeChatJid}` : DRAFT);
}

let restoringTabs = true;

function syncWaComposerUi() {
  const inChat = !!state.activeChatJid;
  if (els.waComposer) els.waComposer.hidden = !inChat;
  if (els.askAi) els.askAi.hidden = !inChat;
  if (els.chatMenuWrap) els.chatMenuWrap.hidden = !inChat;
  store.activeChat = state.activeChatJid || null;
  if (!inChat) store.activeChatLinkedJids = [];
  updateComposerVisibility();
  const canSend = canSendMessageToJid(store.activeChat);
  if (els.waComposerHint) els.waComposerHint.hidden = !inChat || canSend;
}

function handleChatDeleted(jid) {
  state.chats = state.chats.filter((c) => c.chatJid !== jid);
  state.chatMessages.delete(jid);
  store.chatData = state.chats;
  state.openTabs = state.openTabs.filter((t) => !(t.kind === 'chat' && t.jid === jid));
  persistTabs();
  if (state.activeChatJid === jid) {
    state.activeChatJid = null;
    store.activeChat = null;
    newChat();
  } else {
    renderTabs();
  }
  renderChats();
}

function setMode(mode) {
  els.app.classList.toggle('mode-chat', mode === 'chat');
  els.app.classList.toggle('mode-gpt', mode !== 'chat');
  if (mode === 'chat') {
    els.waView.hidden = false;
    els.empty.hidden = true;
  } else {
    const headAvatar = document.getElementById('gpt-head-avatar');
    if (headAvatar) headAvatar.hidden = true;
    els.waView.hidden = true;
    clearReplyTarget();
    clearEditTarget();
    // Drop WA chrome that can leave fixed/absolute hit-targets over the Ask AI composer.
    document.getElementById('chat-menu')?.classList.remove('open');
    const ctx = document.getElementById('sidebar-ctx-menu');
    if (ctx) ctx.style.display = 'none';
    document.querySelectorAll('.wa-msg-menu:not([hidden]), .wa-reaction-picker:not([hidden])').forEach((el) => {
      el.hidden = true;
    });
    // Settings/search scrims also sit above the composer when open.
    if (typeof closeSettings === 'function') closeSettings();
    if (typeof closeThreadSearch === 'function') closeThreadSearch();
  }
  syncWaComposerUi();
}

let _syncDoneHideTimer = null;
/** Single top sync bar — active sync/PDO/media drain OR persistent incomplete-sync indicator. */
function renderSyncBar(sync) {
  const isSyncing = Boolean(sync?.syncing || store._historySyncActive);
  const isIncomplete = Boolean(sync?.incomplete);
  const isDone = Boolean(sync?.done) || (!isSyncing && sync?.progress === 100);

  if (isDone) {
    store._historySyncActive = false;
    if (els.topSync && !els.topSync.hidden) {
      els.topSync.classList.remove('incomplete');
      if (els.topSyncFill) {
        els.topSyncFill.classList.remove('indeterminate');
        els.topSyncFill.style.width = '100%';
      }
      if (els.topSyncText) els.topSyncText.textContent = 'Chat sync complete ✓';
      if (els.topSyncPct) els.topSyncPct.textContent = '100%';
      clearTimeout(_syncDoneHideTimer);
      _syncDoneHideTimer = setTimeout(() => {
        void syncWaState();
      }, 2500);
      return;
    }
    if (!isIncomplete) {
      if (els.topSync) {
        els.topSync.classList.remove('incomplete');
        els.topSync.hidden = true;
      }
      return;
    }
  }

  if (!isSyncing && !isIncomplete) {
    clearTimeout(_syncDoneHideTimer);
    if (els.topSync) {
      els.topSync.classList.remove('incomplete');
      els.topSync.hidden = true;
    }
    return;
  }

  clearTimeout(_syncDoneHideTimer);
  const pct = isSyncing && Number.isFinite(sync?.progress) ? Math.round(sync.progress) : null;
  const n = Number(sync?.messages) || 0;
  const msgText = sync?.label || (isSyncing
    ? (n > 0 ? `Chat syncing is still in progress… (${n.toLocaleString()} messages)` : 'Chat syncing is still in progress…')
    : 'WhatsApp sync is incomplete — older messages or media still pending');

  if (els.topSync) {
    els.topSync.hidden = false;
    els.topSync.classList.toggle('incomplete', !isSyncing && isIncomplete);
    if (els.topSyncFill) {
      els.topSyncFill.classList.toggle('indeterminate', isSyncing && pct == null);
      els.topSyncFill.style.width = isSyncing ? (pct == null ? '' : `${pct}%`) : '100%';
    }
    if (els.topSyncText) els.topSyncText.textContent = msgText;
    if (els.topSyncPct) els.topSyncPct.textContent = pct != null ? `${pct}%` : '';
  }
}

const _senderResolveAt = new Map();
function triggerDeferredSenderResolution(jid, msgs) {
  if (!jid || !Array.isArray(msgs) || !msgs.length) return;
  const needsResolve = msgs.some((m) => m && m.sender !== 'You' && (!m.sender || senderNeedsResolution(m.sender)));
  if (!needsResolve) return;
  const now = Date.now();
  if (now - (_senderResolveAt.get(jid) || 0) < 25_000) return;
  _senderResolveAt.set(jid, now);
  fetch(`/api/chats/${encodeURIComponent(jid)}/resolve-senders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: '{}',
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data?.updates?.length) return;
      applyResolvedSenderUpdatesToOpenChat(jid, data.updates);
    })
    .catch(() => {});
}

function applyResolvedSenderUpdatesToOpenChat(eventChatJid, updates) {
  if (!Array.isArray(updates) || !updates.length) return;
  const activeJid = state.activeChatJid;
  if (!activeJid) return;
  const activeAliases = new Set(
    [activeJid, ...(Array.isArray(store.activeChatLinkedJids) ? store.activeChatLinkedJids : [])]
      .filter(Boolean)
      .map(String),
  );
  if (eventChatJid && !activeAliases.has(String(eventChatJid))) {
    return;
  }
  const isDirect = !activeJid.endsWith('@g.us')
    && activeJid !== 'status@broadcast'
    && !activeJid.endsWith('@broadcast')
    && !activeJid.endsWith('@imported');

  const validUpdates = isDirect
    ? updates.filter((u) => u?.sender && (!u.senderJid || activeAliases.has(String(u.senderJid))))
    : updates.filter((u) => u?.senderJid && u?.sender);

  if (!validUpdates.length) return;

  const list = state.chatMessages.get(activeJid);
  if (Array.isArray(list) && list.length) {
    const byJid = new Map(
      validUpdates.filter((u) => u?.senderJid && u?.sender).map((u) => [u.senderJid, u.sender]),
    );
    const directUpdate = isDirect ? validUpdates.find((u) => u?.sender) : null;
    const fallbackDirect = directUpdate ? directUpdate.sender : null;
    let modified = false;

    for (const m of list) {
      if (m.sender === 'You') continue;
      const hit = m.senderJid ? byJid.get(m.senderJid) : null;
      if (hit && m.sender !== hit) {
        m.sender = hit;
        modified = true;
      } else if (isDirect && fallbackDirect && m.sender !== fallbackDirect) {
        if (!m.senderJid || activeAliases.has(String(m.senderJid))) {
          m.sender = fallbackDirect;
          if (!m.senderJid && directUpdate?.senderJid) m.senderJid = directUpdate.senderJid;
          modified = true;
        }
      }
    }
    if (modified) {
      const sorted = [...list].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      els.waView.dataset.paintFp = messagesPaintFingerprint(sorted, activeJid);
    }
  }
  applyResolvedSenderNamesToDom(eventChatJid || activeJid, validUpdates);
  scheduleLoadChats();
}

function applyUnreadUpdates(updates) {
  if (!Array.isArray(updates) || !updates.length) return;
  let changed = false;
  for (const u of updates) {
    if (!u?.chatJid) continue;
    const row = state.chats.find((c) => c.chatJid === u.chatJid);
    if (!row) continue;
    const next = Math.max(0, Number(u.unreadCount) || 0);
    if (row.unreadCount !== next) {
      row.unreadCount = next;
      changed = true;
    }
  }
  if (changed) {
    store.chatData = state.chats;
    renderChats();
  }
}

function connectSyncSocket() {
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host);
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'sync-progress') {
      const isDone = Boolean(msg.data?.done);
      store._historySyncActive = !isDone;
      const syncPayload = msg.data?.sync
        ? { ...msg.data.sync, done: isDone }
        : { syncing: !isDone, progress: msg.data?.progress, messages: msg.data?.messages, done: isDone };
      renderSyncBar(syncPayload);
      if (isDone) void loadChats();
    } else if (msg.type === 'wa-status') {
      void syncWaState();
    } else if (msg.type === 'wa-unread') {
      applyUnreadUpdates(msg.data?.updates);
    } else if (msg.type === 'sync-chats-preview') {
      // Phone's chat list (names + last activity) arrives before the messages themselves.
      const preview = Array.isArray(msg.data?.chats) ? msg.data.chats : [];
      if (preview.length) {
        const needFull = applyGptChatTouches(preview.map((c) => ({
          chatJid: c.chatJid,
          chatName: c.chatName,
          lastMessageTs: c.lastMessageTs,
        })));
        if (needFull) scheduleLoadChats({ coalesceMs: rosterRefreshDelayMs(), throttle: true });
        else renderChats();
      }
    } else if (msg.type === 'new-messages') {
      // Patch the sidebar from chatTouches (WA-style); refetch only when a new chat appears.
      if (Array.isArray(msg.data?.chatTouches) && msg.data.chatTouches.length) {
        const needFull = applyGptChatTouches(msg.data.chatTouches);
        if (needFull) scheduleLoadChats({ coalesceMs: rosterRefreshDelayMs(), throttle: true });
        else {
          renderChats();
          if (isDesktopApp()) void saveCachedRoster(state.chats);
        }
      } else {
        scheduleLoadChats();
      }
      if (openChatTouched(msg.data)) scheduleReloadActiveWaMessages({ coalesceMs: 120 });
    } else if (msg.type === 'message-media-ready') {
      if (openChatTouched(msg.data)) scheduleReloadActiveWaMessages({ coalesceMs: 120 });
    } else if (msg.type === 'sender-names-resolved') {
      if (msg.data?.refreshActive) {
        if (state.activeChatJid) scheduleReloadActiveWaMessages({ coalesceMs: 120 });
        scheduleLoadChats({ coalesceMs: isDesktopApp() ? 800 : 250 });
      } else if (msg.data?.updates?.length && openChatTouched(msg.data)) {
        applyResolvedSenderUpdatesToOpenChat(msg.data.chatJid, msg.data.updates);
      }
    } else if (msg.type === 'message-reaction' && msg.data) {
      applyIncomingReactionToDom(msg.data);
    } else if (msg.type === 'chat-names-refreshed') {
      // Names need a forced roster refresh (cache may still hold old titles).
      clearTimeout(_loadChatsTimer);
      _loadChatsTimer = setTimeout(() => {
        _loadChatsTimer = null;
        void loadChats({ force: true });
      }, isDesktopApp() ? 500 : 250);
      if (state.activeChatJid && !state.activeChatJid.endsWith('@g.us')) {
        scheduleReloadActiveWaMessages({ coalesceMs: 150 });
      }
    }
  };
  ws.onclose = () => { setTimeout(connectSyncSocket, 3000); };
}

let _loadChatsTimer = null;
/**
 * `throttle: true` keeps an already-pending refresh instead of pushing it back, so a
 * continuous history stream cannot starve the sidebar.
 */
function scheduleLoadChats({ coalesceMs = 250, throttle = false } = {}) {
  if (throttle && _loadChatsTimer) return;
  clearTimeout(_loadChatsTimer);
  _loadChatsTimer = setTimeout(() => {
    _loadChatsTimer = null;
    void loadChats();
  }, coalesceMs);
}

/** First paint fast; while history streams, refetch the roster at the server's rebuild pace. */
function rosterRefreshDelayMs() {
  if (!Array.isArray(state.chats) || !state.chats.length) return 250;
  return store._historySyncActive ? 2500 : 600;
}

let _waReloadTimer = null;
function scheduleReloadActiveWaMessages({ coalesceMs = 0 } = {}) {
  clearTimeout(_waReloadTimer);
  if (!coalesceMs) {
    void reloadActiveWaMessages();
    return;
  }
  _waReloadTimer = setTimeout(() => { void reloadActiveWaMessages(); }, coalesceMs);
}

function openChatTouched(data) {
  return eventTouchesChat(data, state.activeChatJid, store.activeChatLinkedJids);
}

function flashRefreshButton(btn, note) {
  if (!btn) return;
  const prev = btn.getAttribute('title') || '';
  if (note) btn.setAttribute('title', note);
  btn.classList.add('is-busy');
  setTimeout(() => {
    btn.classList.remove('is-busy');
    if (note) btn.setAttribute('title', prev);
  }, 1600);
}

async function syncWaState() {
  const prev = store._waState;
  try {
    const st = await fetch('/api/wa/status', { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null));
    // Route transitions through the shared handler, so the Linked Devices panel reports the
    // same link state this poll stores — setting `_waState` directly left the settings card
    // and its status pill contradicting each other after a dropped connection.
    if (st?.state && st.state !== prev) updateWaUI(st);
    else if (st?.state) store._waState = st.state;
    if (st?.sync?.syncing != null) {
      store._historySyncActive = Boolean(st.sync.syncing);
    }
    renderSyncBar(st?.sync);
    renderWaBanner(st);
  } catch { /* ignore */ }
  if (!state.activeChatJid) return;
  syncWaComposerUi();
  if (store._waState !== prev) {
    // Re-paint so reaction/reply affordances match the latest WA link state.
    const cached = state.chatMessages.get(state.activeChatJid);
    if (cached) paintWaMessages(state.activeChatJid, cached);
  }
}

let _waReloadInFlight = null;
async function reloadActiveWaMessages() {
  const jid = state.activeChatJid;
  if (!jid) return;
  if (_waReloadInFlight && _waReloadInFlight.jid === jid) {
    return _waReloadInFlight.promise;
  }
  const promise = (async () => {
    try {
      const lim = Math.max(store.chatMessagesOffset || INITIAL_CHAT_MESSAGES_LIMIT, INITIAL_CHAT_MESSAGES_LIMIT);
      const res = await fetch(
        `/api/messages?chatJid=${encodeURIComponent(jid)}&limit=${lim}&offset=0`,
        { headers: authHeaders() },
      );
      const msgs = res.ok ? await res.json() : [];
      const list = Array.isArray(msgs) ? msgs : [];
      // Keep optimistic outbound bubbles until the server has indexed them.
      const prev = state.chatMessages.get(jid) || [];
      const serverIds = new Set(list.map((m) => m.messageId).filter(Boolean));
      const pending = prev.filter((m) => m.sender === 'You' && m.messageId && !serverIds.has(m.messageId));
      const merged = pending.length ? [...list, ...pending] : list;
      state.chatMessages.set(jid, merged);
      if (state.activeChatJid === jid) {
        paintWaMessages(jid, merged);
        triggerDeferredSenderResolution(jid, merged);
      }
    } catch { /* ignore */ }
  })().finally(() => {
    if (_waReloadInFlight?.promise === promise) _waReloadInFlight = null;
  });
  _waReloadInFlight = { jid, promise };
  return promise;
}

/** Show an outbound bubble immediately while the server indexes / WA echoes. */
function appendOptimisticOutbound(row) {
  const jid = row?.chatJid;
  if (!jid || state.activeChatJid !== jid) return;
  const list = [...(state.chatMessages.get(jid) || [])];
  if (row.messageId && list.some((m) => m.messageId === row.messageId)) return;
  list.push({
    messageId: row.messageId || `local-${Date.now()}`,
    chatJid: jid,
    sender: 'You',
    text: row.text || '',
    timestamp: row.timestamp || Math.floor(Date.now() / 1000),
    receiptStatus: row.receiptStatus || 'server_ack',
  });
  state.chatMessages.set(jid, list);
  paintWaMessages(jid, list, { forceScroll: true });
}

function openFreshAskDraft(jid, title, seed = '') {
  state.conversationId = null;
  state.scopeChatJid = jid;
  // Home chat is durable scope (saved), not a per-message @mention.
  state.pins = [{ type: 'chat', chatJid: jid, chatName: title, saved: true }];
  state.activeChatJid = null;
  store.activeChat = null;
  clearReplyTarget();
  clearEditTarget();
  els.thread.innerHTML = '';
  ensureTab({ kind: 'draft', scopeChatJid: jid, name: `Ask: ${title}` });
  setMode('gpt');
  refreshStreamingUi();
  els.title.textContent = `Ask about ${title}`;
  els.empty.hidden = true;
  els.input.placeholder = `Ask about ${title}…  (@ to add a chat, / for a skill)`;
  history.replaceState(null, '', '/gpt');
  state.modelDirty = !!state.model;
  renderModelLabel();
  renderTabs();
  renderPills();
  renderChats();
  if (seed) void send(seed);
  else els.input.focus();
}

function resolveChatDisplayName(jid, fallbackName = null) {
  if (!jid) return fallbackName || '';
  // 1) Direct match in state.chats
  const exact = state.chats.find((c) => c.chatJid === jid);
  if (exact?.chatName && !exact.chatName.includes('@')) return exact.chatName;

  // 2) Active linked JIDs match
  if (store.activeChatLinkedJids?.length && store.activeChatLinkedJids.includes(jid)) {
    const fromLinked = state.chats.find((c) => store.activeChatLinkedJids.includes(c.chatJid));
    if (fromLinked?.chatName && !fromLinked.chatName.includes('@')) return fromLinked.chatName;
  }

  // 3) Partial or phone-local match across chats
  const rawClean = String(jid).replace(/@.*$/, '');
  const byPart = state.chats.find((c) => String(c.chatJid).startsWith(rawClean));
  if (byPart?.chatName && !byPart.chatName.includes('@')) return byPart.chatName;

  if (fallbackName && !fallbackName.includes('@')) return fallbackName;
  return displayChatTitle(jid, fallbackName || jid);
}

function askAiAboutActiveChat(seed = '') {
  const jid = state.activeChatJid;
  if (!jid) return;
  const chatRow = state.chats.find((c) => c.chatJid === jid)
    || (store.activeChatLinkedJids?.length ? state.chats.find((c) => store.activeChatLinkedJids.includes(c.chatJid)) : null);
  const activeHeader = els.title.textContent && !els.title.textContent.includes('@') && !els.title.textContent.startsWith('Ask about')
    ? els.title.textContent
    : null;
  const title = resolveChatDisplayName(jid, chatRow?.chatName || activeHeader);

  // 1) Same Ask draft still in the strip → focus it with chat context (sync).
  const draft = state.openTabs.find((t) => t.kind === 'draft' && t.scopeChatJid === jid);
  if (draft) {
    openScopedDraft({ ...draft, name: draft.name || `Ask: ${title}` });
    els.input.placeholder = `Ask about ${title}…  (@ to add a chat, / for a skill)`;
    if (seed) void send(seed);
    else els.input.focus();
    return;
  }

  // 2) Prior Ask thread for this chat → focus that tab. If the id is stale, fall
  // back to a fresh scoped draft so context is never lost.
  const gpt = state.openTabs.find((t) => t.kind === 'gpt' && t.scopeChatJid === jid)
    || state.openTabs.find((t) => {
      if (t.kind !== 'gpt') return false;
      return state.conversations.some((c) => c.id === t.id && c.chatJid === jid);
    });
  if (gpt) {
    // Leave the chat tab immediately so Ask AI never looks stuck on WhatsApp.
    state.activeChatJid = null;
    store.activeChat = null;
    state.conversationId = gpt.id;
    state.scopeChatJid = jid;
    state.pins = [{ type: 'chat', chatJid: jid, chatName: title, saved: true }];
    ensureTab({
      kind: 'gpt',
      id: gpt.id,
      scopeChatJid: jid,
      name: gpt.name || `Ask: ${title}`,
    });
    setMode('gpt');
    els.title.textContent = gpt.name || `Ask about ${title}`;
    els.input.placeholder = `Ask about ${title}…  (@ to add a chat, / for a skill)`;
    els.empty.hidden = true;
    history.replaceState(null, '', `/gpt?c=${encodeURIComponent(gpt.id)}`);
    renderTabs();
    renderPills();
    renderChats();
    void (async () => {
      try {
        const res = await fetch(`/api/gpt/conversations/${encodeURIComponent(gpt.id)}`, {
          headers: authHeaders(),
        });
        if (!res.ok) throw new Error('missing');
        await openConversation(gpt.id, { pushUrl: false });
        if (state.conversationId !== gpt.id) return;
        // openConversation may clear scope when the row has no chatJid — restore it.
        state.scopeChatJid = jid;
        if (!state.pins.some((p) => p.chatJid === jid)) {
          state.pins = [{ type: 'chat', chatJid: jid, chatName: title, saved: true }, ...state.pins];
        } else {
          state.pins = state.pins.map((p) => (p.chatJid === jid ? { ...p, saved: true } : p));
        }
        ensureTab({
          kind: 'gpt',
          id: gpt.id,
          scopeChatJid: jid,
          name: gpt.name || `Ask: ${title}`,
        });
        els.input.placeholder = `Ask about ${title}…  (@ to add a chat, / for a skill)`;
        renderPills();
        renderTabs();
        if (seed) await send(seed);
        else els.input.focus();
      } catch {
        state.openTabs = state.openTabs.filter((t) => !(t.kind === 'gpt' && t.id === gpt.id));
        persistTabs();
        openFreshAskDraft(jid, title, seed);
      }
    })();
    return;
  }

  // 3) First Ask AI for this chat — original behavior.
  openFreshAskDraft(jid, title, seed);
}

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem(THEME_KEY, t);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === 'dark' ? '#0b141a' : '#f3f3f3';
  document.querySelectorAll('.gpt-theme-opt').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.theme === t));
  });
}

const SUGGESTIONS = [
  'Catch me up on everything important from today',
  'What did I promise to do for people this week?',
  'Who is waiting on a reply from me?',
  'Summarize the last week in my busiest group',
];

function authHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (window.SearchableAccount) Object.assign(h, window.SearchableAccount.authHeaders());
  return h;
}

/* ── Markdown (small, escape-first) ───────────────────────────────── */

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?])/g, '$1<em>$2</em>');
}

function renderMarkdown(src, refs = {}) {
  const order = [];
  const cite = (id) => {
    let n = order.indexOf(id);
    if (n < 0) { order.push(id); n = order.length - 1; }
    const r = refs[id];
    const tip = r ? `${r.sender} · ${r.chatName}: ${String(r.text || '').slice(0, 140)}` : `Message m${id}`;
    return `<button type="button" class="cite" data-ref="${escAttr(id)}" title="${escAttr(tip)}">${n + 1}</button>`;
  };
  const blocks = String(src || '').split(/```/);
  let html = '';
  blocks.forEach((block, i) => {
    if (i % 2 === 1) {
      html += `<pre><code>${esc(block.replace(/^\w*\n/, ''))}</code></pre>`;
      return;
    }
    const lines = esc(block).split('\n');
    let list = null;
    const close = () => { if (list) { html += `</${list}>`; list = null; } };
    let para = [];
    const flush = () => { if (para.length) { html += `<p>${para.join('<br>')}</p>`; para = []; } };
    for (const raw of lines) {
      const line = inline(raw).replace(/\[m(\d+)\]/g, (_, id) => cite(id));
      const h = raw.match(/^(#{1,3})\s+(.*)$/);
      const ul = raw.match(/^\s*[-*•]\s+(.*)$/);
      const ol = raw.match(/^\s*\d+[.)]\s+(.*)$/);
      if (h) { flush(); close(); html += `<h${h[1].length + 2}>${line.replace(/^#{1,3}\s+/, '')}</h${h[1].length + 2}>`; continue; }
      if (ul || ol) {
        flush();
        const want = ul ? 'ul' : 'ol';
        if (list !== want) { close(); html += `<${want}>`; list = want; }
        html += `<li>${line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')}</li>`;
        continue;
      }
      if (!raw.trim()) { flush(); close(); continue; }
      close();
      para.push(line);
    }
    flush(); close();
  });
  return html;
}

/* ── Time helpers ─────────────────────────────────────────────────── */

function fmtTs(ts) {
  if (!ts) return '';
  return new Date(ts * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function bucket(ts) {
  const d = new Date(ts * 1000);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = (today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86_400_000;
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Previous 7 days';
  if (diff < 30) return 'Previous 30 days';
  return 'Older';
}

/* ── Tabs + thread search + WhatsApp chats ────────────────────────── */

function tabTitle(t) {
  const tab = typeof t === 'string' ? state.openTabs.find((x) => tabKey(x) === t) || normalizeTab(t) : t;
  if (!tab) return 'New chat';
  if (tab.kind === 'draft') return tab.name || 'New chat';
  if (tab.kind === 'chat') {
    return tab.name || displayChatTitle(tab.jid, state.chats.find((c) => c.chatJid === tab.jid)?.chatName || tab.jid);
  }
  if (tab.name) return tab.name;
  const c = state.conversations.find((x) => x.id === tab.id);
  return c?.title || 'Chat';
}

function ensureTab(tab) {
  const t = normalizeTab(tab);
  const key = tabKey(t);
  const idx = state.openTabs.findIndex((x) => tabKey(x) === key);
  if (idx >= 0) {
    // Keep identity fields (id/jid) from the existing tab; refresh name/scope metadata.
    state.openTabs[idx] = {
      ...state.openTabs[idx],
      ...t,
      ...(state.openTabs[idx].kind === 'gpt' ? { kind: 'gpt', id: state.openTabs[idx].id } : {}),
      ...(state.openTabs[idx].kind === 'chat' ? { kind: 'chat', jid: state.openTabs[idx].jid } : {}),
    };
  } else {
    state.openTabs.push(t);
  }
  persistTabs();
}

/** Close one or more tabs by key. Keeps a draft if the bar would be empty. */
function closeTabsByKeys(keys) {
  const keySet = new Set(keys);
  if (!keySet.size) return;
  const active = activeTabKey();
  const activeIdx = state.openTabs.findIndex((t) => tabKey(t) === active);
  const wasActiveClosed = keySet.has(active);

  state.openTabs = state.openTabs.filter((t) => {
    const k = tabKey(t);
    if (!keySet.has(k)) return true;
    if (t.kind === 'chat') state.chatMessages.delete(t.jid);
    return false;
  });
  if (!state.openTabs.length) state.openTabs.push({ kind: 'draft' });
  persistTabs();

  if (wasActiveClosed) {
    const next = state.openTabs[Math.max(0, Math.min(activeIdx - 1, state.openTabs.length - 1))]
      || state.openTabs[0];
    void activateTab(next);
  } else {
    renderTabs();
  }
}

function closeTab(key) {
  closeTabsByKeys([key]);
}

function closeOtherTabs(key) {
  closeTabsByKeys(state.openTabs.map(tabKey).filter((k) => k !== key));
}

function closeTabsToLeft(key) {
  const idx = state.openTabs.findIndex((t) => tabKey(t) === key);
  if (idx <= 0) return;
  closeTabsByKeys(state.openTabs.slice(0, idx).map(tabKey));
}

function closeTabsToRight(key) {
  const idx = state.openTabs.findIndex((t) => tabKey(t) === key);
  if (idx < 0 || idx >= state.openTabs.length - 1) return;
  closeTabsByKeys(state.openTabs.slice(idx + 1).map(tabKey));
}

function closeAllTabs() {
  closeTabsByKeys(state.openTabs.map(tabKey));
}

let tabMenuKey = null;

function closeTabMenu() {
  tabMenuKey = null;
  const menu = els.tabMenu;
  if (!menu) return;
  menu.hidden = true;
}

function openTabMenu(clientX, clientY, key) {
  const menu = els.tabMenu;
  if (!menu) return;
  tabMenuKey = key;
  const idx = state.openTabs.findIndex((t) => tabKey(t) === key);
  const n = state.openTabs.length;
  menu.querySelector('[data-tab-action="close-others"]')?.toggleAttribute('disabled', n <= 1);
  menu.querySelector('[data-tab-action="close-left"]')?.toggleAttribute('disabled', idx <= 0);
  menu.querySelector('[data-tab-action="close-right"]')?.toggleAttribute('disabled', idx < 0 || idx >= n - 1);
  menu.querySelector('[data-tab-action="close-all"]')?.toggleAttribute('disabled', n <= 1 && state.openTabs[0]?.kind === 'draft');
  menu.hidden = false;
  const pad = 8;
  const w = menu.offsetWidth || 200;
  const h = menu.offsetHeight || 180;
  menu.style.left = `${Math.min(clientX, window.innerWidth - w - pad)}px`;
  menu.style.top = `${Math.min(clientY, window.innerHeight - h - pad)}px`;
}

const tabDrag = { key: null, moved: false };

function reorderTabs(fromKey, toKey, placeAfter = false) {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const from = state.openTabs.findIndex((t) => tabKey(t) === fromKey);
  let to = state.openTabs.findIndex((t) => tabKey(t) === toKey);
  if (from < 0 || to < 0) return;
  const [item] = state.openTabs.splice(from, 1);
  if (from < to) to -= 1;
  const insertAt = placeAfter ? to + 1 : to;
  state.openTabs.splice(insertAt, 0, item);
  persistTabs();
  renderTabs();
}

function renderTabs() {
  const active = activeTabKey();
  if (!restoringTabs) localStorage.setItem(ACTIVE_TAB_KEY, active);
  if (!state.openTabs.some((t) => tabKey(t) === active)) {
    if (state.activeChatJid) ensureTab({ kind: 'chat', jid: state.activeChatJid });
    else if (state.conversationId) ensureTab({ kind: 'gpt', id: state.conversationId });
    else ensureTab(state.scopeChatJid
      ? { kind: 'draft', scopeChatJid: state.scopeChatJid, name: `Ask: ${els.title.textContent.replace(/^Ask about /, '')}` }
      : { kind: 'draft' });
  }
  els.tabs.innerHTML = state.openTabs.map((t) => {
    const key = tabKey(t);
    const on = key === active ? ' active' : '';
    const wa = t.kind === 'chat' ? ' wa' : '';
    const title = tabTitle(t);
    return `<button type="button" class="gpt-tab${on}${wa}" draggable="true" data-tab="${escAttr(key)}" title="${escAttr(title)}">
      <span class="t">${esc(title)}</span>
      <span class="x" data-close-tab="${escAttr(key)}" title="Close" aria-label="Close tab" draggable="false">×</span>
    </button>`;
  }).join('');
  // The tab strip is horizontally scrollable and can contain more tabs than fit
  // in the top bar. Keep the newly selected tab visible when Ask AI creates a
  // conversation at the end of a long tab list (and when restoring a saved tab).
  els.tabs.querySelector('.gpt-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function activateTab(tab) {
  const t = normalizeTab(tab);
  if (t.kind === 'chat') return openChatTab(t.jid, t.name);
  if (t.kind === 'gpt') return openConversation(t.id);
  if (t.scopeChatJid) return openScopedDraft(t);
  return newChat();
}

function openScopedDraft(tab) {
  state.conversationId = null;
  state.activeChatJid = null;
  store.activeChat = null;
  state.scopeChatJid = tab.scopeChatJid;
  const row = state.chats.find((c) => c.chatJid === tab.scopeChatJid);
  // tab.name is the tab label ("Ask: <chat>"), not the chat's own name.
  const fromTab = String(tab.name || '').replace(/^Ask:\s*/, '');
  const title = resolveChatDisplayName(tab.scopeChatJid, row?.chatName || fromTab);
  state.pins = [{ type: 'chat', chatJid: tab.scopeChatJid, chatName: title, saved: true }];
  clearReplyTarget();
  clearEditTarget();
  els.thread.innerHTML = '';
  els.title.textContent = `Ask about ${title}`;
  els.empty.hidden = true;
  els.input.placeholder = `Ask about ${title}…  (@ to add a chat, / for a skill)`;
  setMode('gpt');
  refreshStreamingUi();
  renderPills();
  renderTabs();
  history.replaceState(null, '', '/gpt');
  els.input.focus();
}

async function loadThreads() {
  try {
    const res = await fetch('/api/gpt/conversations?limit=100', { headers: authHeaders() });
    if (!res.ok) throw new Error('Could not load conversations');
    const data = await res.json();
    state.conversations = data.conversations || [];
  } catch {
    // Keep both the last-known thread list and open tabs. A transient request
    // failure must never erase the user's locally persisted tab references.
    renderTabs();
    renderThreads();
    return;
  }
  // Open tabs are a separate, persistent user choice. The thread sidebar is
  // limited to recent conversations, so it cannot be used to validate tabs.
  if (!state.openTabs.length) state.openTabs = [{ kind: 'draft' }];
  // Backfill Ask-AI scope onto GPT tabs so reopen can find them after refresh.
  state.openTabs = state.openTabs.map((t) => {
    if (t.kind !== 'gpt' || t.scopeChatJid) return t;
    const c = state.conversations.find((x) => x.id === t.id);
    if (!c?.chatJid) return t;
    return { ...t, scopeChatJid: c.chatJid };
  });
  persistTabs();
  renderTabs();
  renderThreads();
}

function renderThreads() {
  const q = (els.filter?.value || '').trim().toLowerCase();
  const rows = state.conversations.filter((c) => !q || String(c.title || '').toLowerCase().includes(q));
  let html = '';
  let last = '';
  for (const c of rows) {
    const b = bucket(c.updatedAt || c.createdAt);
    if (b !== last) { html += `<div class="gpt-bucket">${b}</div>`; last = b; }
    const active = c.id === state.conversationId ? ' active' : '';
    html += `<div class="gpt-thread-item${active}" data-id="${escAttr(c.id)}">
      <span class="t">${esc(c.title || 'Untitled')}</span>
      <button type="button" class="del" data-del="${escAttr(c.id)}" title="Delete thread" aria-label="Delete thread">×</button>
    </div>`;
  }
  els.threads.innerHTML = html || '<div class="gpt-bucket muted">No threads yet</div>';
}

function openThreadSearch(open = true) {
  els.threadSearch.hidden = !open;
  if (open) {
    closeSettings();
    renderThreads();
    els.filter.value = '';
    els.filter.focus();
  }
}

function closeThreadSearch() { els.threadSearch.hidden = true; }

function openSettings(open = true, tab = null) {
  els.settings.hidden = !open;
  if (open) {
    closeThreadSearch();
    applyTheme(currentTheme());
    setSettingsTab(tab || state.settingsTab || 'general');
    mountMemoryWidget($('#memory-widget'));
  }
}

function closeSettings() { els.settings.hidden = true; }

function setSettingsTab(tab) {
  const allowed = new Set(['general', 'account', 'skills', 'business', 'linked-devices']);
  state.settingsTab = allowed.has(tab) ? tab : 'general';
  els.settings.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.classList.toggle('on', btn.dataset.settingsTab === state.settingsTab);
  });
  els.settings.querySelectorAll('[data-settings-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== state.settingsTab;
  });
  if (state.settingsTab === 'account') void refreshAccountPanel();
  if (state.settingsTab === 'skills') void loadManagedSkills();
  if (state.settingsTab === 'business' || state.settingsTab === 'linked-devices') void loadSettings();
}

function cfg() {
  return window.__searchableAppConfig || {};
}

function accountSnapshot() {
  const status = window.SearchableAccount?.getLastStatus?.() || state.accountStatus || null;
  const entitlement = status?.entitlement || null;
  const email = status?.email || window.SearchableAccount?.getEmail?.() || null;
  return { status, entitlement, email, summary: accountPlanSummary(entitlement, { email }) };
}

function renderAccountChrome() {
  const { entitlement, email, summary } = accountSnapshot();
  const chip = $('#gpt-trial-chip');
  if (chip) {
    const show = summary.kind === 'trial' || summary.kind === 'expired' || summary.kind === 'pro';
    chip.hidden = !show;
    chip.textContent = summary.kind === 'pro' ? 'Pro' : summary.text;
    chip.classList.toggle('expired', summary.kind === 'expired');
    chip.classList.toggle('pro', summary.kind === 'pro');
  }
  const nudge = $('#gpt-trial-nudge');
  const nudgeText = $('#gpt-trial-nudge-text');
  const nudgeCta = $('#gpt-trial-nudge-cta');
  if (nudge && nudgeText) {
    const expired = shouldAutoLogout(entitlement);
    const dismissed = state.trialNudgeDismissed && !expired;
    if (expired && !dismissed) {
      nudge.hidden = false;
      nudge.classList.add('expired');
      nudgeText.textContent = 'Your Pro trial has ended. Log in again after you subscribe — WhatsApp GPT is locked until then.';
      if (nudgeCta) {
        nudgeCta.hidden = !cfg().stripeEnabled;
        nudgeCta.textContent = 'Subscribe to Pro';
      }
    } else if (summary.kind === 'trial' && summary.daysLeft === 1 && !dismissed) {
      // Last calendar day (daysLeft is ceil of time until the server's trialEndsAt).
      nudge.hidden = false;
      nudge.classList.remove('expired');
      nudgeText.textContent = 'Last day of your Pro trial. Subscribe to keep using WhatsApp GPT.';
      if (nudgeCta) {
        nudgeCta.hidden = !cfg().stripeEnabled;
        nudgeCta.textContent = 'Subscribe';
      }
    } else {
      nudge.hidden = true;
    }
  }
  void email;
}

async function refreshAccountPanel() {
  const sa = window.SearchableAccount;
  if (sa?.refreshAccount && cfg().licenseGate) {
    try {
      state.accountStatus = await sa.refreshAccount(cfg());
    } catch {
      state.accountStatus = sa.getLastStatus?.() || null;
    }
  } else {
    state.accountStatus = sa?.getLastStatus?.() || null;
  }
  const { entitlement, email, summary } = accountSnapshot();
  const emailEl = $('#gpt-account-email');
  const planEl = $('#gpt-account-plan');
  const trialEl = $('#gpt-account-trial');
  const hint = $('#gpt-account-hint');
  const btnSignIn = $('#gpt-account-signin');
  const btnSub = $('#gpt-account-subscribe');
  const btnBilling = $('#gpt-account-billing');
  const btnLogout = $('#gpt-account-logout');
  if (emailEl) emailEl.textContent = email || 'Not signed in';
  if (planEl) planEl.textContent = summary.text;
  if (trialEl) {
    const showDays = summary.kind === 'trial' && summary.daysLeft != null;
    trialEl.hidden = !showDays;
    if (showDays) {
      trialEl.textContent = summary.daysLeft === 1
        ? '1 day left in your Pro trial'
        : `${summary.daysLeft} days left in your Pro trial`;
    }
  }
  const signedIn = Boolean(email || sa?.hasSession?.());
  const expired = shouldAutoLogout(entitlement);
  const isPro = summary.kind === 'pro';
  if (btnSignIn) btnSignIn.hidden = signedIn && !expired;
  if (btnLogout) btnLogout.hidden = !signedIn;
  if (btnSub) btnSub.hidden = !(cfg().stripeEnabled && (expired || summary.kind === 'trial'));
  if (btnBilling) btnBilling.hidden = !(cfg().stripeEnabled && isPro);
  if (hint) {
    if (!cfg().licenseGate) {
      hint.textContent = 'License gate is off on this install — GPT stays open without an account.';
    } else if (expired) {
      hint.textContent = 'Trial ended. You were signed out of Pro features. Subscribe to continue.';
    } else if (!signedIn) {
      hint.textContent = 'Sign in for a free Pro trial. Your chats never leave this device.';
    } else {
      hint.textContent = '';
    }
  }
  renderAccountChrome();
}

function onAccountChanged(detail = {}) {
  if (detail.status) state.accountStatus = detail.status;
  if (detail.signedOut) {
    state.accountStatus = null;
    state.trialNudgeDismissed = false;
  }
  if (detail.trialExpired) {
    state.trialNudgeDismissed = false;
    renderPaywall({
      error: 'Your Pro trial has ended — subscribe to continue WhatsApp GPT',
      code: 'trial_expired',
      entitlement: detail.status?.entitlement,
    });
  }
  renderAccountChrome();
  if (!els.settings.hidden && state.settingsTab === 'account') void refreshAccountPanel();
}

/**
 * Electron incremental sidebar update from WS chatTouches (preview + recency).
 * @returns {boolean} true if an unknown chat needs a full /api/chats refresh
 */
function applyGptChatTouches(touches) {
  if (!Array.isArray(touches) || !touches.length) return false;
  if (!Array.isArray(state.chats) || !state.chats.length) return true;
  const known = new Set(state.chats.map((c) => c.chatJid));
  let needFull = false;
  for (const t of touches) {
    const jid = t?.chatJid;
    if (!jid) continue;
    if (!known.has(jid)) {
      needFull = true;
      continue;
    }
    const ch = state.chats.find((c) => c.chatJid === jid);
    if (!ch) continue;
    const ts = Number(t.lastMessageTs) || 0;
    const prevTs = ch.lastMessageTs || 0;
    const isNewer = ts >= prevTs || !ch.lastMessagePreview;
    const delta = Number(t.count) || 0;
    if (ts > 0) ch.lastMessageTs = Math.max(prevTs, ts);
    if (delta > 0) ch.messageCount = (ch.messageCount || 0) + delta;
    if (isNewer) {
      if (t.lastMessagePreview != null) ch.lastMessagePreview = t.lastMessagePreview;
      if (t.lastMessageFromMe != null) ch.lastMessageFromMe = !!t.lastMessageFromMe;
      if (t.lastMessageReceipt !== undefined) ch.lastMessageReceipt = t.lastMessageReceipt;
      if (t.lastMessageId != null) ch.lastMessageId = t.lastMessageId;
    }
    if (t.chatName && (!ch.chatName || ch.chatName.includes('@'))) ch.chatName = t.chatName;
    if (t.unreadCount != null && jid !== state.activeChatJid) {
      ch.unreadCount = Math.max(0, Number(t.unreadCount) || 0);
    }
  }
  state.chats.sort((a, b) => (b.lastMessageTs || 0) - (a.lastMessageTs || 0));
  store.chatData = state.chats;
  return needFull;
}

let _loadChatsInFlight = null;
let _loadChatsQueued = false;
async function loadChats({ force = false } = {}) {
  if (_loadChatsInFlight) {
    _loadChatsQueued = true;
    return _loadChatsInFlight;
  }
  _loadChatsInFlight = (async () => {
    try {
      // WhatsApp / imported roster — not GPT threads (those use loadThreads → /api/gpt/conversations).
      const qs = force ? '?refresh=1' : '';
      const res = await fetch(`/api/chats${qs}`, { headers: authHeaders() });
      if (!res.ok) throw new Error('failed');
      const data = await res.json();
      state.chats = Array.isArray(data) ? data : (data.chats || []);
      store.chatData = state.chats;
      if (isDesktopApp()) void saveCachedRoster(state.chats);
    } catch { /* keep prior roster on transient abort */ }
    autoSelectSidebarTab();
    renderChats();
    void prewarmTopChats();
  })().finally(() => {
    _loadChatsInFlight = null;
    if (_loadChatsQueued) {
      _loadChatsQueued = false;
      void loadChats();
    }
  });
  return _loadChatsInFlight;
}

/** Desktop first-open page is smaller + slim fields for faster TTFB. */
function desktopOpenChatFetchUrl(jid, { focusStr = '', cleanFocus = '' } = {}) {
  const limit = isDesktopApp() ? Math.min(60, INITIAL_CHAT_MESSAGES_LIMIT) : INITIAL_CHAT_MESSAGES_LIMIT;
  const slim = isDesktopApp() ? '&slim=1' : '';
  if (focusStr) {
    return `/api/messages?chatJid=${encodeURIComponent(jid)}&limit=200&focusMessageId=${encodeURIComponent(cleanFocus)}${slim}`;
  }
  return `/api/messages?chatJid=${encodeURIComponent(jid)}&limit=${limit}&offset=0${slim}`;
}

let _prewarmedTopChats = false;
async function prewarmTopChats() {
  if (_prewarmedTopChats || !state.chats.length) return;
  _prewarmedTopChats = true;
  const top = state.chats
    .filter((c) => c?.chatJid && c.chatJid !== 'status@broadcast')
    .sort((a, b) => (b.lastMessageTs || 0) - (a.lastMessageTs || 0))
    .slice(0, 6);
  for (const c of top) {
    if (state.chatMessages.has(c.chatJid)) continue;
    try {
      const res = await fetch(`/api/messages?chatJid=${encodeURIComponent(c.chatJid)}&limit=40&offset=0`, { headers: authHeaders() });
      if (!res.ok) continue;
      const data = await res.json();
      const msgs = Array.isArray(data) ? data : data?.messages;
      if (Array.isArray(msgs) && !state.chatMessages.has(c.chatJid)) {
        state.chatMessages.set(c.chatJid, msgs);
      }
    } catch { /* non-fatal */ }
  }
}

function renderWaBanner(st) {
  if (!els.waBanner) return;
  const stateVal = st?.state || store._waState;
  if (stateVal === 'READY' || (!stateVal && isWaUiReady())) {
    els.waBanner.style.display = 'none';
  } else if (stateVal === 'QR_READY') {
    els.waBanner.style.display = 'flex';
    els.waBanner.className = 'gpt-wa-banner warn';
    if (els.waBannerText) els.waBannerText.textContent = 'Scan QR code to connect WhatsApp';
    if (els.waBannerBtn) els.waBannerBtn.textContent = 'Scan QR';
  } else if (store._waNeedsRelogin || (stateVal === 'DISCONNECTED' && /logged out|rescan/i.test(st?.message || ''))) {
    els.waBanner.style.display = 'flex';
    els.waBanner.className = 'gpt-wa-banner danger';
    if (els.waBannerText) els.waBannerText.textContent = 'WhatsApp disconnected';
    if (els.waBannerBtn) els.waBannerBtn.textContent = 'Reconnect';
  } else if (stateVal && stateVal !== 'READY') {
    els.waBanner.style.display = 'flex';
    els.waBanner.className = 'gpt-wa-banner info';
    if (els.waBannerText) els.waBannerText.textContent = st?.message || `WhatsApp: ${stateVal}…`;
    if (els.waBannerBtn) els.waBannerBtn.textContent = 'View';
  } else {
    els.waBanner.style.display = 'none';
  }
}

function gptSidebarEmptyHtml(q = '') {
  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    return `No chats matching “${esc(cleanQ)}”.<br><span style="opacity:.85;font-size:13px">Try another name, phone number, or keyword.</span>`;
  }
  if (store.sidebarListTab === 'imported') {
    return 'No imported chats yet.<br><span style="opacity:.85;font-size:13px">Tap <strong>Import chats</strong> to import a WhatsApp export.</span>';
  }
  if (!isWaUiReady()) {
    return 'WhatsApp isn’t linked.<br><button type="button" class="gpt-sidebar-qr-btn" id="gpt-btn-link-wa">Link WhatsApp (Scan QR)</button>';
  }
  return 'No WhatsApp chats synced yet.<br><span style="opacity:.85;font-size:13px">They appear here as sync progresses.</span>';
}

function renderChats() {
  const q = (els.chatFilter?.value || '').trim();
  const tab = store.sidebarListTab === 'chat' ? 'chat' : 'imported';
  const scopeKey = `${tab}|${q}`;
  if (state.chatListScopeKey !== scopeKey) {
    state.chatListScopeKey = scopeKey;
    state.chatListLimit = 150;
  }
  const tabChats = state.chats.filter((c) => {
    if (!c?.chatJid || c.chatJid === 'status@broadcast') return false;
    return sidebarTabOf(c) === tab;
  });
  const rows = (q
    ? filterAndRankChats({
      chats: tabChats,
      query: q,
      keywordHits: store._chatFilterKeywordHits || [],
      helpers: {
        titleFor: (c) => displayChatTitle(c.chatJid, c.chatName || c.chatJid),
        phoneLabelFor: (jid) => formatPhoneLikeName(jid),
      },
    })
    : tabChats.slice().sort((a, b) => (b.lastMessageTs || 0) - (a.lastMessageTs || 0))
  );
  state._renderedChatsTotal = rows.length;
  renderSidebarTabCounts();
  if (!rows.length) {
    els.chatList.innerHTML = `<div class="sidebar-empty">${gptSidebarEmptyHtml(q)}</div>`;
    delete els.chatList.dataset.fp;
    return;
  }
  const topRows = rows.slice(0, state.chatListLimit || 150);
  const fp = `${tab}|${q}|${state.chatListLimit}|${topRows.map((c) => `${c.chatJid}:${c.lastMessageTs}:${c.unreadCount || 0}`).join(',')}`;
  if (els.chatList.dataset.fp !== fp) {
    els.chatList.innerHTML = topRows.map((c) => chatRowHtml(c)).join('');
    els.chatList.dataset.fp = fp;
  }
  els.chatList.querySelectorAll('.chat-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.jid === state.activeChatJid);
  });
}

function openImportChats() {
  openOverlay('import');
  // Open the system file picker immediately; drop-zone remains for drag-and-drop.
  setTimeout(() => document.getElementById('file-input')?.click(), 0);
}

/** @deprecated Per-chat AI indexing toggle UX is inactive — see docs/agents/deprecated.md */
async function toggleChatAiIndex(jid, enabled) {
  try {
    const res = await fetch('/api/summaries/index-toggle', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ chatJid: jid, enabled: !!enabled }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not update AI indexing');
    const ch = state.chats.find((c) => c.chatJid === jid);
    if (ch) ch.indexOptedIn = !!enabled;
    renderChats();
  } catch (err) {
    alert(err.message || String(err));
  }
}

function paintWaMessages(jid, msgs, {
  forceScroll = false,
  focusMessageId = null,
  preferStart = null,
  preserveWindowEnd = null,
} = {}) {
  const awaiting = !msgs.length && state.chats.find((c) => c.chatJid === jid)?.awaitingSync;
  const emptyHtml = `<div class="empty-messages-state"><div class="empty-messages-title">No messages to show</div><div class="empty-messages-hint">${
    awaiting
      ? 'This chat is still waiting for WhatsApp history. Keep the app linked — new and synced messages will appear here.'
      : 'No messages in this chat yet.'
  }</div></div>`;
  paintChatTranscript(els.waView, msgs, jid, {
    forceScroll,
    focusMessageId,
    preferStart,
    preserveWindowEnd,
    emptyHtml,
  });
  if (focusMessageId) {
    const focusStr = String(focusMessageId);
    const cleanFocus = focusStr.replace(/^m/i, '');
    const target = [...els.waView.querySelectorAll('.bubble, .msg-block')].find((el) => {
      const mid = el.getAttribute('data-message-id') || '';
      const numId = el.getAttribute('data-id') || '';
      return mid === focusStr || mid === cleanFocus || numId === focusStr || numId === cleanFocus;
    });
    if (target) {
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 3500);
    }
  }
}

async function openChatTab(jid, name = '', { pushUrl = true, focusMessageId = null } = {}) {
  if (!jid) return;
  const row = state.chats.find((c) => c.chatJid === jid) || { chatJid: jid };
  const wantTab = sidebarTabOf(row);
  if ((wantTab === 'imported' || wantTab === 'chat') && wantTab !== store.sidebarListTab) {
    setSidebarListTab(wantTab, { pin: false });
  }
  const title = name || displayChatTitle(jid, state.chats.find((c) => c.chatJid === jid)?.chatName || jid);
  ensureTab({ kind: 'chat', jid, name: title });
  state.activeChatJid = jid;
  store.activeChat = jid;
  store.activeChatLinkedJids = [jid];
  void refreshActiveChatLinkedJids(jid);
  state.conversationId = null;
  state.scopeChatJid = null;
  clearReplyTarget();
  clearEditTarget();
  setMode('chat');
  refreshStreamingUi();
  els.title.textContent = title;
  const headAvatar = document.getElementById('gpt-head-avatar');
  if (headAvatar) {
    headAvatar.hidden = false;
    const initial = (title || '?').trim().charAt(0).toUpperCase() || '?';
    const rowForAvatar = state.chats.find((c) => c.chatJid === jid);
    if (rowForAvatar?.hasAvatar) {
      const rev = rowForAvatar.avatarRev ? `?v=${encodeURIComponent(rowForAvatar.avatarRev)}` : '';
      headAvatar.innerHTML = `<img src="/api/chats/${encodeURIComponent(jid)}/avatar${rev}" alt="" onerror="this.remove()"><span>${initial}</span>`;
    } else {
      headAvatar.innerHTML = `<span>${initial}</span>`;
    }
  }
  // Clear the unread badge immediately (server /seen also clears live + persisted counts).
  const openedRow = state.chats.find((c) => c.chatJid === jid);
  if (openedRow && openedRow.unreadCount) openedRow.unreadCount = 0;
  store.chatData = state.chats;
  renderTabs();
  renderChats();
  closeThreadSearch();
  if (pushUrl) history.replaceState(null, '', `/gpt?chat=${encodeURIComponent(jid)}`);
  if (matchMedia('(max-width: 820px)').matches) els.app.classList.add('chats-hidden');

  const focusStr = focusMessageId != null ? String(focusMessageId) : '';
  const cleanFocus = focusStr ? focusStr.replace(/^m/i, '') : '';
  store.activeFocusMessageId = focusStr || null;
  if (!focusStr) {
    store.chatMessagesOffset = 0;
    store.chatHasMoreLocal = true;
    store.chatLoadingOlder = false;
    store.chatOldestAnchorTs = null;
    // Do not treat the open→bottom scroll as "user scrolled up" (that loads the oldest page).
    store.gptWaOlderScrollArmed = false;
  }
  if (focusStr) {
    const cached = state.chatMessages.get(jid);
    const hasFocus = Array.isArray(cached) && cached.some(
      (m) => {
        const mid = String(m.messageId || m.key?.id || '');
        const numId = String(m.id || '');
        return mid === focusStr || mid === cleanFocus || numId === focusStr || numId === cleanFocus;
      },
    );
    if (hasFocus) {
      paintWaMessages(jid, cached, { forceScroll: false, focusMessageId: focusStr });
    } else {
      els.waView.innerHTML = '<div class="gpt-wa-loading">Loading message…</div>';
    }
  } else if (state.chatMessages.has(jid)) {
    paintWaMessages(jid, state.chatMessages.get(jid), { forceScroll: true });
  } else {
    els.waView.innerHTML = '<div class="gpt-wa-loading">Loading messages…</div>';
    // Electron: paint durable cache while network fetch is in flight.
    if (isDesktopApp()) {
      void loadCachedMessages(jid).then((cached) => {
        if (!cached?.length || state.activeChatJid !== jid || state.chatMessages.has(jid)) return;
        state.chatMessages.set(jid, cached);
        paintWaMessages(jid, cached, { forceScroll: true });
      });
    }
  }
  // Soft prioritize recent pending media; earlier opens stay on the priority stack.
  if (jid && !String(jid).endsWith('@imported')) {
    void priorityLoadChat(jid, {
      alertResult: false,
      recentOnly: true,
      skipUiRefresh: true,
    }).catch(() => {});
  }
  try {
    const msgUrl = desktopOpenChatFetchUrl(jid, { focusStr, cleanFocus });
    const res = await fetch(msgUrl, { headers: authHeaders() });
    const msgs = res.ok ? await res.json() : [];
    const list = Array.isArray(msgs) ? msgs : [];
    state.chatMessages.set(jid, list);
    if (isDesktopApp() && list.length) void saveCachedMessages(jid, list);
    if (!focusStr && list.length) {
      const sorted = [...list].sort((a, b) => (messageTimestampToDate(a.timestamp)?.getTime() ?? 0) - (messageTimestampToDate(b.timestamp)?.getTime() ?? 0));
      store.chatOldestAnchorTs = sorted[0]?.timestamp ?? null;
      store.chatMessagesOffset = list.length;
      const openLimit = isDesktopApp() ? Math.min(60, INITIAL_CHAT_MESSAGES_LIMIT) : INITIAL_CHAT_MESSAGES_LIMIT;
      const chRow = state.chats.find((c) => c.chatJid === jid);
      if (typeof chRow?.messageCount === 'number') {
        store.chatHasMoreLocal = list.length < chRow.messageCount;
      } else {
        store.chatHasMoreLocal = list.length >= openLimit;
      }
    }
    if (state.activeChatJid === jid) {
      paintWaMessages(jid, list, { forceScroll: !focusStr, focusMessageId: focusStr || null });
      triggerDeferredSenderResolution(jid, list);
    }
    fetch(`/api/chats/${encodeURIComponent(jid)}/seen`, {
      method: 'POST', headers: authHeaders(), body: '{}',
    }).catch(() => {});
  } catch {
    if (state.activeChatJid === jid) {
      els.waView.innerHTML = '<div class="empty-messages-state"><div class="empty-messages-title">Could not load messages</div></div>';
    }
  }
  syncWaComposerUi();
  document.getElementById('msg-text')?.focus?.();
}
if (typeof window !== 'undefined') window.openChatTab = openChatTab;

async function loadOlderWaChatPage() {
  const jid = state.activeChatJid;
  if (!jid || store.chatLoadingOlder || store.activeFocusMessageId || !store.chatHasMoreLocal) return;
  store.chatLoadingOlder = true;
  try {
    const slim = isDesktopApp() ? '&slim=1' : '';
    const res = await fetch(
      `/api/messages?chatJid=${encodeURIComponent(jid)}&limit=${CHAT_PAGE}&offset=${store.chatMessagesOffset || 0}${slim}`,
      { headers: authHeaders() },
    );
    const rows = res.ok ? await res.json() : [];
    if (state.activeChatJid !== jid || !Array.isArray(rows) || !rows.length) {
      if (state.activeChatJid === jid) store.chatHasMoreLocal = false;
      return;
    }
    const existing = state.chatMessages.get(jid) || [];
    const seenIds = new Set(existing.map((m) => m.messageId || String(m.id)));
    const fresh = rows.filter((m) => !seenIds.has(m.messageId || String(m.id)));
    if (!fresh.length) {
      store.chatHasMoreLocal = false;
      return;
    }
    const sortedAsc = [...fresh].sort((a, b) => (messageTimestampToDate(a.timestamp)?.getTime() ?? 0) - (messageTimestampToDate(b.timestamp)?.getTime() ?? 0));
    const merged = [...sortedAsc, ...existing];
    state.chatMessages.set(jid, merged);
    // Keep the newly prepended page + prior window mounted so scroll-up history stays visible.
    paintWaMessages(jid, merged, {
      forceScroll: false,
      preferStart: 0,
      preserveWindowEnd: Math.min(merged.length, sortedAsc.length + INITIAL_CHAT_MESSAGES_LIMIT),
    });
    triggerDeferredSenderResolution(jid, fresh);
    store.chatMessagesOffset = (store.chatMessagesOffset || 0) + rows.length;
    store.chatOldestAnchorTs = sortedAsc[0]?.timestamp ?? store.chatOldestAnchorTs;
    if (rows.length < CHAT_PAGE) store.chatHasMoreLocal = false;
    const ch = state.chats.find((c) => c.chatJid === jid);
    if (ch && typeof ch.messageCount === 'number' && store.chatMessagesOffset >= ch.messageCount) {
      store.chatHasMoreLocal = false;
    }
  } catch { /* ignore */ } finally {
    store.chatLoadingOlder = false;
  }
}

async function openConversation(id, { pushUrl = true } = {}) {
  let data;
  try {
    const res = await fetch(`/api/gpt/conversations/${encodeURIComponent(id)}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(res.status === 404 ? 'This conversation could not be found.' : 'Could not load this conversation.');
    data = await res.json();
  } catch (err) {
    // Keep the requested tab and its saved ID so a transient API failure does
    // not replace the conversation with a blank draft. Selecting the tab again
    // retries the fetch.
    state.conversationId = id;
    state.activeChatJid = null;
    store.activeChat = null;
    setMode('gpt');
    refreshStreamingUi();
    els.title.textContent = 'Chat';
    els.thread.innerHTML = `<div class="gpt-msg gpt-error">${esc(err.message || 'Could not load this conversation.')}</div>`;
    renderTabs();
    if (pushUrl) history.replaceState(null, '', `/gpt?c=${encodeURIComponent(id)}`);
    return;
  }
  state.conversationId = id;
  state.activeChatJid = null;
  store.activeChat = null;
  clearReplyTarget();
  clearEditTarget();
  state.pins = (data.conversation?.pins || []).map((p) => ({ ...p, saved: true }));
  state.scopeChatJid = data.conversation?.chatJid
    || (state.pins.length === 1 ? state.pins[0].chatJid : null);
  ensureTab({
    kind: 'gpt',
    id,
    ...(state.scopeChatJid ? { scopeChatJid: state.scopeChatJid } : {}),
    ...(data.conversation?.title ? { name: data.conversation.title } : {}),
  });
  // Drop empty draft tab when focusing a real GPT thread (Cursor-like).
  if (state.openTabs.some((t) => t.kind === 'draft' && !t.scopeChatJid) && state.openTabs.length > 1) {
    // Keep Ask AI drafts for other chats; only discard the generic blank draft.
    state.openTabs = state.openTabs.filter((t) => t.kind !== 'draft' || t.scopeChatJid);
    persistTabs();
  }
  state.model = data.conversation?.model || null;
  state.modelDirty = false;
  renderModelLabel();
  els.title.textContent = data.conversation?.title || 'Chat';
  if (state.scopeChatJid) {
    const rawScopeName = state.pins.find((p) => p.chatJid === state.scopeChatJid)?.chatName;
    const scopeName = resolveChatDisplayName(state.scopeChatJid, rawScopeName);
    els.input.placeholder = `Ask about ${scopeName}…  (@ to add a chat, / for a skill)`;
  } else {
    els.input.placeholder = 'Ask anything, @ a chat, or / a skill';
  }
  setMode('gpt');
  renderMessages(data.messages || []);
  const pendingStream = activeStreams.get(id);
  if (pendingStream?.live?.wrap) {
    els.thread.appendChild(pendingStream.live.wrap);
    els.empty.hidden = true;
  }
  refreshStreamingUi();
  renderPills();
  renderTabs();
  renderThreads();
  renderChats();
  closeThreadSearch();
  if (pushUrl) history.replaceState(null, '', `/gpt?c=${encodeURIComponent(id)}`);
  if (matchMedia('(max-width: 820px)').matches) els.app.classList.add('chats-hidden');
}

function newChat() {
  state.conversationId = null;
  state.activeChatJid = null;
  store.activeChat = null;
  state.scopeChatJid = null;
  clearReplyTarget();
  clearEditTarget();
  ensureTab({ kind: 'draft' });
  state.pins = [];
  els.thread.innerHTML = '';
  els.title.textContent = 'New chat';
  els.empty.hidden = false;
  els.input.placeholder = 'Ask anything, @ a chat, or / a skill';
  setMode('gpt');
  refreshStreamingUi();
  history.replaceState(null, '', '/gpt');
  // Keep the current pick for the new thread (Cursor does the same); it is sent with the first message.
  state.modelDirty = !!state.model;
  renderModelLabel();
  renderPills();
  renderTabs();
  renderThreads();
  renderChats();
  els.input.focus();
}

async function executeGlobalAskAiSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  newChat();
  state.turnPins = [];
  state.pins = [];
  renderPills();
  if (els.input) {
    els.input.value = q;
    autosize();
  }
  if (els.globalSearchInput) {
    els.globalSearchInput.value = '';
  }
  await send();
}

/* ── Message rendering ────────────────────────────────────────────── */

function sourceCards(sources = []) {
  if (!sources.length) return '';
  const who = [...new Set(sources.map((s) => s.chatName).filter(Boolean))].slice(0, 2).join(', ');
  return `<details class="gpt-sources-wrap"><summary>${sources.length} source${sources.length === 1 ? '' : 's'}${who ? ` · ${esc(who)}` : ''}</summary>
    <div class="gpt-sources">${sources.map((s, i) => {
    const chatPart = (s.chatName && s.chatName !== s.sender) ? s.chatName : '';
    const metaText = [s.sender, chatPart, fmtTs(s.timestamp)].filter(Boolean).join(' · ');
    return `
    <button type="button" class="gpt-source" data-ref="${escAttr(String(s.ref || '').replace(/^m/, ''))}" data-msg-id="${escAttr(s.messageId || '')}" data-chat-jid="${escAttr(s.chatJid || '')}" data-chat-name="${escAttr(s.chatName || '')}" title="View in chat">
      <span class="n">${i + 1}</span>
      <span class="meta">${esc(metaText)}</span>
      <span class="txt">${esc(String(s.text || '').slice(0, 180))}</span>
      <span class="gpt-source-jump-hint">View in chat →</span>
    </button>`;
  }).join('')}</div></details>`;
}

function skillChoicesHtml(choices = [], followUpPrompt = null) {
  if (!choices.length) return '';
  const lead = followUpPrompt
    ? `<p class="gpt-skill-followup">${esc(followUpPrompt)}</p>`
    : '';
  return `${lead}<div class="gpt-skill-choices">${choices.map((c) =>
    `<button type="button" class="chip" data-skill-choice="${escAttr(c.message)}">${esc(c.label)}</button>`).join('')}</div>`;
}

function skillSendHtml(skillRun, expenseDiff = null) {
  if (!skillRun) return '';
  if (skillRun.status === 'sent') return '<p class="gpt-skill-sent">Sent to the WhatsApp chat.</p>';
  if (!skillRun.canSend || !skillRun.id) return '';
  // Live WhatsApp only — imported archives have nowhere to post.
  const jid = skillRun.chatJid || expenseDiff?.chatJid || '';
  if (String(jid).endsWith('@imported')) return '';
  return `<button type="button" class="gpt-skill-send" data-send-skill-run="${escAttr(skillRun.id)}">Send report to the chat</button>`;
}

function stepsHtml(steps = [], open = false) {
  if (!steps.length) return '';
  const label = steps.length === 1 ? steps[0] : `${steps.length} steps`;
  return `<details class="gpt-steps"${open ? ' open' : ''}><summary>${esc(label)}</summary>
    <ul>${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></details>`;
}

function renderA2UiMediaDeck(sources = []) {
  if (!sources || !sources.length) return '';
  const mediaSources = sources.filter((s) => s && (s.mediaType || s.hasMediaFile || s.mediaAiIndex));
  if (!mediaSources.length) return '';

  const cardsHtml = mediaSources.map((s) => {
    const isImage = s.mediaType === 'image' || s.mediaType === 'sticker';
    const isPdf = s.mediaType === 'document' || String(s.text || '').toLowerCase().includes('.pdf');
    const hasMedia = Boolean(s.hasMediaFile);
    const mediaUrl = s.messageId && hasMedia ? `/api/message-media?messageId=${encodeURIComponent(s.messageId)}` : '';

    let ocrSnippet = s.mediaAiIndex || '';
    if (!ocrSnippet && s.text && s.text.startsWith('[')) {
      ocrSnippet = s.text.replace(/^\[[\w\s]+\]\s*/, '');
    }
    const snippetClean = ocrSnippet ? esc(ocrSnippet.slice(0, 160)) : '';

    const canEnlarge = hasMedia && mediaUrl && (isImage || isPdf);
    const previewHtml = isImage && hasMedia && mediaUrl
      ? `<div class="a2ui-thumb-wrap a2ui-thumb-clickable" data-media-url="${escAttr(mediaUrl)}" data-media-type="image" data-caption="${escAttr(s.chatName || '')}" title="Click to enlarge image">
          <img src="${escAttr(mediaUrl)}" alt="Media preview" class="a2ui-thumb" loading="lazy" decoding="async" />
          <span class="a2ui-badge-pill">OCR Ready</span>
         </div>`
      : `<div class="a2ui-thumb-wrap a2ui-doc-icon${canEnlarge ? ' a2ui-thumb-clickable' : ''}" ${canEnlarge ? `data-media-url="${escAttr(mediaUrl)}" data-media-type="${isPdf ? 'pdf' : 'doc'}" data-caption="${escAttr(s.chatName || s.text || 'Document')}" title="Click to enlarge ${isPdf ? 'PDF' : 'document'}"` : ''}>
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
            <line x1="16" y1="13" x2="8" y2="13"></line>
            <line x1="16" y1="17" x2="8" y2="17"></line>
            <polyline points="10 9 9 9 8 9"></polyline>
          </svg>
          <span class="a2ui-badge-pill">${isPdf ? 'PDF' : (hasMedia ? 'Media' : 'Pending')}</span>
         </div>`;

    const itemMsgId = s.messageId || String(s.ref || '').replace(/^m/, '');

    return `
      <div class="a2ui-media-card" data-ref="${escAttr(String(s.ref || '').replace(/^m/, ''))}" data-msg-id="${escAttr(itemMsgId)}" data-chat-jid="${escAttr(s.chatJid || '')}" data-chat-name="${escAttr(s.chatName || '')}">
        ${previewHtml}
        <div class="a2ui-card-body">
          <div class="a2ui-card-meta">
            <span class="a2ui-meta-chat">${esc(s.chatName || s.chatJid || 'Chat')}</span>
            <span class="a2ui-meta-date">${esc(fmtTs(s.timestamp))}</span>
          </div>
          ${snippetClean ? `<div class="a2ui-ocr-snippet" title="${escAttr(ocrSnippet)}"><span class="a2ui-ocr-tag">OCR</span> ${snippetClean}</div>` : ''}
          <div class="a2ui-actions">
            <button type="button" class="a2ui-btn a2ui-btn-jump" data-chat-jid="${escAttr(s.chatJid || '')}" data-chat-name="${escAttr(s.chatName || '')}" data-msg-id="${escAttr(itemMsgId)}">View in Chat</button>
            ${hasMedia && mediaUrl
              ? `<a href="${escAttr(mediaUrl)}" download class="a2ui-btn a2ui-btn-download" title="Download media">Download</a>`
              : (s.messageId ? `<button type="button" class="a2ui-btn a2ui-btn-fetch" data-msg-id="${escAttr(s.messageId)}" data-chat-jid="${escAttr(s.chatJid || '')}">Download</button>` : '')
            }
          </div>
        </div>
      </div>
    `;
  }).join('');

  return `
    <div class="a2ui-media-deck-container">
      <div class="a2ui-deck-header">
        <span class="a2ui-deck-title">Media & Documents Found (${mediaSources.length})</span>
      </div>
      <div class="a2ui-media-deck">${cardsHtml}</div>
    </div>
  `;
}

function assistantHtml(m) {
  const p = m.payload || {};
  const model = p.model?.model ? `<span class="gpt-msg-model" title="${escAttr(`${p.model.provider} · ${p.model.model}`)}">${esc(shortModel(p.model.model))}</span>` : '';
  const interrupted = p.stopped || p.error
    ? `<p class="muted">${esc(p.stopped ? 'Stopped.' : p.error)}</p>`
    : '';
  return `<div class="gpt-msg gpt-assistant">
    ${stepsHtml(p.steps || [], !!(p.stopped || p.error))}
    <div class="gpt-md">${renderMarkdown(m.content, p.refs || {})}</div>
    ${renderA2UiMediaDeck(p.sources || [])}
    ${interrupted}
    ${p.expenseDiff ? renderExpenseDiff(p.expenseDiff) : ''}
    ${skillChoicesHtml(p.choices, p.followUpPrompt || null)}
    ${skillSendHtml(p.skillRun, p.expenseDiff)}
    <div class="gpt-msg-foot">${sourceCards(p.sources || [])}${model}</div>
  </div>`;
}

function userHtml(m) {
  const mentions = m.payload?.mentions || [];
  const chips = mentions.length
    ? `<div class="gpt-user-ctx">${mentions.map((p) => `<span class="pill">@${esc(p.chatName || p.chatJid)}</span>`).join('')}</div>`
    : '';
  return `<div class="gpt-msg gpt-user">${chips}<div class="bubble">${esc(m.content).replace(/\n/g, '<br>')}</div></div>`;
}

function renderMessages(messages) {
  els.empty.hidden = messages.length > 0;
  els.thread.innerHTML = messages.map((m) => (m.role === 'assistant' ? assistantHtml(m) : userHtml(m))).join('');
  scrollToBottom(true);
}

function nearBottom() {
  const s = els.scroll;
  return s.scrollHeight - s.scrollTop - s.clientHeight < 120;
}

function scrollToBottom(force = false) {
  if (force || nearBottom()) els.scroll.scrollTop = els.scroll.scrollHeight;
}

/* ── Model picker ─────────────────────────────────────────────────── */

function shortModel(id) {
  return String(id || '').replace(/^[^/]+\//, '').replace(/:free$/, '').replace(/-latest$/, '');
}

function modelKey(provider, model) { return `${provider}/${model}`; }

function providerName(id) {
  return state.catalog?.providers.find((p) => p.id === id)?.name || id;
}

async function loadModels() {
  try {
    const res = await fetch('/api/gpt/models', { headers: authHeaders() });
    state.catalog = await res.json();
  } catch { state.catalog = null; }
  renderModelLabel();
  if (!els.modelMenu.hidden) renderModelMenu();
}

function renderModelLabel() {
  const def = state.catalog?.default;
  if (state.model) {
    els.modelLabel.textContent = shortModel(state.model.model);
    els.modelBtn.title = `${providerName(state.model.provider)} · ${state.model.model} (this thread)`;
    if (els.model) els.model.textContent = `${providerName(state.model.provider)} · ${shortModel(state.model.model)}`;
  } else {
    els.modelLabel.textContent = 'Auto';
    els.modelBtn.title = def ? `Auto — uses your default: ${providerName(def.provider)} · ${def.model}` : 'Auto';
    if (els.model) els.model.textContent = def ? `Auto · ${shortModel(def.model)}` : '';
  }
}

function setModel(selection) {
  state.model = selection;
  state.modelDirty = true;
  renderModelLabel();
}

function toggleHidden(key) {
  if (state.hiddenModels.has(key)) state.hiddenModels.delete(key);
  else state.hiddenModels.add(key);
  localStorage.setItem(HIDDEN_MODELS_KEY, JSON.stringify([...state.hiddenModels]));
  renderModelMenu();
}

function renderModelMenu() {
  const cat = state.catalog;
  if (!cat) { els.modelList.innerHTML = '<div class="gpt-model-empty">Could not load models.</div>'; return; }
  const q = els.modelFilter.value.trim().toLowerCase();
  const manage = state.manageModels;
  els.modelManage.classList.toggle('on', manage);
  els.modelManage.textContent = manage ? 'Done' : 'Manage';

  const selectedKey = state.model ? modelKey(state.model.provider, state.model.model) : null;
  let html = '';
  if (!q) {
    html += `<button type="button" class="gpt-model-opt${state.model ? '' : ' on'}" data-auto="1" role="option">
      <span class="chk">${state.model ? '' : '✓'}</span>
      <span class="nm">Auto</span>
      <span class="sub">${esc(providerName(cat.default.provider))} · ${esc(shortModel(cat.default.model))}</span>
    </button>`;
  }
  const providers = [...cat.providers].sort((a, b) => Number(b.configured) - Number(a.configured));
  for (const p of providers) {
    const rows = p.models.filter((m) => {
      const hidden = state.hiddenModels.has(modelKey(p.id, m));
      if (hidden && !manage) return false;
      return !q || m.toLowerCase().includes(q) || p.name.toLowerCase().includes(q);
    });
    if (!rows.length && !(manage && !q)) continue;
    const tag = p.id === 'ollama' ? 'local' : p.free ? 'free tier' : 'paid';
    html += `<div class="gpt-model-group">
      <div class="gpt-model-group-head">
        <span class="gname">${esc(p.name)}</span>
        <span class="gtag">${tag}</span>
        ${p.configured ? '' : `<button type="button" class="gkey" data-addkey="${escAttr(p.id)}">Add API key</button>`}
      </div>
      <div class="gpt-model-keyrow" data-keyrow="${escAttr(p.id)}" hidden>
        <input type="password" placeholder="${esc(p.name)} API key" autocomplete="off" data-keyinput="${escAttr(p.id)}">
        <button type="button" data-savekey="${escAttr(p.id)}">Save</button>
      </div>`;
    const sorted = p.id === 'ollama' && Array.isArray(p.installedModels)
      ? [...rows].sort((a, b) => Number(ollamaLocalHas(b, p.installedModels)) - Number(ollamaLocalHas(a, p.installedModels)))
      : rows;
    for (const m of sorted) {
      const key = modelKey(p.id, m);
      const hidden = state.hiddenModels.has(key);
      const on = key === selectedKey;
      const downloading = p.id === 'ollama' && state.downloadingModels.has(m);
      const needsDownload = p.id === 'ollama' && p.configured
        && Array.isArray(p.installedModels) && !ollamaLocalHas(m, p.installedModels);
      const pending = needsDownload || downloading;
      html += `<button type="button" class="gpt-model-opt${on ? ' on' : ''}${p.configured ? '' : ' off'}${pending ? ' not-installed' : ''}${hidden ? ' hidden-model' : ''}"
          role="option" data-provider="${escAttr(p.id)}" data-model="${escAttr(m)}"${pending ? ' data-needs-download="1"' : ''} ${p.configured || manage ? '' : 'disabled'}>
        <span class="chk">${on ? '✓' : ''}</span>
        <span class="nm">${esc(shortModel(m))}</span>
        <span class="sub">${esc(m !== shortModel(m) ? m : '')}</span>
        ${downloading && !manage ? '<span class="dl busy">Downloading…</span>' : ''}
        ${needsDownload && !downloading && !manage ? `<span class="dl" data-download-model="${escAttr(m)}">Download</span>` : ''}
        ${manage ? `<span class="eye" data-eye="${escAttr(key)}" title="${hidden ? 'Show in list' : 'Hide from list'}">${hidden ? 'Hidden' : 'Shown'}</span>` : ''}
      </button>`;
    }
    html += '</div>';
  }
  els.modelList.innerHTML = html || '<div class="gpt-model-empty">No models match.</div>';
}

function openModelMenu(open) {
  els.modelMenu.hidden = !open;
  els.modelBtn.classList.toggle('open', open);
  if (open) {
    if (!state.catalog) void loadModels();
    renderModelMenu();
    els.modelFilter.value = '';
    els.modelFilter.focus();
  } else {
    state.manageModels = false;
  }
}

async function saveProviderKey(provider, apiKey) {
  const res = await fetch('/api/gpt/models/key', {
    method: 'PUT', headers: authHeaders(), body: JSON.stringify({ provider, apiKey }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Could not save key');
  }
  await loadModels();
  renderModelMenu();
}

/* ── Pills + @mentions ────────────────────────────────────────────── */

function renderPills() {
  els.pills.innerHTML = state.pins.map((p, i) => {
    const name = resolveChatDisplayName(p.chatJid, p.chatName);
    return `
    <span class="pill" title="${escAttr(p.chatJid)}">@${esc(name || p.chatJid)}
      <button type="button" data-unpin="${i}" aria-label="Remove">×</button></span>`;
  }).join('');
  els.pills.hidden = state.pins.length === 0;
}

async function unpin(index) {
  const [removed] = state.pins.splice(index, 1);
  if (removed?.chatJid && removed.chatJid === state.scopeChatJid) {
    state.scopeChatJid = state.pins[0]?.chatJid || null;
  }
  renderPills();
  renderChats();
  if (removed?.saved && state.conversationId) {
    await fetch(`/api/gpt/conversations/${encodeURIComponent(state.conversationId)}/pins`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ pins: state.pins.filter((p) => p.saved) }),
    }).catch(() => {});
  }
}

function addPin(item) {
  if (!item?.chatJid || state.pins.some((p) => p.chatJid === item.chatJid)) return;
  state.pins.push({ type: 'chat', chatJid: item.chatJid, chatName: item.chatName });
  renderPills();
  renderChats();
}

function slashQuery() {
  const before = els.input.value.slice(0, els.input.selectionStart);
  const m = before.match(/(^|\s)\/([^\s]*)$/);
  if (!m) return null;
  const query = m[2];
  return { query, start: before.length - query.length - 1 };
}

function mentionQuery() {
  const el = els.input;
  const before = el.value.slice(0, el.selectionStart);
  const m = before.match(/(^|\s)@([^\s@]{0,40})$/);
  return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
}

async function updateSkills() {
  const sq = slashQuery();
  if (!sq) return closeMention();
  state.mention.kind = 'skill';
  state.mention.ctrl?.abort();
  const ctrl = new AbortController();
  state.mention.ctrl = ctrl;
  try {
    const res = await fetch(`/api/skills?q=${encodeURIComponent(sq.query)}`, { headers: authHeaders(), signal: ctrl.signal });
    const data = await res.json();
    state.mention.items = data.items || [];
  } catch (err) {
    if (err.name === 'AbortError') return;
    state.mention.items = [];
  }
  state.mention.index = 0;
  state.mention.open = true;
  renderMention();
}

async function updateComposerAssist() {
  if (slashQuery()) return updateSkills();
  return updateMention();
}

async function updateMention() {
  const mq = mentionQuery();
  if (!mq) return closeMention();
  state.mention.kind = 'chat';
  state.mention.ctrl?.abort();
  const ctrl = new AbortController();
  state.mention.ctrl = ctrl;
  try {
    const res = await fetch(`/api/gpt/mentions?q=${encodeURIComponent(mq.query)}`, { headers: authHeaders(), signal: ctrl.signal });
    const data = await res.json();
    state.mention.items = data.items || [];
  } catch (err) {
    if (err.name === 'AbortError') return;
    state.mention.items = [];
  }
  state.mention.index = 0;
  state.mention.open = true;
  renderMention();
}

function renderMention() {
  const { items, index, kind } = state.mention;
  els.mention.hidden = !state.mention.open;
  const empty = kind === 'skill' ? 'No matching skills' : 'No matching chats';
  els.mention.innerHTML = items.length
    ? items.map((c, i) => (kind === 'skill'
      ? `<div class="opt${i === index ? ' on' : ''}" role="option" data-i="${i}">
          <span class="nm">${esc(c.name)}</span>
          <span class="sub">/${esc(c.path)} · ${esc(c.kind)}</span></div>`
      : `<div class="opt${i === index ? ' on' : ''}" role="option" data-i="${i}">
          <span class="nm">${esc(c.chatName)}</span>
          <span class="sub">${c.messageCount} ${c.messageCount === 1 ? 'msg' : 'msgs'}${c.lastMessageTs ? ` · ${esc(fmtTs(c.lastMessageTs))}` : ''}</span></div>`)).join('')
    : `<div class="opt muted">${empty}</div>`;
}

function closeMention() {
  state.mention.open = false;
  els.mention.hidden = true;
}

function pickMention(i) {
  const item = state.mention.items[i];
  if (!item) return closeMention();
  if (state.mention.kind === 'skill') {
    const sq = slashQuery();
    const el = els.input;
    const insert = `/${item.path} `;
    if (sq) {
      el.value = el.value.slice(0, sq.start) + insert + el.value.slice(el.selectionStart);
      el.selectionStart = el.selectionEnd = sq.start + insert.length;
    } else {
      const pad = el.value && !/\s$/.test(el.value) ? ' ' : '';
      el.value = `${el.value}${pad}${insert}`;
      el.selectionStart = el.selectionEnd = el.value.length;
    }
    closeMention();
    autosize();
    els.input.focus();
    return;
  }
  const mq = mentionQuery();
  if (mq) {
    const el = els.input;
    el.value = el.value.slice(0, mq.start) + el.value.slice(el.selectionStart);
    el.selectionStart = el.selectionEnd = mq.start;
  }
  addPin(item);
  closeMention();
  autosize();
  els.input.focus();
}

/* ── Streaming turn ───────────────────────────────────────────────── */

function setStreaming(on) {
  els.app.classList.toggle('is-streaming', on);
  els.send.title = on ? 'Stop' : 'Send';
}

function activeStreamKey() {
  if (state.activeChatJid) return null;
  return state.conversationId || DRAFT;
}

function refreshStreamingUi() {
  const key = activeStreamKey();
  const stream = key ? activeStreams.get(key) : null;
  state.streaming = stream || null;
  setStreaming(!!stream);
  if (els.send) {
    els.send.setAttribute('aria-label', stream ? 'Stop' : 'Send');
    els.send.title = stream ? 'Stop' : 'Send';
  }
}

function abortStream() {
  const key = activeStreamKey();
  if (!key) return;
  const stream = activeStreams.get(key);
  if (!stream) return;
  stream.ctrl.abort();
  activeStreams.delete(key);
  stream.live?.wrap?.classList.remove('live');
  refreshStreamingUi();
}

function liveBubble() {
  const wrap = document.createElement('div');
  wrap.className = 'gpt-msg gpt-assistant live';
  wrap.innerHTML = `<details class="gpt-steps" open><summary>Thinking…</summary><ul></ul></details>
    <div class="gpt-md"><span class="caret"></span></div>`;
  els.thread.appendChild(wrap);
  return {
    wrap,
    summary: wrap.querySelector('summary'),
    list: wrap.querySelector('ul'),
    md: wrap.querySelector('.gpt-md'),
    text: '',
    frame: 0,
  };
}

/** Keep the steps and partial answer on screen when a turn is stopped or fails. */
function freezeLive(live, note) {
  if (!live?.wrap) return;
  if (live.frame) cancelAnimationFrame(live.frame);
  live.frame = 0;
  live.wrap.classList.remove('live');
  const steps = [...(live.list?.querySelectorAll('li') || [])];
  if (!steps.length) live.wrap.querySelector('.gpt-steps')?.remove();
  else if (live.summary) live.summary.textContent = steps.length === 1 ? steps[0].textContent : `${steps.length} steps`;
  live.md.innerHTML = `${live.text ? renderMarkdown(live.text) : ''}<p class="muted">${esc(note)}</p>`;
}

function paintLive(live) {
  if (live.frame) return;
  live.frame = requestAnimationFrame(() => {
    live.frame = 0;
    live.md.innerHTML = `${renderMarkdown(live.text)}<span class="caret"></span>`;
    if (activeStreamKey() === live.conversationId) scrollToBottom();
  });
}

async function send(textOverride = null) {
  if (activeStreams.has(activeStreamKey())) { abortStream(); return; }
  const text = String(textOverride ?? els.input.value).trim();
  if (!text) return;
  closeMention();
  els.input.value = '';
  autosize();
  els.empty.hidden = true;

  if (els.thread.children.length === 1 && els.thread.firstElementChild?.classList.contains('gpt-error')) {
    els.thread.innerHTML = '';
  }
  // @mentions apply to this message only (unsaved pills). The thread home chat stays as saved scope.
  const mentions = state.pins.filter((p) => !p.saved).map((p) => ({ type: 'chat', chatJid: p.chatJid, chatName: p.chatName }));
  els.thread.insertAdjacentHTML('beforeend', userHtml({ content: text, payload: { mentions } }));
  state.pins = state.pins.filter((p) => p.saved);
  renderPills();
  const live = liveBubble();
  scrollToBottom(true);

  const isNewConversation = !state.conversationId;
  if (isNewConversation) {
    // Give this turn a durable tab identity before the network request starts.
    // Navigation can abort the stream at any point, including before the
    // server's first SSE event reaches the browser.
    const draftKey = activeTabKey();
    const scopeChatJid = state.scopeChatJid || null;
    let draftIdx = state.openTabs.findIndex((t) => tabKey(t) === draftKey);
    if (draftIdx < 0 && scopeChatJid) {
      draftIdx = state.openTabs.findIndex((t) => t.kind === 'draft' && t.scopeChatJid === scopeChatJid);
    }
    const draftTab = draftIdx >= 0 ? state.openTabs[draftIdx] : null;
    state.conversationId = crypto.randomUUID();
    const nextTab = {
      kind: 'gpt',
      id: state.conversationId,
      ...(scopeChatJid || draftTab?.scopeChatJid
        ? { scopeChatJid: scopeChatJid || draftTab.scopeChatJid }
        : {}),
      ...(draftTab?.name ? { name: draftTab.name } : {}),
    };
    if (draftIdx >= 0) state.openTabs[draftIdx] = nextTab;
    else ensureTab(nextTab);
    persistTabs();
    history.replaceState(null, '', `/gpt?c=${encodeURIComponent(state.conversationId)}`);
    renderTabs();
  }
  const conversationId = state.conversationId;
  live.conversationId = conversationId;
  const ctrl = new AbortController();
  const stream = { ctrl, conversationId, live };
  activeStreams.set(conversationId, stream);
  state.streaming = stream;
  refreshStreamingUi();
  const steps = [];

  try {
    const res = await fetch('/api/gpt/chat', {
      method: 'POST',
      headers: authHeaders(),
      signal: ctrl.signal,
      body: JSON.stringify({
        message: text,
        conversationId: state.conversationId || undefined,
        createConversationIfMissing: true,
        scopeChatJid: state.scopeChatJid || undefined,
        mentions,
        ...(state.modelDirty ? { model: state.model } : {}),
        installId: window.SearchableAccount?.getInstallId?.(),
      }),
    });
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      const data = await res.json();
      live.wrap.remove();
      if (activeStreamKey() !== conversationId) return;
      if (res.status === 402 || data.code === 'trial_expired' || data.code === 'account_required') {
        renderPaywall(data);
      } else {
        showError(data.error || 'Request failed', data.code, data.model);
      }
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let done = null;
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() || '';
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        if (ev.type === 'status') {
          live.summary.textContent = ev.text;
        } else if (ev.type === 'conversation') {
          // Persist the new thread as soon as the server creates it. A slash
          // command may still be reconciling when the user switches tabs.
          if (activeStreams.get(conversationId)?.ctrl === ctrl && ev.conversationId) {
            if (ev.conversationId !== conversationId) {
              const scope = state.openTabs.find((t) => t.kind === 'gpt' && t.id === conversationId)?.scopeChatJid
                || state.scopeChatJid
                || null;
              const name = state.openTabs.find((t) => t.kind === 'gpt' && t.id === conversationId)?.name;
              state.openTabs = state.openTabs.map((t) => (t.kind === 'gpt' && t.id === conversationId
                ? {
                  kind: 'gpt',
                  id: ev.conversationId,
                  ...(scope ? { scopeChatJid: scope } : {}),
                  ...(name ? { name } : {}),
                }
                : t));
              ensureTab({
                kind: 'gpt',
                id: ev.conversationId,
                ...(scope ? { scopeChatJid: scope } : {}),
                ...(name ? { name } : {}),
              });
              persistTabs();
            }
            if (activeStreamKey() === conversationId) {
              state.conversationId = ev.conversationId;
              history.replaceState(null, '', `/gpt?c=${encodeURIComponent(ev.conversationId)}`);
              renderTabs();
              void loadThreads();
            }
          }
        } else if (ev.type === 'tool') {
          steps.push(ev.text);
          live.list.insertAdjacentHTML('beforeend', `<li>${esc(ev.text)}</li>`);
        } else if (ev.type === 'preview-sources' && Array.isArray(ev.sources) && ev.sources.length) {
          let previewBox = live.wrap.querySelector('.gpt-stream-preview');
          if (!previewBox) {
            previewBox = document.createElement('div');
            previewBox.className = 'gpt-stream-preview';
            live.wrap.appendChild(previewBox);
          }
          previewBox.innerHTML = renderA2UiMediaDeck(ev.sources);
        } else if (ev.type === 'delta') {
          live.text += ev.text || '';
          paintLive(live);
        } else if (ev.type === 'memory-updated' && ev.text) {
          showMemorySavedChip(ev.text);
        } else if (ev.type === 'reset') {
          live.text = '';
          paintLive(live);
        } else if (ev.type === 'error') {
          const err = new Error(ev.error || 'Something went wrong');
          if (ev.code) err.code = ev.code;
          if (ev.model) err.model = ev.model;
          throw err;
        } else if (ev.type === 'done') {
          done = ev;
        }
      }
    }
    if (!done) throw new Error('The answer stream ended early.');
    cancelAnimationFrame(live.frame);
    const msg = done.message || { content: done.answer, payload: { sources: done.sources, expenseDiff: done.expenseDiff } };
    const wasActive = activeStreamKey() === conversationId
      || (!state.activeChatJid && state.conversationId === (done.conversationId || conversationId));
    live.wrap.outerHTML = assistantHtml(msg);
    const doneId = done.conversationId || conversationId;
    const doneScope = done.conversation?.chatJid || state.scopeChatJid || null;
    const prevName = state.openTabs.find((t) => t.kind === 'gpt' && (t.id === conversationId || t.id === doneId))?.name;
    if (done.conversationId && done.conversationId !== conversationId) {
      state.openTabs = state.openTabs.map((t) => (t.kind === 'gpt' && t.id === conversationId
        ? {
          kind: 'gpt',
          id: done.conversationId,
          ...(doneScope || t.scopeChatJid ? { scopeChatJid: doneScope || t.scopeChatJid } : {}),
          ...(t.name ? { name: t.name } : {}),
        }
        : t));
      persistTabs();
    }
    ensureTab({
      kind: 'gpt',
      id: doneId,
      ...(doneScope ? { scopeChatJid: doneScope } : {}),
      ...(prevName ? { name: prevName } : {}),
    });
    if (wasActive) {
      state.conversationId = doneId;
      state.activeChatJid = null;
      store.activeChat = null;
      state.pins = (done.conversation?.pins || []).map((p) => ({ ...p, saved: true }));
      state.scopeChatJid = done.conversation?.chatJid
        || (state.pins.length === 1 ? state.pins[0].chatJid : state.scopeChatJid);
      // Keep Ask-AI chat context even if the server omitted chatJid/pins.
      if (!state.scopeChatJid && doneScope) state.scopeChatJid = doneScope;
      if (state.scopeChatJid && !state.pins.some((p) => p.chatJid === state.scopeChatJid)) {
        const scopeName = displayChatTitle(state.scopeChatJid, state.scopeChatJid);
        state.pins = [{ type: 'chat', chatJid: state.scopeChatJid, chatName: scopeName, saved: true }];
      }
      state.model = done.conversation?.model || null;
      state.modelDirty = false;
      renderModelLabel();
      renderPills();
      els.title.textContent = done.conversation?.title || els.title.textContent;
      if (state.scopeChatJid) {
        const scopeName = state.pins.find((p) => p.chatJid === state.scopeChatJid)?.chatName
          || displayChatTitle(state.scopeChatJid, state.scopeChatJid);
        els.input.placeholder = `Ask about ${scopeName}…  (@ to add a chat, / for a skill)`;
      } else {
        els.input.placeholder = 'Ask anything, @ a chat, or / a skill';
      }
      setMode('gpt');
      els.empty.hidden = true;
      history.replaceState(null, '', `/gpt?c=${encodeURIComponent(state.conversationId)}`);
    }
    renderTabs();
    void loadThreads();
  } catch (err) {
    // The partial answer and the steps already streamed stay in the thread.
    // The server saved the same turn, so coming back to the tab shows it too.
    if (err?.name === 'AbortError') {
      freezeLive(live, 'Stopped.');
    } else if (isOllamaModelMissingError(err)) {
      freezeLive(live, '');
      showOllamaModelMissing(err.model || parseMissingModelName(err.message));
    } else {
      freezeLive(live, err.message || 'The answer stopped early');
    }
  } finally {
    if (activeStreams.get(conversationId)?.ctrl === ctrl) activeStreams.delete(conversationId);
    refreshStreamingUi();
    if (activeStreamKey() === conversationId) scrollToBottom();
  }
}

async function confirmSkillSend(btn) {
  const id = btn.dataset.sendSkillRun;
  if (!id || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const res = await fetch(`/api/skills/runs/${encodeURIComponent(id)}/send`, {
      method: 'POST', headers: authHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 402 || data.code === 'trial_expired' || data.code === 'account_required') {
      renderPaywall(data);
      return;
    }
    if (!res.ok) throw new Error(data.error || 'Could not send');
    const note = document.createElement('p');
    note.className = 'gpt-skill-sent';
    note.textContent = 'Sent to the WhatsApp chat.';
    btn.replaceWith(note);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Send report to the chat';
    showError(err.message);
  }
}

/** Same account → 14-day trial → pay flow as classic AI search. */
function renderPaywall(data) {
  const reason = data.code || data.entitlement?.reason || 'account_required';
  const days = Number(window.__searchableAppConfig?.trialDays) || 14;
  const expired = reason === 'trial_expired';
  let actions = '';
  if (expired && window.__searchableAppConfig?.stripeEnabled && window.SearchableAccount) {
    actions = '<button type="button" class="gpt-paywall-btn" id="gpt-checkout">Subscribe to Pro</button>';
  } else if (window.SearchableAccount) {
    actions = `<button type="button" class="gpt-paywall-btn" id="gpt-signin">${
      expired ? 'Sign in to manage billing' : 'Sign in for WhatsApp GPT'
    }</button>`;
  }
  const lead = expired
    ? `Your ${days}-day Pro trial has ended. Subscribe to keep using WhatsApp GPT.`
    : `Create a free account for a ${days}-day Pro trial. Chats stay on this device.`;
  els.thread.insertAdjacentHTML('beforeend', `<div class="gpt-msg gpt-error gpt-paywall">
    <p class="gpt-paywall-title">${esc(data.error || 'WhatsApp GPT requires an account')}</p>
    <p class="gpt-paywall-lead">${esc(lead)}</p>
    ${actions}
  </div>`);
  $('#gpt-checkout')?.addEventListener('click', () => {
    window.SearchableAccount.startCheckout(window.__searchableAppConfig || {}).catch((e) => alert(e.message));
  });
  $('#gpt-signin')?.addEventListener('click', () => {
    window.SearchableAccount.openGate(window.__searchableAppConfig || {});
  });
  scrollToBottom(true);
}

function isOllamaModelMissingError(err) {
  if (!err) return false;
  if (err.code === 'ollama_model_missing') return true;
  return /model ['"][^'"]+['"] not found/i.test(String(err.message || ''))
    || /local model "[^"]+" is not installed/i.test(String(err.message || ''));
}

function parseMissingModelName(message) {
  const text = String(message || '');
  return text.match(/model ['"]([^'"]+)['"] not found/i)?.[1]
    || text.match(/local model "([^"]+)" is not installed/i)?.[1]
    || state.model
    || 'the selected model';
}

function markMissingCardReady(card, model) {
  if (!card) return;
  card.classList.remove('gpt-error');
  card.classList.add('gpt-model-ready');
  const title = card.querySelector('.gpt-model-missing-title');
  const lead = card.querySelector('.gpt-model-missing-lead');
  const actions = card.querySelector('.gpt-model-missing-actions');
  if (title) title.textContent = 'Model downloaded successfully';
  if (lead) lead.innerHTML = `<code>${esc(model)}</code> is ready on this Mac. Send your question again to use it.`;
  if (actions) {
    actions.innerHTML = '<button type="button" class="gpt-model-missing-btn" data-dismiss-ready="1">Got it</button>';
    actions.querySelector('[data-dismiss-ready]')?.addEventListener('click', () => {
      card.remove();
      els.input?.focus();
    });
  }
}

function showOllamaDownloadSuccess(model) {
  const name = String(model || '').trim();
  if (!name) return;
  const existing = [...els.thread.querySelectorAll('.gpt-model-missing, .gpt-model-ready')]
    .find((el) => el.dataset.missingModel === name);
  if (existing?.classList.contains('gpt-model-ready')) return;
  if (existing) {
    markMissingCardReady(existing, name);
    scrollToBottom(true);
    return;
  }
  els.thread.insertAdjacentHTML('beforeend', `<div class="gpt-msg gpt-model-ready" data-missing-model="${escAttr(name)}" role="status">
    <p class="gpt-model-missing-title">Model downloaded successfully</p>
    <p class="gpt-model-missing-lead"><code>${esc(name)}</code> is ready. Select it in the model list if needed, then ask again.</p>
  </div>`);
  scrollToBottom(true);
}

function showOllamaDownloadFailed(model, status, detail) {
  const name = String(model || '').trim() || 'the model';
  const cancelled = status === 'cancelled';
  els.thread.insertAdjacentHTML('beforeend', `<div class="gpt-msg gpt-error" role="status">
    <p class="gpt-model-missing-title">${cancelled ? 'Download cancelled' : 'Download failed'}</p>
    <p class="gpt-model-missing-lead">${esc(detail || (cancelled
      ? `${name} did not finish downloading. You can try again from the model list.`
      : `${name} could not be downloaded. Try again from the model list.`))}</p>
  </div>`);
  scrollToBottom(true);
}

async function handleOllamaPullComplete(detail) {
  const model = String(detail?.model || '').trim();
  const status = detail?.status;
  if (model) state.downloadingModels.delete(model);
  else state.downloadingModels.clear();
  await loadModels();
  if (!els.modelMenu.hidden) renderModelMenu();
  if (status === 'done') {
    showOllamaDownloadSuccess(model);
    return;
  }
  if (status === 'error' || status === 'cancelled') {
    for (const card of els.thread.querySelectorAll('.gpt-model-missing')) {
      if (model && card.dataset.missingModel !== model) continue;
      const dl = card.querySelector('[data-download-ollama]');
      if (dl) {
        dl.disabled = false;
        dl.textContent = `Download ${card.dataset.missingModel || model}`;
      }
      const lead = card.querySelector('.gpt-model-missing-lead');
      if (lead && status === 'cancelled') {
        lead.textContent = 'Download cancelled. You can try again when you are ready.';
      }
    }
    const hasCard = model && [...els.thread.querySelectorAll('.gpt-model-missing')]
      .some((c) => c.dataset.missingModel === model);
    if (!hasCard) showOllamaDownloadFailed(model, status, detail?.detail);
  }
}

function showOllamaModelMissing(modelName) {
  const model = String(modelName || parseMissingModelName('') || 'the selected model').trim();
  els.thread.insertAdjacentHTML('beforeend', `<div class="gpt-msg gpt-error gpt-model-missing" data-missing-model="${escAttr(model)}">
    <p class="gpt-model-missing-title">Model not installed</p>
    <p class="gpt-model-missing-lead"><code>${esc(model)}</code> is not on this Mac yet. Download it once to use Ask AI with this model — nothing starts until you choose. Or open the model list and pick one already on this device.</p>
    <div class="gpt-model-missing-actions">
      <button type="button" class="gpt-model-missing-btn" data-download-ollama="${escAttr(model)}">Download ${esc(model)}</button>
    </div>
  </div>`);
  const card = els.thread.querySelector('.gpt-model-missing:last-of-type');
  const dl = card?.querySelector('[data-download-ollama]');
  dl?.addEventListener('click', async () => {
    const name = dl.getAttribute('data-download-ollama') || model;
    dl.disabled = true;
    dl.textContent = 'Starting download…';
    state.downloadingModels.add(name);
    const result = await downloadOllamaModel(name);
    if (result.cancelled) {
      state.downloadingModels.delete(name);
      dl.disabled = false;
      dl.textContent = `Download ${name}`;
      return;
    }
    if (!result.ok) {
      state.downloadingModels.delete(name);
      dl.disabled = false;
      dl.textContent = `Download ${name}`;
      alert(result.error || 'Download failed');
      return;
    }
    if (result.pulling) {
      dl.textContent = 'Downloading…';
      const lead = card.querySelector('.gpt-model-missing-lead');
      if (lead) {
        lead.textContent = `Downloading ${name}… Progress is shown in the yellow banner above. You can cancel anytime.`;
      }
    } else if (result.healthy) {
      state.downloadingModels.delete(name);
      markMissingCardReady(card, name);
      void loadModels();
    }
  });
  scrollToBottom(true);
}

function showError(message, code, model) {
  if (code === 'trial_expired' || code === 'account_required') {
    renderPaywall({ error: message, code });
    return;
  }
  if (code === 'ollama_model_missing' || isOllamaModelMissingError({ code, message })) {
    showOllamaModelMissing(model || parseMissingModelName(message));
    return;
  }
  els.thread.insertAdjacentHTML('beforeend', `<div class="gpt-msg gpt-error">${esc(message)}</div>`);
  scrollToBottom(true);
}
/* ── Composer ─────────────────────────────────────────────────────── */

function autosize() {
  const el = els.input;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
}

function wire() {
  els.input.addEventListener('input', () => { autosize(); void updateComposerAssist(); });
  els.input.addEventListener('click', () => void updateComposerAssist());
  els.input.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      void updateComposerAssist();
    }
  });
  els.input.addEventListener('keydown', (e) => {
    if (state.mention.open && state.mention.items.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = state.mention.items.length;
        state.mention.index = (state.mention.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        renderMention();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(state.mention.index); return; }
    }
    if (e.key === 'Escape') {
      if (!els.threadSearch.hidden) { closeThreadSearch(); return; }
      if (!els.settings.hidden) { closeSettings(); return; }
      closeMention();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
  });
  els.mention.addEventListener('mousedown', (e) => {
    const opt = e.target.closest('[data-i]');
    if (opt) { e.preventDefault(); pickMention(Number(opt.dataset.i)); }
  });
  els.pills.addEventListener('click', (e) => {
    const b = e.target.closest('[data-unpin]');
    if (b) void unpin(Number(b.dataset.unpin));
  });
  $('#gpt-at').addEventListener('click', () => {
    const el = els.input;
    const pos = el.selectionStart ?? el.value.length;
    const pre = el.value.slice(0, pos);
    const insert = (pre && !/\s$/.test(pre) ? ' ' : '') + '@';
    el.value = pre + insert + el.value.slice(pos);
    el.selectionStart = el.selectionEnd = pos + insert.length;
    el.focus();
    void updateComposerAssist();
  });
  $('#gpt-slash')?.addEventListener('click', () => {
    const el = els.input;
    const pos = el.selectionStart ?? el.value.length;
    const pre = el.value.slice(0, pos);
    const insert = (pre && !/\s$/.test(pre) ? ' ' : '') + '/';
    el.value = pre + insert + el.value.slice(pos);
    el.selectionStart = el.selectionEnd = pos + insert.length;
    el.focus();
    void updateComposerAssist();
  });
  els.send.addEventListener('click', () => void send());

  els.modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openModelMenu(els.modelMenu.hidden);
  });
  els.modelFilter.addEventListener('input', renderModelMenu);
  els.modelManage.addEventListener('click', () => { state.manageModels = !state.manageModels; renderModelMenu(); });
  els.modelMenu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { openModelMenu(false); els.input.focus(); } });
  els.modelList.addEventListener('click', async (e) => {
    const eye = e.target.closest('[data-eye]');
    if (eye) { e.stopPropagation(); toggleHidden(eye.dataset.eye); return; }
    const add = e.target.closest('[data-addkey]');
    if (add) {
      const row = els.modelList.querySelector(`[data-keyrow="${CSS.escape(add.dataset.addkey)}"]`);
      if (row) { row.hidden = !row.hidden; row.querySelector('input')?.focus(); }
      return;
    }
    const save = e.target.closest('[data-savekey]');
    if (save) {
      const input = els.modelList.querySelector(`[data-keyinput="${CSS.escape(save.dataset.savekey)}"]`);
      save.disabled = true;
      try { await saveProviderKey(save.dataset.savekey, input?.value || ''); } catch (err) { alert(err.message); save.disabled = false; }
      return;
    }
    const dl = e.target.closest('[data-download-model]');
    if (dl) {
      e.stopPropagation();
      const name = dl.getAttribute('data-download-model') || '';
      const prev = dl.textContent;
      dl.textContent = '…';
      state.downloadingModels.add(name);
      const result = await downloadOllamaModel(name);
      if (result.cancelled || !result.ok) {
        state.downloadingModels.delete(name);
        dl.textContent = prev;
        if (!result.cancelled && result.error) alert(result.error);
        renderModelMenu();
        return;
      }
      if (result.pulling) {
        renderModelMenu();
        return;
      }
      state.downloadingModels.delete(name);
      await loadModels();
      renderModelMenu();
      showOllamaDownloadSuccess(name);
      return;
    }
    const opt = e.target.closest('.gpt-model-opt');
    if (!opt || opt.disabled) return;
    if (opt.dataset.needsDownload) return;
    if (state.manageModels && !opt.dataset.auto) return;
    setModel(opt.dataset.auto ? null : { provider: opt.dataset.provider, model: opt.dataset.model });
    openModelMenu(false);
    els.input.focus();
  });
  els.modelList.addEventListener('keydown', (e) => {
    const input = e.target.closest('[data-keyinput]');
    if (input && e.key === 'Enter') {
      e.preventDefault();
      els.modelList.querySelector(`[data-savekey="${CSS.escape(input.dataset.keyinput)}"]`)?.click();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.threadSearch.hidden) { closeThreadSearch(); return; }
    if (!els.modelMenu.hidden) { openModelMenu(false); return; }
    if (els.tabMenu && !els.tabMenu.hidden) { closeTabMenu(); return; }
    if (!els.settings.hidden) closeSettings();
  });
  document.addEventListener('mousedown', (e) => {
    if (!els.modelMenu.hidden
      && !e.target.closest('#gpt-model-menu')
      && !e.target.closest('#gpt-model-btn')) {
      openModelMenu(false);
    }
    if (!els.threadSearch.hidden
      && !e.target.closest('#gpt-thread-search .gpt-popover')
      && !e.target.closest('#gpt-thread-search-btn')) {
      closeThreadSearch();
    }
    if (!els.settings.hidden
      && !e.target.closest('#gpt-settings .gpt-settings-shell')
      && !e.target.closest('#gpt-settings-btn')) {
      closeSettings();
    }
    if (els.tabMenu && !els.tabMenu.hidden && !e.target.closest('#gpt-tab-menu')) {
      closeTabMenu();
    }
  });

  $('#gpt-new').addEventListener('click', newChat);

  const triggerGlobalSearch = () => {
    const val = (els.globalSearchInput?.value || '').trim();
    if (!val) return;
    void executeGlobalAskAiSearch(val);
  };
  els.globalSearchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerGlobalSearch();
    }
  });
  els.globalSearchBtn?.addEventListener('click', () => {
    triggerGlobalSearch();
  });
  els.tabs.addEventListener('click', (e) => {
    const close = e.target.closest('[data-close-tab]');
    if (close) { e.stopPropagation(); closeTabMenu(); closeTab(close.dataset.closeTab); return; }
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    // Resolve against the stored tab model instead of reconstructing from its
    // display key. Scoped drafts and future tab kinds may have keys that aren't
    // conversation IDs.
    const tabState = state.openTabs.find((t) => tabKey(t) === tab.dataset.tab);
    if (tabState) void activateTab(tabState);
  });
  els.tabs.addEventListener('contextmenu', (e) => {
    const tab = e.target.closest('.gpt-tab[data-tab]');
    if (!tab) return;
    e.preventDefault();
    openTabMenu(e.clientX, e.clientY, tab.dataset.tab);
  });
  els.tabs.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const tab = e.target.closest('.gpt-tab[data-tab]');
    if (!tab) return;
    e.preventDefault();
    closeTabMenu();
    closeTab(tab.dataset.tab);
  });
  els.tabMenu?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab-action]');
    if (!btn || btn.disabled || !tabMenuKey) return;
    const key = tabMenuKey;
    const action = btn.dataset.tabAction;
    closeTabMenu();
    if (action === 'close') closeTab(key);
    else if (action === 'close-others') closeOtherTabs(key);
    else if (action === 'close-left') closeTabsToLeft(key);
    else if (action === 'close-right') closeTabsToRight(key);
    else if (action === 'close-all') closeAllTabs();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.tabMenu && !els.tabMenu.hidden) closeTabMenu();
  });
  els.tabs.addEventListener('dragstart', (e) => {
    const tab = e.target.closest('.gpt-tab[data-tab]');
    if (!tab || e.target.closest('[data-close-tab]')) { e.preventDefault(); return; }
    tabDrag.key = tab.dataset.tab;
    tabDrag.moved = false;
    tab.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tab.dataset.tab);
    try { e.dataTransfer.setDragImage(tab, 24, 12); } catch { /* ignore */ }
  });
  els.tabs.addEventListener('dragend', () => {
    tabDrag.key = null;
    els.tabs.querySelectorAll('.gpt-tab').forEach((el) => el.classList.remove('dragging', 'drag-over', 'drag-over-after'));
  });
  els.tabs.addEventListener('dragover', (e) => {
    const tab = e.target.closest('.gpt-tab[data-tab]');
    if (!tab || !tabDrag.key || tab.dataset.tab === tabDrag.key) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = tab.getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    els.tabs.querySelectorAll('.gpt-tab').forEach((el) => el.classList.remove('drag-over', 'drag-over-after'));
    tab.classList.add(after ? 'drag-over-after' : 'drag-over');
  });
  els.tabs.addEventListener('dragleave', (e) => {
    const tab = e.target.closest('.gpt-tab');
    if (tab && !tab.contains(e.relatedTarget)) tab.classList.remove('drag-over', 'drag-over-after');
  });
  els.tabs.addEventListener('drop', (e) => {
    e.preventDefault();
    const tab = e.target.closest('.gpt-tab[data-tab]');
    const from = tabDrag.key || e.dataTransfer.getData('text/plain');
    if (!tab || !from) return;
    const rect = tab.getBoundingClientRect();
    const after = e.clientX > rect.left + rect.width / 2;
    tabDrag.moved = true;
    reorderTabs(from, tab.dataset.tab, after);
  });

  els.threadSearchBtn.addEventListener('click', () => openThreadSearch(els.threadSearch.hidden));
  els.settingsBtn.addEventListener('click', () => openSettings(els.settings.hidden));
  $('#gpt-settings-close').addEventListener('click', closeSettings);
  els.settings.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setSettingsTab(btn.dataset.settingsTab));
  });
  document.querySelectorAll('.gpt-theme-opt').forEach((btn) => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
  });
  $('#gpt-trial-chip')?.addEventListener('click', () => openSettings(true, 'account'));
  $('#gpt-trial-nudge-dismiss')?.addEventListener('click', () => {
    state.trialNudgeDismissed = true;
    renderAccountChrome();
  });
  $('#gpt-trial-nudge-cta')?.addEventListener('click', () => {
    const sa = window.SearchableAccount;
    if (cfg().stripeEnabled && sa?.startCheckout) {
      sa.startCheckout(cfg()).catch((e) => alert(e.message));
    } else {
      sa?.openGate?.(cfg(), state.accountStatus);
    }
  });
  $('#gpt-account-signin')?.addEventListener('click', () => {
    window.SearchableAccount?.openGate?.(cfg(), state.accountStatus);
  });
  $('#gpt-account-subscribe')?.addEventListener('click', () => {
    window.SearchableAccount?.startCheckout?.(cfg()).catch((e) => alert(e.message));
  });
  $('#gpt-account-billing')?.addEventListener('click', () => {
    window.SearchableAccount?.openBillingPortal?.(cfg()).catch((e) => alert(e.message));
  });
  $('#gpt-account-logout')?.addEventListener('click', () => {
    if (!confirm('Log out of your Searchable account on this device? WhatsApp chats stay local.')) return;
    window.SearchableAccount?.logout?.(cfg());
    void refreshAccountPanel();
  });
  window.__searchableOnAccountChanged = onAccountChanged;
  window.__searchableOnTrialExpired = (status) => {
    onAccountChanged({ trialExpired: true, status });
    if (cfg().licenseGate) {
      window.SearchableAccount?.openGate?.(cfg(), status);
    }
  };
  $('#gpt-chats-toggle').addEventListener('click', () => els.app.classList.add('chats-hidden'));
  $('#gpt-chats-open').addEventListener('click', () => els.app.classList.remove('chats-hidden'));
  window.__openGptSettings = (tab) => openSettings(true, tab || null);
  $('#gpt-btn-import')?.addEventListener('click', openImportChats);
  els.refreshChats?.addEventListener('click', async () => {
    if (!els.refreshChats || els.refreshChats.classList.contains('is-busy')) return;
    els.refreshChats.classList.add('is-busy');
    try {
      await loadChats();
      await syncWaState();
      if (state.activeChatJid) await reloadActiveWaMessages();
      flashRefreshButton(els.refreshChats, 'Chat list updated');
    } catch (e) {
      els.refreshChats.classList.remove('is-busy');
      alert(e.message || 'Could not refresh chats');
    }
  });
  document.querySelectorAll('#gpt-chats-pane [data-sidebar-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setSidebarListTab(btn.getAttribute('data-sidebar-tab')));
  });
  store.onSidebarListTabChange = () => renderChats();
  store.onChatFilterUpdate = () => renderChats();
  els.chatFilter.addEventListener('input', () => {
    renderChats();
    scheduleChatKeywordFilter(els.chatFilter?.value || '');
  });
  els.waBannerBtn?.addEventListener('click', () => openSettings(true, 'linked-devices'));
  els.chatList.addEventListener('click', (e) => {
    if (e.target.closest('#gpt-btn-link-wa')) {
      openSettings(true, 'linked-devices');
      return;
    }
    const toggle = e.target.closest('.chat-ai-toggle');
    if (toggle) {
      e.preventDefault();
      e.stopPropagation();
      const jid = toggle.closest('.chat-item')?.dataset?.jid;
      if (jid) void toggleChatAiIndex(jid, toggle.getAttribute('aria-pressed') !== 'true');
      return;
    }
    const item = e.target.closest('.chat-item');
    if (!item?.dataset.jid) return;
    const name = item.dataset.name || displayChatTitle(item.dataset.jid, item.dataset.jid);
    void openChatTab(item.dataset.jid, name);
  });
  els.chatList.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.chat-item');
    if (!item?.dataset.jid || !els.chatList.contains(item)) return;
    showSidebarContextMenu(e, item.dataset.jid);
  });
  els.chatList.addEventListener('scroll', () => {
    const total = state._renderedChatsTotal || 0;
    if ((state.chatListLimit || 150) >= total) return;
    if (els.chatList.scrollTop + els.chatList.clientHeight >= els.chatList.scrollHeight - 240) {
      state.chatListLimit = (state.chatListLimit || 150) + 150;
      renderChats();
    }
  }, { passive: true });

  els.filter.addEventListener('input', renderThreads);
  els.threads.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      const id = del.dataset.del;
      await fetch(`/api/gpt/conversations/${encodeURIComponent(id)}`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
      state.openTabs = state.openTabs.filter((t) => !(t.kind === 'gpt' && t.id === id));
      persistTabs();
      if (id === state.conversationId) newChat();
      else renderTabs();
      void loadThreads();
      return;
    }
    const item = e.target.closest('[data-id]');
    if (item) void openConversation(item.dataset.id);
  });

  function findPrecedingUserQuery(assistantEl) {
    let cur = assistantEl?.previousElementSibling;
    while (cur) {
      if (cur.classList?.contains('gpt-user')) return cur.textContent?.trim() || '';
      cur = cur.previousElementSibling;
    }
    return '';
  }

  function emitImplicitFeedback({ el, chatJid = null, waMessageId = null, signalType }) {
    try {
      const msgEl = el?.closest?.('.gpt-assistant');
      const queryText = findPrecedingUserQuery(msgEl);
      if (!queryText) return;
      fetch('/api/gpt/feedback/implicit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          conversationId: state.conversationId || null,
          queryText,
          chatJid: chatJid || null,
          waMessageId: waMessageId || null,
          signalType,
        }),
        keepalive: true,
      }).catch(() => {});
    } catch { /* non-fatal */ }
  }

  els.thread?.addEventListener('copy', (e) => {
    const msgEl = e.target?.closest?.('.gpt-assistant');
    if (!msgEl) return;
    const firstSrc = msgEl.querySelector('.gpt-source[data-chat-jid]');
    if (!firstSrc) return;
    emitImplicitFeedback({
      el: msgEl,
      chatJid: firstSrc.dataset.chatJid || null,
      waMessageId: firstSrc.dataset.msgId || firstSrc.dataset.ref || null,
      signalType: 'copy_answer',
    });
  });

  els.thread.addEventListener('click', async (e) => {
    const choice = e.target.closest('[data-skill-choice]');
    if (choice?.dataset.skillChoice) { void send(choice.dataset.skillChoice); return; }

    const sendBtn = e.target.closest('[data-send-skill-run]');
    if (sendBtn) { await confirmSkillSend(sendBtn); return; }

    const a2uiThumb = e.target.closest('.a2ui-thumb-clickable');
    if (a2uiThumb) {
      const mediaUrl = a2uiThumb.dataset.mediaUrl;
      const mediaType = a2uiThumb.dataset.mediaType;
      const caption = a2uiThumb.dataset.caption || '';
      if (mediaUrl) {
        const card = a2uiThumb.closest('.a2ui-media-card');
        const jumpBtn = card?.querySelector('.a2ui-btn-jump');
        emitImplicitFeedback({
          el: a2uiThumb,
          chatJid: jumpBtn?.dataset.chatJid || null,
          waMessageId: jumpBtn?.dataset.msgId || card?.dataset.ref || null,
          signalType: 'media_open',
        });
        if (mediaType === 'pdf' || mediaUrl.toLowerCase().includes('.pdf')) {
          openChatPdfViewer(mediaUrl, caption);
        } else {
          openChatImageViewer(mediaUrl, 'Media preview', caption);
        }
        return;
      }
    }

    const a2uiView = e.target.closest('.a2ui-btn-view');
    if (a2uiView) {
      const mediaUrl = a2uiView.dataset.mediaUrl;
      if (!mediaUrl) {
        alert('Media file is not downloaded yet. View in chat to download.');
        return;
      }
      const card = a2uiView.closest('.a2ui-media-card');
      const jumpBtn = card?.querySelector('.a2ui-btn-jump');
      emitImplicitFeedback({
        el: a2uiView,
        chatJid: jumpBtn?.dataset.chatJid || null,
        waMessageId: jumpBtn?.dataset.msgId || card?.dataset.ref || null,
        signalType: 'media_open',
      });
      const caption = a2uiView.dataset.caption || '';
      if (a2uiView.dataset.mediaType === 'pdf' || mediaUrl.toLowerCase().includes('.pdf')) {
        openChatPdfViewer(mediaUrl, caption);
      } else {
        openChatImageViewer(mediaUrl, 'Media preview', caption);
      }
      return;
    }

    const a2uiFetch = e.target.closest('.a2ui-btn-fetch');
    if (a2uiFetch?.dataset.msgId) {
      const mid = a2uiFetch.dataset.msgId;
      const jid = a2uiFetch.dataset.chatJid || state.activeChatJid;
      a2uiFetch.disabled = true;
      a2uiFetch.textContent = 'Requesting…';
      try {
        await priorityLoadChat(jid, { alertResult: false, messageId: mid, requestHistory: true });
        a2uiFetch.textContent = 'Requested';
        setTimeout(() => { a2uiFetch.textContent = 'Download'; a2uiFetch.disabled = false; }, 3000);
      } catch {
        a2uiFetch.textContent = 'Failed';
        setTimeout(() => { a2uiFetch.textContent = 'Download'; a2uiFetch.disabled = false; }, 2000);
      }
      return;
    }

    const a2uiJump = e.target.closest('.a2ui-btn-jump');
    if (a2uiJump?.dataset.chatJid) {
      const jid = a2uiJump.dataset.chatJid;
      const name = a2uiJump.dataset.chatName || '';
      const msgId = a2uiJump.dataset.msgId || '';
      emitImplicitFeedback({ el: a2uiJump, chatJid: jid, waMessageId: msgId, signalType: 'view_in_chat' });
      void openChatTab(jid, name, { focusMessageId: msgId || null });
      return;
    }

    const gptSrc = e.target.closest('.gpt-source');
    if (gptSrc?.dataset.chatJid) {
      const jid = gptSrc.dataset.chatJid;
      const name = gptSrc.dataset.chatName || '';
      const msgId = gptSrc.dataset.msgId || gptSrc.dataset.ref || '';
      emitImplicitFeedback({ el: gptSrc, chatJid: jid, waMessageId: msgId, signalType: 'view_in_chat' });
      void openChatTab(jid, name, { focusMessageId: msgId || null });
      return;
    }

    const pin = e.target.closest('[data-pin-jid]');
    if (pin?.dataset.pinJid) {
      addPin({ chatJid: pin.dataset.pinJid, chatName: pin.dataset.pinName || pin.dataset.pinJid });
      renderChats();
      pin.classList.add('flash');
      setTimeout(() => pin.classList.remove('flash'), 900);
      return;
    }
    const c = e.target.closest('.cite');
    if (!c) return;
    const msg = c.closest('.gpt-assistant');
    const card = msg?.querySelector(`.gpt-source[data-ref="${CSS.escape(c.dataset.ref)}"]`);
    if (card) {
      emitImplicitFeedback({
        el: c,
        chatJid: card.dataset.chatJid || null,
        waMessageId: card.dataset.msgId || card.dataset.ref || null,
        signalType: 'citation_click',
      });
      const wrap = card.closest('details');
      if (wrap) wrap.open = true;
      card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      card.classList.add('flash');
      setTimeout(() => card.classList.remove('flash'), 900);
    }
    const mediaCard = msg?.querySelector(`.a2ui-media-card[data-ref="${CSS.escape(c.dataset.ref)}"]`);
    if (mediaCard) {
      mediaCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      mediaCard.classList.add('flash');
      setTimeout(() => mediaCard.classList.remove('flash'), 900);
    }
  });
  els.suggest.innerHTML = SUGGESTIONS.map((s) => `<button type="button" class="chip">${esc(s)}</button>`).join('');
  els.suggest.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) void send(chip.textContent);
  });

  els.askAi?.addEventListener('click', () => askAiAboutActiveChat());

  els.waView?.addEventListener('scroll', () => {
    if (!state.activeChatJid || store.activeFocusMessageId || store.chatLoadingOlder || !store.chatHasMoreLocal) return;
    // Only arm after the user has actually been near the latest messages; otherwise
    // opening a chat while scrollTop is still 0 would jump to the oldest window.
    if (els.waView.scrollTop > 100) {
      store.gptWaOlderScrollArmed = true;
      return;
    }
    if (!store.gptWaOlderScrollArmed) return;
    store.gptWaOlderScrollArmed = false;
    void loadOlderWaChatPage().finally(() => {
      setTimeout(() => {
        if (els.waView && els.waView.scrollTop > 100) store.gptWaOlderScrollArmed = true;
      }, 350);
    });
  }, { passive: true });

  els.waView?.addEventListener('click', async (e) => {
    const menuBtn = e.target.closest('[data-wa-menu-toggle]');
    if (menuBtn) {
      e.stopPropagation();
      toggleMessageMenu(menuBtn);
      return;
    }
    const copyBtn = e.target.closest('[data-wa-copy]');
    if (copyBtn) {
      e.stopPropagation();
      await handleMessageCopyClick(copyBtn, e.target);
      return;
    }
    const mediaRetry = e.target.closest('[data-wa-media-retry]');
    if (mediaRetry) {
      e.stopPropagation();
      const activeJid = state.activeChatJid;
      if (!activeJid || mediaRetry.disabled) return;
      const origText = mediaRetry.textContent || 'Retry';
      mediaRetry.disabled = true;
      mediaRetry.textContent = 'Retrying…';
      try {
        const mid = mediaRetry.getAttribute('data-message-id')
          || mediaRetry.closest('.msg-block')?.dataset?.messageId
          || null;
        // One message only — full-chat media pull is menu → “Load messages & media”.
        const result = await priorityLoadChat(activeJid, { alertResult: false, messageId: mid });
        if (mid) showMediaRetryNote(els.waView, mid, result);
      } catch (err) {
        alert(err.message || 'Could not retry this download');
      } finally {
        if (mediaRetry.isConnected) {
          mediaRetry.disabled = false;
          mediaRetry.textContent = origText;
        }
      }
      return;
    }
    const aiBtn = e.target.closest('[data-wa-ai-search]');
    if (aiBtn) {
      const block = e.target.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      e.stopPropagation();
      const pr = (aiBtn.getAttribute('data-ai-preview') || '').trim();
      const seed = pr
        ? `About this message: ${pr.slice(0, 550)}${pr.length > 550 ? '…' : ''}`
        : 'Summarize the conversation around this message.';
      askAiAboutActiveChat(seed);
      return;
    }
    const rep = e.target.closest('[data-wa-reply]');
    if (rep) {
      const block = e.target.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      e.stopPropagation();
      setReplyTarget(block.dataset.messageId, rep.getAttribute('data-reply-preview') || '', {
        sender: rep.getAttribute('data-sender') || '',
        fromMe: block.dataset.fromMe === '1',
        mediaType: rep.getAttribute('data-media-type') || '',
        thumb: rep.getAttribute('data-media-thumb') || '',
      });
      return;
    }
    const reactEl = e.target.closest('[data-wa-react]');
    if (reactEl) {
      const block = e.target.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      e.stopPropagation();
      closeReactionEmojiPickers();
      try {
        await postWaReaction(
          block.dataset.storageJid || store.activeChat,
          block.dataset.messageId,
          reactEl.getAttribute('data-wa-react') ?? '👍',
        );
      } catch (err) {
        alert(err.message || 'Reaction failed');
      }
      return;
    }
    const emojiPickerToggle = e.target.closest('[data-wa-emoji-picker-toggle]');
    if (emojiPickerToggle) {
      e.stopPropagation();
      toggleReactionEmojiPicker(emojiPickerToggle);
      return;
    }
    const rxChip = e.target.closest('.rx-chip, .bubble-reactions');
    if (rxChip) {
      const block = e.target.closest('.msg-block');
      if (block?.dataset?.messageId) {
        e.stopPropagation();
        closeReactionEmojiPickers();
        const clickedChip = e.target.closest('.rx-chip');
        const emoji = clickedChip?.getAttribute('data-reaction-emoji') || '';
        openReactionDetailsModal({
          chatJid: block.dataset.storageJid || store.activeChat,
          messageId: block.dataset.messageId,
          initialEmoji: emoji,
        });
        return;
      }
    }
    const fwd = e.target.closest('[data-wa-forward]');
    if (fwd) {
      e.stopPropagation();
      const block = fwd.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      if (store._waState !== 'READY' && store._waState !== 'SYNCING') {
        alert('Link WhatsApp first to forward messages.');
        return;
      }
      openForwardOverlay({
        chatJid: block.dataset.storageJid || store.activeChat,
        messageId: block.dataset.messageId,
        preview: fwd.getAttribute('data-forward-preview') || '',
      });
      return;
    }
    const editBtn = e.target.closest('[data-wa-edit]');
    if (editBtn) {
      const block = e.target.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      e.stopPropagation();
      if (!canSendMessageToJid(store.activeChat)) {
        alert('Link WhatsApp to edit messages.');
        return;
      }
      setEditTarget(block.dataset.messageId, editBtn.getAttribute('data-edit-preview') || '');
      return;
    }
    const delBtn = e.target.closest('[data-wa-delete]');
    if (delBtn) {
      const block = e.target.closest('.msg-block');
      if (!block?.dataset?.messageId) return;
      e.stopPropagation();
      promptDeleteMessage({
        chatJid: block.dataset.storageJid || store.activeChat,
        messageId: block.dataset.messageId,
        fromMe: block.dataset.fromMe === '1',
      });
    }
  });
}

async function boot() {
  applyTheme(localStorage.getItem(THEME_KEY) || 'light');
  store.onActiveChatRefresh = () => reloadActiveWaMessages();
  store.onOptimisticOutbound = appendOptimisticOutbound;
  store.onChatDeleted = handleChatDeleted;
  store.onOpenChatContext = (jid) => {
    const name = displayChatTitle(jid, state.chats.find((c) => c.chatJid === jid)?.chatName || jid);
    void openChatTab(jid, name);
  };
  store.chatData = store.chatData || [];
  setMode('gpt');
  if (matchMedia('(max-width: 820px)').matches) els.app.classList.add('chats-hidden');
  wire();
  window.addEventListener('ollama-pull-complete', (e) => {
    void handleOllamaPullComplete(e.detail || {});
  });
  autosize();
  window.addEventListener('wgpt:chats-imported', async (ev) => {
    setSidebarListTab('imported', { pin: false });
    await loadChats();
    store.chatData = state.chats;
    const jid = ev.detail?.chatJid;
    if (!jid) return;
    const name = state.chats.find((c) => c.chatJid === jid)?.chatName || jid;
    await openChatTab(jid, name);
  });
  void syncWaState();
  setInterval(() => { void syncWaState(); }, 15000);
  connectSyncSocket();
  void fetch('/api/gpt/warm', { method: 'POST', headers: authHeaders() }).catch(() => {});
  const params = new URLSearchParams(location.search);
  // Electron: paint roster from IndexedDB immediately, then revalidate over HTTP.
  if (isDesktopApp()) {
    try {
      const cached = await loadCachedRoster();
      if (cached?.chats?.length && !state.chats.length) {
        state.chats = cached.chats;
        store.chatData = state.chats;
        autoSelectSidebarTab();
        renderChats();
      }
    } catch { /* ignore */ }
  }
  await Promise.all([loadThreads(), loadModels(), loadChats()]);
  // Keep classic helpers (title resolution / forward list) in sync with the GPT chat roster.
  store.chatData = state.chats;
  if (params.get('q')) {
    void executeGlobalAskAiSearch(params.get('q'));
  } else if (params.get('c')) {
    await openConversation(params.get('c'), { pushUrl: false });
  } else if (params.get('chat')) {
    const jid = params.get('chat');
    const name = params.get('name') || state.chats.find((c) => c.chatJid === jid)?.chatName || jid;
    await openChatTab(jid, name, { pushUrl: false });
  } else {
    const savedActiveKey = localStorage.getItem(ACTIVE_TAB_KEY);
    const last = state.openTabs.find((t) => tabKey(t) === savedActiveKey)
      || [...state.openTabs].reverse().find((t) => t.kind !== 'draft')
      || state.openTabs[0];
    // The recent-thread sidebar is capped and can fail independently. A saved
    // open tab is authoritative, so restore it directly by ID instead of
    // requiring it to appear in the sidebar response first.
    if (last?.kind === 'gpt') {
      await openConversation(last.id, { pushUrl: false });
    } else if (last?.kind === 'chat') {
      await openChatTab(last.jid, last.name, { pushUrl: false });
    } else if (last?.kind === 'draft' && last.scopeChatJid) {
      openScopedDraft(last);
    } else {
      renderTabs();
    }
  }
  const q = params.get('q');
  if (q) void send(q);
  else if (!state.activeChatJid) els.input.focus();
  if (location.hash === '#models') openModelMenu(true);
  if (location.hash === '#settings') openSettings(true);
  if (location.hash === '#account') openSettings(true, 'account');
  state.accountStatus = window.SearchableAccount?.getLastStatus?.() || null;
  renderAccountChrome();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && cfg().licenseGate) {
      void window.SearchableAccount?.refreshAccount?.(cfg()).then((status) => {
        state.accountStatus = status;
        renderAccountChrome();
      }).catch(() => {});
    }
  });
  restoringTabs = false;
  localStorage.setItem(ACTIVE_TAB_KEY, activeTabKey());
}

void boot();
