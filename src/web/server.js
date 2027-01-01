import { parse } from 'cookie';
import cookieParser from 'cookie-parser';
import { existsSync, mkdirSync, readFileSync, renameSync, realpathSync, rmSync, statSync, unlinkSync } from 'fs';
import { createServer } from 'http';
import { createRequire } from 'module';
import { randomBytes } from 'node:crypto';
import { gzip } from 'node:zlib';
import { basename, isAbsolute, join, relative, resolve } from 'path';
import { isJwtAuthEnabled } from '../auth/jwt-util.js';
import { getSessionIdFromRequest, setSessionCookie, UserSessionService } from '../auth/user-session.js';
import config from '../config.js';
import { isPublicInternetDeploy } from '../deploy-env.js';
import { IMPORT_MAX_UPLOAD_BYTES, MAX_MESSAGES_PAGE } from '../constants/api-limits.js';
import { syncWhatsAppExportsFromGmail } from '../gmail/gmail-sync.js';
import { findTranscriptionProvider, isUsableTranscription } from '../llm/transcription.js';
import { resolveProviderKey } from '../gpt/model-registry.js';
import { decodeExportBuffer, extractChatExportFromZip, extractMediaFromZip, importExportedChat, resolveImportChatTitle, slugForImportChatJid } from '../import/chat-import.js';
import {
    effectiveSearchApiKey,
    effectiveSummaryApiKey,
    keyHints,
    publicSettingsFromDb,
} from '../llm/defaults.js';
import { fetchOllamaCloudModelNames } from '../llm/ollama-cloud.js';
import { applyOllamaMemorySettings, getHardwareRecommendation, resolveSafeOllamaModel } from '../llm/ollama-recommend.js';
import { canSpawnLocalOllama, localOllamaUnsupportedReason } from '../llm/deployment-env.js';
import { clearProviderCache, createProvider, PROVIDER_META } from '../llm/provider.js';
import { selectPullStatus } from '../llm/pull-status.js';
import { createIndexingSummaryProvider } from '../search/indexing-profile.js';
import { hashWhatsAppOwnerId } from '../privacy/wa-identity.js';
import {
  effectiveUnreadCount,
  resolveCatchupUnseen,
  shouldShowGroupCatchup,
} from '../whatsapp/unread-tracker.js';
import { isSafeAvatarFileName, jidsNeedingAvatars } from '../whatsapp/chat-avatars.js';
import { isMediaTooLargePath, isMediaUnavailablePath, isTerminalMediaPath } from '../whatsapp/media-constants.js';
import { parseMediaDownloadStub } from '../whatsapp/media-download-stub.js';
import { MAX_AUDIO_BYTES, isAudioMime } from '../whatsapp/voice-content.js';
import { playableAudioFor } from './audio-transcode.js';
import {
  attachmentFilenameFromMessage,
  contentTypeForMediaFile,
  downloadFilenameForServedMedia,
} from './media-filename.js';
import { isWaIngestionActive } from '../whatsapp/ingestion-gate.js';
import { formatPhoneLocalPart, isPlaceholderSenderName, isUpgradeableSenderName } from '../whatsapp/chat-display-name.js';
import { PHONE_HISTORY_DEFAULT_COUNT } from '../whatsapp/history-sync-policy.js';
import SmbInboxService from '../smb/inbox-service.js';
import AppointmentBoardService from '../smb/appointment-board.js';
import {
  CONSTRUCTION_EXPENSE_AGENT_SETTING,
  CONSTRUCTION_EXPENSE_SITE_JIDS_SETTING,
  detectSmbLibraryMismatch,
  getConstructionExpenseSiteJids,
  getSearchPrompts,
  getSmbProfileFromDb,
  isConstructionExpenseAgentEnabled,
  listSmbProfileOptions,
  resolveSmbProfile,
  SMB_BUSINESS_NAME_SETTING,
  SMB_PROFILE_SETTING,
} from '../smb/profiles.js';
import { isExpenseSheetMessage } from '../expenses/expense-reconciliation-service.js';
import SearchConversationService from '../search/search-conversation-service.js';
import GptService from '../gpt/gpt-service.js';
import { LEGACY_TENANT_ID } from '../storage/tenant-constants.js';
import { getCurrentTenantId, runWithTenant } from '../storage/tenant-context.js';
import WaClient from '../whatsapp/wa-client.js';
import WabaIngestService, { verifyWabaSignature } from '../whatsapp/waba-client.js';
import { getWabaConfig, publicWabaConfig, saveWabaConfig } from '../whatsapp/waba-settings.js';
import { getLatestGitHubRelease, sendReleaseError } from '../releases/github-releases.js';
import { getControlPlaneStore } from '../control-plane/store.js';
import { registerControlPlaneRoutes, registerStripeWebhookRoute } from '../control-plane/routes.js';
import { isLicenseGateEnabled } from '../control-plane/license-gate.js';
import { trialDays } from '../control-plane/license.js';
import { resolveSearchEntitlement, paywallResponse } from '../control-plane/entitlement-check.js';
import { normalizeUnixSeconds } from '../utils/timestamp.js';
import { registerAuthRoutes } from './auth-routes.js';
import { preserveTenantAcrossUpload } from './upload-tenant.js';
import {
  applySecurityHeaders,
  applyTrustedCors,
  extraAllowedOriginsFromEnv,
  isTrustedBrowserOrigin,
  rejectUntrustedOrigin,
  renderPublicOrigin,
} from './http-security.js';
import {
  buildChatTouchesFromMessageRows,
  invalidateChatListCache,
  markChatListCacheDirty,
  patchChatListCache,
  readChatListCache,
  writeChatListCache,
} from './chat-list-cache.js';

const require = createRequire(import.meta.url);
const express = require('express');
const { WebSocketServer } = require('ws');
const multer = require('multer');
const { google } = require('googleapis');
const QRCode = require('qrcode');

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_UPLOAD_BYTES } });

/**
 * Never expose raw filesystem paths to the browser — only `hasMediaFile` + `/api/message-media`.
 * `mediaQueued` separates a real in-flight download ("Loading") from a stalled one ("Retry").
 */
function sanitizeClientMessage(m, isMediaQueued = null) {
  if (!m || typeof m !== 'object') return m;
  const o = { ...m };
  const rawPath = String(o.mediaPath || '').trim();
  const terminal = isTerminalMediaPath(rawPath);
  const safePath = rawPath && !terminal ? assertPathUnderMediaRoot(rawPath) : null;
  const hadPath = Boolean(safePath);
  if (hadPath) o.hasMediaFile = true;
  if (isMediaUnavailablePath(rawPath)) o.mediaUnavailable = true;
  if (isMediaTooLargePath(rawPath)) o.mediaTooLarge = true;
  delete o.mediaPath;
  delete o.mediaDownloadJson;
  o.mediaPending = !!(o.mediaType && !hadPath && !terminal);
  if (o.mediaPending && typeof isMediaQueued === 'function') {
    o.mediaQueued = !!isMediaQueued(o.messageId);
  }
  if (o.timestamp != null) o.timestamp = normalizeUnixSeconds(o.timestamp);
  if (o.mediaIndexStatus) o.mediaIndexStatus = String(o.mediaIndexStatus);
  return o;
}

/** Drop heavy fields not needed for the first paint of a chat transcript (Electron fast path). */
function slimClientMessage(m, isMediaQueued = null) {
  const o = sanitizeClientMessage(m, isMediaQueued);
  if (!o || typeof o !== 'object') return o;
  delete o.mediaAiIndex;
  delete o.contactPayload;
  // Keep a short quote preview if present; drop bulky nested payloads.
  if (o.quotedPayload && typeof o.quotedPayload === 'object') {
    o.quotedPayload = {
      sender: o.quotedPayload.sender || null,
      text: String(o.quotedPayload.text || '').slice(0, 120) || null,
      mediaType: o.quotedPayload.mediaType || null,
    };
  }
  return o;
}

function sanitizeMessageListSlim(list, isMediaQueued = null) {
  if (!Array.isArray(list)) return list;
  return list.map((m) => slimClientMessage(m, isMediaQueued));
}

/** Per-chat latest timestamp + insert count for sidebar reorder without refetching all chats. */
function summarizeChatTouchesFromRows(rows) {
  const map = new Map();
  for (const r of rows || []) {
    const chatJid = r?.chatJid;
    if (!chatJid) continue;
    const ts = Number(r.timestamp) || 0;
    let entry = map.get(chatJid);
    if (!entry) {
      entry = { chatJid, lastMessageTs: ts, count: 0 };
      map.set(chatJid, entry);
    }
    entry.count += 1;
    if (ts > entry.lastMessageTs) entry.lastMessageTs = ts;
  }
  return [...map.values()];
}

/**
 * Duplicate each touch under LID + phone aliases so the open chat refreshes even when
 * the UI selected @s.whatsapp.net and Baileys delivered on @lid (or the reverse).
 */
async function expandChatTouchesWithLinkedJids(wa, touches) {
  const list = Array.isArray(touches) ? touches : [];
  if (!list.length || typeof wa?.getLinked1on1Jids !== 'function') return list;
  const resolved = await Promise.all(
    list.map(async (t) => {
      const jid = t?.chatJid;
      if (!jid || jid.endsWith('@g.us') || jid.endsWith('@imported') || jid === 'status@broadcast') {
        return [t];
      }
      try {
        const jids = await wa.getLinked1on1Jids(jid);
        if (Array.isArray(jids) && jids.length) {
          return jids.filter(Boolean).map((j) => ({ ...t, chatJid: j }));
        }
      } catch { /* keep primary */ }
      return [t];
    }),
  );
  const out = [];
  const seen = new Set();
  for (const group of resolved) {
    for (const item of group) {
      if (!item?.chatJid || seen.has(item.chatJid)) continue;
      seen.add(item.chatJid);
      out.push(item);
    }
  }
  return out.length ? out : list;
}

function sanitizeMessageList(list, isMediaQueued = null) {
  if (!Array.isArray(list)) return list;
  return list.map((m) => sanitizeClientMessage(m, isMediaQueued));
}

function assertPathUnderMediaRoot(absFilePath) {
  try {
    const file = realpathSync(resolve(absFilePath));
    const root = realpathSync(resolve(config.mediaDir));
    const rel = relative(root, file);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    if (!existsSync(file)) return null;
    const st = statSync(file);
    if (!st.isFile() || st.size <= 0) return null;
    return file;
  } catch {
    return null;
  }
}

export default class WebServer {
  constructor({
    db,
    searchEngine,
    summaryService,
    mediaIndexService,
    embeddingIndexService,
    actionItemService,
    expenseReconciliationService,
    reloadMediaIndexProvider,
  }) {
    this.db = db;
    this.searchEngine = searchEngine;
    this.summaryService = summaryService;
    this._mediaIndexService = mediaIndexService || null;
    this._embeddingIndexService = embeddingIndexService || null;
    this._actionItemService = actionItemService || null;
    this._expenseReconciliationService = expenseReconciliationService || null;
    this._searchConversations = new SearchConversationService({
      db,
      searchEngine,
      expenseService: expenseReconciliationService || null,
      getProvider: () => searchEngine?._provider || null,
    });
    this._gpt = new GptService({
      db,
      getProvider: () => searchEngine?._provider || null,
      embeddings: embeddingIndexService || null,
      expenseService: expenseReconciliationService || null,
      mediaIndexService: this._mediaIndexService,
      // "Memory updated" badge for other open tabs/clients.
      onMemorySaved: (payload, tenantId) => this._broadcast({ type: 'memory-saved', data: payload }, tenantId),
    });
    this._smbInbox = new SmbInboxService(db);
    this._appointmentBoard = new AppointmentBoardService(db);
    this._wabaIngest = new WabaIngestService({
      db,
      onBroadcast: (payload, tenantId) => this._broadcast(payload, tenantId),
      actionItemService: this._actionItemService,
      mediaIndexService: this._mediaIndexService,
    });
    /** @type {(() => Promise<{ healthy?: boolean, provider?: string, model?: string }|void>)|null} */
    this._reloadMediaIndexProvider = reloadMediaIndexProvider || null;
    this._userSessions = new UserSessionService(this.db.getSqliteDatabase());

    this._app = express();
    this._server = createServer(this._app);
    this._clients = new Set();

    /**
     * Per-tenant runtime state (prevents data/status leakage across users).
     * @type {Map<string, {
     *   extensionConnected: boolean,
     *   waState: string,
     *   waMessage: string,
     *   waQrDataUrl: string | null,
     *   waClient: any | null,
     *   syncStats: { syncing: boolean, total: number, current: number, totalMessages: number, progress: number | null }
     * }>}
     */
    this._tenantState = new Map();
    this._chatNameBroadcastTimers = new Map();
    this._senderResolveCooldown = new Map();

    /** @type {Map<string, { ts: number, onboarding: boolean }>} */
    this._gmailOAuthState = new Map();

    this._wss = new WebSocketServer({
      server: this._server,
      verifyClient: (info) => this._verifyWsClient(info),
    });
    this._setupWebSocket();
    this._migrateLegacyDataToWaTenant();
    if (config.isDesktopApp) this._normalizeDesktopSessions();
    else this._normalizeLocalSessions();
    this._setupRoutes();
  }

  _isPublicInternetDeploy() {
    return isPublicInternetDeploy();
  }

  /** Set HttpOnly cookie `Secure` flag: true in production/HTTPS. */
  _isSecureCookieDeployment() {
    return this._isPublicInternetDeploy() || String(process.env.FORCE_SECURE_COOKIES || '').toLowerCase() === 'true';
  }

  /**
   * If exactly one WA identity exists (single-user local deployment), return its tenant_id
   * so new browser sessions can reuse it instead of creating empty tenants.
   */
  _findSoleTenantFromWaIdentity() {
    try {
      const sql = this.db.getSqliteDatabase();
      const rows = sql.prepare('SELECT tenant_id FROM wa_identities LIMIT 2').all();
      if (rows.length === 1) return rows[0].tenant_id;
    } catch (_) { /* table may not exist yet */ }
    return null;
  }

  /** Local installs: reuse the tenant that already holds imported/synced messages. */
  _findLocalTenantWithMostMessages() {
    if (this._isPublicInternetDeploy()) return null;
    try {
      const sql = this.db.getSqliteDatabase();
      const row = sql.prepare(`
        SELECT tenant_id AS tenantId, COUNT(*) AS c
        FROM messages
        GROUP BY tenant_id
        ORDER BY c DESC
        LIMIT 1
      `).get();
      if (row?.tenantId && row.c > 0) return row.tenantId;
    } catch (_) { /* ignore */ }
    return null;
  }

  _desktopTenantId() {
    return config.defaultTenantId || LEGACY_TENANT_ID;
  }

  /** Remove the on-disk media folder created for an `@imported` archive. */
  _removeImportedChatMedia(chatJid) {
    if (!String(chatJid || '').endsWith('@imported')) return;
    const dirName = String(chatJid).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const dir = resolve(config.mediaDir, dirName);
    const root = resolve(config.mediaDir);
    const rel = relative(root, dir);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn('[Import] media cleanup failed:', err.message);
    }
  }

  /**
   * The one tenant a local install should use. `src/index.js` runs every background indexer
   * (summaries, media, embeddings) under `config.defaultTenantId`, so a browser session bound
   * to any other tenant sees chats that are never indexed — or, as with imports, no chats at all.
   */
  _localCanonicalTenantId() {
    return this._findSoleTenantFromWaIdentity()
      || this._findLocalTenantWithMostMessages()
      || config.defaultTenantId
      || LEGACY_TENANT_ID;
  }

  /**
   * Sessions minted on a local install before `_localCanonicalTenantId()` existed point at
   * throwaway UUID tenants that hold nothing, which hid already-imported chats from the sidebar.
   * Only empty tenants are rebound, so two populated tenants are never merged into one session.
   */
  _normalizeLocalSessions() {
    if (config.isDesktopApp) return;
    if (this._isPublicInternetDeploy()) return;
    if (!isJwtAuthEnabled()) return;
    const canonical = this._localCanonicalTenantId();
    try {
      const sql = this.db.getSqliteDatabase();
      const n = sql.prepare(`
        UPDATE user_sessions SET tenant_id = ?
        WHERE tenant_id != ?
          AND tenant_id NOT IN (SELECT DISTINCT tenant_id FROM messages)
      `).run(canonical, canonical).changes;
      if (n > 0) console.log(`[Local] Rebound ${n} empty session tenant(s) to ${canonical}`);
    } catch (e) {
      console.warn('[Local] session normalize:', e.message);
    }
  }

  _normalizeDesktopSessions() {
    try {
      const tid = this._desktopTenantId();
      const sql = this.db.getSqliteDatabase();
      const n = sql.prepare('UPDATE user_sessions SET tenant_id = ? WHERE tenant_id != ?').run(tid, tid).changes;
      if (n > 0) console.log(`[Desktop] Rebound ${n} session(s) to tenant ${tid}`);
    } catch (e) {
      console.warn('[Desktop] session normalize:', e.message);
    }
  }

  /**
   * Desktop app: one stable workspace — never spin up empty UUID tenants per tab/request.
   * @returns {boolean} true when handled
   */
  _applyDesktopTenantSession(req, res, next) {
    if (!config.isDesktopApp) return false;

    const tid = this._desktopTenantId();
    const secure = this._isSecureCookieDeployment();
    let sid = getSessionIdFromRequest(req);
    let row = sid ? this._userSessions.getById(sid) : null;

    if (row && row.tenant_id !== tid) {
      this._userSessions.rebindTenant(sid, tid);
      row = { ...row, tenant_id: tid };
    }

    if (!row) {
      sid = this._userSessions.create(tid);
      setSessionCookie(res, sid, { secure });
    } else {
      this._userSessions.touch(sid);
    }

    req.tenantId = tid;
    req.waSessionId = sid;
    this._getTenantState(tid).sessionId = sid;
    runWithTenant(tid, () => next());
    return true;
  }

  /**
   * On local installs, data imported before multi-tenant was introduced lives
   * under `legacy-default`.  Move it to the active WA tenant so the user sees
   * all their chats in one place.
   */
  _migrateLegacyDataToWaTenant() {
    if (this._isPublicInternetDeploy()) return;
    const waTenant = this._findSoleTenantFromWaIdentity();
    if (!waTenant || waTenant === LEGACY_TENANT_ID) return;
    const sql = this.db.getSqliteDatabase();
    const legacyCount = sql.prepare(
      'SELECT COUNT(*) AS c FROM messages WHERE tenant_id = ?',
    ).get(LEGACY_TENANT_ID)?.c || 0;
    if (legacyCount === 0) return;
    console.log(`[Migration] Moving ${legacyCount} legacy-default messages → tenant ${waTenant}`);
    const migrate = sql.transaction(() => {
      // Move messages that don't conflict; delete duplicates that already exist under the target tenant.
      sql.prepare(`
        UPDATE messages SET tenant_id = ?
        WHERE tenant_id = ?
          AND message_id NOT IN (SELECT message_id FROM messages WHERE tenant_id = ?)
      `).run(waTenant, LEGACY_TENANT_ID, waTenant);
      sql.prepare('DELETE FROM messages WHERE tenant_id = ?').run(LEGACY_TENANT_ID);
      try { sql.prepare('UPDATE chat_import_touches SET tenant_id = ? WHERE tenant_id = ?').run(waTenant, LEGACY_TENANT_ID); } catch (_) {}
      try { sql.prepare('UPDATE daily_summaries SET tenant_id = ? WHERE tenant_id = ?').run(waTenant, LEGACY_TENANT_ID); } catch (_) {}
    });
    migrate();
    console.log(`[Migration] Done — legacy data merged into active tenant.`);
  }

  _getTenantState(tenantId) {
    const tid = tenantId || LEGACY_TENANT_ID;
    let st = this._tenantState.get(tid);
    if (!st) {
      const authDir = join(config.dataDir, 'tenants', tid, '.baileys_auth');
      const hasAuth = existsSync(join(authDir, 'creds.json'));

      st = {
        extensionConnected: false,
        waState: 'DISCONNECTED',
        waMessage: hasAuth ? 'Not connected' : 'Logged out — rescan QR to reconnect',
        waQrDataUrl: null,
        waClient: null,
        sessionId: null,
        syncStats: { syncing: false, total: 0, current: 0, totalMessages: 0, progress: null },
      };
      this._tenantState.set(tid, st);
    }
    return st;
  }

  /**
   * The QR this tenant should currently be shown, or null.
   *
   * The live client is the source of truth: it drops its QR once WhatsApp expires it, and
   * a code the phone will refuse must never be replayed from cache — a scan that silently
   * does nothing is indistinguishable from a broken QR, and a stale cached QR also makes
   * `hasQr` lie, so the browser never asks the server to reconnect.
   */
  _currentQr(st) {
    if (st.waClient) st.waQrDataUrl = st.waClient.latestQr || null;
    return st.waQrDataUrl;
  }

  /**
   * Ask WhatsApp for profile and group pictures we have not stored yet.
   * Pass `jids` for a few new chats; omit it to walk the sidebar newest-first.
   */
  _enqueueChatAvatars(tid, waClient, jids) {
    if (!waClient?.enqueueAvatarFetches) return;
    runWithTenant(tid, () => {
      const ordered = Array.isArray(jids) && jids.length
        ? jids
        : this.db.listChatJidsByRecency();
      const need = jidsNeedingAvatars(ordered, this.db.listChatAvatarJids());
      if (need.length) waClient.enqueueAvatarFetches(need);
    });
  }

  _runWaHistoryCompleteHooks(tid, waClient) {
    const st = this._getTenantState(tid);
    if (st.waHistoryHooksDone) return;
    st.waHistoryHooksDone = true;
    this._getCachedTotalStats(tid, { force: true });
    // Never auto-request phone history here. Linked-device dumps need the phone awake;
    // locking the screen aborts them and WhatsApp retries with “syncing stopped” alerts.
    // Resume only eligible work deferred during ingestion. Do not start summary
    // generation or opt new chats into AI indexing when history completes.
    runWithTenant(tid, () => {
      if (!config.indexAutoEnabled && !this.db.listIndexOptInJids?.().length) return;
      this._mediaIndexService?.scheduleProcess?.();
      this._embeddingIndexService?.scheduleProcess?.();
    });
    // Newest chats first. The client holds the queue until history sync has finished.
    this._enqueueChatAvatars(tid, waClient);
    if (waClient?.syncResolvedNamesToDb) {
      setTimeout(() => {
        void runWithTenant(tid, async () => {
          try {
            const n = await waClient.syncResolvedNamesToDb(this.db);
            if (n > 0) {
              this._broadcast({
                type: 'chat-names-refreshed',
                data: { stats: this._getCachedTotalStats(tid, { force: true }) },
              }, tid);
            }
          } catch (e) {
            console.warn('[WA] syncResolvedNamesToDb:', e.message);
          }
        });
      }, 2000);
    }
    if (config.waAutoAppStateResync && waClient?.refreshPhoneBookNamesInDb) {
      setTimeout(() => {
        void runWithTenant(tid, async () => {
          try {
            const n = await waClient.refreshPhoneBookNamesInDb(this.db);
            this._broadcast({
              type: 'chat-names-refreshed',
              data: { stats: this._getCachedTotalStats(tid, { force: true }), rowsUpdated: n },
            }, tid);
          } catch (e) {
            console.warn('[WA] refreshPhoneBookNamesInDb:', e.message);
          }
        });
      }, 5500);
    }
  }

  /** True while linked-device history is still streaming (heavy work should yield). */
  /**
   * Server-side mirror of `isWaUiReady()` in public/index.html: when this is false the
   * sidebar lists imported archives only, so indexers deprioritise WA-synced chats.
   */
  isTenantWaLive(tenantId) {
    const st = this._getTenantState(tenantId);
    return st.waState === 'READY' || st.waState === 'SYNCING';
  }

  getTenantWaClient(tenantId) {
    return this._getTenantState(tenantId).waClient || null;
  }

  /** True only while WhatsApp is actually delivering history — see `isWaIngestionActive`. */
  isTenantWaHistoryBusy(tenantId) {
    const st = this._getTenantState(tenantId);
    const wa = st.waClient;
    const isPhoneHistoryInflight = Boolean(wa?._phoneHistory?.inflight);
    return isWaIngestionActive({
      waState: st.waState,
      isInitialHistorySync: st.waClient?.isInitialHistorySync,
    }) || isPhoneHistoryInflight;
  }

  /**
   * Coalesce contact-name writes into one sidebar refresh. Matches the 2s delay already
   * used after history completes before `syncResolvedNamesToDb`.
   */
  _scheduleChatNamesBroadcast(tid) {
    const prev = this._chatNameBroadcastTimers.get(tid);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this._chatNameBroadcastTimers.delete(tid);
      this._broadcast({
        type: 'chat-names-refreshed',
        data: { stats: this._getCachedTotalStats(tid, { force: true }) },
      }, tid);
    }, 2000);
    this._chatNameBroadcastTimers.set(tid, timer);
  }

  /**
   * Coarse background-work phase for the sidebar sync indicator, in pipeline order.
   * The indexers are process-wide singletons, so only the `syncing` phase is tenant-scoped;
   * on a multi-tenant deployment the later phases read as "someone is indexing".
   *
   * @returns {'syncing'|'indexing'|'media'|null}
   */
  getIndexingPhase(tenantId) {
    if (this.isTenantWaHistoryBusy(tenantId)) return 'syncing';
    if (this.summaryService?.isBusy?.() || this._embeddingIndexService?.isBusy?.()) return 'indexing';
    if (this._mediaIndexService?.isBusy?.()) return 'media';
    return null;
  }

  _getCachedTotalStats(tenantId, { force = false } = {}) {
    const st = this._getTenantState(tenantId);
    const busy = this.isTenantWaHistoryBusy(tenantId);
    const now = Date.now();
    if (!force && busy && st._statsCache && now - (st._statsCacheAt || 0) < 2500) {
      return st._statsCache;
    }
    const stats = runWithTenant(tenantId, () => this.db.getTotalStats());
    st._statsCache = stats;
    st._statsCacheAt = now;
    return stats;
  }

  _invalidateChatListCaches(tenantId) {
    try {
      const st = this._getTenantState(tenantId);
      invalidateChatListCache(st);
    } catch { /* ignore */ }
  }

  /**
   * Sidebar roster for GET /api/chats — cached in memory so WS-driven refreshes
   * do not re-run getChatStats() aggregations every few hundred ms.
   */
  async _getChatListForApi(tenantId, { force = false } = {}) {
    const tid = tenantId || getCurrentTenantId();
    const st = this._getTenantState(tid);
    const busy = this.isTenantWaHistoryBusy(tid);
    if (!force) {
      const hit = readChatListCache(st, { busy });
      if (hit) return hit;
    }

    let stats = runWithTenant(tid, () => this.db.getChatStats());
    try {
      const wa = st?.waClient;
      const skipHeavyOverlay = busy;
      if (wa && typeof wa.overlayResolvedChatNames === 'function') {
        stats = await wa.overlayResolvedChatNames(stats, { lidLookup: !skipHeavyOverlay });
      }
      if (wa && typeof wa.mergeLinkedPersonalChatStats === 'function') {
        stats = await wa.mergeLinkedPersonalChatStats(stats);
      }
      const liveUnread = wa && typeof wa.getUnreadCountsMap === 'function'
        ? wa.getUnreadCountsMap()
        : new Map();
      const persistedUnread = this.db.getAllChatUnread();
      const mentionMemo = new Map();
      stats = stats.map((row) => {
        const live = liveUnread.get(row.chatJid);
        const stored = persistedUnread.get(row.chatJid);
        const unreadCount = Math.max(
          Number.isFinite(live) ? live : 0,
          Number.isFinite(stored) ? stored : 0,
        );
        const preview = row.lastMessagePreview
          ? this._resolveNumericMentions(row.lastMessagePreview, wa, mentionMemo)
          : row.lastMessagePreview;
        return {
          ...row,
          lastMessagePreview: preview,
          unreadCount: unreadCount > 0 ? unreadCount : 0,
        };
      });
    } catch (_) {
      /* keep DB-only titles */
    }
    writeChatListCache(st, stats);
    return stats;
  }

  _getCachedSyncCompleteness(tenantId, { force = false } = {}) {
    const st = this._getTenantState(tenantId);
    const now = Date.now();
    const ttl = this.isTenantWaHistoryBusy(tenantId) ? 2500 : 1500;
    if (!force && st._syncCompCache && now - (st._syncCompCacheAt || 0) < ttl) {
      return st._syncCompCache;
    }
    let comp = {
      chatsWithMessages: 0,
      chatsAwaitingHistory: 0,
      rosterTotal: 0,
      pendingMediaWithStub: 0,
      pendingMediaStubless: 0,
    };
    try {
      comp = runWithTenant(tenantId, () => this.db.getSyncCompletenessStats());
    } catch (_) {}
    st._syncCompCache = comp;
    st._syncCompCacheAt = now;
    return comp;
  }

  _buildSyncStatus(tenantId, { forceComp = false } = {}) {
    const tid = tenantId || LEGACY_TENANT_ID;
    const st = this._getTenantState(tid);
    const wa = st.waClient;
    const isHistoryBusy = this.isTenantWaHistoryBusy(tid);
    const phoneHistoryInflight = Boolean(
      typeof wa?.isPhoneHistoryInflight === 'function'
        ? wa.isPhoneHistoryInflight()
        : wa?._phoneHistory?.inflight,
    );
    const mediaDraining = Boolean(
      typeof wa?.isMediaDraining === 'function'
        ? wa.isMediaDraining()
        : wa?._mediaDraining,
    );
    const activeHistorySync = Boolean(
      st.waState === 'SYNCING'
      || st.syncStats?.syncing
      || (wa?.isInitialHistorySync === true)
      || (isHistoryBusy && !phoneHistoryInflight),
    );
    const syncing = Boolean(activeHistorySync || phoneHistoryInflight || mediaDraining);

    const authDir = join(config.dataDir, 'tenants', tid, '.baileys_auth');
    const waConfigured = Boolean(
      existsSync(join(authDir, 'creds.json'))
      || st.waState === 'READY'
      || st.waState === 'SYNCING',
    );
    let initialHistorySyncDone = false;
    if (wa && typeof wa.isInitialHistorySyncDone === 'function') {
      initialHistorySyncDone = Boolean(wa.isInitialHistorySyncDone());
    } else {
      try {
        const cfgFile = join(config.dataDir, 'tenants', tid, 'wa-config.json');
        if (existsSync(cfgFile)) {
          initialHistorySyncDone = Boolean(JSON.parse(readFileSync(cfgFile, 'utf8'))?.initialHistorySyncDone);
        }
      } catch (_) {}
    }

    const comp = this._getCachedSyncCompleteness(tid, { force: forceComp });
    const pendingMedia = (comp.pendingMediaWithStub || 0) + (comp.pendingMediaStubless || 0);
    const hasIncompleteHistory = !initialHistorySyncDone || comp.chatsAwaitingHistory > 0;
    const hasIncompleteMedia = pendingMedia > 0;
    const deferred = comp.pendingMediaDeferred || 0;
    const remaining = Math.max(0, comp.pendingMediaWithStub - deferred);
    const incomplete = Boolean(
      !syncing
      && waConfigured
      && st.waState !== 'QR_READY'
      && (hasIncompleteHistory || hasIncompleteMedia),
    );

    const messages = st.syncStats?.totalMessages || 0;
    let progress = st.syncStats?.progress ?? null;
    if (!activeHistorySync && (phoneHistoryInflight || mediaDraining)) {
      progress = null;
    } else if (incomplete && (progress == null || progress >= 100)) {
      if (comp.rosterTotal > 0 && comp.chatsAwaitingHistory > 0) {
        progress = Math.min(99, Math.round((comp.chatsWithMessages / comp.rosterTotal) * 100));
      } else {
        progress = null;
      }
    }

    let label = null;
    if (activeHistorySync) {
      if (progress != null && progress > 0 && progress < 100) {
        label = `Syncing WhatsApp chats… ${progress}%`;
      } else if (messages > 0) {
        label = `Syncing… ${messages.toLocaleString()} msgs`;
      } else {
        label = 'Syncing chats & history…';
      }
    } else if (phoneHistoryInflight) {
      label = 'Pulling older messages from phone…';
    } else if (mediaDraining) {
      label = remaining || deferred
        ? `Downloading media… (${remaining} remaining${deferred ? `, ${deferred} awaiting retry` : ''})`
        : 'Downloading WhatsApp media…';
    } else if (incomplete) {
      if (wa?.isMediaStorageLow?.() && hasIncompleteMedia) {
        label = 'Media paused · Downloads resume automatically when more than 2 GB is free.';
      } else if (!initialHistorySyncDone) {
        if (st.waState === 'DISCONNECTED' || st.waState === 'LOADING') {
          label = 'Connecting to resume WhatsApp history sync…';
        } else if (comp.chatsAwaitingHistory > 0) {
          label = `Sync incomplete · ${comp.chatsAwaitingHistory} chat${comp.chatsAwaitingHistory === 1 ? '' : 's'} awaiting history`;
        } else {
          label = 'WhatsApp history sync incomplete — open a chat to pull older messages';
        }
      } else if (deferred && !remaining && !comp.chatsAwaitingHistory && !comp.pendingMediaStubless) {
        label = `${deferred} media awaiting retry · Open the chat to retry from your phone`;
      } else if (comp.chatsAwaitingHistory > 0 && pendingMedia > 0) {
        label = `Sync incomplete · ${comp.chatsAwaitingHistory} chats awaiting history · ${pendingMedia} media pending`;
      } else if (comp.chatsAwaitingHistory > 0) {
        label = `Sync incomplete · ${comp.chatsAwaitingHistory} chat${comp.chatsAwaitingHistory === 1 ? '' : 's'} awaiting older history`;
      } else if (comp.pendingMediaStubless > 0) {
        label = `Older history incomplete · ${comp.pendingMediaStubless} media awaiting phone history`;
      } else if (comp.pendingMediaWithStub > 0) {
        label = `Media sync incomplete · ${comp.pendingMediaWithStub} item${comp.pendingMediaWithStub === 1 ? '' : 's'} pending`;
      }
    }

    return {
      syncing,
      incomplete,
      activeHistorySync,
      phoneHistoryInflight,
      mediaDraining,
      initialHistorySyncDone,
      waConfigured,
      progress,
      messages,
      label,
      chatsAwaitingHistory: comp.chatsAwaitingHistory,
      pendingMedia,
    };
  }

  _originPolicy(req) {
    return {
      isPublicInternet: this._isPublicInternetDeploy(),
      renderOrigin: renderPublicOrigin(),
      extraOrigins: extraAllowedOriginsFromEnv(),
      path: req?.path || '',
    };
  }

  /** @returns {boolean} */
  _verifyWsClient(info) {
    const req = info.req;
    const origin = info.origin || req?.headers?.origin;
    if (origin && !isTrustedBrowserOrigin(origin, this._originPolicy({ path: '/' }))) {
      return false;
    }

    // Desktop / local: never drop the live-message socket for a missing cookie.
    // The first page load races WebSocket vs the httpOnly session cookie; rejecting
    // here left the UI on stale SQLite until a full reload.
    if (config.isDesktopApp) {
      const tid = this._desktopTenantId();
      const cookies = parse(String(req.headers?.cookie || ''));
      let sid = getSessionIdFromRequest({ cookies, headers: req.headers });
      let row = sid ? this._userSessions.getById(sid) : null;
      if (row && row.tenant_id !== tid) {
        this._userSessions.rebindTenant(sid, tid);
        row = { ...row, tenant_id: tid };
      }
      if (!row) sid = this._userSessions.create(tid);
      req.tenantId = tid;
      req.waSessionId = sid;
      this._getTenantState(tid).sessionId = sid;
      return true;
    }

    if (isJwtAuthEnabled()) {
      const cookies = parse(String(req.headers?.cookie || ''));
      const sid = getSessionIdFromRequest({ cookies, headers: req.headers });
      const row = sid ? this._userSessions.getById(sid) : null;
      if (row) {
        this._userSessions.touch(sid);
        req.tenantId = row.tenant_id;
        req.waSessionId = sid;
        return true;
      }
      if (!this._isPublicInternetDeploy()) {
        const tid = this._localCanonicalTenantId();
        req.tenantId = tid;
        return true;
      }
      return false;
    }
    req.tenantId = config.defaultTenantId || LEGACY_TENANT_ID;
    return true;
  }

  /** Default callback URL when not using browser `origin` (must match an entry in Google Cloud Console). */
  _defaultGmailRedirectUri() {
    const fixed = (config.googleRedirectUri || process.env.GOOGLE_REDIRECT_URI || '').trim();
    if (fixed) return fixed.replace(/\/$/, '');
    const base = process.env.RENDER_EXTERNAL_URL || `http://localhost:${config.webPort}`;
    return `${String(base).replace(/\/$/, '')}/api/gmail/oauth/callback`;
  }

  /**
   * Browser often uses `http://localhost:3000` while the server defaulted to `127.0.0.1` — Google requires
   * an exact redirect_uri match. Prefer `?origin=` from the client, or env override.
   */
  _isAllowedOAuthOrigin(originParam) {
    if (!originParam || typeof originParam !== 'string') return null;
    try {
      const u = new URL(originParam);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const host = u.hostname;
      if (host === 'localhost' || host === '127.0.0.1') {
        return `${u.protocol}//${u.host}`;
      }
      const render = process.env.RENDER_EXTERNAL_URL;
      if (render) {
        try {
          if (u.origin === new URL(render).origin) return u.origin;
        } catch { /* ignore */ }
      }
      const extra = config.googleOauthPublicOrigins || process.env.GOOGLE_OAUTH_PUBLIC_ORIGINS || '';
      for (const raw of extra.split(',')) {
        const t = raw.trim();
        if (!t) continue;
        try {
          const allowed = new URL(t.includes('://') ? t : `https://${t}`).origin;
          if (u.origin === allowed) return u.origin;
        } catch { /* ignore */ }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Full redirect_uri for authorize + token exchange (one string for both steps).
   * Prefer a validated browser `?origin=` (e.g. http://localhost:3000) over GOOGLE_REDIRECT_URI so local
   * dev works when the env still points at production; Google Console must list both redirect URIs.
   */
  _resolveGmailOAuthRedirectUri(req) {
    const origin = req.query?.origin;
    const allowed = origin ? this._isAllowedOAuthOrigin(origin) : null;
    if (allowed) return `${allowed.replace(/\/$/, '')}/api/gmail/oauth/callback`;
    return this._defaultGmailRedirectUri();
  }

  _gmailOAuth2Client(redirectUri) {
    const id = config.googleClientId || process.env.GOOGLE_CLIENT_ID;
    const secret = config.googleClientSecret || process.env.GOOGLE_CLIENT_SECRET;
    if (!id || !secret) return null;
    const uri = redirectUri || this._defaultGmailRedirectUri();
    return new google.auth.OAuth2(id, secret, uri);
  }

  _gmailConfigured() {
    return !!this._gmailOAuth2Client();
  }

  _ensureTenantWaClient(tenantId) {
    const tid = tenantId || LEGACY_TENANT_ID;
    const st = this._getTenantState(tid);
    if (st.waClient) return st.waClient;

    const baseDir = join(config.dataDir, 'tenants', tid);
    const authDir = join(baseDir, '.baileys_auth');
    const cfgFile = join(baseDir, 'wa-config.json');
    mkdirSync(baseDir, { recursive: true });

    const waClient = new WaClient({
      authDir,
      configFile: cfgFile,
      db: this.db,
      tenantId: tid,
      onQr: (dataUrl) => {
        st.waQrDataUrl = dataUrl;
        st.waState = 'QR_READY';
        this._broadcast({ type: 'wa-qr', data: { qr: dataUrl } }, tid);
      },
      onReady: async (info) => {
        console.log(`[WA] Tenant ${tid} logged in as ${info.name || info.phone}`);
        try {
          const ownerJid = waClient?._ownerJid || (info?.phone ? `${info.phone}@s.whatsapp.net` : '');
          await this._maybeBindSessionToWhatsAppIdentity({
            currentTenantId: tid,
            sessionId: st.sessionId,
            ownerJid,
          });
        } catch (e) {
          console.warn('[WA] identity bind:', e.message);
        }
      },
      onStatus: ({ state, message }) => {
        st.waState = state;
        st.waMessage = message;
        if (state === 'SYNCING') {
          st.syncStats = { ...st.syncStats, syncing: true };
        } else if (state !== 'READY') {
          st.syncStats = { ...st.syncStats, syncing: false, progress: null };
        }

        if (state !== 'READY' && state !== 'SYNCING') {
          st.extensionConnected = false;
        }

        if (state === 'QR_READY' || state === 'DISCONNECTED' || state === 'LOADING') {
          st.waHistoryHooksDone = false;
          st.contactSyncAutoDone = false;
        }
        if (state !== 'QR_READY') {
          // The cached QR belongs to the socket that just left the pairing screen.
          st.waQrDataUrl = null;
        }
        if (state === 'READY') {
          st.extensionConnected = true;
          runWithTenant(tid, () => this._expenseReconciliationService?.recoverPending?.(tid));
        }
        const stats = this._getCachedTotalStats(tid);
        st._syncCompCache = null;
        this._broadcast({
          type: 'wa-status',
          data: {
            state, message, stats,
            sync: this._buildSyncStatus(tid, { forceComp: true }),
          },
        }, tid);
      },
      onProgress: ({ completed, total, messages, progress = null, done = false }) => {
        st.syncStats = {
          ...st.syncStats,
          syncing: !done,
          totalMessages: messages,
          progress,
        };
        st._syncCompCache = null;
        this._broadcast({
          type: 'sync-progress',
          data: {
            completed,
            total,
            messages,
            progress,
            done,
            sync: this._buildSyncStatus(tid, { forceComp: done }),
          },
        }, tid);
      },
      onSyncActivityChange: () => {
        st._syncCompCache = null;
        const stats = this._getCachedTotalStats(tid);
        this._broadcast({
          type: 'wa-status',
          data: {
            state: st.waState,
            message: st.waMessage,
            stats,
            sync: this._buildSyncStatus(tid, { forceComp: true }),
          },
        }, tid);
      },
      onChatsPreview: (preview) => {
        if (Array.isArray(preview) && preview.length) {
          st._syncCompCache = null;
          // Persist the roster: previews are the only place we learn about chats that
          // have no messages yet, and browser-side rows are dropped by the next
          // refreshDash() since /api/chats is rebuilt from the messages table.
          runWithTenant(tid, () => {
            try {
              this.db.upsertChatRoster(preview);
            } catch (e) {
              console.warn('[WA] chat roster upsert:', e.message);
            }
          });
          markChatListCacheDirty(st);
          // During the initial history sync, picture queries wait. After that, a new
          // chat still needs its photo.
          if (!waClient.isInitialHistorySync) {
            this._enqueueChatAvatars(tid, waClient, preview.map((p) => p.chatJid));
          }
          this._broadcast({ type: 'sync-chats-preview', data: { chats: preview } }, tid);
        }
      },
      onUnreadCounts: (updates) => {
        runWithTenant(tid, () => {
          try {
            for (const u of updates || []) {
              if (!u?.chatJid) continue;
              const n = Math.max(0, Number(u.unreadCount) || 0);
              if (n <= 0) this.db.clearChatUnread(u.chatJid);
              else this.db.setChatUnread(u.chatJid, n);
            }
          } catch (e) {
            console.warn('[WA] persist unread:', e.message);
          }
        });
        const unreadUpdates = updates || [];
        if (unreadUpdates.length) {
          patchChatListCache(
            this._getTenantState(tid),
            unreadUpdates.map((u) => ({
              chatJid: u.chatJid,
              unreadCount: u.unreadCount,
              count: 0,
              lastMessageTs: 0,
            })),
          );
        }
        this._broadcast({ type: 'wa-unread', data: { updates: unreadUpdates } }, tid);
      },
      onHistorySyncComplete: () => this._runWaHistoryCompleteHooks(tid, waClient),
      onResolvedDisplayName: (jid, name) => {
        runWithTenant(tid, () => {
          this.db.propagateChatDisplayName(jid, name);
        });
        this._scheduleChatNamesBroadcast(tid);
      },
      onResolvedSenderName: (jid, name) => {
        if (!jid || !name) return;
        runWithTenant(tid, async () => {
          try {
            let targets = [jid];
            if (typeof waClient.getLinked1on1Jids === 'function') {
              try {
                const linked = await waClient.getLinked1on1Jids(jid);
                if (linked?.length) targets = [...new Set([jid, ...linked])];
              } catch (_) {}
            }
            const updated = this.db.backfillSenderName(targets, name);
            if (updated > 0 || !isUpgradeableSenderName(name)) {
              const updates = targets.map((tJid) => ({
                senderJid: tJid,
                sender: name,
                changed: updated,
              }));
              this._broadcast({
                type: 'sender-names-resolved',
                data: {
                  chatJid: jid,
                  chatTouches: targets.map((tJid) => ({ chatJid: tJid })),
                  updates,
                },
              }, tid);
            }
          } catch (e) {
            console.warn('[WA] backfill sender error:', e.message);
          }
        });
      },
      onMessages: (rows) => {
        const historyBusy = this.isTenantWaHistoryBusy(tid);
        runWithTenant(tid, () => {
          const { count: inserted, insertedMessageIds } = this.db.insertMessageBatch(rows);
          const lastNameByChat = new Map();
          for (const r of rows || []) {
            if (r?.chatJid && r?.chatName) lastNameByChat.set(r.chatJid, r.chatName);
          }
          for (const [chatJid, chatName] of lastNameByChat) {
            if (!historyBusy && waClient?.propagateDisplayNameForChat) {
              void waClient.propagateDisplayNameForChat(this.db, chatJid, chatName).catch(() => {});
            } else if (!historyBusy) {
              this.db.propagateChatDisplayName(chatJid, chatName);
            }
          }
          if (inserted > 0) {
            st._syncCompCache = null;
            if (!historyBusy || inserted >= 200) {
              console.log(`[WA] Tenant ${tid} saved ${inserted} new messages`);
            }
          }
          // Always push a live tick so the sidebar/open chat refresh even when
          // Baileys re-delivers a message we already stored (INSERT OR IGNORE).
          if ((rows || []).length) {
            const baseTouches = buildChatTouchesFromMessageRows(rows);
            const stNow = this._getTenantState(tid);
            // Keep in-memory roster warm: patch known chats; invalidate if a new chat appeared.
            const allKnown = patchChatListCache(stNow, baseTouches);
            if (inserted > 0 && !allKnown) markChatListCacheDirty(stNow);
            const waNow = stNow?.waClient;
            void (async () => {
              const chatTouches = await expandChatTouchesWithLinkedJids(waNow, baseTouches);
              this._broadcast({
                type: 'new-messages',
                data: {
                  count: inserted,
                  stats: this._getCachedTotalStats(tid),
                  chatTouches,
                },
              }, tid);
            })().catch(() => {
              this._broadcast({
                type: 'new-messages',
                data: {
                  count: inserted,
                  stats: this._getCachedTotalStats(tid),
                  chatTouches: baseTouches,
                },
              }, tid);
            });
          }
          if (inserted > 0 && !historyBusy) {
            this._mediaIndexService?.scheduleProcess?.();
            this._embeddingIndexService?.scheduleProcess?.();
            this._actionItemService?.enqueueByMessageIds(insertedMessageIds);
            for (const messageId of insertedMessageIds) {
              this._expenseReconciliationService?.enqueueMessage?.(messageId, tid);
            }
          }
        });
      },
      onSearchQuery: async (query) => {
        try {
          return await runWithTenant(tid, async () => this.searchEngine.search(query, null));
        } catch (e) {
          return { error: e.message };
        }
      },
      onDisconnected: () => console.log(`[WA] Tenant ${tid} connection closed`),
      onMediaPath: (messageId, mediaPath) => {
        st._syncCompCache = null;
        runWithTenant(tid, () => {
          this.db.updateMessageMediaPath(messageId, mediaPath);
          const chatJid = this.db.getMessageChatJid(messageId);
          this._broadcast(
            { type: 'message-media-ready', data: { messageId: String(messageId), chatJid } },
            tid,
          );
          this._mediaIndexService?.scheduleProcess?.();
          this._embeddingIndexService?.scheduleProcess?.();
          this._expenseReconciliationService?.enqueueMessage?.(messageId, tid);
        });
      },
      onLoadMediaPage: (before) => runWithTenant(tid, () => this.db.pendingMediaPage(before)),
      onLoadPendingMediaStubs: (chatJid) => {
        return runWithTenant(tid, () => {
          const out = [];
          for (const r of this.db.listPendingMediaWithDownloadStub(chatJid || null) || []) {
            const stub = parseMediaDownloadStub(r.mediaDownloadJson);
            if (!stub) continue;
            out.push({
              msg: stub,
              row: {
                messageId: r.messageId,
                chatJid: r.chatJid,
                chatName: r.chatName,
                sender: r.sender,
                mediaType: r.mediaType,
                mediaCaption: r.mediaCaption,
                mediaPath: null,
                timestamp: r.timestamp,
              },
            });
          }
          return out;
        });
      },
      onLoadDeferredLargeVideos: (chatJid, limit = 10) => {
        return runWithTenant(tid, () => {
          const out = [];
          for (const r of this.db.listDeferredLargeVideoStubs(chatJid || null, limit) || []) {
            const stub = parseMediaDownloadStub(r.mediaDownloadJson);
            if (!stub) continue;
            out.push({
              msg: stub,
              row: {
                messageId: r.messageId,
                chatJid: r.chatJid,
                chatName: r.chatName,
                sender: r.sender,
                mediaType: r.mediaType,
                mediaCaption: r.mediaCaption,
                mediaPath: null,
                timestamp: r.timestamp,
              },
            });
          }
          return out;
        });
      },
      onClearDeferredVideoPath: (chatJid, messageId) => {
        return runWithTenant(tid, () => {
          if (typeof this.db.clearUnavailableMediaPaths === 'function') {
            return this.db.clearUnavailableMediaPaths(chatJid, messageId);
          }
          return 0;
        });
      },
      onMediaNeedsDownload: (messageId) => runWithTenant(tid, () => this.db.mediaNeedsDownload(messageId)),
      onClaimMediaDownload: (messageId) => runWithTenant(tid, () => this.db.claimMediaDownload(messageId)),
      onReleaseMediaDownloadClaim: (messageId) => runWithTenant(tid, () => this.db.releaseMediaDownloadClaim(messageId)),
      onMediaSettled: (messageId, expired) => {
        st._syncCompCache = null;
        runWithTenant(tid, () => {
          this.db.deferMediaDownload(messageId, expired);
          const chatJid = this.db.getMessageChatJid(messageId);
          this._broadcast(
            { type: 'message-media-ready', data: { messageId: String(messageId), chatJid } },
            tid,
          );
        });
      },
      onReaction: (payload) => {
        runWithTenant(tid, () => {
          const counts = this.db.mergeReactionEvent(
            payload.chatJid,
            payload.messageId,
            payload.emoji,
            payload.reactionMsgId,
            {
              groupingKey: payload.groupingKey,
              reactionKey: payload.reactionKey,
              updatedAt: payload.senderTimestampMs ? Math.floor(Number(payload.senderTimestampMs) / 1000) : null,
            },
          );
          if (counts) {
            this._broadcast(
              {
                type: 'message-reaction',
                data: {
                  chatJid: payload.chatJid,
                  messageId: payload.messageId,
                  counts,
                },
              },
              tid,
            );
          }
        });
      },
      onChatAvatar: (payload) => {
        if (!payload?.chatJid) return;
        runWithTenant(tid, () => {
          const saved = this.db.setChatAvatar(payload.chatJid, payload);
          if (!saved) return;
          if (payload.missing && saved.previousRelPath
            && isSafeAvatarFileName(saved.previousRelPath)
            && !this.db.avatarRelPathInUse(saved.previousRelPath)) {
            try { unlinkSync(join(config.dataDir, 'avatars', saved.previousRelPath)); } catch (_) { /* already gone */ }
          }
          this._broadcast({
            type: 'chat-avatar',
            data: { chatJid: saved.chatJid, hasAvatar: saved.hasAvatar, avatarRev: saved.avatarRev },
          }, tid);
        });
      },
      onMessageReceipt: ({ chatJid, messageId, receiptStatus }) => {
        runWithTenant(tid, () => {
          const saved = this.db.updateMessageReceipt(chatJid, messageId, receiptStatus);
          if (!saved || saved.unchanged) return;
          this._broadcast({ type: 'message-receipt', data: saved }, tid);
        });
      },
      onMessageRevoked: ({ chatJid, messageId }) => {
        runWithTenant(tid, () => {
          const ok = this.db.markMessageRevoked(chatJid, messageId);
          if (ok) {
            this._broadcast(
              { type: 'message-revoked', data: { chatJid, messageId } },
              tid,
            );
          }
        });
      },
      onMessageEdited: ({ chatJid, messageId, text }) => {
        runWithTenant(tid, () => {
          const ok = this.db.updateMessageBody(chatJid, messageId, text);
          if (ok) {
            this._broadcast(
              { type: 'message-edited', data: { chatJid, messageId, text } },
              tid,
            );
          }
        });
      },
    });

    st.waClient = waClient;
    return waClient;
  }

  _tenantBaseDir(tid) {
    return join(config.dataDir, 'tenants', String(tid || LEGACY_TENANT_ID));
  }

  _moveTenantAuth(fromTid, toTid) {
    try {
      const fromBase = this._tenantBaseDir(fromTid);
      const toBase = this._tenantBaseDir(toTid);
      const fromAuth = join(fromBase, '.baileys_auth');
      const toAuth = join(toBase, '.baileys_auth');
      const fromCfg = join(fromBase, 'wa-config.json');
      const toCfg = join(toBase, 'wa-config.json');

      if (existsSync(fromAuth)) {
        // If destination already exists, back it up.
        if (existsSync(toAuth)) {
          const bak = `${toAuth}.bak-${Date.now()}`;
          renameSync(toAuth, bak);
        }
        renameSync(fromAuth, toAuth);
      }
      if (existsSync(fromCfg)) {
        if (existsSync(toCfg)) {
          const bak = `${toCfg}.bak-${Date.now()}`;
          renameSync(toCfg, bak);
        }
        renameSync(fromCfg, toCfg);
      }
    } catch (e) {
      console.warn('[WA] auth move:', e.message);
    }
  }

  async _maybeBindSessionToWhatsAppIdentity({ currentTenantId, sessionId, ownerJid }) {
    if (!isJwtAuthEnabled()) return;
    if (!sessionId) return;
    if (!ownerJid) return;
    const waHash = hashWhatsAppOwnerId(ownerJid);
    const sql = this.db.getSqliteDatabase();
    const now = Math.floor(Date.now() / 1000);
    sql.prepare('DELETE FROM wa_identities WHERE tenant_id IS NULL').run();

    const existing = sql.prepare('SELECT wa_hash, tenant_id FROM wa_identities WHERE wa_hash = ?').get(waHash);
    if (!existing) {
      sql.prepare(
        'INSERT INTO wa_identities (wa_hash, tenant_id, created_at, updated_at) VALUES (?,?,?,?)',
      ).run(waHash, currentTenantId, now, now);
      return;
    }
    const canonicalTenant = existing.tenant_id;
    if (!canonicalTenant || canonicalTenant === currentTenantId) {
      // refresh timestamp
      sql.prepare('UPDATE wa_identities SET updated_at = ? WHERE wa_hash = ?').run(now, waHash);
      return;
    }

    // Switch this session to canonical tenant and ask the browser to reload.
    sql.prepare('UPDATE user_sessions SET tenant_id = ? WHERE id = ?').run(canonicalTenant, sessionId);
    sql.prepare('UPDATE wa_identities SET updated_at = ? WHERE wa_hash = ?').run(now, waHash);

    // MUST stop Baileys before renaming `.baileys_auth` — moving creds while the socket / saveCreds is active
    // corrupts the session and typically yields immediate disconnect (408) right after scanning QR.
    const st = this._getTenantState(currentTenantId);
    const wa = st.waClient;
    if (wa && typeof wa.destroy === 'function') {
      try {
        await wa.destroy();
      } catch (e) {
        console.warn('[WA] destroy before auth move:', e.message);
      }
    }
    st.waClient = null;
    st.waQrDataUrl = null;
    st.waState = 'DISCONNECTED';
    st.waMessage = 'Switching workspace…';
    await new Promise((r) => setTimeout(r, 400));

    // Move newly-scanned Baileys auth into the canonical tenant dir so reconnects work.
    this._moveTenantAuth(currentTenantId, canonicalTenant);

    // Notify old-tenant websocket clients to reload; cookie now points to canonical tenant.
    this._broadcast({ type: 'session-switched', data: { toTenantId: canonicalTenant } }, currentTenantId);
  }

  /** Called by DailySummaryService while indexing thread summaries per chat. */
  onSummaryProgress(data) {
    this._broadcast({ type: 'summary-progress', data }, getCurrentTenantId());
  }

  /** Merge static PROVIDER_META with live Ollama Cloud /api/tags when an API key is available. */
  async _buildProvidersMeta(settings) {
    const oc = PROVIDER_META.ollama_cloud;
    const providers = {
      ...PROVIDER_META,
      ollama_cloud: { ...oc, models: [...oc.models] },
    };
    const sumProv = settings.summary_provider;
    const llmProv = settings.llm_provider;
    const key =
      (sumProv === 'ollama_cloud' ? (settings.summary_api_key || '') : '') ||
      (llmProv === 'ollama_cloud' ? (settings.llm_api_key || '') : '') ||
      (settings.llm_api_key || '') ||
      (settings.summary_api_key || '');
    if (key && String(key).trim()) {
      const remote = await fetchOllamaCloudModelNames(key);
      if (remote.length) {
        providers.ollama_cloud.models = [...new Set([...remote, ...providers.ollama_cloud.models])];
      }
    }
    return providers;
  }

  _setupWebSocket() {
    this._wss.on('connection', (ws, req) => {
      ws.tenantId = req.tenantId;
      this._clients.add(ws);
      ws.on('close', () => this._clients.delete(ws));
      ws.on('error', () => this._clients.delete(ws));
      // Send current state immediately on connect (scoped DB via AsyncLocalStorage)
      runWithTenant(ws.tenantId, () => {
        const st = this._getTenantState(ws.tenantId);
        this._sendTo(ws, {
          type: 'status',
          data: { connected: st.extensionConnected, stats: this.db.getTotalStats() },
        });
        this._sendTo(ws, {
          type: 'wa-status',
          data: {
            state: st.waState,
            message: st.waMessage,
            stats: this.db.getTotalStats(),
            sync: this._buildSyncStatus(ws.tenantId, { forceComp: true }),
          },
        });
        const qr = this._currentQr(st);
        if (qr) {
          this._sendTo(ws, { type: 'wa-qr', data: { qr } });
        }
      });
    });
  }

  _publicBaseUrl(req) {
    const render = String(process.env.RENDER_EXTERNAL_URL || '').trim();
    if (render) return render.replace(/\/$/, '');
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${config.webPort}`;
    return `${proto}://${host}`.replace(/\/$/, '');
  }

  _resolveTenantFromWabaBody(body) {
    const entries = Array.isArray(body?.entry) ? body.entry : [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const pid = change.value?.metadata?.phone_number_id;
        if (!pid) continue;
        const tid = this.db.findTenantIdBySetting('waba_phone_number_id', String(pid));
        if (tid) return tid;
      }
    }
    return config.defaultTenantId
      || this._findLocalTenantWithMostMessages()
      || LEGACY_TENANT_ID;
  }

  /** Meta Cloud API webhooks — no session cookie; tenant resolved from verify token / phone_number_id. */
  _registerWabaWebhookRoutes() {
    this._app.get('/api/waba/webhook', (req, res) => {
      try {
        const verifyToken = String(req.query['hub.verify_token'] || '');
        const tenantId = this.db.findTenantIdBySetting('waba_verify_token', verifyToken)
          || config.defaultTenantId
          || LEGACY_TENANT_ID;
        return runWithTenant(tenantId, () => {
          const result = this._wabaIngest.handleVerification(req.query, this.db);
          if (result.ok) return res.status(200).send(result.challenge);
          return res.sendStatus(403);
        });
      } catch (err) {
        console.error('[WABA] verify:', err.message);
        return res.sendStatus(500);
      }
    });

    this._app.post('/api/waba/webhook', async (req, res) => {
      try {
        const tenantId = this._resolveTenantFromWabaBody(req.body);
        let denied = false;
        await runWithTenant(tenantId, async () => {
          const cfg = getWabaConfig(this.db);
          if (!cfg.appSecret) {
            denied = true;
            return;
          }
          const sig = req.headers['x-hub-signature-256'];
          const raw = JSON.stringify(req.body);
          if (!verifyWabaSignature(cfg.appSecret, raw, sig)) {
            denied = true;
            return;
          }
          await this._wabaIngest.ingestWebhookBody(req.body, tenantId);
        });
        if (denied) return res.sendStatus(403);
        return res.sendStatus(200);
      } catch (err) {
        console.error('[WABA] webhook:', err.message);
        return res.sendStatus(500);
      }
    });
  }

  _setupRoutes() {
    this._app.disable('x-powered-by');
    this._app.use((req, res, next) => {
      applySecurityHeaders(req, res);
      applyTrustedCors(req, res, this._originPolicy(req));
      if (req.method === 'OPTIONS') {
        if (rejectUntrustedOrigin(req, res, this._originPolicy(req))) return;
        return res.sendStatus(204);
      }
      if (rejectUntrustedOrigin(req, res, this._originPolicy(req))) return;
      next();
    });
    this._app.use(cookieParser());
    // Transparent response gzip compression for JSON / text payloads > 1KB
    this._app.use((req, res, next) => {
      const acceptEncoding = req.headers['accept-encoding'] || '';
      if (!acceptEncoding.includes('gzip')) return next();

      const originalSend = res.send.bind(res);
      res.send = (body) => {
        if (res.headersSent) return originalSend(body);
        if (req.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304) {
          return originalSend(body);
        }
        if (res.getHeader('content-encoding')) {
          return originalSend(body);
        }

        let buffer;
        if (typeof body === 'string') {
          buffer = Buffer.from(body);
        } else if (Buffer.isBuffer(body)) {
          buffer = body;
        } else if (body && typeof body === 'object') {
          try {
            buffer = Buffer.from(JSON.stringify(body));
            if (!res.getHeader('content-type')) {
              res.setHeader('content-type', 'application/json; charset=utf-8');
            }
          } catch {
            return originalSend(body);
          }
        }

        if (!buffer || buffer.length < 1024) {
          return originalSend(body);
        }

        gzip(buffer, (err, compressed) => {
          if (err || res.headersSent) {
            return originalSend(body);
          }
          res.setHeader('content-encoding', 'gzip');
          res.setHeader('content-length', compressed.length);
          res.removeHeader('etag');
          return res.end(compressed);
        });
      };
      next();
    });
    // Stripe signature verification needs the raw body — before express.json().
    this._controlPlane = getControlPlaneStore(config.controlPlaneDbPath);
    registerStripeWebhookRoute(this._app, this._controlPlane);
    this._app.use(express.json({ limit: '5mb' }));

    this._registerWabaWebhookRoutes();

    /**
     * Per-request tenant: httpOnly `ws.sid` cookie and/or `Authorization: Bearer` opaque sessionId (extension/mobile).
     * No client-side password or JWT; identity is a server-issued session (WhatsApp-like single URL, isolated data).
     */
    this._app.use((req, res, next) => {
      if (req.method === 'OPTIONS') return next();
      const path = req.path || '';
      if (
        !path.startsWith('/api/')
        || path === '/api/health'
        || path === '/api/gmail/oauth/callback'
        || path.startsWith('/api/releases/download/')
        || path.startsWith('/api/control/')
        || path === '/api/analytics/downloads'
        || path === '/api/wa/sync-quota'  // desktop shell hook, loopback + secret-token checked in the handler
        || path === '/api/wa/local-status' // desktop shell sleep-guard poll, same loopback auth
      ) {
        return runWithTenant(LEGACY_TENANT_ID, () => next());
      }
      if (this._applyDesktopTenantSession(req, res, next)) return;
      if (!isJwtAuthEnabled()) {
        const tid = config.defaultTenantId
          || this._findSoleTenantFromWaIdentity()
          || LEGACY_TENANT_ID;
        return runWithTenant(tid, () => next());
      }
      // Claim endpoints must be accessible without creating a brand-new tenant implicitly.
      if (path === '/api/session/transfer/claim') {
        return runWithTenant(LEGACY_TENANT_ID, () => next());
      }
      const secure = this._isSecureCookieDeployment();
      let sid = getSessionIdFromRequest(req);
      let row = sid ? this._userSessions.getById(sid) : null;
      if (row) {
        this._userSessions.touch(sid);
        req.tenantId = row.tenant_id;
        req.waSessionId = sid;
        // Remember which session owns this tenant (used for WA identity binding on connect).
        this._getTenantState(req.tenantId).sessionId = sid;
        return runWithTenant(req.tenantId, () => next());
      }
      // On local-only installs, reuse the single workspace the background indexers run under so
      // the user isn't locked out of their own imports after clearing cookies. On deployed
      // servers, always give new visitors a fresh isolated tenant — never leak User A's chats.
      const reuseLocal = !this._isPublicInternetDeploy() ? this._localCanonicalTenantId() : null;
      let c;
      if (reuseLocal) {
        const sessionId = this._userSessions.create(reuseLocal);
        c = { sessionId, tenantId: reuseLocal };
      } else {
        c = this._userSessions.createTenantWithSession();
      }
      req.tenantId = c.tenantId;
      req.waSessionId = c.sessionId;
      this._getTenantState(req.tenantId).sessionId = c.sessionId;
      setSessionCookie(res, c.sessionId, { secure });
      return runWithTenant(req.tenantId, () => next());
    });

    registerAuthRoutes(this._app, {
      sessions: this._userSessions,
      isSecureCookie: () => this._isSecureCookieDeployment(),
    });

    registerControlPlaneRoutes(this._app, { store: this._controlPlane });

    // WhatsApp + Chrome extension ingest are tenant-scoped via the JWT middleware above.

    // Render / load balancers: use Health Check Path = /health or /api/health
    this._app.get('/health', (_req, res) => res.status(200).type('text/plain').send('ok'));
    this._app.get('/api/health', (_req, res) => res.status(200).json({ ok: true }));

    this._app.get('/download', (_req, res) => {
      res.sendFile(resolve(config.publicDir, 'download.html'), { dotfiles: 'allow' });
    });

    this._app.get('/api/releases/latest', async (_req, res) => {
      const repo = config.githubRepo;
      try {
        const data = await getLatestGitHubRelease(repo);
        return res.json(data);
      } catch (err) {
        return sendReleaseError(res, err, repo);
      }
    });

    this._app.get('/api/desktop/info', (_req, res) => {
      res.json({
        desktop: config.isDesktopApp,
        platform: process.platform,
        arch: process.arch,
      });
    });

    // GPT is the primary UI — redirect before static so public/index.html is not served at /.
    this._app.get('/', (_req, res) => res.redirect(302, '/gpt'));
    this._app.use(express.static(config.publicDir, {
      index: false,
      maxAge: 3600000,
      setHeaders: (res, filePath) => {
        if (/\.(css|js)$/i.test(filePath) || filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (/\.(svg|png|jpg|webp|woff2?)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        }
      },
    }));

    // ── Status ────────────────────────────────────────────────────────
    this._app.get('/api/app-config', (_req, res) => {
      res.json({
        importFirstMvp: config.importFirstMvp,
        waLiveSyncAutoConnect: config.waLiveSyncAutoConnect && !config.importFirstMvp,
        desktop: config.isDesktopApp,
        appVersion: config.appVersion || '',
        controlPlaneUrl: config.controlPlaneUrl || '',
        licenseGate: isLicenseGateEnabled(),
        trialDays: trialDays(),
        stripeEnabled: Boolean(
          (process.env.STRIPE_SECRET_KEY || '').trim()
          && (process.env.STRIPE_PRICE_ID || '').trim(),
        ),
      });
    });

    this._app.get('/api/status', (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      res.json({
        connected: st.extensionConnected,
        syncStatus: { ...st.syncStats },
        stats: this.db.getTotalStats(),
        indexingPhase: this.getIndexingPhase(tid),
        indexingPolicy: {
          minMessages: config.indexMinMessageCount,
          recentDays: config.indexRecentWindowDays,
        },
      });
    });

    // Cheap poll for the sidebar sync indicator — flag reads only, no DB work.
    this._app.get('/api/indexing-phase', (_req, res) => {
      res.json({ phase: this.getIndexingPhase(getCurrentTenantId()) });
    });

    // ── Session transfer (WhatsApp Web–style “link this device”) ──────
    this._app.post('/api/session/transfer/start', async (_req, res) => {
      try {
        const token = randomBytes(18).toString('hex'); // short-ish but unguessable
        const tenantId = getCurrentTenantId();
        const now = Math.floor(Date.now() / 1000);
        const expires = now + 5 * 60;
        const sql = this.db.getSqliteDatabase();
        // best-effort cleanup
        sql.prepare('DELETE FROM session_transfers WHERE expires_at < ?').run(now);
        sql.prepare('INSERT INTO session_transfers (token, tenant_id, created_at, expires_at) VALUES (?,?,?,?)')
          .run(token, tenantId, now, expires);
        const payload = JSON.stringify({ t: token });
        const qr = await QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 2, width: 280 });
        return res.json({ ok: true, token, expiresAt: expires, qr });
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    });

    this._app.post('/api/session/transfer/claim', (req, res) => {
      if (!isJwtAuthEnabled()) return res.status(503).json({ error: 'Server sessions are not enabled.' });
      const raw = req.body?.token || req.body?.t || '';
      let token = '';
      try {
        const parsed = typeof raw === 'string' ? raw : JSON.stringify(raw);
        if (parsed && parsed.trim().startsWith('{')) {
          const j = JSON.parse(parsed);
          token = String(j?.t || '').trim();
        } else {
          token = String(raw || '').trim();
        }
      } catch {
        token = String(raw || '').trim();
      }
      if (!token) return res.status(400).json({ error: 'token required' });

      const sql = this.db.getSqliteDatabase();
      const now = Math.floor(Date.now() / 1000);
      const row = sql.prepare('SELECT token, tenant_id, expires_at FROM session_transfers WHERE token = ?').get(token);
      if (!row) return res.status(404).json({ error: 'Invalid or expired code' });
      if (row.expires_at < now) {
        sql.prepare('DELETE FROM session_transfers WHERE token = ?').run(token);
        return res.status(404).json({ error: 'Invalid or expired code' });
      }
      // Consume token and mint a new session id for same tenant.
      sql.prepare('DELETE FROM session_transfers WHERE token = ?').run(token);
      const sid = this._userSessions.create(row.tenant_id);
      setSessionCookie(res, sid, { secure: this._isSecureCookieDeployment() });
      return res.json({ ok: true, sessionId: sid, tenantId: row.tenant_id });
    });

    // ── Chat & Message APIs ───────────────────────────────────────────
    this._app.get('/api/chats', async (req, res) => {
      try {
        const tid = getCurrentTenantId();
        if (!this._repairedFutureTs) {
          this._repairedFutureTs = true;
          const repaired = this.db.repairFutureMessageTimestamps();
          if (repaired > 0) {
            console.log(`[DB] Repaired ${repaired} future-dated import message(s)`);
          }
        }
        const force = String(req.query?.refresh || '') === '1' || String(req.query?.force || '') === '1';
        const stats = await this._getChatListForApi(tid, { force });
        res.json(stats);
      } catch (err) {
        console.error('[/api/chats]', err.message);
        res.status(500).json({ error: err.message });
      }
    });

    /**
     * Keyword hits for the sidebar search bar (message / caption / media index text).
     * The UI merges these under title matches — see `public/js/chat-list-filter.js`.
     */
    this._app.get('/api/chats/search', (req, res) => {
      try {
        const q = String(req.query?.q || '').trim();
        if (!q) return res.json({ hits: [] });
        if (q.length > 120) return res.status(400).json({ error: 'Query too long' });
        const hits = this.db.searchChatsByKeyword(q, { limit: 40 });
        return res.json({ hits });
      } catch (err) {
        console.error('[/api/chats/search]', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/chats/:chatJid/avatar', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        const info = this.db.getChatAvatarInfo(chatJid);
        if (!info) return res.status(404).end();
        const file = join(config.dataDir, 'avatars', info.relPath);
        if (!existsSync(file)) return res.status(404).end();
        // URLs carry ?v=<fetched_at>; a matching version never changes content, so the
        // browser can skip revalidation. Stale or missing versions must revalidate.
        const versioned = String(req.query.v ?? '') === String(info.avatarRev);
        res.setHeader('Cache-Control', versioned ? 'private, max-age=31536000, immutable' : 'private, no-cache');
        res.type(contentTypeForMediaFile(file));
        // `dotfiles: 'allow'` — dev worktrees live under `.worktrees/…`, and
        // `send` otherwise 404s any absolute path containing a dot segment.
        return res.sendFile(file, { dotfiles: 'allow' }, (err) => {
          if (err && !res.headersSent) res.status(404).end();
        });
      } catch {
        return res.status(404).end();
      }
    });

    this._app.get('/api/chats/:chatJid/action-items', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid);
        res.json(this.db.getChatActionItemsWithContext(chatJid));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/messages', async (req, res) => {
      const chatJid = req.query.chatJid;
      if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
      const limit = Math.min(parseInt(req.query.limit, 10) || 80, MAX_MESSAGES_PAGE);
      const offset = parseInt(req.query.offset, 10) || 0;
      const focusMessageId = typeof req.query.focusMessageId === 'string' ? req.query.focusMessageId.trim() : '';
      const slim = String(req.query.slim || '') === '1' || String(req.query.slim || '').toLowerCase() === 'true';
      let jids = [chatJid];
      if (typeof this.db?.getLinked1on1Jids === 'function') {
        const dbLinked = this.db.getLinked1on1Jids(chatJid);
        if (dbLinked?.length) jids.push(...dbLinked);
      }
      const wa = this._getTenantState(getCurrentTenantId())?.waClient;
      const isQueued = typeof wa?.isMediaQueued === 'function' ? (id) => wa.isMediaQueued(id) : null;
      try {
        if (wa && typeof wa.getLinked1on1Jids === 'function') {
          const waLinked = await wa.getLinked1on1Jids(chatJid);
          if (waLinked?.length) jids.push(...waLinked);
        }
      } catch (_) {
        /* single jid */
      }
      const unique = [...new Set(jids)].filter(Boolean);
      try {
        let rows;
        if (focusMessageId) {
          rows = this.db.getMessagesAroundMessageIdForJids(unique, focusMessageId, limit);
        } else {
          if (unique.length <= 1) {
            rows = this.db.getMessagesPaginated(chatJid, limit, offset);
          } else {
            rows = this.db.getMessagesPaginatedForJids(unique, limit, offset);
          }
        }
        const sanitized = slim
          ? sanitizeMessageListSlim(rows, isQueued)
          : sanitizeMessageList(rows, isQueued);
        const tid = getCurrentTenantId();
        const is1on1Chat = !chatJid.endsWith('@g.us')
          && chatJid !== 'status@broadcast'
          && !chatJid.endsWith('@imported');
        const memoResolved = new Map();
        const mentionMemo = new Map();
        const pendingBackfills = [];
        let needsBgResolve = false;

        for (const m of sanitized) {
          if (m.text && /@\d{11,20}/.test(m.text)) {
            m.text = this._resolveNumericMentions(m.text, wa, mentionMemo);
          }
          if (m.mediaCaption && /@\d{11,20}/.test(m.mediaCaption)) {
            m.mediaCaption = this._resolveNumericMentions(m.mediaCaption, wa, mentionMemo);
          }
          if (m.sender === 'You') continue;
          const needsResolve = !m.sender || isUpgradeableSenderName(m.sender);
          if (!needsResolve) continue;
          const lookupJid = m.senderJid || (is1on1Chat ? (m.chatJid || chatJid) : null);
          if (!lookupJid) continue;

          if (memoResolved.has(lookupJid)) {
            const cachedHit = memoResolved.get(lookupJid);
            if (cachedHit) {
              m.sender = cachedHit;
              if (!m.senderJid) m.senderJid = lookupJid;
            }
            if (!cachedHit || isUpgradeableSenderName(cachedHit)) {
              needsBgResolve = true;
            }
            continue;
          }

          let resolved = null;
          if (wa && typeof wa.getSenderDisplayNameFast === 'function') {
            const fast = wa.getSenderDisplayNameFast(lookupJid);
            if (fast && !isUpgradeableSenderName(fast)) {
              resolved = fast;
            } else if (fast && !isPlaceholderSenderName(fast) && isPlaceholderSenderName(m.sender)) {
              resolved = fast;
            }
          }
          if (!resolved || isUpgradeableSenderName(resolved)) {
            const stripped = lookupJid.replace(/:[^@]+@/, '@');
            const candSet = new Set([lookupJid, stripped]);
            if (is1on1Chat) {
              for (const u of unique) candSet.add(u);
            }
            if (wa && typeof wa._collectKnownLinkedJids === 'function') {
              try {
                for (const l of wa._collectKnownLinkedJids(stripped) || []) candSet.add(l);
              } catch (_) {}
            }
            const dbHit = this.db.getResolvedSenderForJid([...candSet]);
            if (dbHit && !isUpgradeableSenderName(dbHit)) {
              resolved = dbHit;
            }
          }

          memoResolved.set(lookupJid, resolved);
          if (resolved) {
            if (!m.sender || isUpgradeableSenderName(m.sender)) {
              m.sender = resolved;
            }
            if (!m.senderJid) m.senderJid = lookupJid;
            if (!isUpgradeableSenderName(resolved)) {
              pendingBackfills.push([lookupJid, resolved]);
            }
          }
          if (!resolved || isUpgradeableSenderName(resolved)) {
            needsBgResolve = true;
          }
        }

        if (pendingBackfills.length > 0) {
          const batch = pendingBackfills.slice(0, 50);
          setImmediate(() => {
            try {
              runWithTenant(tid, () => {
                for (const [lj, name] of batch) {
                  try { this.db.backfillSenderName(lj, name); } catch (_) {}
                }
              });
            } catch (_) {}
          });
        }

        if (wa && needsBgResolve && typeof wa.resolveChatSenders === 'function') {
          const cooldownKey = `${tid}:${chatJid}`;
          const lastAt = this._senderResolveCooldown.get(cooldownKey) || 0;
          if (Date.now() - lastAt >= 30_000) {
            this._senderResolveCooldown.set(cooldownKey, Date.now());
            setImmediate(async () => {
              try {
                await runWithTenant(tid, async () => {
                  const updates = await wa.resolveChatSenders(chatJid, this.db);
                  if (updates.length > 0) {
                    this._broadcast({
                      type: 'sender-names-resolved',
                      data: { chatJid, updates },
                    }, tid);
                  }
                });
              } catch (_) {}
            });
          }
        }
        return res.json(sanitized);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/chats/:chatJid/resolve-senders', async (req, res) => {
      const chatJid = req.params.chatJid;
      if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
      const tid = getCurrentTenantId();
      const wa = this._getTenantState(tid)?.waClient;
      if (!wa) return res.json({ ok: true, updates: [] });
      try {
        const updates = await wa.resolveChatSenders(chatJid, this.db);
        if (updates.length > 0) {
          this._broadcast({
            type: 'sender-names-resolved',
            data: { chatJid, updates },
          }, tid);
        }
        return res.json({ ok: true, updates });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/wa/status-feed', (_req, res) => {
      try {
        return res.json(this.db.getStatusBroadcastFeed(80));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/message-media', async (req, res) => {
      try {
        const messageId = String(req.query.messageId || '').trim();
        if (!messageId) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(400).json({ error: 'messageId is required' });
        }
        const row = this.db.getMessageMediaRecord(messageId);
        const rawPath = row?.mediaPath ? String(row.mediaPath).trim() : '';
        if (!rawPath) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(404).json({ error: 'No media for this message' });
        }
        const safe = assertPathUnderMediaRoot(rawPath);
        if (!safe) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(403).json({ error: 'Invalid media path' });
        }
        const q = req.query || {};
        const wantDownload =
          q.download === '1' ||
          q.download === 'true' ||
          String(q.disposition || '').toLowerCase() === 'attachment';
        const nameHint = [...new Set([row.mediaCaption, row.text].map((s) => String(s || '').trim()).filter(Boolean))].join(' ');
        const fname = attachmentFilenameFromMessage(safe, messageId, nameHint);
        const isVoiceNote = row.mediaType === 'audio' || row.mediaType === 'ptt';
        let typeFromDisk = contentTypeForMediaFile(safe);
        // WhatsApp AAC/Opus voice notes sometimes land on disk as `.mp4` (audio in an MP4
        // container). The extension alone yields video/mp4, which — with
        // X-Content-Type-Options: nosniff — browsers may refuse in an <audio>
        // element. The DB row knows it is a voice note; trust that.
        if (typeFromDisk === 'video/mp4' && isVoiceNote) {
          typeFromDisk = 'audio/mp4';
        }
        const ext = (fname.split('.').pop() || '').toLowerCase();
        let typeFromName = contentTypeForMediaFile(`.${ext}`);
        if (typeFromName === 'video/mp4' && isVoiceNote) {
          typeFromName = 'audio/mp4';
        }
        // Only voice notes (DB audio/ptt rows) get playable copies — genuine
        // documents/videos/images must pass through untouched.
        const playable = isVoiceNote ? await playableAudioFor(safe) : { path: safe, contentType: null };
        const servePath = playable.path;
        const servedType = playable.contentType
          || (typeFromDisk !== 'application/octet-stream' ? typeFromDisk : null)
          || (typeFromName !== 'application/octet-stream' ? typeFromName : null)
          || 'application/octet-stream';
        const finalContentType = isVoiceNote && (!servedType || servedType === 'application/octet-stream')
          ? 'audio/ogg'
          : servedType;
        res.setHeader('Content-Type', finalContentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, max-age=86400, stale-while-revalidate=604800');
        // Phones pick the handler from the filename extension, so it must match
        // the bytes actually served — a transcode of `<id>.mp4`/`<id>.ogg` is an
        // `.m4a`, and a mismatched name makes iOS/Android refuse to open it.
        const servedFilename = downloadFilenameForServedMedia({
          fname,
          servePath,
          originalPath: safe,
          mediaType: row.mediaType,
          contentType: finalContentType,
        });
        if (wantDownload) {
          res.setHeader('Content-Disposition', `attachment; filename="${servedFilename}"`);
        } else {
          // Inline so the chat PDF <iframe> renders instead of prompting download.
          res.setHeader('Content-Disposition', `inline; filename="${servedFilename}"`);
        }
        return res.sendFile(servePath, { dotfiles: 'allow' }, (err) => {
          if (err && !res.headersSent) {
            res.setHeader('Cache-Control', 'no-store');
            res.status(404).json({ error: 'Media file missing' });
          }
        });
      } catch (err) {
        if (!res.headersSent) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(500).json({ error: err.message });
        }
      }
    });

    // ── While you were away (per chat) ───────────────────────────────
    this._app.post('/api/chats/:chatJid/seen', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const ts = req.body?.ts != null ? Number(req.body.ts) : null;
        const lastSeenTs = this.db.markChatSeen(chatJid, ts);
        // markChatSeen clears persisted unread; also drop the live WA map so /api/chats
        // and the sidebar badge do not keep showing the old count after open.
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        const wa = st?.waClient;
        patchChatListCache(st, [{ chatJid, unreadCount: 0, count: 0, lastMessageTs: 0 }]);
        if (wa && typeof wa.clearChatUnread === 'function') {
          wa.clearChatUnread(chatJid);
        } else {
          this._broadcast({ type: 'wa-unread', data: { updates: [{ chatJid, unreadCount: 0 }] } }, tid);
        }
        if (wa && typeof wa.markChatRead === 'function') {
          const last = this.db.getMessagesPaginated(chatJid, 1, 0)?.[0] || null;
          void wa.markChatRead(chatJid, last).catch(() => {});
        }
        return res.json({ ok: true, lastSeenTs });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Queue AI thread-summary indexing for this chat before others (same tenant). Prefer POST body — see /api/summaries/priority-chat. */
    this._app.post('/api/chats/:chatJid/priority-index', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const tid = getCurrentTenantId();
        this.summaryService?.setPriorityChatForTenant?.(tid, chatJid);
        this._mediaIndexService?.notePriorityChange?.();
        this._embeddingIndexService?.notePriorityChange?.();
        void runWithTenant(tid, async () => {
          try {
            await this.summaryService?.indexPendingDays?.();
            await this._embeddingIndexService?.processPending?.(12, { drain: true });
          } catch (err) {
            console.error('[priority-index]', err.message);
          }
        });
        return res.json({ ok: true, priorityChatJid: chatJid });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /**
     * User asked to load this chat now: bump AI index + media downloads, then refresh
     * the open transcript. Phone history is opt-in (`requestHistory: true`) — every
     * `fetchMessageHistory` pings the phone with a sync notification.
     */
    this._app.post('/api/chats/:chatJid/priority-load', async (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        const wa = st?.waClient;
        const imported = chatJid.endsWith('@imported');
        const count = Math.min(1000, Math.max(1, parseInt(req.body?.count, 10) || PHONE_HISTORY_DEFAULT_COUNT));
        const requestHistory = req.body?.requestHistory === true
          || req.body?.requestHistory === 1
          || String(req.body?.requestHistory || '').toLowerCase() === 'true';

        this.summaryService?.setPriorityChatForTenant?.(tid, chatJid);
        this._mediaIndexService?.notePriorityChange?.();
        this._embeddingIndexService?.notePriorityChange?.();

        const messageId = String(req.body?.messageId || '').trim() || null;
        const recentOnly = req.body?.recentOnly === true
          || req.body?.recentOnly === 1
          || String(req.body?.recentOnly || '').toLowerCase() === 'true';
        const hasExplicitReupload = req.body?.allowPhoneReupload !== undefined && req.body?.allowPhoneReupload !== null;
        const allowPhoneReupload = hasExplicitReupload
          ? Boolean(req.body?.allowPhoneReupload)
          : (!recentOnly || Boolean(messageId));
        let targetChatJid = chatJid;
        if (messageId) {
          const rec = this.db.getMessageMediaRecord(messageId);
          if (rec?.chatJid) targetChatJid = rec.chatJid;
          const rawPath = String(rec?.mediaPath || '').trim();
          if (rawPath && !isTerminalMediaPath(rawPath) && !assertPathUnderMediaRoot(rawPath)) {
            this.db.clearMessageMediaPath(targetChatJid, messageId);
          }
        }
        const hasStub = messageId ? Boolean(this.db.hasMediaDownloadStub?.(messageId)) : true;
        let mediaQueued = 0;
        if (wa && typeof wa.prioritizeChatMedia === 'function' && !imported) {
          let jidsToPrioritize = [targetChatJid];
          if (!messageId && typeof wa.getLinked1on1Jids === 'function') {
            try {
              const linked = await wa.getLinked1on1Jids(targetChatJid);
              if (Array.isArray(linked) && linked.length) {
                jidsToPrioritize = [...new Set([targetChatJid, ...linked].filter(Boolean))];
              }
            } catch (_) {}
          }
          for (const j of jidsToPrioritize) {
            // Soft open used to mark expired CDN 404s as permanent; clear those so Retry
            // / Load messages can ask the phone and download images that still exist.
            if (allowPhoneReupload && typeof this.db.clearUnavailableMediaPaths === 'function') {
              this.db.clearUnavailableMediaPaths(j, messageId);
            }
            mediaQueued += Number(
              wa.prioritizeChatMedia(j, {
                messageId,
                recentOnly: recentOnly && !messageId,
                // Explicit Retry / Load may re-upload; soft open-chat pass should not ping phone unless requested.
                allowPhoneReupload,
              })?.queuedForChat || 0,
            );
          }
        }
        const mediaInFlight = Boolean(messageId && typeof wa?.isMediaQueued === 'function' && wa.isMediaQueued(messageId));

        // Explicit Retry on a stubless message automatically falls back to on-demand
        // phone history sync when WhatsApp is READY so the missing stub can be rehydrated.
        const shouldTryPdo = Boolean(
          (requestHistory || (messageId && !hasStub && !mediaQueued && !mediaInFlight))
          && !imported
          && wa
          && typeof wa.fetchOlderHistoryFromPhone === 'function'
          && st.waState === 'READY',
        );
        let history = { requested: false, skipped: shouldTryPdo ? undefined : 'refresh_local_only' };
        if (shouldTryPdo) {
          const guard = wa.canFetchPhoneHistory?.(targetChatJid);
          if (!guard || guard.ok) {
            const targetMediaAnchor = messageId && !hasStub
              ? (this.db.getHistoryAnchorForMessage?.(targetChatJid, messageId)
                || this.db.getHistoryAnchorForStublessPendingMedia(targetChatJid))
              : this.db.getHistoryAnchorForStublessPendingMedia(targetChatJid);
            const anchorRow = targetMediaAnchor || (requestHistory ? this.db.getOldestMessageAnchor(targetChatJid) : null);
            if (anchorRow?.messageId) {
              try {
                const requestId = await wa.fetchOlderHistoryFromPhone({ chatJid: targetChatJid, ...anchorRow }, count);
                st._syncCompCache = null;
                history = {
                  requested: true,
                  requestId: requestId ?? null,
                  purpose: targetMediaAnchor ? 'media_rehydrate' : 'older_archive',
                };
              } catch (err) {
                history = { requested: false, error: err.message || String(err), code: err.code };
              }
            } else {
              history = requestHistory
                ? { requested: false, error: 'no_anchor' }
                : { requested: false, skipped: 'no_newer_anchor' };
            }
          } else {
            history = { requested: false, error: guard.message, code: guard.code };
          }
        }

        void runWithTenant(tid, async () => {
          try {
            await this.summaryService?.indexPendingDays?.();
            await this._embeddingIndexService?.processPending?.(12, { drain: true });
          } catch (err) {
            console.error('[priority-load]', err.message);
          }
        });

        this._broadcast({ type: 'new-messages', data: { chatJid, priorityLoad: true } }, tid);
        return res.json({
          ok: true,
          chatJid,
          imported,
          mediaQueued,
          mediaInFlight,
          hasStub,
          waState: st.waState,
          waConnected: Boolean(wa && st.waState === 'READY'),
          history,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    this._app.get('/api/chats/:chatJid/away-summary', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const st = this._getTenantState(getCurrentTenantId());
        const isGroup = chatJid.endsWith('@g.us');
        const isPersonal = chatJid.endsWith('@s.whatsapp.net')
          || chatJid.endsWith('@lid')
          || chatJid.endsWith('@hosted');
        // Catch-up is useful as soon as the live session is up (READY or still SYNCING).
        const waLive = Boolean(st.waClient) && (st.waState === 'READY' || st.waState === 'SYNCING');
        if ((!isGroup && !isPersonal) || !waLive || chatJid.endsWith('@imported')) {
          return res.json({
            eligible: false,
            isGroup,
            waConnected: waLive,
            unreadCount: 0,
            summaries: [],
          });
        }

        const limit = Math.min(parseInt(req.query.limit, 10) || 3, 10);
        const snapshotUnread = Number(req.query.unreadCount);
        const snapshotSince = Number(req.query.since);
        const hasSnapshot = Number.isFinite(snapshotUnread) && snapshotUnread > 10;

        let unreadCount;
        let sinceTs;
        if (hasSnapshot) {
          unreadCount = Math.floor(snapshotUnread);
          sinceTs = Number.isFinite(snapshotSince) && snapshotSince > 0
            ? snapshotSince
            : this.db.getCatchupWindowStart(chatJid);
        } else {
          // Catch-up cursor (dismiss) — NOT last_seen. Opening a chat marks it seen and
          // used to zero out eligibility before the panel could appear.
          sinceTs = this.db.getCatchupWindowStart(chatJid);
          const whatsappUnread = Math.max(
            st.waClient.getUnreadCount?.(chatJid) || 0,
            this.db.getChatUnread(chatJid) || 0,
          );
          const locallySinceCatchup = this.db.countIncomingMessagesSince(chatJid, sinceTs);
          const availableIncoming = this.db.countIncomingMessagesSince(chatJid, 0);
          unreadCount = resolveCatchupUnseen({
            whatsappUnread,
            locallySinceCatchup,
            availableIncoming,
          });
          // Prefer the catch-up window; if WA unread is the signal, tighten to that many msgs.
          if (whatsappUnread > 10) {
            const waSince = this.db.getUnreadWindowStart(chatJid, unreadCount);
            if (waSince > sinceTs) sinceTs = waSince;
          }
        }

        const eligible = shouldShowGroupCatchup({
          isGroup: true, // allow personal chats through the shared >10 rule
          waConnected: true,
          unreadCount,
        });
        if (!eligible) {
          return res.json({
            eligible: false,
            isGroup,
            waConnected: true,
            unreadCount,
            sinceTs,
            summaries: [],
          });
        }
        return res.json({
          eligible: true,
          isGroup,
          waConnected: true,
          unreadCount,
          sinceTs,
          ...this.db.getAwayThreadSummaries(chatJid, limit, sinceTs),
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Persist catch-up dismiss so the panel stays gone until new unseen messages arrive. */
    this._app.post('/api/chats/:chatJid/catchup-dismiss', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const ts = req.body?.ts != null ? Number(req.body.ts) : null;
        const dismissedUntilTs = this.db.setCatchupDismissedUntil(chatJid, ts);
        this.db.clearChatUnread(chatJid);
        return res.json({ ok: true, dismissedUntilTs });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Media, documents, and extracted URLs for the chat attachments panel. */
    this._app.get('/api/chats/:chatJid/attachments', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid || '');
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const rowLimit = Math.min(parseInt(req.query.limit, 10) || 1200, 5000);
        const data = this.db.getChatAttachmentsGrouped(chatJid, rowLimit);
        return res.json(data);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.delete('/api/chats/:chatJid', (req, res) => {
      try {
        const chatJid = decodeURIComponent(req.params.chatJid);
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const deleted = this.db.deleteChat(chatJid);
        if (String(chatJid).endsWith('@imported')) {
          this._removeImportedChatMedia(chatJid);
        }
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        this._broadcast(
          { type: 'status', data: { connected: st.extensionConnected, stats: this.db.getTotalStats() } },
          tid,
        );
        return res.json({ ok: true, deleted });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/media', (req, res) => {
      const chatJid = req.query.chatJid || null;
      const mediaType = req.query.type || null;
      const limit = parseInt(req.query.limit, 10) || 50;
      return res.json(this.db.getMediaMessages(chatJid, mediaType, limit));
    });

    // ── Search ────────────────────────────────────────────────────────
    this._app.post('/api/search', async (req, res) => {
      try {
        const { query, chatJid, mediaType, businessContext } = req.body;
        if (!query || typeof query !== 'string') {
          return res.status(400).json({ error: 'query is required' });
        }

        const entitlement = await resolveSearchEntitlement(req, this._controlPlane);
        if (!entitlement.allowed) {
          const installId = String(req.get('x-install-id') || req.body?.installId || '').trim();
          return paywallResponse(res, entitlement, this._controlPlane, installId);
        }

        const result = await this.searchEngine.search(
          query,
          chatJid || null,
          mediaType || null,
          { businessContext: !!businessContext },
        );
        void Promise.resolve(this._controlPlane.logProductEvent({
          event: 'ai_search_run',
          installId: String(req.get('x-install-id') || '').trim() || null,
          props: { plan: entitlement.plan },
        })).catch(() => {});
        return res.json(result);
      } catch (err) {
        console.error('Search API error:', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // ── WhatsApp GPT (agent harness) ───────────────────────────────────
    this._app.get('/api/gpt/conversations', (req, res) => {
      try {
        const limit = parseInt(req.query.limit, 10) || 50;
        return res.json({ conversations: this._gpt.listConversations(limit) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Saved memory: list / add / delete / toggle (ChatGPT-style "Memory updated"). */
    this._app.get('/api/gpt/memory', (req, res) => {
      try {
        return res.json(this._gpt.listUserMemory());
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/gpt/memory', (req, res) => {
      try {
        const out = this._gpt.addUserMemory(String(req.body?.text || ''));
        if (!out.added) {
          const reason = !String(req.body?.text || '').trim() ? 'text required' : 'already saved';
          return res.status(400).json({ error: reason, memories: out.memories });
        }
        return res.json({ ok: true, entry: out.entry, memories: out.memories });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.delete('/api/gpt/memory/:id', (req, res) => {
      try {
        const deleted = this._gpt.deleteUserMemory(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Memory not found' });
        return res.json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.put('/api/gpt/memory/enabled', (req, res) => {
      try {
        return res.json(this._gpt.setUserMemoryEnabled(!!req.body?.enabled));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/gpt/conversations/:id', (req, res) => {
      try {
        const data = this._gpt.getConversation(req.params.id);
        if (!data) return res.status(404).json({ error: 'Conversation not found' });
        return res.json(data);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.delete('/api/gpt/conversations/:id', (req, res) => {
      try {
        return res.json({ deleted: this._gpt.deleteConversation(req.params.id) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.put('/api/gpt/conversations/:id/pins', (req, res) => {
      try {
        const pins = this._gpt.setPins(req.params.id, req.body?.pins || []);
        if (!pins) return res.status(404).json({ error: 'Conversation not found' });
        return res.json({ pins });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/gpt/feedback/implicit', (req, res) => {
      try {
        const SIGNAL_WEIGHTS = {
          view_in_chat: 1.5,
          copy_answer: 1.0,
          citation_click: 0.9,
          media_open: 0.8,
        };
        const signalType = String(req.body?.signalType || '').trim();
        const weight = SIGNAL_WEIGHTS[signalType];
        if (!weight) return res.status(400).json({ error: 'Invalid signalType' });
        const { conversationId, messageId, queryText, chatJid, waMessageId } = req.body || {};
        if (typeof this.db.recordImplicitFeedback === 'function') {
          this.db.recordImplicitFeedback({
            conversationId: conversationId || null,
            messageId: messageId || null,
            queryText: String(queryText || ''),
            chatJid: chatJid || null,
            waMessageId: waMessageId ?? null,
            signalType,
            weight,
          });
        }
        return res.json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // Preload the local model when Ask AI opens so the first question skips the cold load.
    this._app.post('/api/gpt/warm', (_req, res) => {
      const provider = this._gpt?.getProvider?.();
      const warming = typeof provider?.warmUp === 'function';
      if (warming) void provider.warmUp();
      return res.json({ ok: true, warming });
    });

    this._app.get('/api/gpt/models', async (_req, res) => {
      try {
        return res.json(await this._gpt.listModels());
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.put('/api/gpt/models/key', (req, res) => {
      try {
        const provider = String(req.body?.provider || '').trim();
        this._gpt.setProviderKey(provider, req.body?.apiKey ?? '');
        return res.json({ ok: true });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    });

    this._app.get('/api/gpt/mentions', (req, res) => {
      try {
        return res.json({ items: this._gpt.mentionCandidates(String(req.query.q || ''), 12) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/skills', (req, res) => {
      try {
        return res.json({ items: this._gpt.skillCandidates(String(req.query.q || ''), 12) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/skills/managed', (req, res) => {
      try {
        return res.json({ items: this._gpt.listManagedSkills() });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.put('/api/skills', (req, res) => {
      try {
        const skill = this._gpt.saveUserSkill(req.body || {});
        return res.json({ skill });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    });

    this._app.delete('/api/skills/:namespace/:slug', (req, res) => {
      try {
        const result = this._gpt.deleteUserSkill(req.params.namespace, req.params.slug);
        return res.json(result);
      } catch (err) {
        const missing = /no custom skill/i.test(err.message);
        return res.status(missing ? 404 : 400).json({ error: err.message });
      }
    });

    this._app.post('/api/skills/runs/:id/send', async (req, res) => {
      const entitlement = await resolveSearchEntitlement(req, this._controlPlane);
      if (!entitlement.allowed) {
        const installId = String(req.get('x-install-id') || req.body?.installId || '').trim();
        return paywallResponse(res, entitlement, this._controlPlane, installId, { product: 'gpt' });
      }
      try {
        const result = await this._gpt.sendSkillReport(req.params.id);
        return res.json(result);
      } catch (err) {
        const missing = /not found/i.test(err.message);
        return res.status(missing ? 404 : 400).json({ error: err.message });
      }
    });

    this._app.post('/api/gpt/chat', async (req, res) => {
      const message = String(req.body?.message || '').trim();
      if (!message) return res.status(400).json({ error: 'message is required' });
      const entitlement = await resolveSearchEntitlement(req, this._controlPlane);
      if (!entitlement.allowed) {
        const installId = String(req.get('x-install-id') || req.body?.installId || '').trim();
        return paywallResponse(res, entitlement, this._controlPlane, installId, { product: 'gpt' });
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      const emit = (event) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };

      try {
        const { memoryPromise, ...chatResult } = await this._gpt.handleTurn({
          conversationId: req.body?.conversationId ? String(req.body.conversationId) : null,
          createConversationIfMissing: true,
          message,
          scopeChatJid: req.body?.scopeChatJid || null,
          mentions: Array.isArray(req.body?.mentions) ? req.body.mentions : [],
          businessContext: !!req.body?.businessContext,
          model: Object.prototype.hasOwnProperty.call(req.body || {}, 'model') ? req.body.model : undefined,
          emit,
          signal: controller.signal,
        });
        void Promise.resolve(this._controlPlane.logProductEvent({
          event: 'gpt_chat',
          installId: String(req.get('x-install-id') || '').trim() || null,
          props: { plan: entitlement.plan, kind: chatResult.expenseDiff ? 'expense' : 'chat' },
        })).catch(() => {});
        emit({ type: 'done', ...chatResult });
        // Keep the SSE stream open briefly so the background "Memory updated"
        // extraction can land in the same response instead of after res.end().
        if (memoryPromise) {
          await Promise.race([
            memoryPromise.catch(() => {}),
            new Promise((r) => setTimeout(r, 45000)),
          ]);
        }
      } catch (err) {
        if (err?.name !== 'AbortedError') {
          console.error('GPT chat error:', err.message);
          const payload = { type: 'error', error: err.message || 'Something went wrong' };
          if (err?.code === 'ollama_model_missing') {
            payload.code = 'ollama_model_missing';
            payload.model = err.model || null;
          } else {
            // Raw Ollama 404s from older paths still need a download CTA.
            const m = String(err.message || '').match(/model ['"]([^'"]+)['"] not found/i);
            if (m) {
              payload.code = 'ollama_model_missing';
              payload.model = m[1];
              payload.error = `The local model "${m[1]}" is not installed yet. Download it to use Ask AI with this model.`;
            }
          }
          emit(payload);
        }
      }
      return res.end();
    });

    this._app.get('/gpt', (_req, res) => res.sendFile(resolve(config.publicDir, 'gpt.html'), { dotfiles: 'allow' }));

    this._app.get('/api/search/conversations', (req, res) => {
      try {
        const limit = parseInt(req.query.limit, 10) || 30;
        return res.json({ conversations: this._searchConversations.listRecent(limit) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/search/conversations/:id', (req, res) => {
      try {
        const data = this._searchConversations.getConversation(req.params.id);
        if (!data) return res.status(404).json({ error: 'Conversation not found' });
        return res.json(data);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/search/chat', async (req, res) => {
      try {
        const message = String(req.body?.message || req.body?.query || '').trim();
        if (!message) return res.status(400).json({ error: 'message is required' });

        const entitlement = await resolveSearchEntitlement(req, this._controlPlane);
        if (!entitlement.allowed) {
          const installId = String(req.get('x-install-id') || req.body?.installId || '').trim();
          return paywallResponse(res, entitlement, this._controlPlane, installId);
        }

        const wantsStream = req.body?.stream === true;
        const emit = wantsStream
          ? (event) => { res.write(`data: ${JSON.stringify(event)}\n\n`); }
          : null;
        if (wantsStream) {
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.flushHeaders?.();
        }

        const result = await this._searchConversations.handleTurn({
          conversationId: req.body?.conversationId ? String(req.body.conversationId) : null,
          message,
          chatJid: req.body?.chatJid || null,
          mediaType: req.body?.mediaType || null,
          businessContext: !!req.body?.businessContext,
          emit,
        });
        void Promise.resolve(this._controlPlane.logProductEvent({
          event: 'ai_search_chat',
          installId: String(req.get('x-install-id') || '').trim() || null,
          props: {
            plan: entitlement.plan,
            kind: result.expenseDiff ? 'expense' : 'search',
          },
        })).catch(() => {});
        if (wantsStream) {
          emit({ type: 'done', ...result });
          return res.end();
        }
        return res.json(result);
      } catch (err) {
        console.error('Search chat API error:', err.message);
        if (res.headersSent) {
          try {
            const payload = { type: 'error', error: err.message };
            if (err?.code === 'ollama_model_missing') {
              payload.code = 'ollama_model_missing';
              payload.model = err.model || null;
            } else {
              const m = String(err.message || '').match(/model ['"]([^'"]+)['"] not found/i);
              if (m) {
                payload.code = 'ollama_model_missing';
                payload.model = m[1];
                payload.error = `The local model "${m[1]}" is not installed yet. Download it to use Ask AI with this model.`;
              }
            }
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          } catch { /* already closed */ }
          return res.end();
        }
        const status = /not found/i.test(err.message) ? 404 : 500;
        return res.status(status).json({ error: err.message });
      }
    });

    /** BM25 prototype UI: LLM rerank for in-browser uploaded chats (uses configured search provider). */
    this._app.post('/api/wa-search/rerank', async (req, res) => {
      try {
        const { query, candidates } = req.body;
        if (!query || typeof query !== 'string') {
          return res.status(400).json({ error: 'query is required' });
        }
        if (!Array.isArray(candidates) || !candidates.length) {
          return res.status(400).json({ error: 'candidates array is required' });
        }

        const providerName = this.db.getSetting('llm_provider') || config.defaultSearchProvider;
        const model = this.db.getSetting('llm_model') || config.defaultSearchModel;
        const apiKey = effectiveSearchApiKey(this.db);
        const provider = await createProvider(providerName, apiKey, model || undefined);

        const numbered = candidates
          .map((c, i) => `[${i}] ${c.sender}: ${c.text}`)
          .join('\n');
        const system = `You are a semantic search reranker for WhatsApp chat messages.
Given a user query and candidate messages, score each by true semantic relevance.
Return ONLY a raw JSON array, no markdown, no explanation.`;
        const user = `Query: "${query}"

Candidates:
${numbered}

Return JSON array for ALL ${candidates.length} candidates:
[{"index": 0, "score": 0.0-1.0, "reason": "one short phrase"}, ...]

Score 1.0 = directly answers the query. Score 0.0 = completely unrelated.`;

        const raw = await provider.chat([
          { role: 'system', content: system },
          { role: 'user', content: user },
        ], { maxTokens: 1500 });

        const cleaned = String(raw || '[]').replace(/```json|```/g, '').trim();
        let scores;
        try {
          scores = JSON.parse(cleaned);
        } catch {
          return res.status(502).json({ error: 'LLM returned invalid JSON', raw: cleaned.slice(0, 500) });
        }
        return res.json({ scores, raw: cleaned });
      } catch (err) {
        console.error('[/api/wa-search/rerank]', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Contact directory sync (mobile app) ───────────────────────────
    this._app.post('/api/contacts/sync', (req, res) => {
      try {
        const contacts = req.body?.contacts;
        if (!Array.isArray(contacts)) return res.status(400).json({ error: 'contacts array required' });
        const out = this.db.syncContactDirectory(contacts);
        const tid = getCurrentTenantId();
        if (out.updatedChats > 0 || out.updatedSenders > 0) {
          this._broadcast({
            type: 'chat-names-refreshed',
            data: { stats: this._getCachedTotalStats(tid, { force: true }), ...out },
          }, tid);
        }
        if (out.updatedSenders > 0) {
          this._broadcast({
            type: 'sender-names-resolved',
            data: { refreshActive: true, updatedSenders: out.updatedSenders },
          }, tid);
        }
        return res.json({ ok: true, ...out });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── WhatsApp Linked-Device Endpoints ─────────────────────────────
    this._app.get('/api/wa/status', (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      res.json({
        state: st.waState,
        message: st.waMessage,
        hasQr: !!this._currentQr(st),
        sync: this._buildSyncStatus(tid),
      });
    });

    this._app.get('/api/wa/qr', (_req, res) => {
      const st = this._getTenantState(getCurrentTenantId());
      const qr = this._currentQr(st);
      if (!qr) return res.status(404).json({ error: 'No QR available' });
      res.json({ qr });
    });

    /** LID ↔ phone aliases for one 1:1 chat (live message ticks use either form). */
    this._app.get('/api/wa/linked-jids', async (req, res) => {
      const chatJid = String(req.query.chatJid || '').trim();
      if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
      try {
        const st = this._getTenantState(getCurrentTenantId());
        const wa = st?.waClient;
        if (wa && typeof wa.getLinked1on1Jids === 'function') {
          const jids = await wa.getLinked1on1Jids(chatJid);
          return res.json({ jids: [...new Set((jids || []).filter(Boolean))] });
        }
        return res.json({ jids: [chatJid] });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    this._app.get('/api/wa/chat-details', async (req, res) => {
      const chatJid = req.query.chatJid;
      if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
      try {
        const stats = this.db.getQuickChatInfo(chatJid);
        const local = {
          chatJid,
          chatName: stats?.chatName ?? null,
          messageCount: stats?.messageCount ?? 0,
          participantCountFromDb: stats?.participantCount ?? 0,
          lastMessageTs: stats?.lastMessageTs ?? null,
          isGroup: chatJid.includes('@g.us'),
          isImported: String(chatJid).endsWith('@imported'),
        };
        const st = this._getTenantState(getCurrentTenantId());
        // Imports are file archives — WhatsApp has no metadata for them. Asking the socket
        // used to invent displayName="import" from the synthetic JID and overwrite the
        // stored export title in the open-chat header.
        if (local.isImported) {
          return res.json({
            ...local,
            displayName: local.chatName,
            waConnected: st.waState === 'READY' && Boolean(st.waClient),
          });
        }
        const wa = st.waClient && typeof st.waClient.getChatDetails === 'function'
          ? await st.waClient.getChatDetails(chatJid)
          : null;
        // getChatDetails reaches WhatsApp live (group subject, contact title) and so learns
        // names the cached overlay behind /api/chats cannot. Without persisting, the good
        // name lives only in the open chat header and the sidebar reverts to the number as
        // soon as the list refreshes. propagateChatDisplayName applies the quality guard,
        // so a phone number or placeholder passed here is rejected rather than stored.
        const learnedTitle = wa?.subject || wa?.chatName || wa?.displayName || null;
        if (learnedTitle) {
          try {
            if (typeof st.waClient?.propagateDisplayNameForChat === 'function') {
              void st.waClient.propagateDisplayNameForChat(this.db, chatJid, learnedTitle).catch(() => {});
            } else {
              this.db.propagateChatDisplayName(chatJid, learnedTitle);
            }
          } catch (_) { /* naming is best-effort — never fail the details response */ }
        }
        // Prefer a non-empty DB title when WA returns nullish fields so spreads cannot
        // blank out chatName / displayName on partial socket responses.
        const merged = { ...local, ...(wa || {}) };
        if (!merged.chatName && local.chatName) merged.chatName = local.chatName;
        if (!merged.displayName && (local.chatName || wa?.displayName)) {
          merged.displayName = local.chatName || wa?.displayName || null;
        }
        return res.json(merged);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/wa/connect', async (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (st.waClient?._destroyed) {
        st.waClient = null;
      }
      const wa = this._ensureTenantWaClient(tid);
      if (st.waState === 'READY') return res.json({ ok: true, state: 'READY' });
      try {
        // start() is idempotent — safe to call again if disconnected
        wa.start().catch(err => console.error('[WA] Start error:', err.message));
        res.json({ ok: true, state: st.waState });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/wa/logout', async (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      try {
        await st.waClient.logout();
        st.waClient = null;
        st.waQrDataUrl = null;
        st.waState = 'DISCONNECTED';
        st.waMessage = 'Logged out — rescan QR to reconnect';
        st.extensionConnected = false;
        st._syncCompCache = null;
        this._broadcast({
          type: 'wa-status',
          data: {
            state: st.waState,
            message: st.waMessage,
            stats: this.db.getTotalStats(),
            sync: this._buildSyncStatus(tid, { forceComp: true }),
          },
        }, tid);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    /** Re-fetch WhatsApp app state (contact / phone book names) and update indexed chat titles. */
    /** Soft-reconnect and ask the phone for chat history again (keeps linked-device auth). */
    this._app.post('/api/wa/resync-history', async (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      const wa = st?.waClient;
      if (!wa || typeof wa.requestHistoryResync !== 'function') {
        return res.status(409).json({ error: 'WhatsApp not connected' });
      }
      try {
        wa.requestHistoryResync().catch((err) => console.error('[WA] resync-history:', err?.message || err));
        res.json({ ok: true, state: st.waState });
      } catch (err) {
        res.status(500).json({ error: err.message || String(err) });
      }
    });

    this._app.post('/api/wa/sync-contacts', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY') return res.status(409).json({ error: 'WhatsApp not ready' });
      if (typeof st.waClient.refreshPhoneBookNamesInDb !== 'function') {
        return res.status(503).json({ error: 'Contact sync not available' });
      }
      // Page-load refreshes (every tab / reload) run once per WhatsApp connection;
      // the Settings button always runs. Concurrent callers share one in-flight sync.
      const auto = req.body?.auto === true;
      if (auto && st.contactSyncAutoDone && !st.contactSyncPromise) {
        return res.json({ ok: true, rowsUpdated: 0, skipped: true });
      }
      if (auto) st.contactSyncAutoDone = true;
      try {
        if (!st.contactSyncPromise) {
          st.contactSyncPromise = runWithTenant(tid, async () => {
            const rowsUpdated = await st.waClient.refreshPhoneBookNamesInDb(this.db);
            this._broadcast({ type: 'chat-names-refreshed', data: { stats: this.db.getTotalStats(), rowsUpdated } }, tid);
            if (rowsUpdated > 0) {
              this._broadcast({ type: 'sender-names-resolved', data: { refreshActive: true, rowsUpdated } }, tid);
            }
            return rowsUpdated;
          }).finally(() => { st.contactSyncPromise = null; });
        }
        const rowsUpdated = await st.contactSyncPromise;
        res.json({ ok: true, rowsUpdated });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    /**
     * Ask the paired phone for older messages before our oldest stored row (Baileys PDO on-demand sync).
     * Initial linked-device sync is still limited by WhatsApp; this may need repeating or full exports for years of history.
     */
    this._app.post('/api/wa/fetch-older-history', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      const wa = st?.waClient;
      if (!wa || typeof wa.fetchOlderHistoryFromPhone !== 'function') {
        return res.status(409).json({ error: 'WhatsApp not connected' });
      }
      if (st.waState !== 'READY') return res.status(409).json({ error: 'WhatsApp not ready' });
      const chatJid = String(req.body?.chatJid || '').trim();
      if (!chatJid) return res.status(400).json({ error: 'chatJid required' });
      const count = Math.min(1000, Math.max(1, parseInt(req.body?.count, 10) || PHONE_HISTORY_DEFAULT_COUNT));
      // Anti notification-spam: in-flight lock, per-chat + global cooldowns, hourly cap, sleep pause.
      const guard = wa.canFetchPhoneHistory?.(chatJid);
      if (guard && !guard.ok) {
        return res.status(guard.http).json({ error: guard.message, code: guard.code });
      }
      try {
        const anchorRow = this.db.getOldestMessageAnchor(chatJid);
        if (!anchorRow?.messageId) {
          // The PDO request identifies where to resume by message id, so a chat we only
          // know by title (roster entry, nothing ingested) cannot be asked for history.
          return res.status(400).json({
            error: 'This chat has no messages yet, so there is no point to sync backwards from. '
              + 'Import an exported chat to load its past conversations.',
          });
        }
        const requestId = await wa.fetchOlderHistoryFromPhone({ chatJid, ...anchorRow }, count);
        st._syncCompCache = null;

        // Same priority path as open-chat / “Load messages & media”: put this chat first
        // so pending media + media on the arriving history batch download before other chats.
        this.summaryService?.setPriorityChatForTenant?.(tid, chatJid);
        this._mediaIndexService?.notePriorityChange?.();
        this._embeddingIndexService?.notePriorityChange?.();
        if (typeof this.db.clearUnavailableMediaPaths === 'function') {
          this.db.clearUnavailableMediaPaths(chatJid);
        }
        let mediaQueued = 0;
        if (typeof wa.prioritizeChatMedia === 'function') {
          mediaQueued = Number(
            wa.prioritizeChatMedia(chatJid, {
              recentOnly: false,
              allowPhoneReupload: true,
            })?.queuedForChat || 0,
          );
        }

        this._broadcast({ type: 'new-messages', data: { chatJid, priorityLoad: true } }, tid);
        res.json({ ok: true, requestId: requestId ?? null, mediaQueued });
      } catch (err) {
        if (err.status && err.code) {
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        res.status(500).json({ error: err.message || String(err) });
      }
    });

    /**
     * Desktop shell hook (all platforms): pause/resume phone-side history syncs around
     * system sleep/lock. Aborting a linked-device sync mid-flight is what makes the
     * phone show repeated “syncing stopped” notifications. Loopback-only; bound to
     * localhost by the desktop app's server (127.0.0.1) and authorized with the
     * local SESSION_SECRET (the desktop process generated it).
     */
    this._app.post('/api/wa/sync-quota', async (req, res) => {
      const st = this._getTenantState(getCurrentTenantId());
      const secret = (config.serverSecret || '').trim();
      const token = String(req.headers['x-local-sync-token'] || '').trim();
      const remote = String(req.socket?.remoteAddress || '');
      const isLoopback = remote.includes('127.0.0.1') || remote === '::1';
      if (!isLoopback || !secret || token !== secret) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      if (!st?.waClient?.setPhoneHistoryPaused) {
        return res.status(409).json({ error: 'WhatsApp client not available' });
      }
      const paused = Boolean(req.body?.paused);
      st.waClient.setPhoneHistoryPaused(paused);
      return res.json({ ok: true, paused });
    });

    /** Desktop shell asks: is history ingestion active? (keeps the machine awake so the
     *  initial pull cannot be aborted by auto-sleep — the root cause of the phone's
     *  repeated "syncing stopped" alerts). Loopback + secret token, same as sync-quota. */
    this._app.get('/api/wa/local-status', (req, res) => {
      const secret = (config.serverSecret || '').trim();
      const token = String(req.headers['x-local-sync-token'] || '').trim();
      const remote = String(req.socket?.remoteAddress || '');
      const isLoopback = remote.includes('127.0.0.1') || remote === '::1';
      if (!isLoopback || !secret || token !== secret) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      return res.json({
        waState: st.waState || null,
        syncing: Boolean(this.isTenantWaHistoryBusy(tid)),
      });
    });

    this._app.post('/api/wa/send', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready' });
      }
      const chatJid = req.body?.chatJid ? String(req.body.chatJid) : '';
      const text = req.body?.text ? String(req.body.text) : '';
      const quotedMessageId = typeof req.body?.quotedMessageId === 'string' ? req.body.quotedMessageId.trim() : '';
      if (!chatJid || !text.trim()) return res.status(400).json({ error: 'chatJid and text required' });
      try {
        let quotedRow = null;
        if (quotedMessageId) {
          quotedRow = this.db.getMessageForActions(chatJid, quotedMessageId);
          if (!quotedRow) {
            return res.status(404).json({ error: 'Quoted message not found in this chat' });
          }
        }
        const sent = await st.waClient.sendText(chatJid, text, { quotedRow });
        return res.json({ ok: true, messageId: sent?.key?.id || null });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/wa/send-file', preserveTenantAcrossUpload(upload.single('file')), async (req, res) => {
      const st = this._getTenantState(getCurrentTenantId());
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready' });
      }
      const chatJid = String(req.body?.chatJid || '').trim();
      const quotedMessageId = typeof req.body?.quotedMessageId === 'string' ? req.body.quotedMessageId.trim() : '';
      if (!chatJid) return res.status(400).json({ error: 'chatJid required' });
      if (!req.file?.buffer?.length) return res.status(400).json({ error: 'No file uploaded' });
      try {
        let quotedRow = null;
        if (quotedMessageId) {
          quotedRow = this.db.getMessageForActions(chatJid, quotedMessageId);
        }
        const sent = await st.waClient.sendFile(chatJid, req.file.buffer, {
          fileName: req.file.originalname,
          mimetype: req.file.mimetype,
          caption: req.body?.caption,
          // `ptt=1` marks audio as a WhatsApp voice note (push-to-talk).
          ptt: String(req.body?.ptt || '') === '1',
          quotedRow,
        });
        return res.json({ ok: true, messageId: sent?.key?.id || null });
      } catch (err) {
        return res.status(500).json({ error: err.message || 'File send failed' });
      }
    });

    /**
     * Speech → text for voice input (Ask AI dictation). Multipart field "file".
     * Uses the first configured provider with real ASR (Gemini inline audio,
     * Groq Whisper, OpenAI Whisper) — keys come from tenant settings/env.
     */
    this._app.post('/api/gpt/transcribe', preserveTenantAcrossUpload(upload.single('file')), async (req, res) => {
      try {
        if (!req.file?.buffer?.length) return res.status(400).json({ error: 'No audio uploaded' });
        if (!isAudioMime(req.file.mimetype)) {
          return res.status(400).json({ error: 'Not an audio recording' });
        }
        if (req.file.buffer.length > MAX_AUDIO_BYTES) {
          return res.status(413).json({ error: 'Recording too large' });
        }
        const audioB64 = req.file.buffer.toString('base64');
        const mimeType = String(req.file.mimetype || 'audio/mp4');
        const found = await findTranscriptionProvider(async (id) => {
          const key = resolveProviderKey(this.db, id);
          if (!key) return null;
          return createProvider(id, key);
        });
        if (!found) {
          return res.status(503).json({
            error: 'Voice input needs Gemini, Groq or OpenAI — add an API key from the model picker (⚙).',
          });
        }
        const text = await found.provider.transcribeAudio(audioB64, mimeType);
        if (!isUsableTranscription(text)) {
          return res.status(503).json({
            error: `${found.id} could not transcribe this recording.`,
          });
        }
        return res.json({ ok: true, text: String(text).trim(), provider: found.id });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    /** WhatsApp address-book / known 1:1 contacts from the linked session. */
    this._app.get('/api/wa/contacts', (_req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready' });
      }
      try {
        const fromWa = typeof st.waClient.listMessageableContacts === 'function'
          ? st.waClient.listMessageableContacts()
          : [];
        // Merge indexed 1:1 chats so people you've already talked to always appear.
        const fromDb = [];
        try {
          for (const row of this.db.getChatStats() || []) {
            const jid = row?.chatJid;
            if (!jid || jid.includes('@g.us') || jid.endsWith('@imported')) continue;
            if (jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid.endsWith('@bot')) continue;
            if (!(jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid') || jid.endsWith('@hosted'))) continue;
            fromDb.push({
              chatJid: jid,
              chatName: row.chatName || jid,
              phone: null,
            });
          }
        } catch (_) { /* optional */ }
        const byJid = new Map();
        for (const c of [...fromWa, ...fromDb]) {
          if (!c?.chatJid || byJid.has(c.chatJid)) continue;
          byJid.set(c.chatJid, c);
        }
        const contacts = [...byJid.values()].sort((a, b) =>
          String(a.chatName || '').localeCompare(String(b.chatName || ''), undefined, { sensitivity: 'base' }),
        );
        return res.json({ contacts });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /**
     * Create a WhatsApp group.
     * Body: { subject: string, participantJids: string[] }
     */
    this._app.post('/api/wa/create-group', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready — finish linking first' });
      }
      if (typeof st.waClient.createGroup !== 'function') {
        return res.status(503).json({ error: 'Group create is not available' });
      }
      try {
        const created = await st.waClient.createGroup({
          subject: req.body?.subject,
          participantJids: req.body?.participantJids,
        });
        runWithTenant(tid, () => {
          try {
            this.db.upsertChatRoster([{
              chatJid: created.chatJid,
              chatName: created.chatName,
              lastMessageTs: Math.floor(Date.now() / 1000),
            }]);
          } catch (_) { /* roster is best-effort */ }
        });
        this._broadcast({
          type: 'sync-chats-preview',
          data: {
            chats: [{
              chatJid: created.chatJid,
              chatName: created.chatName,
              sidebarTab: 'chat',
              messageCount: 0,
              lastMessageTs: Math.floor(Date.now() / 1000),
              participantCount: created.participantCount || 0,
            }],
          },
        }, tid);
        return res.json({ ok: true, ...created });
      } catch (err) {
        return res.status(400).json({ error: err.message || String(err) });
      }
    });

    /**
     * Start (or open) a 1:1 chat by phone number. Only works if that number is on WhatsApp.
     * Body: { phone: "+91…" } or { chatJid: "…@s.whatsapp.net" }
     */
    this._app.post('/api/wa/start-chat', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready — finish linking first' });
      }

      const phone = req.body?.phone != null ? String(req.body.phone) : '';
      let chatJid = req.body?.chatJid ? String(req.body.chatJid).trim() : '';
      let chatName = req.body?.chatName ? String(req.body.chatName).trim() : '';

      try {
        if (!chatJid && phone) {
          if (typeof st.waClient.resolvePhoneToWhatsAppJid !== 'function') {
            return res.status(503).json({ error: 'Phone lookup not available' });
          }
          const resolved = await st.waClient.resolvePhoneToWhatsAppJid(phone);
          if (!resolved?.exists || !resolved.chatJid) {
            return res.status(404).json({
              error: 'That number is not on WhatsApp (or could not be verified). Check the country code and try again.',
              exists: false,
            });
          }
          chatJid = resolved.chatJid;
          if (!chatName) chatName = resolved.chatName || '';
        }
        if (!chatJid) return res.status(400).json({ error: 'phone or chatJid required' });
        if (chatJid.endsWith('@g.us') || chatJid.endsWith('@imported') || chatJid.endsWith('@broadcast')) {
          return res.status(400).json({ error: 'Pick a personal contact, not a group or import' });
        }

        if (chatName) {
          try {
            this.db.upsertChatRoster([{
              chatJid,
              chatName,
              lastMessageTs: Math.floor(Date.now() / 1000),
            }]);
            if (typeof st.waClient.propagateDisplayNameForChat === 'function') {
              void st.waClient.propagateDisplayNameForChat(this.db, chatJid, chatName).catch(() => {});
            }
          } catch (_) { /* roster is best-effort */ }
        }

        return res.json({
          ok: true,
          chatJid,
          chatName: chatName || chatJid,
          exists: true,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    this._app.get('/api/wa/reactions', (req, res) => {
      const messageId = typeof req.query.messageId === 'string' ? req.query.messageId.trim() : '';
      const chatJid = typeof req.query.chatJid === 'string' ? req.query.chatJid.trim() : '';
      if (!messageId) return res.status(400).json({ error: 'messageId required' });
      try {
        res.setHeader('Cache-Control', 'private, max-age=10');
        const data = this.db.getMessageReactions(chatJid, messageId);
        return res.json(data);
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    this._app.post('/api/wa/react', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY') return res.status(409).json({ error: 'WhatsApp not ready' });
      const chatJid = req.body?.chatJid ? String(req.body.chatJid) : '';
      const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId.trim() : '';
      const emoji = req.body?.emoji != null ? String(req.body.emoji) : '';
      if (!chatJid || !messageId) return res.status(400).json({ error: 'chatJid and messageId required' });
      try {
        const row = this.db.getMessageForActions(chatJid, messageId);
        if (!row) return res.status(404).json({ error: 'Message not found' });
        if (typeof st.waClient.sendEmojiReaction !== 'function') {
          return res.status(503).json({ error: 'Reactions not available' });
        }
        await st.waClient.sendEmojiReaction(chatJid, row, emoji);

        // Optimistically record the user's reaction in local database and broadcast to UI
        const reactionMsgId = `me_react_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const counts = this.db.mergeReactionEvent(
          chatJid,
          messageId,
          emoji,
          reactionMsgId,
          {
            reactionKey: { fromMe: true, participant: null },
            senderName: 'You',
            fromMe: true,
            updatedAt: Math.floor(Date.now() / 1000),
          },
        );
        if (counts) {
          this._broadcast(
            {
              type: 'message-reaction',
              data: {
                chatJid,
                messageId,
                counts,
              },
            },
            tid,
          );
        }

        return res.json({ ok: true, counts });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /**
     * Delete a message.
     * Body: { chatJid, messageId, scope: 'me' | 'everyone' }
     * - me: remove from local DB (+ best-effort WhatsApp clear when linked)
     * - everyone: WhatsApp revoke + soft-delete locally
     */
    this._app.post('/api/wa/delete', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      const chatJid = req.body?.chatJid ? String(req.body.chatJid) : '';
      const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId.trim() : '';
      const scope = String(req.body?.scope || 'me').toLowerCase() === 'everyone' ? 'everyone' : 'me';
      if (!chatJid || !messageId) return res.status(400).json({ error: 'chatJid and messageId required' });

      try {
        const row = this.db.getMessageForActions(chatJid, messageId);
        if (!row) return res.status(404).json({ error: 'Message not found' });

        if (scope === 'everyone') {
          if (row.sender !== 'You') {
            return res.status(403).json({ error: 'You can only delete your own messages for everyone' });
          }
          if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
          if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
            return res.status(409).json({ error: 'WhatsApp not ready' });
          }
          if (typeof st.waClient.deleteMessageForEveryone !== 'function') {
            return res.status(503).json({ error: 'Delete for everyone not available' });
          }
          await st.waClient.deleteMessageForEveryone(chatJid, row);
          this.db.markMessageRevoked(chatJid, messageId);
          this._broadcast(
            { type: 'message-revoked', data: { chatJid, messageId } },
            tid,
          );
          return res.json({ ok: true, scope: 'everyone' });
        }

        // Delete for me — always allowed locally; WA clear is optional.
        if (st.waClient && (st.waState === 'READY' || st.waState === 'SYNCING')
          && typeof st.waClient.deleteMessageForMe === 'function'
          && !String(chatJid).endsWith('@imported')) {
          try {
            await st.waClient.deleteMessageForMe(chatJid, row);
          } catch (_) { /* local delete still proceeds */ }
        }
        const deleted = this.db.deleteMessage(chatJid, messageId);
        this._broadcast(
          { type: 'message-deleted', data: { chatJid, messageId } },
          tid,
        );
        return res.json({ ok: true, scope: 'me', deleted });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    /**
     * Forward a message to one or more chats.
     * Body: { chatJid, messageId, targetJids: string[] }
     */
    this._app.post('/api/wa/forward', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready' });
      }
      const chatJid = req.body?.chatJid ? String(req.body.chatJid) : '';
      const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId.trim() : '';
      let targets = req.body?.targetJids;
      if (!Array.isArray(targets) && req.body?.targetJid) targets = [req.body.targetJid];
      targets = (targets || []).map((j) => String(j || '').trim()).filter(Boolean);
      if (!chatJid || !messageId) return res.status(400).json({ error: 'chatJid and messageId required' });
      if (!targets.length) return res.status(400).json({ error: 'targetJids required' });
      if (targets.length > 20) return res.status(400).json({ error: 'Forward to at most 20 chats at once' });

      try {
        const row = this.db.getMessageForActions(chatJid, messageId);
        if (!row) return res.status(404).json({ error: 'Message not found' });
        if (typeof st.waClient.forwardMessage !== 'function') {
          return res.status(503).json({ error: 'Forward not available' });
        }
        const results = [];
        for (const targetJid of targets) {
          try {
            const sent = await st.waClient.forwardMessage(targetJid, row);
            results.push({ targetJid, ok: true, messageId: sent?.key?.id || null });
          } catch (e) {
            results.push({ targetJid, ok: false, error: e?.message || String(e) });
          }
        }
        const okCount = results.filter((r) => r.ok).length;
        if (!okCount) {
          return res.status(500).json({
            error: results[0]?.error || 'Forward failed',
            results,
          });
        }
        return res.json({ ok: true, forwarded: okCount, results });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    /**
     * Edit your own text message.
     * Body: { chatJid, messageId, text }
     */
    this._app.post('/api/wa/edit', async (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      if (!st.waClient) return res.status(409).json({ error: 'WhatsApp not connected' });
      if (st.waState !== 'READY' && st.waState !== 'SYNCING') {
        return res.status(409).json({ error: 'WhatsApp not ready' });
      }
      const chatJid = req.body?.chatJid ? String(req.body.chatJid) : '';
      const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId.trim() : '';
      const text = req.body?.text != null ? String(req.body.text) : '';
      if (!chatJid || !messageId) return res.status(400).json({ error: 'chatJid and messageId required' });
      if (!text.trim()) return res.status(400).json({ error: 'text required' });

      try {
        const row = this.db.getMessageForActions(chatJid, messageId);
        if (!row) return res.status(404).json({ error: 'Message not found' });
        if (row.sender !== 'You') {
          return res.status(403).json({ error: 'You can only edit your own messages' });
        }
        if (typeof st.waClient.editMessage !== 'function') {
          return res.status(503).json({ error: 'Edit not available' });
        }
        await st.waClient.editMessage(chatJid, row, text);
        this.db.updateMessageBody(chatJid, messageId, text.trim());
        this._broadcast(
          { type: 'message-edited', data: { chatJid, messageId, text: text.trim() } },
          tid,
        );
        return res.json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    });

    // ── Extension Sync Endpoints ──────────────────────────────────────
    this._app.post('/api/extension/chats', (req, res) => {
      const tid = getCurrentTenantId();
      const st = this._getTenantState(tid);
      st.extensionConnected = true;
      this._broadcast({ type: 'status', data: { connected: true, stats: this.db.getTotalStats() } }, tid);
      res.json({ ok: true });
    });

    this._app.post('/api/extension/messages', (req, res) => {
      try {
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        if (!st.extensionConnected) {
          st.extensionConnected = true;
          this._broadcast({ type: 'status', data: { connected: true, stats: this.db.getTotalStats() } }, tid);
        }
        const { messages } = req.body;
        if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages array required' });

        const rows = messages.map(m => ({
          messageId: m.id,
          chatJid: m.chatJid,
          chatName: m.chatName || null,
          sender: m.sender || (m.fromMe ? 'You' : 'Unknown'),
          senderJid: m.sender || null,
          text: m.body || m.caption || (m.hasMedia ? `[${m.mediaType || 'media'}]` : ''),
          mediaType: m.hasMedia ? (m.mediaType || m.type || 'unknown') : null,
          mediaPath: null,
          mediaCaption: m.caption || null,
          timestamp: m.timestamp || Math.floor(Date.now() / 1000),
        }));

        const { count: inserted, insertedMessageIds } = this.db.insertMessageBatch(rows);
        if (inserted > 0) {
          console.log(`[Extension] Synced ${inserted} new messages`);
          this._broadcast(
            {
              type: 'new-messages',
              data: {
                count: inserted,
                stats: this.db.getTotalStats(),
                chatTouches: summarizeChatTouchesFromRows(rows),
              },
            },
            getCurrentTenantId(),
          );
          this._actionItemService?.enqueueByMessageIds(insertedMessageIds);
        }

        return res.json({ inserted, total: rows.length });
      } catch (err) {
        console.error('Extension sync error:', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // ── SMB / business profiles ───────────────────────────────────────
    this._app.get('/api/smb/profiles', (_req, res) => {
      res.json({ profiles: listSmbProfileOptions() });
    });

    this._app.get('/api/smb/profile', (_req, res) => {
      const profile = getSmbProfileFromDb(this.db);
      const mismatch = detectSmbLibraryMismatch(this.db);
      res.json({
        profile: profile.id,
        businessName: (this.db.getSetting(SMB_BUSINESS_NAME_SETTING) || '').trim(),
        prompts: getSearchPrompts(profile),
        expenseAgentEnabled: isConstructionExpenseAgentEnabled(this.db),
        expenseSiteJids: getConstructionExpenseSiteJids(this.db),
        dataMismatch: mismatch.mismatch,
        mismatchReason: mismatch.reason || '',
      });
    });

    this._app.post('/api/smb/profile', (req, res) => {
      try {
        const { profile, businessName } = req.body || {};
        if (profile != null) {
          const resolved = resolveSmbProfile(profile);
          this.db.setSetting(SMB_PROFILE_SETTING, resolved.id);
        }
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'businessName')) {
          this.db.setSetting(SMB_BUSINESS_NAME_SETTING, String(businessName || '').trim());
        }
        // Expense agent is always on; persist '1' when clients still send the legacy flag.
        this.db.setSetting(CONSTRUCTION_EXPENSE_AGENT_SETTING, '1');
        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'expenseSiteJids')) {
          const jids = Array.isArray(req.body.expenseSiteJids)
            ? [...new Set(req.body.expenseSiteJids.map((j) => String(j || '').trim()).filter((j) => j.endsWith('@g.us')))]
            : [];
          this.db.setSetting(CONSTRUCTION_EXPENSE_SITE_JIDS_SETTING, JSON.stringify(jids));
        }
        const current = getSmbProfileFromDb(this.db);
        const mismatch = detectSmbLibraryMismatch(this.db);
        return res.json({
          ok: true,
          profile: current.id,
          businessName: (this.db.getSetting(SMB_BUSINESS_NAME_SETTING) || '').trim(),
          prompts: getSearchPrompts(current),
          expenseAgentEnabled: isConstructionExpenseAgentEnabled(this.db),
          expenseSiteJids: getConstructionExpenseSiteJids(this.db),
          dataMismatch: mismatch.mismatch,
          mismatchReason: mismatch.reason || '',
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/smb/inbox', (_req, res) => {
      try {
        res.json(this._smbInbox.getDashboard());
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/smb/prompts', (_req, res) => {
      const profile = getSmbProfileFromDb(this.db);
      res.json({ profile: profile.id, prompts: getSearchPrompts(profile) });
    });

    this._app.get('/api/smb/appointments', (_req, res) => {
      try {
        res.json(this._appointmentBoard.getBoard());
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/expenses/sites', (_req, res) => {
      try {
        res.json({
          sites: this.db.listExpenseSiteChats(),
          selectedJids: getConstructionExpenseSiteJids(this.db),
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/expenses/sheets', (req, res) => {
      try {
        const chatJid = String(req.query?.chatJid || '').trim();
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const sheets = (this.db.listExpenseSheetMessages(chatJid) || [])
          .filter((row) => isExpenseSheetMessage(row, row.mediaPath, { strict: false }))
          .map((row) => ({
            messageId: row.messageId,
            chatJid: row.chatJid,
            sender: row.sender,
            fileName: basename(String(row.mediaCaption || row.text || row.mediaPath || 'sheet.xlsx')),
            timestamp: row.timestamp,
          }));
        return res.json({ sheets });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/expenses/run', (req, res) => {
      if (!this._expenseReconciliationService) {
        return res.status(503).json({ error: 'Expense reconciliation is unavailable' });
      }
      try {
        const tenantId = getCurrentTenantId();
        const chatJid = String(req.body?.chatJid || '').trim();
        const messageId = req.body?.messageId ? String(req.body.messageId).trim() : '';
        const queued = this._expenseReconciliationService.runForChat(
          { chatJid, messageId: messageId || undefined },
          tenantId,
        );
        void Promise.resolve(queued).catch((err) => console.warn('[Expenses] run:', err.message));
        return res.status(202).json({ ok: true, status: 'queued', chatJid });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    });

    this._app.get('/api/expenses/runs', (req, res) => {
      try {
        res.json({
          runs: this.db.listExpenseReconciliationRuns({
            chatJid: req.query?.chatJid ? String(req.query.chatJid) : null,
            status: req.query?.status ? String(req.query.status) : null,
          }),
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/expenses/runs/:id', (req, res) => {
      try {
        const run = this.db.getExpenseReconciliationRun(req.params.id);
        if (!run) return res.status(404).json({ error: 'Expense reconciliation run not found' });
        return res.json(run);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.get('/api/expenses/runs/:id/report', (req, res) => {
      try {
        const run = this.db.getExpenseReconciliationRun(req.params.id);
        if (!run) return res.status(404).json({ error: 'Expense reconciliation run not found' });
        if (!run.reportPath || !existsSync(run.reportPath)) {
          return res.status(404).json({ error: 'Expense report is not available' });
        }
        const reportsRoot = resolve(config.dataDir, 'expense-reports');
        const reportPath = resolve(run.reportPath);
        if (relative(reportsRoot, reportPath).startsWith('..')) {
          return res.status(403).json({ error: 'Invalid report path' });
        }
        return res.download(reportPath, basename(reportPath));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/expenses/runs/:id/retry', (req, res) => {
      if (!this._expenseReconciliationService) {
        return res.status(503).json({ error: 'Expense reconciliation is unavailable' });
      }
      try {
        const tenantId = getCurrentTenantId();
        const queued = this._expenseReconciliationService.retryRun(req.params.id, tenantId);
        void Promise.resolve(queued).catch((err) => console.warn('[Expenses] retry:', err.message));
        return res.status(202).json({ ok: true, status: 'queued' });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    });

    this._app.post('/api/expenses/discrepancies/:id/resolve', (req, res) => {
      try {
        const resolution = String(req.body?.resolution || '').trim();
        if (!resolution) return res.status(400).json({ error: 'resolution required' });
        const updated = this.db.resolveExpenseDiscrepancy(req.params.id, resolution);
        if (!updated) return res.status(404).json({ error: 'Discrepancy not found' });
        return res.json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── WhatsApp Business API (Cloud API) ─────────────────────────────
    this._app.get('/api/waba/config', (req, res) => {
      res.json({
        ...publicWabaConfig(this.db),
        webhookUrl: `${this._publicBaseUrl(req)}/api/waba/webhook`,
      });
    });

    this._app.post('/api/waba/config', (req, res) => {
      try {
        saveWabaConfig(this.db, req.body || {});
        res.json({
          ok: true,
          ...publicWabaConfig(this.db),
          webhookUrl: `${this._publicBaseUrl(req)}/api/waba/webhook`,
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/waba/test', async (_req, res) => {
      try {
        const cfg = getWabaConfig(this.db);
        if (!cfg.phoneNumberId || !cfg.accessToken) {
          return res.status(400).json({ error: 'Phone Number ID and Access Token required' });
        }
        const GRAPH_VERSION = (process.env.WABA_GRAPH_API_VERSION || 'v21.0').trim();
        const r = await fetch(
          `https://graph.facebook.com/${GRAPH_VERSION}/${cfg.phoneNumberId}`,
          { headers: { Authorization: `Bearer ${cfg.accessToken}` } },
        );
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          return res.status(502).json({
            ok: false,
            error: data.error?.message || `Graph API ${r.status}`,
          });
        }
        return res.json({ ok: true, display: data.display_phone_number || data.verified_name || 'connected' });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Settings API ──────────────────────────────────────────────────
    this._app.get('/api/settings', async (_req, res) => {
      try {
        const settings = publicSettingsFromDb(this.db);
        const providers = await this._buildProvidersMeta(this.db.getAllSettings());
        res.json({ settings, providers, keyHints: keyHints(this.db) });
      } catch (err) {
        console.error('[Settings] GET error:', err.message);
        res.json({
          settings: publicSettingsFromDb(this.db),
          providers: PROVIDER_META,
          keyHints: keyHints(this.db),
        });
      }
    });

    this._app.post('/api/settings', async (req, res) => {
      try {
        const { provider, apiKey, model, confirmPull } = req.body;

        if (provider) {
          this.db.setSetting('llm_provider', provider);
          this.db.setSetting('llm_user_selected', '1');
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'apiKey')) {
          this.db.setSetting('llm_api_key', apiKey ?? '');
        }

        let p = provider || this.db.getSetting('llm_provider') || config.defaultSearchProvider;
        let m = model || this.db.getSetting('llm_model') || config.defaultSearchModel;
        let memoryWarning = null;

        if (p === 'ollama' && m) {
          const safe = resolveSafeOllamaModel(m);
          memoryWarning = safe.warning;
          applyOllamaMemorySettings(this.db, safe);
          if (safe.warning) {
            console.warn(`[Ollama] ${safe.warning}`);
          }
        }

        if (model || p === 'ollama') this.db.setSetting('llm_model', m);
        clearProviderCache();

        const k = effectiveSearchApiKey(this.db);

        const instance = await createProvider(p, k, m || undefined);
        if (typeof instance.resetHealthCache === 'function') instance.resetHealthCache();
        // Never pull on save unless the UI sent an explicit confirmPull (user confirmed download).
        const healthy = await instance.checkHealth(
          p === 'ollama' && confirmPull === true ? { forcePull: true } : undefined,
        );
        const pulling = !healthy && instance.pullStatus?.status === 'downloading';

        this.searchEngine.setProvider(instance);
        await this._reloadMediaIndexProvider?.();

        this.summaryService.setFallbackProvider(instance);
        const sumP = this.db.getSetting('summary_provider');
        if (!sumP || sumP === 'same') {
          const indexInstance = p === 'ollama'
            ? await createIndexingSummaryProvider(createProvider, 'ollama', '', m)
            : instance;
          this.summaryService.setProvider(indexInstance);
          if (healthy) { this._triggerSummaryGen(); }
        }

        return res.json({
          ok: true,
          healthy,
          pulling,
          provider: p,
          model: instance.model,
          memoryWarning,
          exceedsBudget: memoryWarning != null,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/settings/summary-provider', async (req, res) => {
      try {
        const { provider, apiKey, model, confirmPull } = req.body;

        if (provider === 'same') {
          this.db.setSetting('summary_provider', 'same');
          this.db.setSetting('summary_api_key', '');
          this.db.setSetting('summary_model', '');
          clearProviderCache();
          const mainP = this.db.getSetting('llm_provider') || config.defaultSearchProvider;
          const mainK = effectiveSearchApiKey(this.db);
          const mainM = this.db.getSetting('llm_model') || config.defaultSearchModel;
          const mainInstance = await createIndexingSummaryProvider(
            createProvider,
            mainP,
            mainK,
            mainM || undefined,
          );
          this.summaryService.setProvider(mainInstance);
          this._triggerSummaryGen();
          return res.json({ ok: true, healthy: true, provider: 'same', model: mainInstance.model });
        }

        if (provider) this.db.setSetting('summary_provider', provider);
        if (Object.prototype.hasOwnProperty.call(req.body, 'apiKey')) {
          this.db.setSetting('summary_api_key', apiKey ?? '');
        }
        if (model) this.db.setSetting('summary_model', model);

        clearProviderCache();

        const sp = provider || this.db.getSetting('summary_provider') || config.defaultSummaryProvider;
        const sm = model || this.db.getSetting('summary_model') || config.defaultSummaryModel;
        const sk = effectiveSummaryApiKey(this.db);

        const instance = await createIndexingSummaryProvider(createProvider, sp, sk, sm || undefined);
        if (typeof instance.resetHealthCache === 'function') instance.resetHealthCache();
        const healthy = await instance.checkHealth(
          sp === 'ollama' && confirmPull === true ? { forcePull: true } : undefined,
        );
        const pulling = !healthy && instance.pullStatus?.status === 'downloading';

        this.summaryService.setProvider(instance);

        if (healthy) { this._triggerSummaryGen(); }

        return res.json({ ok: true, healthy, pulling, provider: sp, model: instance.model });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/settings/media-index', async (req, res) => {
      try {
        const { provider, apiKey, model } = req.body;

        if (provider === 'same') {
          this.db.setSetting('media_index_provider', 'same');
          this.db.setSetting('media_index_api_key', '');
          this.db.setSetting('media_index_model', '');
          clearProviderCache();
          const meta = await this._reloadMediaIndexProvider?.();
          this.db.resetUnsupportedMediaIndexes?.();
          this._mediaIndexService?.scheduleProcess?.();
          this._embeddingIndexService?.scheduleProcess?.();
          return res.json({
            ok: true,
            healthy: meta?.healthy ?? false,
            provider: 'same',
            model: meta?.model || '',
          });
        }

        if (provider) this.db.setSetting('media_index_provider', provider);
        if (Object.prototype.hasOwnProperty.call(req.body, 'apiKey')) {
          this.db.setSetting('media_index_api_key', apiKey ?? '');
        }
        if (model) this.db.setSetting('media_index_model', model);

        clearProviderCache();

        const meta = await this._reloadMediaIndexProvider?.();
        this.db.resetUnsupportedMediaIndexes?.();
        this._mediaIndexService?.scheduleProcess?.();
        this._embeddingIndexService?.scheduleProcess?.();
        return res.json({
          ok: true,
          healthy: meta?.healthy ?? false,
          provider: meta?.provider ?? provider ?? config.defaultMediaIndexProvider,
          model: meta?.model || '',
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    this._app.post('/api/settings/test', async (req, res) => {
      try {
        const { provider, apiKey, model } = req.body;
        if (!provider) return res.status(400).json({ error: 'provider required' });

        const instance = await createProvider(provider, apiKey || '', model || undefined);
        const healthy = await instance.checkHealth();
        return res.json({ healthy, provider, model: instance.model });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Ollama Pull Status ────────────────────────────────────────────
    this._app.get('/api/pull-status', (_req, res) => {
      const status = selectPullStatus([
        this.searchEngine?._provider?.pullStatus,
        this.summaryService?._provider?.pullStatus,
        this._mediaIndexService?.getPullStatus?.(),
      ]);
      return res.json(status);
    });

    this._app.post('/api/pull-cancel', (_req, res) => {
      this.searchEngine?._provider?.cancelPull?.();
      this.summaryService?._provider?.cancelPull?.();
      this.summaryService?._fallback?.cancelPull?.();
      this._mediaIndexService?.cancelPull?.();
      return res.json({ ok: true });
    });

    // ── Ollama Hardware Recommendation ─────────────────────────────────
    this._app.get('/api/ollama/recommend', async (_req, res) => {
      try {
        if (!canSpawnLocalOllama()) {
          return res.json({
            supported: false,
            reason: localOllamaUnsupportedReason(),
          });
        }
        const provider = this.searchEngine?._provider;
        const rec = await getHardwareRecommendation(provider);
        return res.json({ supported: true, ...rec });
      } catch (err) {
        console.error('[Recommend] Error:', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Ollama: apply recommended model + trigger background download ──
    this._app.post('/api/ollama/apply-recommendation', async (req, res) => {
      try {
        if (!canSpawnLocalOllama()) {
          return res.status(400).json({ error: localOllamaUnsupportedReason() });
        }
        const { model, confirmPull } = req.body;
        const rec = await getHardwareRecommendation(this.searchEngine?._provider);
        const chosen = model || rec.recommended?.model;
        const safe = resolveSafeOllamaModel(chosen);
        if (safe.warning) {
          console.warn(`[Ollama] ${safe.warning}`);
        }

        this.db.setSetting('llm_provider', 'ollama');
        this.db.setSetting('llm_user_selected', '1');
        this.db.setSetting('llm_model', safe.model);
        applyOllamaMemorySettings(this.db, safe);
        clearProviderCache();

        const instance = await createProvider('ollama', '', safe.model);
        if (typeof instance.resetHealthCache === 'function') instance.resetHealthCache();

        // Download only after explicit user confirmation (confirmPull).
        const healthPromise = instance.checkHealth(
          confirmPull === true ? { forcePull: true } : undefined,
        );

        this.searchEngine.setProvider(instance);
        await this._reloadMediaIndexProvider?.();
        this.summaryService.setFallbackProvider(instance);
        const sumP = this.db.getSetting('summary_provider');
        if (!sumP || sumP === 'same') {
          const indexInstance = await createIndexingSummaryProvider(createProvider, 'ollama', '', safe.model);
          this.summaryService.setProvider(indexInstance);
        }

        const healthy = await healthPromise;
        const pulling = !healthy && instance.pullStatus?.status === 'downloading';

        if (healthy) this._triggerSummaryGen();

        return res.json({
          ok: true,
          healthy,
          pulling,
          model: instance.model,
          numCtx: safe.numCtx,
          budgetRam: safe.budgetGb,
          exceedsBudget: safe.exceedsBudget,
          suggestedModel: safe.suggestedModel,
          warning: safe.warning,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Gmail: OAuth + sync WhatsApp exports from attachments ─────────
    this._app.get('/api/gmail/status', (_req, res) => {
      const configured = this._gmailConfigured();
      const connected = !!this.db.getSetting('gmail_refresh_token');
      const email = this.db.getSetting('gmail_email') || null;
      return res.json({ configured, connected, email });
    });

    this._app.get('/api/gmail/auth-url', (req, res) => {
      const id = config.googleClientId || process.env.GOOGLE_CLIENT_ID;
      const secret = config.googleClientSecret || process.env.GOOGLE_CLIENT_SECRET;
      if (!id || !secret) {
        return res.status(503).json({
          error: 'Gmail sync is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (and GOOGLE_REDIRECT_URI in production).',
        });
      }
      const redirectUri = this._resolveGmailOAuthRedirectUri(req);
      const oauth2 = new google.auth.OAuth2(id, secret, redirectUri);
      const state = randomBytes(24).toString('hex');
      const now = Date.now();
      for (const [k, v] of this._gmailOAuthState) {
        if (now - v.ts > 15 * 60 * 1000) this._gmailOAuthState.delete(k);
      }
      const fromQuery = req.query?.origin ? this._isAllowedOAuthOrigin(String(req.query.origin)) : null;
      const fromHeader = req.headers.origin ? this._isAllowedOAuthOrigin(req.headers.origin) : null;
      let fromReferer = null;
      if (req.headers.referer) {
        try {
          fromReferer = this._isAllowedOAuthOrigin(new URL(req.headers.referer).origin);
        } catch { /* ignore */ }
      }
      const returnOrigin = fromQuery || fromHeader || fromReferer || '';
      this._gmailOAuthState.set(state, {
        ts: now,
        onboarding: req.query.ob === '1',
        redirectUri,
        returnOrigin,
        tenantId: getCurrentTenantId(),
        // OAuth state must return in the same browser session that requested it.
        // Otherwise an attacker can start OAuth for their tenant and trick another
        // user into authorizing a Google account that gets linked to the attacker.
        sessionId: getSessionIdFromRequest(req),
      });
      const url = oauth2.generateAuthUrl({
        access_type: 'offline',
        // Better UX: use whichever Google account the user is already signed into, with explicit consent.
        prompt: 'select_account consent',
        scope: [GMAIL_SCOPE],
        state,
      });
      return res.json({ url });
    });

    this._app.get('/api/gmail/oauth/callback', async (req, res) => {
      const err = req.query.error;
      if (err) {
        const desc = req.query.error_description;
        const msg = desc ? `${err}: ${desc}` : String(err);
        const pendingErr = req.query.state ? this._gmailOAuthState.get(String(req.query.state)) : null;
        const base = (pendingErr?.returnOrigin || '').trim().replace(/\/$/, '');
        const path = base
          ? `${base}/?gmail_error=${encodeURIComponent(msg)}`
          : `/?gmail_error=${encodeURIComponent(msg)}`;
        return res.redirect(path);
      }
      const code = req.query.code;
      const state = req.query.state;
      if (!code || !state) return res.status(400).send('Missing code or state');
      const pending = this._gmailOAuthState.get(state);
      if (!pending || Date.now() - pending.ts > 15 * 60 * 1000) {
        return res.status(400).send('Invalid or expired OAuth state. Try connecting again.');
      }
      if (pending.sessionId !== getSessionIdFromRequest(req)) {
        return res.status(400).send('OAuth session changed. Try connecting Google again.');
      }
      this._gmailOAuthState.delete(state);
      const id = config.googleClientId || process.env.GOOGLE_CLIENT_ID;
      const secret = config.googleClientSecret || process.env.GOOGLE_CLIENT_SECRET;
      if (!id || !secret) return res.status(503).send('Gmail is not configured');

      const redirectUri = pending.redirectUri || this._defaultGmailRedirectUri();
      const oauth2 = new google.auth.OAuth2(id, secret, redirectUri);
      const appBase = (pending.returnOrigin || '').trim().replace(/\/$/, '');

      try {
        const { tokens } = await oauth2.getToken({
          code: String(code),
          redirect_uri: redirectUri,
        });
        if (!tokens.refresh_token) {
          const q = `gmail_error=${encodeURIComponent('No refresh token — remove app access in Google Account → Security and try again.')}`;
          return res.redirect(appBase ? `${appBase}/?${q}` : `/?${q}`);
        }
        const tid = pending.tenantId || LEGACY_TENANT_ID;
        runWithTenant(tid, () => {
          this.db.setSetting('gmail_refresh_token', tokens.refresh_token);
        });
        oauth2.setCredentials(tokens);
        try {
          const gmail = google.gmail({ version: 'v1', auth: oauth2 });
          const prof = await gmail.users.getProfile({ userId: 'me' });
          if (prof.data.emailAddress) {
            runWithTenant(tid, () => {
              this.db.setSetting('gmail_email', prof.data.emailAddress);
            });
          }
        } catch (e) {
          console.warn('[Gmail] getProfile:', e.message);
        }
      } catch (e) {
        console.error('[Gmail] token exchange:', e.message);
        const q = `gmail_error=${encodeURIComponent(e.message)}`;
        return res.redirect(appBase ? `${appBase}/?${q}` : `/?${q}`);
      }

      let loc = appBase ? `${appBase}/?gmail_connected=1` : '/?gmail_connected=1';
      if (pending.onboarding) loc += '&ob=1';
      return res.redirect(loc);
    });

    this._app.post('/api/gmail/disconnect', (_req, res) => {
      this.db.setSetting('gmail_refresh_token', '');
      this.db.setSetting('gmail_email', '');
      return res.json({ ok: true });
    });

    this._app.post('/api/gmail/sync', async (_req, res) => {
      const refresh = this.db.getSetting('gmail_refresh_token');
      if (!refresh) return res.status(401).json({ error: 'Gmail not connected. Use Connect Google first.' });
      const oauth2 = this._gmailOAuth2Client();
      if (!oauth2) return res.status(503).json({ error: 'Server Gmail OAuth is not configured.' });
      oauth2.setCredentials({ refresh_token: refresh });
      try {
        const out = await syncWhatsAppExportsFromGmail(this.db, oauth2);
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        const totalInserted = (out.results || []).reduce((n, r) => n + (Number(r.inserted) || 0), 0);
        this._broadcast(
          { type: 'status', data: { connected: st.extensionConnected, stats: this.db.getTotalStats() } },
          tid,
        );
        if (totalInserted > 0) {
          this._broadcast(
            { type: 'new-messages', data: { count: totalInserted, stats: this.db.getTotalStats() } },
            tid,
          );
          this._mediaIndexService?.scheduleProcess?.();
          this._embeddingIndexService?.scheduleProcess?.();
        }
        this.summaryService.indexPendingDays().then((count) => {
          if (count > 0) console.log(`[Gmail sync] Generated ${count} daily summaries`);
        }).catch((err) => console.error('[Gmail sync] Summary error:', err.message));
        return res.json({ ok: true, ...out });
      } catch (err) {
        console.error('[Gmail sync]', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Summaries ─────────────────────────────────────────────────────
    this._app.post('/api/summaries/generate', async (_req, res) => {
      try {
        const count = await this.summaryService.indexPendingDays();
        return res.json({ generated: count });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Index this chat before others for AI thread summaries (JSON body avoids JID-in-URL / router edge cases). */
    this._app.post('/api/summaries/priority-chat', (req, res) => {
      try {
        const chatJid = String(req.body?.chatJid ?? '').trim();
        if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
        const tid = getCurrentTenantId();
        this.summaryService?.setPriorityChatForTenant?.(tid, chatJid);
        this._mediaIndexService?.notePriorityChange?.();
        this._embeddingIndexService?.notePriorityChange?.();
        void runWithTenant(tid, async () => {
          try {
            await this.summaryService?.indexPendingDays?.();
            await this._embeddingIndexService?.processPending?.(12, { drain: true });
          } catch (err) {
            console.error('[summaries/priority-chat]', err.message);
          }
        });
        return res.json({ ok: true, priorityChatJid: chatJid });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    /** Persist an explicit request to index a chat (legacy alias for enable). */
    this._app.post('/api/summaries/opt-in-chat', (req, res) => {
      req.body = { ...(req.body || {}), enabled: true };
      return this._handleIndexToggle(req, res);
    });

    /** Toggle AI/search indexing for one chat. Body: { chatJid, enabled }. */
    this._app.post('/api/summaries/index-toggle', (req, res) => this._handleIndexToggle(req, res));

    this._app.post('/api/summaries/regenerate', async (_req, res) => {
      try {
        const clearedDaily = this.db.clearAllSummaries();
        const clearedThread = this.db.clearAllThreadSummaries();
        const cleared = clearedDaily + clearedThread;
        console.log(`[Summaries] Cleared ${clearedDaily} daily + ${clearedThread} thread summaries (and thread facts) — regenerating...`);
        res.json({ cleared, status: 'regenerating' });
        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        this.summaryService.indexPendingDays().then((count) => {
          console.log(`[Summaries] Regenerated ${count} thread summaries`);
          runWithTenant(tid, () => {
            this._broadcast(
              { type: 'status', data: { connected: st.extensionConnected, stats: this.db.getTotalStats() } },
              tid,
            );
          });
        }).catch(err => console.error('Regeneration error:', err.message));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    });

    // ── Import (single or batch) ─────────────────────────────────────
    this._app.post('/api/import', preserveTenantAcrossUpload(upload.array('file', 50)), (req, res) => {
      try {
        const files = req.files || [];
        if (files.length === 0) return res.status(400).json({ error: 'No file uploaded' });

        const results = [];
        for (const file of files) {
          const fileName = file.originalname || 'import';
          const isZip = fileName.toLowerCase().endsWith('.zip');
          const isTxt = fileName.toLowerCase().endsWith('.txt');

          if (!isZip && !isTxt) { results.push({ chatName: fileName, error: 'Only .zip or .txt supported' }); continue; }

          let textContent;
          let mediaMap;
          let chatName = resolveImportChatTitle({ uploadName: fileName });

          if (isZip) {
            const extracted = extractChatExportFromZip(file.buffer);
            textContent = extracted?.text || null;
            if (!textContent) { results.push({ chatName, error: 'No chat .txt found in zip' }); continue; }
            // Zip filename wins. Inner `_chat.txt` is WhatsApp's transcript name, not the chat title.
            chatName = resolveImportChatTitle({
              uploadName: fileName,
              entryName: extracted.entryName || '',
            });
            const slug = slugForImportChatJid(chatName);
            const chatJid = `import_${slug}@imported`;
            mediaMap = extractMediaFromZip(file.buffer, chatJid);
          } else {
            textContent = decodeExportBuffer(file.buffer);
          }

          const result = importExportedChat(this.db, textContent, chatName, mediaMap);
          results.push({ chatName, ...result });
        }

        const tid = getCurrentTenantId();
        const st = this._getTenantState(tid);
        const totalInserted = results.reduce((n, r) => n + (Number(r.inserted) || 0), 0);
        const totalParsed = results.reduce((n, r) => n + (Number(r.parsedCount ?? r.total) || 0), 0);
        const stats = this.db.getTotalStats();
        this._broadcast(
          { type: 'status', data: { connected: st.extensionConnected, stats } },
          tid,
        );
        const parsedResults = results.filter(
          (r) => !r.error && (Number(r.parsedCount ?? r.total) || 0) > 0 && r.chatJid,
        );
        if (parsedResults.length > 0) {
          const chatTouches = parsedResults.map((r) => ({
            chatJid: r.chatJid,
            lastMessageTs: Number(r.lastMessageTs) || Math.floor(Date.now() / 1000),
            count: Number(r.inserted) || 0,
          }));
          this._broadcast(
            {
              type: 'new-messages',
              data: { count: totalInserted, stats, chatTouches },
            },
            tid,
          );
          this._mediaIndexService?.scheduleProcess?.();
          this._embeddingIndexService?.scheduleProcess?.();
        }

        this.summaryService.indexPendingDays().then((count) => {
          if (count > 0) console.log(`Post-import: generated ${count} daily summaries`);
        }).catch((err) => console.error('Post-import summary error:', err.message));

        const primary = results.find((r) => r.chatJid && !r.error) || results[0];
        if (results.length === 1) {
          return res.json({ ...results[0], pinnedChatJid: primary?.chatJid || results[0].chatJid });
        }
        return res.json({
          results,
          totalFiles: results.length,
          pinnedChatJid: primary?.chatJid || null,
        });
      } catch (err) {
        console.error('Import API error:', err.message);
        return res.status(500).json({ error: err.message });
      }
    });

    // DEPRECATED: classic WhatsApp mirror UI. Active product is /gpt — see docs/agents/deprecated.md
    this._app.get('/chats', (_req, res) => res.sendFile(resolve(config.publicDir, 'index.html'), { dotfiles: 'allow' }));

    // Multer (and other) errors must stay JSON — the import UI calls res.json().
    this._app.use((err, _req, res, next) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        const maxMb = Math.round(IMPORT_MAX_UPLOAD_BYTES / (1024 * 1024));
        return res.status(413).json({
          error: `File too large (max ${maxMb} MB). Export a smaller zip, or set IMPORT_MAX_UPLOAD_BYTES.`,
        });
      }
      if (err.name === 'MulterError') {
        return res.status(400).json({ error: err.message || 'Upload failed' });
      }
      if (res.headersSent) return next(err);
      console.error('[API]', err.message || err);
      return res.status(500).json({ error: err.message || 'Internal error' });
    });
  }

  _triggerSummaryGen() {
    const tid = getCurrentTenantId();
    const st = this._getTenantState(tid);
    this.summaryService.indexPendingDays().then((count) => {
      if (count > 0) {
        console.log(`[Settings] Generated ${count} summaries`);
        runWithTenant(tid, () => {
          this._broadcast(
            { type: 'status', data: { connected: st.extensionConnected, stats: this.db.getTotalStats() } },
            tid,
          );
        });
      }
    }).catch(err => console.error('[Settings] Summary gen error:', err.message));
  }

  _sendTo(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  /**
   * Enable/disable AI indexing for one chat. When enabled, starts indexing immediately.
   * Body: { chatJid, enabled }.
   *
   * @deprecated The per-chat indexing *button/menu* product is inactive — keep this API
   * for compatibility but do not build new UX on it. See docs/agents/deprecated.md
   */
  _handleIndexToggle(req, res) {
    try {
      const chatJid = String(req.body?.chatJid ?? '').trim();
      if (!chatJid) return res.status(400).json({ error: 'chatJid is required' });
      const enabled = req.body?.enabled !== false && req.body?.enabled !== 'false' && req.body?.enabled !== 0;
      const tid = getCurrentTenantId();
      this.db.setChatIndexEnabled(chatJid, enabled);
      if (enabled) {
        this.summaryService?.setPriorityChatForTenant?.(tid, chatJid);
        this._mediaIndexService?.notePriorityChange?.();
        this._embeddingIndexService?.notePriorityChange?.();
        void runWithTenant(tid, async () => {
          try {
            await this.summaryService?.indexPendingDays?.();
            this._mediaIndexService?.scheduleProcess?.();
            await this._embeddingIndexService?.processPending?.(12, { drain: true });
          } catch (err) {
            console.error('[summaries/index-toggle]', err.message);
          }
        });
      }
      runWithTenant(tid, () => {
        this._broadcast(
          {
            type: 'index-toggle',
            data: { chatJid, enabled, stats: this._getCachedTotalStats(tid, { force: true }) },
          },
          tid,
        );
      });
      return res.json({ ok: true, chatJid, enabled, optedIn: enabled });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * Resolve opaque numeric WhatsApp @mentions (e.g. `@70261521023042`) into contact names or
   * formatted phone numbers using in-memory WA contacts, DB sender history, and LID->PN mappings.
   */
  _resolveNumericMentions(text, wa = null, memo = new Map()) {
    const raw = String(text || '');
    if (!raw || !/@\d{11,20}/.test(raw)) return text;
    return raw.replace(/@(\d{11,20})\b/g, (full, digits) => {
      if (memo.has(digits)) {
        const hit = memo.get(digits);
        return hit ? `@${hit}` : full;
      }
      let resolved = null;
      const candJids = [`${digits}@lid`, `${digits}@s.whatsapp.net`];
      try {
        if (typeof this.db?.getLinkedJids === 'function') {
          for (const linked of this.db.getLinkedJids(`${digits}@lid`) || []) {
            if (!candJids.includes(linked)) candJids.push(linked);
          }
        }
        if (wa && typeof wa.getSenderDisplayNameFast === 'function') {
          for (const j of candJids) {
            const fast = wa.getSenderDisplayNameFast(j);
            if (fast && !isUpgradeableSenderName(fast)) { resolved = fast; break; }
          }
        }
        if (!resolved && typeof this.db?.getResolvedSenderForJid === 'function') {
          const dbName = this.db.getResolvedSenderForJid(candJids);
          if (dbName && !isUpgradeableSenderName(dbName)) resolved = dbName;
        }
        if (!resolved) {
          const pnJid = candJids.find((j) => j.endsWith('@s.whatsapp.net') && j !== `${digits}@s.whatsapp.net`);
          if (pnJid) {
            resolved = formatPhoneLocalPart(pnJid.split('@')[0]);
          }
        }
      } catch (_) {}
      memo.set(digits, resolved || null);
      return resolved ? `@${resolved}` : full;
    });
  }

  /**
   * Push to WebSocket clients for one tenant only (prevents cross-tenant leakage).
   * @param {object} msg
   * @param {string} tenantId
   */
  _broadcast(msg, tenantId) {
    const payload = JSON.stringify(msg);
    for (const ws of this._clients) {
      if (ws.tenantId !== tenantId) continue;
      if (ws.readyState === 1) ws.send(payload);
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this._server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE') {
          console.error(`\n[Server] Port ${config.webPort} is already in use by another process.`);
          console.error(`[Server] Stop the existing process or set PORT=${config.webPort + 1} and retry.\n`);
        }
        reject(err);
      };
      const onListening = () => {
        this._server.removeListener('error', onError);
        const publicUrl = process.env.RENDER_EXTERNAL_URL || `http://localhost:${config.webPort}`;
        console.log(`\nListening on ${config.webHost}:${config.webPort}`);
        console.log(`Web UI: ${publicUrl}\n`);
        // Auto-start the WhatsApp connection for the default tenant when saved
        // credentials exist. Previously the client only connected once a browser
        // page called /api/wa/connect — with no UI open, startup looked hung at
        // the "WA_SYNC_FULL_HISTORY" separator forever.
        try {
          const wa = this._ensureTenantWaClient(config.defaultTenantId);
          if (wa?.hasSavedCreds) {
            console.log('[WA] Saved credentials found — auto-connecting on startup');
            wa.start().catch((err) => console.error('[WA] Auto-start error:', err.message));
          }
        } catch (err) {
          console.warn('[WA] Auto-start skipped:', err.message);
        }
        resolve();
      };
      this._server.once('error', onError);
      this._server.once('listening', onListening);
      this._server.listen(config.webPort, config.webHost);
    });
  }

  stop() {
    this._wss.close();
    this._server.close();
  }

  /** Gracefully tear down all Baileys clients (e.g. SIGINT). */
  async destroyAllWhatsAppClients() {
    const tasks = [];
    for (const st of this._tenantState.values()) {
      if (st.waClient && typeof st.waClient.destroy === 'function') {
        tasks.push(st.waClient.destroy().catch(() => {}));
      }
    }
    await Promise.all(tasks);
  }
}
