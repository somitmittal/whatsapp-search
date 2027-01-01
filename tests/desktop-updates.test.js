import { describe, expect, it } from '@jest/globals';
import { createRequire } from 'module';
import {
  compareVersions,
  normalizeUpdaterPayload,
  updateDismissKey,
  shouldShowUpdateBanner,
  hasUpdateBadge,
  formatUpdateBannerText,
} from '../public/js/desktop-updates.js';

const require = createRequire(import.meta.url);
const {
  isNewerUpdateVersion,
  normalizeUpdaterBroadcast,
  formatUpdateNotification,
  shouldSendUpdateNotification,
} = require('../electron/updater-helpers.cjs');

describe('desktop updater helpers (main process)', () => {
  it('compares semver versions accurately including v prefix and multi-digit segments', () => {
    expect(isNewerUpdateVersion('1.2.4', '1.2.3')).toBe(true);
    expect(isNewerUpdateVersion('v1.10.0', '1.9.9')).toBe(true);
    expect(isNewerUpdateVersion('1.2.3', '1.2.3')).toBe(false);
    expect(isNewerUpdateVersion('1.2.2', '1.2.3')).toBe(false);
    expect(isNewerUpdateVersion('', '1.2.3')).toBe(false);
  });

  it('normalizes same-version and downgrade available broadcasts to up-to-date', () => {
    expect(normalizeUpdaterBroadcast({ status: 'available', version: '1.2.3' }, '1.2.3')).toEqual({
      status: 'up-to-date',
      version: '1.2.3',
      currentVersion: '1.2.3',
    });
    expect(normalizeUpdaterBroadcast({ status: 'available', version: '1.2.1' }, '1.2.3')).toEqual({
      status: 'up-to-date',
      version: '1.2.3',
      currentVersion: '1.2.3',
    });
    expect(normalizeUpdaterBroadcast({ status: 'available', version: '1.2.4' }, '1.2.3')).toEqual({
      status: 'available',
      version: '1.2.4',
      currentVersion: '1.2.3',
    });
  });

  it('formats OS notifications and handles missing version gracefully', () => {
    expect(formatUpdateNotification('available', '1.2.4')).toEqual({
      title: 'Searchable update available',
      body: 'Update v1.2.4 is available. Open Searchable to download it.',
    });
    expect(formatUpdateNotification('downloaded', 'v1.2.4')).toEqual({
      title: 'Searchable update ready',
      body: 'Update v1.2.4 has been downloaded. Open Searchable to restart and install.',
    });
    expect(formatUpdateNotification('downloaded', '')).toEqual({
      title: 'Searchable update ready',
      body: 'Update a new version has been downloaded. Open Searchable to restart and install.',
    });
    expect(formatUpdateNotification('checking', '1.2.4')).toBeNull();
  });

  it('deduplicates OS notifications per status and version', () => {
    const seen = new Set();
    const firstKey = shouldSendUpdateNotification('available', '1.2.4', seen);
    expect(firstKey).toBe('available:1.2.4');
    seen.add(firstKey);
    expect(shouldSendUpdateNotification('available', 'v1.2.4', seen)).toBe(false);
    // Downloaded is a distinct actionable state for the same version
    expect(shouldSendUpdateNotification('downloaded', '1.2.4', seen)).toBe('downloaded:1.2.4');
    // Newer version notifies again
    expect(shouldSendUpdateNotification('available', '1.2.5', seen)).toBe('available:1.2.5');
    // Non-actionable statuses never notify
    expect(shouldSendUpdateNotification('up-to-date', '1.2.4', seen)).toBe(false);
  });
});

describe('desktop updater UI helpers (renderer)', () => {
  it('compareVersions and normalizeUpdaterPayload block same-version and downgrade banners', () => {
    expect(compareVersions('1.2.4', '1.2.3')).toBe(1);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.0', '1.2.3')).toBe(-1);

    expect(normalizeUpdaterPayload({ status: 'available', version: '1.2.3' }, '1.2.3').status).toBe('up-to-date');
    expect(normalizeUpdaterPayload({ status: 'available', version: '1.0.0' }, '1.2.3').status).toBe('up-to-date');
    expect(normalizeUpdaterPayload({ status: 'available', version: '1.2.4' }, '1.2.3').status).toBe('available');
  });

  it('shows banner for available/downloaded updates and respects per-state dismissal', () => {
    const dismissed = new Set();
    const avail = { status: 'available', version: '1.2.4' };
    const downloaded = { status: 'downloaded', version: '1.2.4' };

    expect(shouldShowUpdateBanner(avail, dismissed)).toBe(true);
    dismissed.add(updateDismissKey(avail));
    expect(shouldShowUpdateBanner(avail, dismissed)).toBe(false);
    // Dismissing "available" must NOT suppress "downloaded" or newer versions
    expect(shouldShowUpdateBanner(downloaded, dismissed)).toBe(true);
    expect(shouldShowUpdateBanner({ status: 'available', version: '1.2.5' }, dismissed)).toBe(true);
    // Downloading always shows
    expect(shouldShowUpdateBanner({ status: 'downloading', version: '1.2.4', percent: 42 }, dismissed)).toBe(true);
    // Background errors stay quiet in banner; banner-initiated errors show
    expect(shouldShowUpdateBanner({ status: 'error', message: 'offline' }, dismissed, { showError: false })).toBe(false);
    expect(shouldShowUpdateBanner({ status: 'error', message: 'disk full' }, dismissed, { showError: true })).toBe(true);
    // Non-actionable states never show banner
    expect(shouldShowUpdateBanner({ status: 'idle' }, dismissed)).toBe(false);
    expect(shouldShowUpdateBanner({ status: 'checking' }, dismissed)).toBe(false);
    expect(shouldShowUpdateBanner({ status: 'up-to-date', version: '1.2.3' }, dismissed)).toBe(false);
  });

  it('shows settings gear badge only for available or downloaded updates', () => {
    expect(hasUpdateBadge({ status: 'available', version: '1.2.4' })).toBe(true);
    expect(hasUpdateBadge({ status: 'downloaded', version: '1.2.4' })).toBe(true);
    expect(hasUpdateBadge({ status: 'idle' })).toBe(false);
    expect(hasUpdateBadge({ status: 'checking' })).toBe(false);
    expect(hasUpdateBadge({ status: 'up-to-date' })).toBe(false);
    expect(hasUpdateBadge({ status: 'error' })).toBe(false);
  });

  it('formats clear banner copy for each state', () => {
    expect(formatUpdateBannerText({ status: 'available', version: '1.2.4' }))
      .toBe('Update v1.2.4 is available for Searchable.');
    expect(formatUpdateBannerText({ status: 'downloading', version: '1.2.4', percent: 63.6 }))
      .toBe('Downloading update v1.2.4… 64%');
    expect(formatUpdateBannerText({ status: 'downloaded', version: '1.2.4' }))
      .toBe("Update v1.2.4 is ready to install. Restart Searchable when you're ready.");
    expect(formatUpdateBannerText({ status: 'error', message: 'Network failed' }))
      .toBe('Could not update: Network failed');
  });
});
