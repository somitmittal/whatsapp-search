/**
 * Desktop update UI (Electron + electron-updater).
 * Manual flow: check → notify (banner + settings badge) → optional download → install.
 * Hidden in the browser.
 */

const DISMISSED_KEY = 'searchable.dismissedUpdateKey';

let lastCurrentVersion = '';
let lastState = { status: 'idle', currentVersion: '' };
let bannerInitiatedDownload = false;
let updaterEventUnsub = null;
let dismissedKeys = loadDismissedKeys();

function loadDismissedKeys() {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(DISMISSED_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function saveDismissedKeys() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissedKeys]));
    }
  } catch { /* ignore */ }
}

function isDesktop() {
  return typeof window !== 'undefined'
    && window.desktopApp?.isDesktop === true
    && typeof window.desktopApp?.checkForUpdates === 'function';
}

function setText(el, text) {
  if (el) el.textContent = text || '';
}

function parseVersionParts(version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '').split('-')[0];
  if (!cleaned) return [];
  return cleaned.split('.').map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
}

export function compareVersions(a, b) {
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

export function normalizeUpdaterPayload(payload = {}, fallbackCurrentVersion = '') {
  const currentVersion = payload.currentVersion || fallbackCurrentVersion || '';
  let status = payload.status || 'idle';
  // Never offer the same or older version as an "update".
  if (
    status === 'available'
    && payload.version
    && currentVersion
    && compareVersions(payload.version, currentVersion) <= 0
  ) {
    status = 'up-to-date';
    return { status, version: currentVersion, currentVersion };
  }
  return { ...payload, status, currentVersion };
}

export function updateDismissKey(state = {}) {
  const status = state.status || '';
  if (status !== 'available' && status !== 'downloaded') return '';
  const ver = String(state.version || '').trim().replace(/^v/i, '');
  return `${status}:${ver || 'latest'}`;
}

export function shouldShowUpdateBanner(state = {}, dismissed = new Set(), { showError = false } = {}) {
  const status = state.status || 'idle';
  if (status === 'downloading') return true;
  if (status === 'error') return Boolean(showError);
  if (status === 'available' || status === 'downloaded') {
    const key = updateDismissKey(state);
    return !dismissed || !dismissed.has(key);
  }
  return false;
}

export function hasUpdateBadge(state = {}) {
  return state.status === 'available' || state.status === 'downloaded';
}

export function formatVersionLabel(version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '');
  if (!cleaned) return '';
  return /^\d/.test(cleaned) ? `v${cleaned}` : cleaned;
}

export function formatUpdateBannerText(state = {}) {
  const ver = formatVersionLabel(state.version);
  switch (state.status) {
    case 'available':
      return `Update ${ver || ''} is available for Searchable.`.replace(/\s+/g, ' ').trim();
    case 'downloading':
      return state.percent != null
        ? `Downloading update${ver ? ` ${ver}` : ''}… ${Math.round(state.percent)}%`
        : `Downloading update${ver ? ` ${ver}` : ''}…`;
    case 'downloaded':
      return state.message
        || `Update ${ver || ''} is ready to install. Restart Searchable when you're ready.`.replace(/\s+/g, ' ').trim();
    case 'error':
      return state.message
        ? `Could not update: ${state.message}`
        : 'Could not update. Open Releases to download manually.';
    default:
      return '';
  }
}

function paintSettingsRoot(root, state) {
  if (!root) return;
  const statusEl = root.querySelector('[data-update-status]');
  const versionEl = root.querySelector('[data-update-version]');
  const checkBtn = root.querySelector('[data-update-check]');
  const downloadBtn = root.querySelector('[data-update-download]');
  const installBtn = root.querySelector('[data-update-install]');
  const status = state.status || 'idle';

  if (downloadBtn) {
    const showDownload = status === 'available';
    downloadBtn.hidden = !showDownload;
    downloadBtn.disabled = !showDownload;
  }
  if (installBtn) {
    const showInstall = status === 'downloaded';
    installBtn.hidden = !showInstall;
    installBtn.disabled = !showInstall;
  }
  if (checkBtn) {
    checkBtn.disabled = status === 'checking' || status === 'downloading';
  }

  const map = {
    idle: 'Check when you want — downloads and installs only when you choose.',
    checking: 'Checking GitHub Releases…',
    'up-to-date': `You're on the latest version${state.version ? ` (${state.version})` : ''}.`,
    available: `Update ${state.version || ''} is available. Download when you're ready.`,
    downloading: state.percent != null
      ? `Downloading update… ${Math.round(state.percent)}%`
      : 'Downloading update…',
    downloaded: state.message
      || `Update ${state.version || ''} downloaded. Restart to install when you're ready.`,
    error: state.message
      ? `Could not update: ${state.message}`
      : 'Could not check for updates. Use “Open releases” to download manually.',
    unavailable: 'In-app updates work in the installed desktop app (not in the browser).',
  };
  setText(statusEl, map[status] || map.idle);
  if (versionEl && state.currentVersion) {
    versionEl.textContent = `Installed: ${state.currentVersion}`;
  }
}

function paintBanner(state) {
  const banner = document.getElementById('gpt-update-banner');
  if (!banner) return;
  const textEl = document.getElementById('gpt-update-banner-text');
  const downloadBtn = document.getElementById('gpt-update-banner-download');
  const installBtn = document.getElementById('gpt-update-banner-install');
  const releasesBtn = document.getElementById('gpt-update-banner-releases');

  const visible = isDesktop() && shouldShowUpdateBanner(state, dismissedKeys, {
    showError: bannerInitiatedDownload,
  });
  banner.hidden = !visible;
  banner.classList.toggle('error', visible && state.status === 'error');
  if (!visible) return;

  setText(textEl, formatUpdateBannerText(state));
  if (downloadBtn) {
    const show = state.status === 'available';
    downloadBtn.hidden = !show;
    downloadBtn.disabled = !show;
  }
  if (installBtn) {
    const show = state.status === 'downloaded';
    installBtn.hidden = !show;
    installBtn.disabled = !show;
  }
  if (releasesBtn) {
    releasesBtn.hidden = state.status !== 'available' && state.status !== 'error';
  }
}

function paintSettingsBadge(state) {
  const btn = document.getElementById('gpt-settings-btn');
  if (!btn) return;
  const show = isDesktop() && hasUpdateBadge(state);
  btn.classList.toggle('has-update', show);
  if (show) {
    const label = state.status === 'downloaded'
      ? 'Settings (update ready to install)'
      : 'Settings (update available)';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  } else {
    btn.title = 'Settings';
    btn.setAttribute('aria-label', 'Settings');
  }
}

function applyState(payload = {}) {
  const state = normalizeUpdaterPayload(payload, lastCurrentVersion);
  if (state.currentVersion) lastCurrentVersion = state.currentVersion;
  if (state.status === 'downloaded' || state.status === 'up-to-date') {
    bannerInitiatedDownload = false;
  }
  lastState = state;
  document.querySelectorAll('[data-desktop-updates]').forEach((root) => paintSettingsRoot(root, state));
  paintBanner(state);
  paintSettingsBadge(state);
}

function openReleasesPage() {
  if (isDesktop() && typeof window.desktopApp.openReleases === 'function') {
    void window.desktopApp.openReleases();
  } else {
    window.open('https://github.com/somitmittal/whatsapp-search/releases/latest', '_blank', 'noopener');
  }
}

async function triggerDownload() {
  bannerInitiatedDownload = true;
  applyState({ status: 'downloading', version: lastState.version });
  try {
    const res = await window.desktopApp.downloadUpdate?.();
    if (!res?.ok) {
      applyState({ status: 'error', message: res?.error || 'Download failed' });
      return;
    }
    if (res.alreadyDownloaded) {
      applyState({ status: 'downloaded', version: res.updateInfo?.version || lastState.version });
    }
    // Progress / downloaded events refine status.
  } catch (err) {
    applyState({ status: 'error', message: err?.message || String(err) });
  }
}

async function triggerInstall() {
  try {
    const res = await window.desktopApp.installUpdate();
    if (res && res.ok === false) {
      bannerInitiatedDownload = true;
      applyState({ status: 'error', message: res.error || 'Install failed' });
    }
  } catch (err) {
    bannerInitiatedDownload = true;
    applyState({ status: 'error', message: err?.message || String(err) });
  }
}

function wireBanner() {
  const banner = document.getElementById('gpt-update-banner');
  if (!banner || banner.dataset.updateBannerWired === '1') return;
  banner.dataset.updateBannerWired = '1';

  document.getElementById('gpt-update-banner-download')?.addEventListener('click', () => {
    void triggerDownload();
  });
  document.getElementById('gpt-update-banner-install')?.addEventListener('click', () => {
    void triggerInstall();
  });
  document.getElementById('gpt-update-banner-releases')?.addEventListener('click', (e) => {
    e.preventDefault();
    openReleasesPage();
  });
  document.getElementById('gpt-update-banner-dismiss')?.addEventListener('click', () => {
    const key = updateDismissKey(lastState);
    if (key) {
      dismissedKeys.add(key);
      saveDismissedKeys();
    }
    bannerInitiatedDownload = false;
    banner.hidden = true;
  });
}

async function hydrateFromMain() {
  try {
    const v = await window.desktopApp.getVersion?.();
    if (v) {
      lastCurrentVersion = v;
      if (lastState.status === 'idle') {
        applyState({ status: 'idle', currentVersion: v });
      }
    }
  } catch { /* ignore */ }
  try {
    const state = await window.desktopApp.getUpdaterState?.();
    if (state && state.status && state.status !== 'idle' && lastState.status === 'idle') {
      applyState(state);
    }
  } catch { /* ignore */ }
}

function wireRoot(root) {
  if (!root || root.dataset.updateWired === '1') return;
  root.dataset.updateWired = '1';

  if (!isDesktop()) {
    root.hidden = false;
    paintSettingsRoot(root, { status: 'unavailable' });
    const checkBtn = root.querySelector('[data-update-check]');
    const downloadBtn = root.querySelector('[data-update-download]');
    const installBtn = root.querySelector('[data-update-install]');
    if (checkBtn) checkBtn.disabled = true;
    if (downloadBtn) downloadBtn.hidden = true;
    if (installBtn) installBtn.hidden = true;
    root.querySelector('[data-update-releases]')?.addEventListener('click', (e) => {
      e.preventDefault();
      openReleasesPage();
    });
    return;
  }

  root.hidden = false;
  paintSettingsRoot(root, lastState);

  root.querySelector('[data-update-check]')?.addEventListener('click', async () => {
    applyState({ status: 'checking' });
    try {
      const res = await window.desktopApp.checkForUpdates();
      if (!res?.ok) {
        applyState({ status: 'error', message: res?.error || 'Check failed' });
        return;
      }
      // Prefer already-downloaded state so Check doesn't flip back to "Download update".
      if (res.alreadyDownloaded) {
        applyState({
          status: 'downloaded',
          version: res.updateInfo?.version,
        });
      } else if (res.isUpdateAvailable && res.updateInfo?.version) {
        // Explicit manual check clears prior dismissal for this version so the user sees it again.
        const key = updateDismissKey({ status: 'available', version: res.updateInfo.version });
        if (key && dismissedKeys.has(key)) {
          dismissedKeys.delete(key);
          saveDismissedKeys();
        }
        // updateInfo is always set (latest release metadata); only isUpdateAvailable means newer than installed.
        applyState({ status: 'available', version: res.updateInfo.version });
      } else {
        applyState({
          status: 'up-to-date',
          version: lastCurrentVersion || res.updateInfo?.version || undefined,
        });
      }
    } catch (err) {
      applyState({ status: 'error', message: err?.message || String(err) });
    }
  });

  root.querySelector('[data-update-download]')?.addEventListener('click', () => {
    void triggerDownload();
  });

  root.querySelector('[data-update-install]')?.addEventListener('click', () => {
    void triggerInstall();
  });

  root.querySelector('[data-update-releases]')?.addEventListener('click', (e) => {
    e.preventDefault();
    openReleasesPage();
  });
}

export function initDesktopUpdates() {
  wireBanner();
  document.querySelectorAll('[data-desktop-updates]').forEach((root) => wireRoot(root));
  if (isDesktop() && !updaterEventUnsub) {
    updaterEventUnsub = window.desktopApp.onUpdaterEvent?.((payload) => applyState(payload)) || (() => {});
    void hydrateFromMain();
  }
}
