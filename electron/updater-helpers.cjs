/**
 * Pure helpers for Electron desktop auto-updater state and notifications.
 * Kept free of Electron imports so unit tests can verify every edge case.
 */

function parseVersionParts(version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '').split('-')[0];
  if (!cleaned) return [];
  return cleaned.split('.').map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
}

function compareVersions(a, b) {
  const left = parseVersionParts(a);
  const right = parseVersionParts(b);
  if (!left.length && !right.length) return 0;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function isNewerUpdateVersion(candidateVersion, currentVersion) {
  if (!candidateVersion || !currentVersion) return false;
  return compareVersions(candidateVersion, currentVersion) > 0;
}

function normalizeUpdaterBroadcast(payload = {}, currentVersion = '') {
  const installed = currentVersion || payload.currentVersion || '';
  const status = payload.status || 'idle';
  if (
    status === 'available'
    && payload.version
    && installed
    && !isNewerUpdateVersion(payload.version, installed)
  ) {
    return {
      status: 'up-to-date',
      version: installed,
      currentVersion: installed,
    };
  }
  return { ...payload, currentVersion: installed };
}

function formatUpdateNotification(status, version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '');
  const ver = /^\d/.test(cleaned) ? `v${cleaned}` : (cleaned || 'a new version');
  if (status === 'downloaded') {
    return {
      title: 'Searchable update ready',
      body: `Update ${ver} has been downloaded. Open Searchable to restart and install.`,
    };
  }
  if (status === 'available') {
    return {
      title: 'Searchable update available',
      body: `Update ${ver} is available. Open Searchable to download it.`,
    };
  }
  return null;
}

function shouldSendUpdateNotification(status, version, notifiedKeys) {
  if (status !== 'available' && status !== 'downloaded') return false;
  if (!version) return false;
  const key = `${status}:${String(version).trim().replace(/^v/i, '')}`;
  if (notifiedKeys && typeof notifiedKeys.has === 'function' && notifiedKeys.has(key)) {
    return false;
  }
  return key;
}

module.exports = {
  parseVersionParts,
  compareVersions,
  isNewerUpdateVersion,
  normalizeUpdaterBroadcast,
  formatUpdateNotification,
  shouldSendUpdateNotification,
};
