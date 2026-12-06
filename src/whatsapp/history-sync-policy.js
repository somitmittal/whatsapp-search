/**
 * History-sync policy aligned with WhatsApp Web / Baileys companion defaults.
 *
 * Baileys replaces `shouldSyncHistoryMessage` with `() => !!syncFullHistory` when
 * undefined. Official Web accepts RECENT on reconnect and only special-cases FULL:
 *
 * - First link / explicit user resync: may request FULL (`syncFullHistory`).
 * - Steady reconnects: accept RECENT (+ friends) and ON_DEMAND; decline FULL so
 *   every socket blip does not re-dump the archive / spam “syncing with …”.
 * - Live traffic while online still arrives via `messages.upsert` (notify/append).
 * - After long downtime, `shouldRequestRecentDaysCatchUp` soft-reconnects once
 *   (cooldown) so WhatsApp can deliver RECENT — without flipping requireFullSync.
 *
 * Skipping RECENT freezes the archive on the last day the socket was up.
 */

/** proto.HistorySync.HistorySyncType.FULL */
export const HISTORY_SYNC_TYPE_FULL = 2;
/** proto.HistorySync.HistorySyncType.RECENT */
export const HISTORY_SYNC_TYPE_RECENT = 3;
/** proto.HistorySync.HistorySyncType.ON_DEMAND — reply to our own `fetchMessageHistory`. */
export const HISTORY_SYNC_TYPE_ON_DEMAND = 6;

export const RECENT_DAYS_CATCHUP_DAYS = 7;
export const RECENT_DAYS_CATCHUP_COOLDOWN_SEC = 6 * 3600;
export const STALE_CHAT_MAX_AGE_SEC = 36 * 3600;
export const MIN_STALE_CHATS_FOR_CATCHUP = 5;

/**
 * On-demand `fetchMessageHistory` surfaces “syncing with …” on the phone.
 * Balance: pull larger batches when the user asks, but space requests so a
 * Refresh / media-retry / scroll loop cannot spam alerts.
 */
/** Per-chat gap between phone history pulls. */
export const PHONE_HISTORY_CHAT_COOLDOWN_MS = 20 * 60 * 1000;
/** Minimum gap between any two phone history pulls (all chats). */
export const PHONE_HISTORY_GLOBAL_MIN_GAP_MS = 8 * 60 * 1000;
/** Hard cap across the whole account in a rolling hour. */
export const PHONE_HISTORY_MAX_PER_HOUR = 4;
/** How long a single in-flight pull blocks the next. */
export const PHONE_HISTORY_INFLIGHT_MS = 90 * 1000;
/** Prefer larger batch so each phone notification yields substantial archive. */
export const PHONE_HISTORY_DEFAULT_COUNT = 1000;

/**
 * Decide whether another phone history pull is allowed right now.
 * Returns `{ ok: true }` or `{ ok: false, code, http, message, retryAfterMs }`.
 */
export function evaluatePhoneHistoryQuota({
  chatJid,
  nowMs = Date.now(),
  paused = false,
  waReady = true,
  inflightUntil = 0,
  lastChatAtMs = 0,
  lastGlobalAtMs = 0,
  pullsLastHourMs = [],
  chatCooldownMs = PHONE_HISTORY_CHAT_COOLDOWN_MS,
  globalMinGapMs = PHONE_HISTORY_GLOBAL_MIN_GAP_MS,
  maxPerHour = PHONE_HISTORY_MAX_PER_HOUR,
} = {}) {
  if (!waReady) {
    return {
      ok: false,
      code: 'WA_NOT_READY',
      http: 409,
      message: 'WhatsApp connection is not ready — try again once it is READY.',
      retryAfterMs: 0,
    };
  }
  if (paused) {
    return {
      ok: false,
      code: 'SYNC_PAUSED',
      http: 423,
      message: 'Sync paused while the device sleeps or is locked — it resumes automatically when you unlock.',
      retryAfterMs: 0,
    };
  }
  const inflightLeft = Math.max(0, Number(inflightUntil) || 0) - nowMs;
  if (inflightLeft > 0) {
    return {
      ok: false,
      code: 'SYNC_IN_FLIGHT',
      http: 429,
      message: 'A phone history sync is already running. Wait a few seconds for it to finish before asking again.',
      retryAfterMs: inflightLeft,
    };
  }
  const hourAgo = nowMs - 60 * 60 * 1000;
  const recent = (Array.isArray(pullsLastHourMs) ? pullsLastHourMs : [])
    .map((t) => Number(t) || 0)
    .filter((t) => t > hourAgo);
  if (recent.length >= maxPerHour) {
    const oldest = Math.min(...recent);
    const retryAfterMs = Math.max(0, oldest + 60 * 60 * 1000 - nowMs);
    return {
      ok: false,
      code: 'HOURLY_CAP',
      http: 429,
      message: `Phone history is limited to ${maxPerHour} pulls/hour so WhatsApp does not keep notifying your phone. Try again later, or import a chat export for bulk history.`,
      retryAfterMs,
    };
  }
  const globalLeft = (Number(lastGlobalAtMs) || 0) + globalMinGapMs - nowMs;
  if (globalLeft > 0) {
    const wait = globalLeft > 60_000 ? `~${Math.ceil(globalLeft / 60_000)} min` : `~${Math.ceil(globalLeft / 1000)}s`;
    return {
      ok: false,
      code: 'GLOBAL_COOLDOWN',
      http: 429,
      message: `Another chat just asked the phone for history. Spacing requests (${wait}) keeps notifications down while still backfilling over time.`,
      retryAfterMs: globalLeft,
    };
  }
  if (chatJid) {
    const chatLeft = (Number(lastChatAtMs) || 0) + chatCooldownMs - nowMs;
    if (chatLeft > 0) {
      const wait = chatLeft > 60_000 ? `~${Math.ceil(chatLeft / 60_000)} min` : `~${Math.ceil(chatLeft / 1000)}s`;
      return {
        ok: false,
        code: 'CHAT_COOLDOWN',
        http: 429,
        message: `Older history for this chat was just requested. Retrying too fast repeats the phone notification — try again in ${wait}.`,
        retryAfterMs: chatLeft,
      };
    }
  }
  return { ok: true, retryAfterMs: 0 };
}

/**
 * An aborted/empty full-history sync keeps `acceptHistoryOnce` true (on purpose, so the
 * archive is not skipped) — but every reconnect then re-requests a phone-side sync and
 * WhatsApp re-alerts "syncing stopped" on the phone.
 *
 * This is a backoff, NOT a budget: a retry is never refused, only delayed. The first two
 * attempts are immediate (preserves the original quick double-retry behaviour), then the
 * spacing grows. The pull itself always completes as fast as WhatsApp permits.
 */
export const FULL_HISTORY_RETRY_GAPS_SEC = [0, 0, 30, 30, 300, 300, 1800, 1800, 7200, 7200];
/** After enough consecutive failures, at most one retry every 6h — ~5 alerts/day worst case. */
export const FULL_HISTORY_RETRY_MAX_GAP_SEC = 6 * 3600;

/** Wait before the next zero-touch full-history attempt, given how many ran in the last 24h. */
export function fullHistoryBackoffSec(attempts) {
  const n = Math.max(0, Math.floor(Number(attempts) || 0));
  if (n < FULL_HISTORY_RETRY_GAPS_SEC.length) return FULL_HISTORY_RETRY_GAPS_SEC[n];
  return FULL_HISTORY_RETRY_MAX_GAP_SEC;
}

export function shouldSyncHistoryMessage(historyMsg, {
  syncFullHistory = false,
  initialHistorySyncDone = false,
} = {}) {
  const syncType = Number(historyMsg?.syncType);
  // On-demand batches only arrive because the user asked (load older / media retry);
  // dropping them made those requests silently do nothing after the first sync.
  if (syncType === HISTORY_SYNC_TYPE_ON_DEMAND) return true;
  // First link or explicit FULL resync window.
  if (syncFullHistory || !initialHistorySyncDone) return true;
  // Steady companion (WA Web / Baileys default): take RECENT catch-up, skip FULL.
  return syncType !== HISTORY_SYNC_TYPE_FULL;
}

/**
 * Resolve socket history flags for one connection attempt.
 * Keeps FULL requireFullSync off steady reconnects (critical for RECENT delivery).
 */
export function resolveHistorySyncSocketFlags({
  initialHistorySyncDone = false,
  acceptHistoryOnce = false,
  forceFullHistoryOnce = false,
  waSyncFullHistory = true,
} = {}) {
  const isInitialSync = !initialHistorySyncDone;
  const isExplicitResync = Boolean(acceptHistoryOnce) || forceFullHistoryOnce === true;
  // FULL archive only for first link (when enabled) or user/recovery resync —
  // never because the env default stayed true across ordinary reconnects.
  const wantFullHistory = Boolean(
    isExplicitResync || (isInitialSync && waSyncFullHistory),
  );
  const acceptPhoneHistorySync = Boolean(isExplicitResync || isInitialSync);
  return {
    isInitialSync,
    isExplicitResync,
    wantFullHistory,
    acceptPhoneHistorySync,
    /** Passed through to shouldSyncHistoryMessage as initialHistorySyncDone. */
    policyInitialHistorySyncDone: Boolean(initialHistorySyncDone) && !isExplicitResync,
  };
}

/**
 * Retention filter for `messaging-history.set` rows. The phone's history dump is the
 * only bulk source of older messages, so `keepDays <= 0` (default) keeps every row;
 * a positive value sheds rows older than N days (load-shedding for huge accounts).
 * Rows carry a Unix-seconds `timestamp`.
 */
export function filterRowsByRetention(rows, {
  keepDays = 0,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const keep = Math.max(0, Math.floor(Number(keepDays) || 0));
  if (!keep) return { keep: list, skipped: 0 };
  const cutoffSec = nowSec - keep * 24 * 60 * 60;
  const kept = [];
  let skipped = 0;
  for (const row of list) {
    const ts = Number(row?.timestamp) || 0;
    if (ts >= cutoffSec) kept.push(row);
    else skipped += 1;
  }
  return { keep: kept, skipped };
}

/** Unix seconds from a raw Baileys message (`messageTimestamp` may be a number, string or Long). */
export function historyMessageTimestampSec(msg) {
  const raw = msg?.messageTimestamp;
  if (raw == null) return 0;
  const n = typeof raw === 'object' && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

/**
 * Newest first, so the first SQLite chunk of a large history event already holds the latest
 * message of every active chat. Stable for equal timestamps. Returns a new array.
 */
export function sortHistoryMessagesNewestFirst(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  return list
    .map((msg, i) => ({ msg, i, ts: historyMessageTimestampSec(msg) }))
    .sort((a, b) => (b.ts - a.ts) || (a.i - b.i))
    .map((e) => e.msg);
}

/** Messages in the local DB above which an unflagged, linked device counts as already synced. */
export const POPULATED_ARCHIVE_MIN_MESSAGES = 50;

/**
 * Self-heal a missing `initialHistorySyncDone` so restarts take RECENT instead of looping FULL.
 * Never on a fresh pairing (no creds yet) or while a first sync is still in flight — local
 * rows then come from imports or a half-finished dump, and healing would drop the archive.
 */
export function shouldHealPopulatedArchive({
  initialHistorySyncDone = false,
  initialHistorySyncInProgress = false,
  acceptHistoryOnce = false,
  forceFullHistoryOnce = false,
  hasSavedCreds = false,
  totalMessages = 0,
  minMessages = POPULATED_ARCHIVE_MIN_MESSAGES,
} = {}) {
  if (initialHistorySyncDone || initialHistorySyncInProgress) return false;
  if (acceptHistoryOnce || forceFullHistoryOnce) return false;
  if (!hasSavedCreds) return false;
  return (Number(totalMessages) || 0) >= minMessages;
}

/**
 * One phone-side history session is enough. Skip if we recently asked, or if
 * almost every chat already has a recent local message.
 */
export function shouldRequestRecentDaysCatchUp({
  staleChatCount = 0,
  lastSyncAtSec = 0,
  nowSec = Math.floor(Date.now() / 1000),
  cooldownSec = RECENT_DAYS_CATCHUP_COOLDOWN_SEC,
  minStaleChats = MIN_STALE_CHATS_FOR_CATCHUP,
} = {}) {
  if (staleChatCount < minStaleChats) return false;
  const last = Number(lastSyncAtSec) || 0;
  if (last > 0 && nowSec - last < cooldownSec) return false;
  return true;
}
