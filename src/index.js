import './node-version-check.js';
import { mkdirSync } from 'fs';
import config from './config.js';
import { runWithTenant, getCurrentTenantId } from './storage/tenant-context.js';
import { LEGACY_TENANT_ID } from './storage/tenant-constants.js';
import Database from './storage/database.js';
import SmartSearch from './search/smart-search.js';
import MediaIndexService, { isUnsupportedProviderOutput } from './search/media-index-service.js';
import EmbeddingIndexService from './search/embedding-index-service.js';
import { terminateMiniLmEncoder } from './search/minilm-encoder.js';
import DailySummaryService from './search/daily-summary-service.js';
import WebServer from './web/server.js';
import { ensureControlPlaneStore } from './control-plane/store.js';
import ActionItemService from './search/action-item-service.js';
import ExpenseReconciliationService from './expenses/expense-reconciliation-service.js';
import { createProvider } from './llm/provider.js';
import {
  applyLlmDefaultsIfUnset,
  effectiveSearchApiKey,
  effectiveSummaryApiKey,
  effectiveMediaIndexApiKey,
} from './llm/defaults.js';
import { createIndexingSummaryProvider, resolveOllamaIndexingModel } from './search/indexing-profile.js';

import { isPublicInternetDeploy } from './deploy-env.js';

function assertJwtOnPublicHost() {
  const onPublic = isPublicInternetDeploy();
  const tok = (config.serverSecret || '').trim();
  if (!onPublic || tok) return;
  console.error(
    '[FATAL] This instance is exposed on the public internet (Render/Vercel) but no server secret is set.\n' +
      'Add SESSION_SECRET (or JWT_SECRET) as a long random string in the host → Environment, then redeploy.\n' +
      'This is a server key only (not a token for users) — it enables per-browser sessions and data isolation.',
  );
  process.exit(1);
}

function isTransientNetworkError(err) {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_ABORTED' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  ) {
    return true;
  }
  if (
    msg.includes('terminated') ||
    msg.includes('other side closed') ||
    msg.includes('socket error') ||
    msg.includes('fetch failed')
  ) {
    return true;
  }
  return false;
}

process.on('uncaughtException', (err) => {
  if (isTransientNetworkError(err)) {
    console.warn('[Process] Caught transient network/stream error (prevented crash):', err?.message || err);
    return;
  }
  console.error('[Process] Fatal uncaughtException:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  if (isTransientNetworkError(reason)) {
    console.warn('[Process] Caught transient network/stream rejection (prevented crash):', reason?.message || reason);
    return;
  }
  console.error('[Process] Unhandled promise rejection:', reason);
});

async function main() {
  assertJwtOnPublicHost();

  const { isControlPlaneOnlyEnv, startControlPlaneOnlyServer } = await import('./control-plane/standalone-server.js');
  if (isControlPlaneOnlyEnv()) {
    console.log('=================================');
    console.log('  Searchable control plane');
    console.log('  Accounts / licenses / downloads');
    console.log('  (no GPT / WhatsApp UI on this host)');
    console.log('=================================\n');
    mkdirSync(config.dataDir, { recursive: true });
    await startControlPlaneOnlyServer();
    return;
  }

  console.log('=================================');
  console.log('  WhatsApp Mirror');
  console.log('  Local AI Search + Chrome Extension');
  console.log('  100% Local Data | Your Choice of AI');
  console.log('=================================\n');

  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.mediaDir, { recursive: true });
  if (config.dataDirFellBack) {
    console.warn(`[startup] Using dataDir=${config.dataDir} (requested ${config.requestedDataDir} was not writable)`);
  } else {
    console.log(`[startup] dataDir=${config.dataDir}`);
  }

  console.log('Initializing database...');
  const db = new Database();
  const defaultTenantId = config.defaultTenantId || LEGACY_TENANT_ID;
  runWithTenant(defaultTenantId, () => applyLlmDefaultsIfUnset(db));

  const { savedProvider, savedKey } = runWithTenant(defaultTenantId, () => ({
    savedProvider: (db.getSetting('llm_provider') || config.defaultSearchProvider || '').trim(),
    savedKey: effectiveSearchApiKey(db),
  }));
  let savedModel = runWithTenant(defaultTenantId, () => (db.getSetting('llm_model') || config.defaultSearchModel || '').trim());

  if (savedProvider === 'ollama') {
    const { canSpawnLocalOllama } = await import('./llm/deployment-env.js');
    if (canSpawnLocalOllama()) {
      const { resolveSafeOllamaModel, applyOllamaMemorySettings, resolveStartupOllamaModel, listLocalOllamaModels } = await import('./llm/ollama-recommend.js');
      const safe = resolveSafeOllamaModel(savedModel || 'llama3.2:3b');
      const localModels = await listLocalOllamaModels();
      const startup = resolveStartupOllamaModel({
        requestedModel: savedModel || 'llama3.2:3b',
        localModels,
        budgetGb: safe.budgetGb,
      });
      if (startup.reason === 'await-confirm') {
        console.warn(`[Ollama] ${savedModel} is not installed — waiting for you to confirm the download`);
      } else if (startup.model !== savedModel) {
        console.warn(`[Ollama] Using ${startup.model} instead of ${savedModel} (${startup.reason})`);
        savedModel = startup.model;
        runWithTenant(defaultTenantId, () => db.setSetting('llm_model', savedModel));
      }
      runWithTenant(defaultTenantId, () => applyOllamaMemorySettings(db, safe));
      if (safe.warning) {
        console.warn(`[Ollama] Startup: ${safe.warning}`);
      }
    } else {
      console.warn('[Ollama] Local Ollama skipped on this host — configure Groq or Ollama Cloud in Settings / env.');
    }
  }

  let provider = null;
  if (savedProvider) {
    try {
      provider = await createProvider(savedProvider, savedKey, savedModel || undefined);
    } catch (err) {
      console.log(`LLM provider "${savedProvider}" failed to init: ${err.message}. Configure one in Settings at http://localhost:3000`);
    }
  } else {
    console.log('No LLM configured yet. Configure one in Settings at http://localhost:3000');
  }

  /** Searchable descriptions for images / video / audio (FTS) — default Gemini 2.5 Flash when key present. */
  let mediaIndexProvider = provider;

  let summaryProvider = provider;
  const sumProvSetting = runWithTenant(defaultTenantId, () => db.getSetting('summary_provider'));
  if (sumProvSetting && sumProvSetting !== 'same') {
    try {
      const sumKey = runWithTenant(defaultTenantId, () => effectiveSummaryApiKey(db));
      const sumModel = runWithTenant(defaultTenantId, () => db.getSetting('summary_model')) || config.defaultSummaryModel;
      summaryProvider = await createIndexingSummaryProvider(createProvider, sumProvSetting, sumKey, sumModel);
      console.log(`Summary provider: ${sumProvSetting} (${summaryProvider.model})`);
    } catch (err) {
      console.log(`Summary provider "${sumProvSetting}" failed to init, falling back to search provider: ${err.message}`);
      summaryProvider = provider;
    }
  } else if (savedProvider === 'ollama' && savedModel) {
    const indexModel = resolveOllamaIndexingModel(savedModel);
    if (indexModel !== savedModel) {
      try {
        summaryProvider = await createProvider('ollama', '', indexModel);
        console.log(`Summary provider: ollama (${summaryProvider.model}) — search stays on ${savedModel}`);
      } catch (err) {
        console.log(`Indexing model ${indexModel} failed to init: ${err.message}`);
      }
    }
  }

  const isWaLive = () => webServer?.isTenantWaLive?.(getCurrentTenantId()) ?? false;
  const isWaHistoryBusy = () => webServer?.isTenantWaHistoryBusy?.(getCurrentTenantId()) ?? false;

  const summaryService = new DailySummaryService({
    db,
    provider: summaryProvider,
    fallbackProvider: summaryProvider !== provider ? provider : null,
    onProgress: (data) => {
      if (webServer) webServer.onSummaryProgress(data);
    },
    isWaLive,
    shouldDefer: isWaHistoryBusy,
    onIdle: () => mediaIndexService.scheduleProcess(),
  });
  const embeddingIndexService = new EmbeddingIndexService({
    db,
    getPriorityChatJid: () => summaryService.getPriorityChatForTenant(getCurrentTenantId()),
    isWaLive,
    shouldDefer: isWaHistoryBusy,
  });
  const searchEngine = new SmartSearch(db, provider, { embeddingIndex: embeddingIndexService });
  const mediaIndexService = new MediaIndexService({
    db,
    getProvider: () => mediaIndexProvider,
    getPriorityChatJid: () => summaryService.getPriorityChatForTenant(getCurrentTenantId()),
    isWaLive,
    shouldDefer: isWaHistoryBusy,
  });
  try {
    const requeued = db.resetJunkMediaCaptions(isUnsupportedProviderOutput);
    if (requeued) console.log(`[MediaIndex] Re-queued ${requeued} media item(s) that stored a model "no image" reply`);
  } catch (err) {
    console.warn('[MediaIndex] junk caption cleanup:', err.message);
  }

  async function reloadMediaIndexProvider() {
    const storedMip = runWithTenant(defaultTenantId, () => (db.getSetting('media_index_provider') || '').trim());
    const mip = storedMip === '' ? config.defaultMediaIndexProvider : storedMip;
    const storedMim = runWithTenant(defaultTenantId, () => (db.getSetting('media_index_model') || '').trim());
    const mim = storedMim === '' ? config.defaultMediaIndexModel : storedMim;
    const mik = runWithTenant(defaultTenantId, () => effectiveMediaIndexApiKey(db));
    const searchP = provider;

    if (!searchP) {
      mediaIndexProvider = null;
      mediaIndexService.setProvider(null);
      return { healthy: false, provider: mip, model: '' };
    }

    if (!mik || mip === 'same') {
      mediaIndexProvider = searchP;
      mediaIndexService.setProvider(mediaIndexProvider);
      let healthy = false;
      try {
        healthy = await mediaIndexProvider.checkHealth();
      } catch {}
      console.log(`Media index LLM: same as search (${mediaIndexProvider.model})`);
      return { healthy, provider: 'same', model: mediaIndexProvider.model || '' };
    }

    try {
      mediaIndexProvider = await createProvider(mip, mik, mim || undefined);
      mediaIndexService.setProvider(mediaIndexProvider);
      let healthy = false;
      try {
        healthy = await mediaIndexProvider.checkHealth();
      } catch {}
      console.log(`Media index LLM: ${mip} (${mediaIndexProvider.model})`);
      return { healthy, provider: mip, model: mediaIndexProvider.model || '' };
    } catch (err) {
      console.warn(`Media index LLM (${mip}) failed: ${err.message} — using search LLM`);
      mediaIndexProvider = searchP;
      mediaIndexService.setProvider(mediaIndexProvider);
      let healthy = false;
      try {
        healthy = await mediaIndexProvider.checkHealth();
      } catch {}
      return { healthy, provider: 'same', model: mediaIndexProvider.model || '' };
    }
  }

  await reloadMediaIndexProvider();

  let webServer;
  const actionItemService = new ActionItemService({
    db,
    getProvider: () => provider,
    onSuggestionsUpdated: ({ chatJid }) => {
      webServer?._broadcast?.({ type: 'chat-action-items', data: { chatJid } }, defaultTenantId);
    },
  });
  const expenseReconciliationService = new ExpenseReconciliationService({
    db,
    getProvider: () => searchEngine.getProvider(),
    getWaClient: (tenantId) => webServer?.getTenantWaClient?.(tenantId),
    setPriorityChat: (tenantId, chatJid) => {
      summaryService.setPriorityChatForTenant(tenantId, chatJid);
    },
    onProgress: (data, tenantId) => {
      webServer?._broadcast?.({ type: 'expense-reconciliation', data }, tenantId);
    },
  });
  // Control plane: Turso when TURSO_* is set, else local SQLite.
  await ensureControlPlaneStore(config.controlPlaneDbPath);

  webServer = new WebServer({
    db,
    searchEngine,
    summaryService,
    mediaIndexService,
    embeddingIndexService,
    actionItemService,
    expenseReconciliationService,
    reloadMediaIndexProvider,
  });
  expenseReconciliationService.recoverPending(defaultTenantId);

  if (provider) {
    provider.checkHealth().then(healthy => {
      if (healthy) {
        console.log(`Search LLM connected: ${savedProvider} (${provider.model})`);
      } else {
        console.log(`Search LLM configured: ${savedProvider} — but not reachable (configure API key in Settings)`);
      }
    }).catch(err => console.log(`Search LLM health check failed: ${err.message}`));
  }

  const effectiveSumProvider = summaryProvider || provider;
  if (effectiveSumProvider) {
    effectiveSumProvider.checkHealth().then(healthy => {
      const pName = sumProvSetting && sumProvSetting !== 'same' ? sumProvSetting : savedProvider;
      if (healthy) {
        console.log(`Summary LLM connected: ${pName} (${effectiveSumProvider.model})`);
        // Do not auto-start indexing on boot — wait for per-chat AI toggles.
      } else {
        console.log(`Summary LLM configured: ${pName} — but not reachable`);
      }
    }).catch(err => console.log(`Summary LLM health check failed: ${err.message}`));
  }

  /** Only poll when at least one chat is toggled on (or legacy auto-index is enabled). */
  function hasIndexWork() {
    if (config.indexAutoEnabled) return true;
    return runWithTenant(defaultTenantId, () => (db.listIndexOptInJids?.() || []).length > 0);
  }

  // Background daily-summary polling disabled to keep Ollama/LLMs 100% idle and responsive for user Ask AI.
  // Summaries can still be generated on-demand via manual user action if needed.

  let mediaIndexInterval = setInterval(async () => {
    try {
      if (webServer.isTenantWaHistoryBusy(defaultTenantId)) return;
      if (!hasIndexWork()) return;
      await runWithTenant(defaultTenantId, async () => {
        await mediaIndexService.processPending(12);
      });
    } catch { /* */ }
  }, 120_000);

  let embeddingIndexInterval = setInterval(async () => {
    try {
      if (webServer.isTenantWaHistoryBusy(defaultTenantId)) return;
      if (!hasIndexWork()) return;
      await runWithTenant(defaultTenantId, async () => {
        await embeddingIndexService.processPending(12);
      });
    } catch { /* */ }
  }, 120_000);

  const shutdown = async () => {
    console.log('\nShutting down...');
    if (typeof summaryInterval !== 'undefined') clearInterval(summaryInterval);
    clearInterval(mediaIndexInterval);
    clearInterval(embeddingIndexInterval);
    await webServer.destroyAllWhatsAppClients();
    webServer.stop();
    await terminateMiniLmEncoder();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await webServer.start();

  console.log('Server ready.');
  if (config.waSyncFullHistory) {
    console.log('[WA] WA_SYNC_FULL_HISTORY enabled — full history dump active.');
  } else {
    console.log('[WA] WA_SYNC_FULL_HISTORY disabled — skip FULL dump; on-demand phone history is paced (Refresh stays local).');
  }
  if (config.waAutoAppStateResync) {
    console.log('[WA] WA_AUTO_APP_STATE_RESYNC enabled — auto app-state sync after connect (more phone notifications).');
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
