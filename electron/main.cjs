/**
 * Electron main process — bundles WhatsApp Search as a native Mac app.
 * Spawns the Node server as a child using a real Node binary (system or bundled).
 */
const {
  app,
  BrowserWindow,
  shell,
  dialog,
  Notification,
  session,
  powerMonitor,
  powerSaveBlocker,
  ipcMain,
} = require('electron');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const { existsSync, readFileSync, writeFileSync, mkdirSync } = require('fs');
const path = require('path');
const http = require('http');
const {
  resolveAppRoot,
  resolveServerCwd,
  resolveServerEntry,
  assertServerLaunch,
} = require('./server-launch.cjs');
const {
  isMacAdHocSigned,
  resolveAppBundlePath,
  resolveDownloadedZip,
  installAdHocMacUpdate,
} = require('./mac-adhoc-install.cjs');
const {
  isNewerUpdateVersion,
  normalizeUpdaterBroadcast,
  formatUpdateNotification,
  shouldSendUpdateNotification,
} = require('./updater-helpers.cjs');

const APP_NAME = 'Searchable';
const APP_ROOT = resolveAppRoot(__dirname);
const APP_ICON = path.join(APP_ROOT, 'build', 'icon.png');
const DEFAULT_PORT = 3847;
const HEALTH_PATH = '/api/health';

let serverProcess = null;
let mainWindow = null;
let serverPort = DEFAULT_PORT;
/** Loopback hook auth token (mirrors the server's SESSION_SECRET). */
let serverSessionSecret = '';

function bundledNodeName() {
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

function resolveNodeExecutable() {
  if (process.env.WA_SEARCH_NODE) return process.env.WA_SEARCH_NODE;

  const nodeName = bundledNodeName();

  // Dev: prefer Node 22 (required for native better-sqlite3 ABI) or system Node.
  if (!app.isPackaged) {
    const knownNode22 = [
      process.env.NODE22_PATH,
      '/opt/homebrew/opt/node@22/bin/node',
      '/usr/local/opt/node@22/bin/node',
    ].filter(Boolean);
    for (const p of knownNode22) {
      if (existsSync(p)) return p;
    }
    try {
      if (process.platform === 'win32') {
        const nodePath = execFileSync('where', ['node'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
        if (nodePath) return nodePath;
      } else {
        const nodePath = execFileSync('which', ['node'], { encoding: 'utf8' }).trim();
        if (nodePath) return nodePath;
      }
    } catch { /* ignore */ }
  }

  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'node', 'bin', nodeName);
    if (existsSync(bundled)) return bundled;
  }

  const devBundled = path.join(APP_ROOT, 'build', 'node', 'bin', nodeName);
  if (existsSync(devBundled)) return devBundled;

  throw new Error(
    'Node.js not found. Install Node 20+ or run the prepare-node script for your platform.',
  );
}

function getOrCreateSessionSecret(userData) {
  const secretPath = path.join(userData, '.session_secret');
  try {
    if (existsSync(secretPath)) {
      return readFileSync(secretPath, 'utf8').trim();
    }
    const secret = crypto.randomBytes(32).toString('hex');
    writeFileSync(secretPath, secret, { mode: 0o600 });
    return secret;
  } catch (err) {
    console.error('[Desktop] session secret:', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

function loadControlPlaneDefaults() {
  const candidates = [
    path.join(APP_ROOT, 'electron', 'control-plane.defaults.json'),
    path.join(__dirname, 'control-plane.defaults.json'),
  ];
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const data = JSON.parse(readFileSync(p, 'utf8'));
      return {
        controlPlaneUrl: String(data.controlPlaneUrl || '').trim().replace(/\/$/, ''),
        licenseGate: String(data.licenseGate ?? '0'),
      };
    } catch (err) {
      console.warn('[Desktop] control-plane defaults:', err.message);
    }
  }
  return { controlPlaneUrl: '', licenseGate: '0' };
}

function buildServerEnv() {
  const userData = app.getPath('userData');
  const dataDir = path.join(userData, 'data');
  mkdirSync(dataDir, { recursive: true });
  const cpDefaults = loadControlPlaneDefaults();
  // Control-plane accounts/billing paused for desktop for now. Re-enable with
  // DESKTOP_ENABLE_CONTROL_PLANE=1 (then CONTROL_PLANE_URL / LICENSE_GATE apply again).
  const controlPlaneEnabled = ['1', 'true', 'yes'].includes(
    String(process.env.DESKTOP_ENABLE_CONTROL_PLANE || '').trim().toLowerCase(),
  );
  const controlPlaneUrl = controlPlaneEnabled
    ? (
      process.env.CONTROL_PLANE_URL
      || cpDefaults.controlPlaneUrl
      || ''
    ).trim().replace(/\/$/, '')
    : '';
  // Session secret also authorizes the loopback sync-quota hook (see setPhoneSyncPaused).
  const sessionSecret = process.env.SESSION_SECRET || getOrCreateSessionSecret(userData);
  serverSessionSecret = sessionSecret;

  return {
    ...process.env,
    DESKTOP_APP: '1',
    DATA_DIR: dataDir,
    WEB_HOST: '127.0.0.1',
    WEB_PORT: String(serverPort),
    HOST: '127.0.0.1',
    PORT: String(serverPort),
    SESSION_SECRET: sessionSecret,
    DEFAULT_TENANT_ID: 'legacy-default',
    // Desktop: local Ollama by default, import-first flow
    LLM_PROVIDER: process.env.LLM_PROVIDER || 'ollama',
    LLM_MODEL: process.env.LLM_MODEL || 'llama3.2:3b',
    SUMMARY_PROVIDER: process.env.SUMMARY_PROVIDER || 'ollama',
    SUMMARY_MODEL: process.env.SUMMARY_MODEL || 'llama3.2:3b',
    MEDIA_INDEX_PROVIDER: process.env.MEDIA_INDEX_PROVIDER || 'ollama',
    MEDIA_INDEX_MODEL: process.env.MEDIA_INDEX_MODEL || 'llama3.2:3b',
    // Unload idle model quickly — avoids RAM spikes when app is in background
    OLLAMA_KEEP_ALIVE: process.env.OLLAMA_KEEP_ALIVE || '60',
    OLLAMA_NUM_PARALLEL: process.env.OLLAMA_NUM_PARALLEL || '2',
    CONTROL_PLANE_URL: controlPlaneUrl,
    CONTROL_PLANE_PUBLIC_URL: controlPlaneEnabled
      ? (
        process.env.CONTROL_PLANE_PUBLIC_URL || controlPlaneUrl || ''
      ).trim().replace(/\/$/, '')
      : '',
    LICENSE_GATE: controlPlaneEnabled
      ? (() => {
        if (process.env.LICENSE_GATE != null && String(process.env.LICENSE_GATE).trim() !== '') {
          return String(process.env.LICENSE_GATE).trim();
        }
        if (controlPlaneUrl) return String(cpDefaults.licenseGate || '1');
        return '0';
      })()
      : '0',
  };
}

function startServer() {
  return new Promise((resolve, reject) => {
    const nodeBin = resolveNodeExecutable();
    const resourcesPath = app.isPackaged ? process.resourcesPath : APP_ROOT;
    const cwd = resolveServerCwd(APP_ROOT, resourcesPath);
    const serverEntry = resolveServerEntry(APP_ROOT, resourcesPath);
    assertServerLaunch({ entry: serverEntry, cwd, nodeBin });

    const env = buildServerEnv();
    delete env.ELECTRON_RUN_AS_NODE;

    serverProcess = spawn(nodeBin, [serverEntry], {
      cwd,
      env,
      stdio: 'pipe',
    });

    let settled = false;
    const stderrChunks = [];
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    serverProcess.stdout?.on('data', (chunk) => {
      process.stdout.write(`[server] ${chunk}`);
    });
    serverProcess.stderr?.on('data', (chunk) => {
      stderrChunks.push(chunk);
      process.stderr.write(`[server] ${chunk}`);
    });

    serverProcess.on('error', (err) => finish(err));
    serverProcess.on('exit', (code, signal) => {
      if (code !== null && code !== 0 && !app.isQuitting) {
        console.error(`[Desktop] Server exited: code=${code} signal=${signal}`);
      }
      if (!settled && !app.isQuitting) {
        const tail = Buffer.concat(stderrChunks).toString('utf8').trim().slice(-2000);
        finish(new Error(
          `Server exited before ready (code=${code} signal=${signal})${tail ? `\n${tail}` : ''}`,
        ));
      }
      serverProcess = null;
    });

    waitForHealth()
      .then(() => finish())
      .catch((err) => finish(err));
  });
}

function waitForHealth(maxMs = 90_000) {
  const url = `http://127.0.0.1:${serverPort}${HEALTH_PATH}`;
  const start = Date.now();

  return new Promise((resolve, reject) => {
    const tick = () => {
      if (Date.now() - start > maxMs) {
        reject(new Error('Server did not become ready in time'));
        return;
      }
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else setTimeout(tick, 400);
      });
      req.on('error', () => setTimeout(tick, 400));
      req.setTimeout(3000, () => {
        req.destroy();
        setTimeout(tick, 400);
      });
    };
    tick();
  });
}

function stopServer() {
  if (!serverProcess) return;
  try {
    serverProcess.kill('SIGTERM');
  } catch (_) { /* ignore */ }
  serverProcess = null;
}

function isSafeExternalUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') {
      const host = u.hostname.toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost') return false;
      const port = Number(u.port || 80);
      return port === Number(serverPort);
    }
    return false;
  } catch {
    return false;
  }
}

function createWindow() {
  const iconPath = existsSync(APP_ICON) ? APP_ICON : undefined;
  const origin = `http://127.0.0.1:${serverPort}`;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    icon: iconPath,
    backgroundColor: '#f0f2f5',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  mainWindow.loadURL(`${origin}/?desktop=1`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!isSafeExternalUrl(url)) return { action: 'deny' };
    if (url.startsWith(origin)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (url.startsWith(origin)) return;
      event.preventDefault();
      if (isSafeExternalUrl(url)) shell.openExternal(url);
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.isQuitting = false;
app.setName(APP_NAME);
app.enableSandbox();

app.whenReady().then(async () => {
  try {
    // Microphone (voice notes) + HTML5 video fullscreen for our loopback UI only.
    const { shouldAllowPermission } = require('./media-permissions.cjs');
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const url = details?.requestingUrl || details?.requestingOrigin || '';
      callback(shouldAllowPermission(permission, url, serverPort));
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      return shouldAllowPermission(permission, requestingOrigin, serverPort);
    });
    if (process.platform === 'darwin' && existsSync(APP_ICON)) {
      app.dock.setIcon(APP_ICON);
    }
    await startServer();
    createWindow();
    hookSystemSleepPause();
    setupAutoUpdater();
  } catch (err) {
    console.error('[Desktop] Failed to start:', err.message);
    try {
      dialog.showErrorBox('Searchable failed to start', String(err.message || err));
    } catch (_) { /* ignore */ }
    app.quit();
  }
});

/** @type {import('electron-updater').AppUpdater | null} */
let autoUpdaterRef = null;
/** Set when require('electron-updater') fails in a packaged build. */
let autoUpdaterLoadError = null;
/** @type {object | null} */
let updateDownloadedInfo = null;
/** Last updater state broadcast so reloaded renderers can hydrate immediately. */
let lastUpdaterState = null;
/** Deduplicate OS notifications per status+version across periodic re-checks. */
const notifiedUpdateKeys = new Set();

function broadcastUpdater(payload) {
  const body = normalizeUpdaterBroadcast(payload, app.getVersion());
  lastUpdaterState = body;
  for (const win of BrowserWindow.getAllWindows()) {
    try { win.webContents.send('desktop:updater', body); } catch { /* ignore */ }
  }
}

function notifyUpdateOS(status, version) {
  const key = shouldSendUpdateNotification(status, version, notifiedUpdateKeys);
  if (!key) return false;
  const content = formatUpdateNotification(status, version);
  if (!content) return false;
  try {
    if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) {
      return false;
    }
    notifiedUpdateKeys.add(key);
    const notification = new Notification({
      title: content.title,
      body: content.body,
      silent: false,
    });
    notification.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    notification.show();
    return true;
  } catch (err) {
    console.warn('[Desktop] update notification failed:', err?.message || err);
    return false;
  }
}

function updaterCacheDirs() {
  const dirs = [];
  try {
    dirs.push(path.join(app.getPath('cache'), `${app.getName()}-updater`));
  } catch { /* ignore */ }
  try {
    dirs.push(path.join(app.getPath('cache'), 'whatsapp-gpt-updater'));
  } catch { /* ignore */ }
  return dirs;
}

function sameUpdateVersion(a, b) {
  if (a == null || b == null) return false;
  return String(a) === String(b);
}

/**
 * In-app updates from GitHub Releases (same repo as desktop artifacts).
 * Requires zip (mac) / nsis (win) / AppImage (linux) + latest*.yml on the release.
 */
function setupAutoUpdater() {
  ipcMain.handle('desktop:get-version', () => app.getVersion());
  ipcMain.handle('desktop:get-updater-state', () => {
    return lastUpdaterState || { status: 'idle', currentVersion: app.getVersion() };
  });
  ipcMain.handle('desktop:open-releases', async () => {
    await shell.openExternal('https://github.com/somitmittal/whatsapp-search/releases/latest');
    return { ok: true };
  });
  ipcMain.handle('desktop:check-for-updates', async () => {
    if (!app.isPackaged) {
      return { ok: false, error: 'Updates only run in the installed desktop app (not npm start / browser).' };
    }
    if (!autoUpdaterRef) {
      const detail = autoUpdaterLoadError ? ` (${autoUpdaterLoadError})` : '';
      return { ok: false, error: `Updater is not available in this build.${detail}` };
    }
    try {
      broadcastUpdater({ status: 'checking' });
      const result = await autoUpdaterRef.checkForUpdates();
      const updateInfo = result?.updateInfo || null;
      const isUpdateAvailable = result?.isUpdateAvailable === true
        && (!updateInfo?.version || isNewerUpdateVersion(updateInfo.version, app.getVersion()));
      const downloadedVersion = updateDownloadedInfo?.version;
      // Already downloaded this (or any) update — keep "restart to install", don't re-offer Download.
      if (
        updateDownloadedInfo
        && isUpdateAvailable
        && (!updateInfo?.version || sameUpdateVersion(updateInfo.version, downloadedVersion))
      ) {
        broadcastUpdater({ status: 'downloaded', version: downloadedVersion || updateInfo?.version });
        return {
          ok: true,
          isUpdateAvailable: true,
          alreadyDownloaded: true,
          updateInfo: updateInfo || updateDownloadedInfo,
        };
      }
      if (!isUpdateAvailable) {
        updateDownloadedInfo = null;
        broadcastUpdater({ status: 'up-to-date', version: app.getVersion() });
      }
      return { ok: true, isUpdateAvailable, alreadyDownloaded: false, updateInfo };
    } catch (err) {
      const message = err?.message || String(err);
      broadcastUpdater({ status: 'error', message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle('desktop:download-update', async () => {
    if (!app.isPackaged || !autoUpdaterRef) {
      return { ok: false, error: 'Updater is not available in this build.' };
    }
    try {
      if (updateDownloadedInfo) {
        broadcastUpdater({ status: 'downloaded', version: updateDownloadedInfo.version });
        return { ok: true, alreadyDownloaded: true };
      }
      // electron-updater requires a prior check that set updateInfoAndProvider.
      if (!autoUpdaterRef.updateInfoAndProvider) {
        const result = await autoUpdaterRef.checkForUpdates();
        if (!result?.isUpdateAvailable) {
          broadcastUpdater({ status: 'up-to-date', version: app.getVersion() });
          return { ok: false, error: 'No update available to download.' };
        }
      }
      broadcastUpdater({ status: 'downloading' });
      await autoUpdaterRef.downloadUpdate();
      return { ok: true };
    } catch (err) {
      const message = err?.message || String(err);
      broadcastUpdater({ status: 'error', message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle('desktop:install-update', async () => {
    if (!autoUpdaterRef || !updateDownloadedInfo) {
      return { ok: false, error: 'No update downloaded yet. Download it first from Settings → Updates.' };
    }

    // Ad-hoc mac builds cannot use ShipIt (cdhash designated requirement). Swap the .app ourselves.
    if (process.platform === 'darwin') {
      const appBundlePath = resolveAppBundlePath(process.execPath);
      if (isMacAdHocSigned(appBundlePath)) {
        try {
          const zipPath = resolveDownloadedZip(autoUpdaterRef, updaterCacheDirs());
          if (!zipPath) {
            return {
              ok: false,
              error: 'Downloaded update zip not found. Download the update again, or install the latest DMG from Releases.',
            };
          }
          installAdHocMacUpdate({
            zipPath,
            appBundlePath,
            productAppName: `${APP_NAME}.app`,
            pid: process.pid,
          });
          setImmediate(() => {
            try { app.quit(); } catch (err) {
              console.warn('[Desktop] quit after ad-hoc install:', err?.message || err);
            }
          });
          return { ok: true, method: 'adhoc-replace' };
        } catch (err) {
          const message = err?.message || String(err);
          broadcastUpdater({ status: 'error', message });
          return { ok: false, error: message };
        }
      }
    }

    setImmediate(() => {
      try { autoUpdaterRef.quitAndInstall(false, true); } catch (err) {
        console.warn('[Desktop] quitAndInstall:', err?.message || err);
      }
    });
    return { ok: true, method: 'squirrel' };
  });

  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    autoUpdaterLoadError = err?.message || String(err);
    console.warn('[Desktop] electron-updater missing:', autoUpdaterLoadError);
    return;
  }
  autoUpdaterRef = autoUpdater;
  autoUpdaterLoadError = null;
  // Manual: check → notify → user downloads → user installs.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on('error', (err) => {
    const message = err?.message || String(err);
    // ShipIt signature failures are expected on ad-hoc builds if something still hits native updater.
    console.warn('[Desktop] updater:', message);
    if (updateDownloadedInfo && /code failed to satisfy specified code requirement/i.test(message)) {
      broadcastUpdater({
        status: 'downloaded',
        version: updateDownloadedInfo.version,
        message:
          'Automatic install hit a macOS signature check (ad-hoc builds). Click Restart & install — Searchable will replace the app without ShipIt.',
      });
      return;
    }
    broadcastUpdater({ status: 'error', message });
  });
  autoUpdater.on('checking-for-update', () => {
    broadcastUpdater({ status: 'checking' });
  });
  autoUpdater.on('update-available', (info) => {
    console.log('[Desktop] update available:', info?.version);
    if (info?.version && !isNewerUpdateVersion(info.version, app.getVersion())) {
      broadcastUpdater({ status: 'up-to-date', version: app.getVersion() });
      return;
    }
    if (updateDownloadedInfo && sameUpdateVersion(updateDownloadedInfo.version, info?.version)) {
      broadcastUpdater({ status: 'downloaded', version: info?.version });
      return;
    }
    broadcastUpdater({ status: 'available', version: info?.version });
    notifyUpdateOS('available', info?.version);
  });
  autoUpdater.on('update-not-available', () => {
    updateDownloadedInfo = null;
    broadcastUpdater({ status: 'up-to-date', version: app.getVersion() });
  });
  autoUpdater.on('download-progress', (p) => {
    broadcastUpdater({ status: 'downloading', percent: p?.percent, version: p?.version });
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateDownloadedInfo = info || {};
    const version = info?.version || 'a new version';
    broadcastUpdater({ status: 'downloaded', version });
    notifyUpdateOS('downloaded', info?.version || '');
  });

  const runCheck = () => {
    // Don't clobber "downloaded / restart to install" with a background re-check.
    if (updateDownloadedInfo) return;
    autoUpdater.checkForUpdates().catch((err) => {
      console.warn('[Desktop] checkForUpdates:', err?.message || err);
      // Keep an existing "available" notice visible if a later background check fails offline.
      if (lastUpdaterState?.status === 'available') return;
      broadcastUpdater({ status: 'error', message: err?.message || err });
    });
  };
  setTimeout(runCheck, 12_000);
  // Recheck a few times a day while the app stays open (notify only; no auto-download).
  setInterval(runCheck, 4 * 60 * 60 * 1000);
}

app.on('before-quit', () => {
  app.isQuitting = true;
  try {
    if (_waBusyPollTimer) clearInterval(_waBusyPollTimer);
    if (_sleepBlockerId !== null && powerSaveBlocker.isStarted(_sleepBlockerId)) {
      powerSaveBlocker.stop(_sleepBlockerId);
    }
  } catch { /* ignore */ }
  stopServer();
});

/**
 * Pausing phone-side history syncs around sleep/lock fixes repeated phone
 * notifications ("syncing with WhatsApp Search" / "syncing stopped") on every
 * platform the app ships to: an aborted linked-device sync makes WhatsApp
 * retry and re-alert. Works via Electron powerMonitor (mac/win/linux).
 */
let _lastSyncPauseState = null;
function setPhoneSyncPaused(paused, reason) {
  if (!serverProcess || !Number.isInteger(serverPort)) return;
  if (_lastSyncPauseState === paused) return;
  _lastSyncPauseState = paused;
  try {
    const req = require('http').request({
      host: '127.0.0.1',
      port: serverPort,
      path: '/api/wa/sync-quota',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-local-sync-token': serverSessionSecret || '',
      },
      timeout: 4000,
    });
    req.on('error', () => {/* server may be restarting; nothing to do */});
    req.end(JSON.stringify({ paused: Boolean(paused), reason: reason || '' }), 'utf8');
  } catch { /* never crash the desktop shell for a sync hint */ }
}

function hookSystemSleepPause() {
  try {
    powerMonitor.on('suspend', () => setPhoneSyncPaused(true, 'suspend'));
    powerMonitor.on('resume', () => setPhoneSyncPaused(false, 'resume'));
    powerMonitor.on('lock-screen', () => setPhoneSyncPaused(true, 'lock-screen'));
    powerMonitor.on('unlock-screen', () => setPhoneSyncPaused(false, 'unlock-screen'));
  } catch (err) {
    console.warn('[Desktop] powerMonitor unavailable:', err.message);
  }
  // The permanent fix (zero impact on history pull): while the initial history sync
  // is actively downloading, hold the machine awake so the pull cannot be aborted
  // by auto-sleep. An aborted sync makes the phone retry — each retry re-alerts,
  // which is the "sync stopped" notification storm. Released as soon as sync ends.
  _ensureSyncAwakePolling();
}

/** ── Sync-awake guard ────────────────────────────────────────────── */
let _sleepBlockerId = null;
let _waBusyPollTimer = null;

function _ensureSleepBlocked(active) {
  try {
    if (active && _sleepBlockerId === null) {
      _sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log('[Desktop] system auto-sleep blocked while WhatsApp history sync is running');
    } else if (!active && _sleepBlockerId !== null) {
      if (powerSaveBlocker.isStarted(_sleepBlockerId)) powerSaveBlocker.stop(_sleepBlockerId);
      _sleepBlockerId = null;
      console.log('[Desktop] system auto-sleep allowed again (sync idle)');
    }
  } catch (err) {
    console.warn('[Desktop] powerSaveBlocker unavailable:', err.message);
  }
}

function _pollWaBusyOnce() {
  if (!serverProcess || !Number.isInteger(serverPort)) return;
  const req = http.request({
    host: '127.0.0.1',
    port: serverPort,
    path: '/api/wa/local-status',
    method: 'GET',
    headers: { 'x-local-sync-token': serverSessionSecret || '' },
    timeout: 4000,
  }, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        const d = JSON.parse(body || '{}');
        _ensureSleepBlocked(Boolean(d.syncing));
      } catch { /* ignore malformed */ }
    });
  });
  req.on('error', () => { /* server restarting; next tick retries */ });
  req.end();
}

function _ensureSyncAwakePolling() {
  _pollWaBusyOnce();
  if (_waBusyPollTimer) return;
  _waBusyPollTimer = setInterval(_pollWaBusyOnce, 30 * 1000);
}

app.on('window-all-closed', () => {
  stopServer();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && serverProcess) {
    createWindow();
  }
});
