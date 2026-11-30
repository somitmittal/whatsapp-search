import { describe, expect, it } from '@jest/globals';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const {
  resolveAppBundlePath,
  resolveDownloadedZip,
  isMacAdHocSigned,
} = require('../electron/mac-adhoc-install.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('mac-adhoc-install helpers', () => {
  it('resolveAppBundlePath walks up to the .app bundle', () => {
    const exePath = '/Applications/Searchable.app/Contents/MacOS/Searchable';
    expect(resolveAppBundlePath(exePath)).toBe('/Applications/Searchable.app');
  });

  it('resolveAppBundlePath returns null when there is no .app', () => {
    expect(resolveAppBundlePath('/usr/local/bin/node')).toBeNull();
  });

  it('resolveDownloadedZip prefers helper.file then pending zip then update.zip', () => {
    const cacheDir = path.join(__dirname, 'fixtures-missing-updater-cache');
    expect(resolveDownloadedZip({ downloadedUpdateHelper: null }, [cacheDir])).toBeNull();

    const fakeFile = path.join(__dirname, 'mac-adhoc-install.test.js');
    expect(resolveDownloadedZip({
      downloadedUpdateHelper: { file: fakeFile },
    }, [])).toBe(fakeFile);
  });

  it('isMacAdHocSigned is false for missing paths', () => {
    expect(isMacAdHocSigned('/tmp/definitely-not-an-app.app')).toBe(false);
  });

  it('isMacAdHocSigned detects the installed Searchable.app when present', () => {
    if (process.platform !== 'darwin') return;
    const installed = '/Applications/Searchable.app';
    const fs = require('fs');
    if (!fs.existsSync(installed)) return;
    expect(isMacAdHocSigned(installed)).toBe(true);
  });
});
