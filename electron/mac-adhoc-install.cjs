/**
 * Install a downloaded macOS zip update without Squirrel.Mac / ShipIt.
 *
 * Ad-hoc signed apps have designated requirement `cdhash H"…"`. ShipIt only
 * accepts an update that matches that exact hash, so every new version fails with:
 *   "code failed to satisfy specified code requirement(s)"
 *
 * This helper extracts the zip, replaces the running .app, re-ad-hoc-signs, and relaunches.
 */
const { spawn, spawnSync } = require('child_process');
const {
  existsSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  rmSync,
} = require('fs');
const os = require('os');
const path = require('path');

function isMacAdHocSigned(appBundlePath) {
  if (process.platform !== 'darwin' || !appBundlePath || !existsSync(appBundlePath)) {
    return false;
  }
  const result = spawnSync('codesign', ['-dv', '--verbose=4', appBundlePath], {
    encoding: 'utf8',
  });
  const text = `${result.stderr || ''}${result.stdout || ''}`;
  return /Signature=adhoc/i.test(text) || /\(adhoc\)/i.test(text);
}

function resolveAppBundlePath(execPath = process.execPath) {
  let cur = execPath;
  for (let i = 0; i < 8; i += 1) {
    if (cur.endsWith('.app')) return cur;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveDownloadedZip(autoUpdater, cacheDirCandidates = []) {
  const helper = autoUpdater?.downloadedUpdateHelper;
  const fromHelper = helper?.file || helper?.downloadedFileInfo?.file;
  if (fromHelper && existsSync(fromHelper)) return fromHelper;

  for (const dir of cacheDirCandidates) {
    if (!dir) continue;
    const pendingInfo = path.join(dir, 'pending', 'update-info.json');
    if (existsSync(pendingInfo)) {
      try {
        const info = JSON.parse(require('fs').readFileSync(pendingInfo, 'utf8'));
        if (info?.fileName) {
          const pendingZip = path.join(dir, 'pending', info.fileName);
          if (existsSync(pendingZip)) return pendingZip;
        }
      } catch { /* ignore */ }
    }
    const updateZip = path.join(dir, 'update.zip');
    if (existsSync(updateZip)) return updateZip;
  }
  return null;
}

/**
 * Quit the app and swap in the new .app from `zipPath`.
 * Returns immediately after spawning the installer script.
 */
function installAdHocMacUpdate({
  zipPath,
  appBundlePath,
  productAppName = 'Searchable.app',
  pid = process.pid,
}) {
  if (!zipPath || !existsSync(zipPath)) {
    throw new Error('Downloaded update zip not found.');
  }
  if (!appBundlePath || !existsSync(appBundlePath)) {
    throw new Error('Could not locate the installed Searchable.app bundle.');
  }

  const workDir = mkdtempSync(path.join(os.tmpdir(), 'searchable-update-'));
  const scriptPath = path.join(workDir, 'install.sh');
  const logPath = path.join(workDir, 'install.log');

  // bash: wait for this process to exit, then replace + relaunch.
  const script = `#!/bin/bash
set -euo pipefail
PID=${JSON.stringify(String(pid))}
ZIP=${JSON.stringify(zipPath)}
DEST=${JSON.stringify(appBundlePath)}
NAME=${JSON.stringify(productAppName)}
EXTRACT=${JSON.stringify(path.join(workDir, 'extract'))}
LOG=${JSON.stringify(logPath)}

exec >>"$LOG" 2>&1
echo "[searchable-update] waiting for pid $PID to exit"
for i in $(seq 1 120); do
  if ! kill -0 "$PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done
sleep 1

mkdir -p "$EXTRACT"
echo "[searchable-update] extracting $ZIP"
ditto -x -k "$ZIP" "$EXTRACT"

NEW_APP="$EXTRACT/$NAME"
if [[ ! -d "$NEW_APP" ]]; then
  NEW_APP=$(find "$EXTRACT" -maxdepth 3 -name "*.app" -type d | head -n 1 || true)
fi
if [[ -z "\${NEW_APP:-}" || ! -d "$NEW_APP" ]]; then
  echo "[searchable-update] no .app found in zip" >&2
  exit 1
fi

echo "[searchable-update] installing $NEW_APP -> $DEST"
rm -rf "$DEST"
ditto "$NEW_APP" "$DEST"
xattr -cr "$DEST" || true
codesign --force --deep --sign - "$DEST"
echo "[searchable-update] launching"
open "$DEST"
rm -rf "$EXTRACT"
echo "[searchable-update] done"
`;

  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);

  const child = spawn('/bin/bash', [scriptPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  return { workDir, scriptPath, logPath };
}

function cleanupWorkDir(workDir) {
  try {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

module.exports = {
  isMacAdHocSigned,
  resolveAppBundlePath,
  resolveDownloadedZip,
  installAdHocMacUpdate,
  cleanupWorkDir,
};
