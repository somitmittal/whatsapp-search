import os from 'os';
import { readFileSync } from 'fs';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Max share of *available* RAM given to Ollama. The rest stays for macOS, Electron, and apps
 * so the machine does not swap or hang when the model loads.
 */
export const RAM_BUDGET_RATIO = 0.6;

/**
 * Tiered models. `minBudgetGb` = RAM headroom needed at runtime (weights + KV cache + batch).
 * Picks the largest tier that fits inside the computed budget only.
 */
export const MODEL_TIERS = [
  {
    model: 'gemma2:9b',
    sizeGb: 5.4,
    minBudgetGb: 10,
    label: 'Best quality',
    reason: 'Fits your memory budget with room to spare — best search and summary quality.',
  },
  {
    model: 'qwen3.5:4b',
    sizeGb: 2.7,
    minBudgetGb: 6.5,
    label: 'Balanced',
    reason: 'Balanced speed and quality without overloading available memory.',
  },
  {
    model: 'llama3.2:3b',
    sizeGb: 2.0,
    minBudgetGb: 5,
    label: 'Recommended',
    reason: 'Comfortable for chat search — fast and unlikely to pressure the system.',
  },
  {
    model: 'phi3:mini',
    sizeGb: 2.3,
    minBudgetGb: 3.5,
    label: 'Lightweight',
    reason: 'Keeps the Mac responsive when free memory is tight.',
  },
  {
    model: 'llama3.2:1b',
    sizeGb: 1.3,
    minBudgetGb: 0,
    label: 'Minimal',
    reason: 'Safest option under memory pressure — basic quality but avoids hangs.',
  },
];

function roundGb(n) {
  return Math.round(n * 10) / 10;
}

function macAvailableRamFromVmStat(pageSizeOut, vm) {
  const pageSize = parseInt(String(pageSizeOut).trim(), 10) || 4096;
  const pages = (label) => {
    const m = vm.match(new RegExp(`${label}:\\s*(\\d+)`, 'i'));
    return m ? parseInt(m[1], 10) : 0;
  };
  // Free + speculative + purgeable only. Counting all inactive pages treats
  // reclaimable-but-in-use app memory as headroom and auto-picks 9B models.
  const availablePages = pages('Pages free') + pages('Pages speculative') + pages('Pages purgeable');
  return roundGb((availablePages * pageSize) / (1024 ** 3));
}

/**
 * macOS's own estimate of reclaimable memory (`memory_pressure` "free percentage"). Free
 * pages alone are near zero on a healthy Mac because the kernel keeps RAM busy with
 * caches it drops on demand; reading only those starved Ask AI of context.
 */
export function macAvailableRamFromPressure(out, totalGb = os.totalmem() / (1024 ** 3)) {
  const pct = String(out || '').match(/memory free percentage:\s*(\d+)%/i)?.[1];
  if (pct == null) return null;
  return roundGb((totalGb * parseInt(pct, 10)) / 100);
}

export function getMacAvailableRamGb() {
  try {
    const fromPressure = macAvailableRamFromPressure(
      execFileSync('memory_pressure', { encoding: 'utf8', timeout: 2500 }),
    );
    if (fromPressure != null) return fromPressure;
  } catch { /* fall back to vm_stat */ }
  try {
    const pageSize = execFileSync('sysctl', ['-n', 'hw.pagesize'], { encoding: 'utf8', timeout: 3000 });
    const vm = execFileSync('vm_stat', { encoding: 'utf8', timeout: 3000 });
    return macAvailableRamFromVmStat(pageSize, vm);
  } catch {
    return null;
  }
}

async function getMacAvailableRamGbAsync() {
  try {
    const { stdout } = await execFileAsync('memory_pressure', { encoding: 'utf8', timeout: 2500 });
    const fromPressure = macAvailableRamFromPressure(stdout);
    if (fromPressure != null) return fromPressure;
  } catch { /* fall back to vm_stat */ }
  try {
    const [{ stdout: pageSize }, { stdout: vm }] = await Promise.all([
      execFileAsync('sysctl', ['-n', 'hw.pagesize'], { encoding: 'utf8', timeout: 3000 }),
      execFileAsync('vm_stat', { encoding: 'utf8', timeout: 3000 }),
    ]);
    return macAvailableRamFromVmStat(pageSize, vm);
  } catch {
    return null;
  }
}

export function getLinuxAvailableRamGb() {
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const avail = meminfo.match(/MemAvailable:\s*(\d+)\s*kB/i);
    if (avail) return roundGb(parseInt(avail[1], 10) / (1024 ** 2));
    const free = meminfo.match(/MemFree:\s*(\d+)\s*kB/i);
    if (free) return roundGb(parseInt(free[1], 10) / (1024 ** 2));
  } catch { /* ignore */ }
  return null;
}

function memoryPressureFromOutput(out) {
  if (/critical|policy:\s*1[0-9]\./i.test(out)) return 'critical';
  if (/warn|policy:\s*[2-4][0-9]\./i.test(out)) return 'warn';
  const pct = out.match(/memory free percentage:\s*(\d+)%/i)?.[1];
  if (pct != null) {
    const n = parseInt(pct, 10);
    if (n < 15) return 'critical';
    if (n < 30) return 'warn';
  }
  return 'normal';
}

/** @returns {'normal' | 'warn' | 'critical'} */
export function getMemoryPressureLevel() {
  if (process.platform !== 'darwin') return 'normal';
  try {
    return memoryPressureFromOutput(execFileSync('memory_pressure', { encoding: 'utf8', timeout: 2500 }));
  } catch { /* ignore */ }
  return 'normal';
}

async function getMemoryPressureLevelAsync() {
  if (process.platform !== 'darwin') return 'normal';
  try {
    const { stdout } = await execFileAsync('memory_pressure', { encoding: 'utf8', timeout: 2500 });
    return memoryPressureFromOutput(stdout);
  } catch { /* ignore */ }
  return 'normal';
}

/**
 * @returns {number} GB
 */
export function getAvailableRamGb() {
  return availableRamWithMac(process.platform === 'darwin' ? getMacAvailableRamGb() : null);
}

async function getAvailableRamGbAsync() {
  return availableRamWithMac(process.platform === 'darwin' ? await getMacAvailableRamGbAsync() : null);
}

function availableRamWithMac(mac) {
  const totalGb = os.totalmem() / (1024 ** 3);

  if (process.platform === 'darwin') {
    if (mac != null && mac > 0.5) return mac;
  }
  if (process.platform === 'linux') {
    const linux = getLinuxAvailableRamGb();
    if (linux != null && linux > 0.5) return linux;
  }

  const freeGb = os.freemem() / (1024 ** 3);
  if (freeGb > 1) return roundGb(freeGb);

  // Conservative fallback — never assume full total RAM is free.
  return roundGb(totalGb * 0.5);
}

/**
 * RAM we allow Ollama to use. Never more than 60% of what is actually available.
 * @param {number} availableRamGb
 * @param {'normal' | 'warn' | 'critical'} [pressure]
 */
export function computeModelBudgetGb(availableRamGb, pressure = 'normal') {
  let budget = roundGb(Math.max(0, availableRamGb) * RAM_BUDGET_RATIO);
  if (pressure === 'warn') budget = roundGb(budget * 0.75);
  if (pressure === 'critical') budget = 0;
  return budget;
}

/**
 * Context window for the RAM budget. KV cache for the GQA models we ship is small
 * (qwen2.5:3b ≈ 0.3 GB at 8k, q8 cache), while a window below the Ask AI prompt
 * (~3-4k tokens with retrieved messages) silently truncates the evidence.
 */
export function numCtxForBudget(budgetGb) {
  if (budgetGb >= 3) return 8192;
  if (budgetGb >= 1.5) return 4096;
  return 2048;
}

/** Budget for models outside `MODEL_TIERS`, from the parameter count in the tag (e.g. `qwen2.5:3b`). */
export function estimatedMinBudgetGb(modelName) {
  const known = tierForModel(modelName);
  if (known) return known.minBudgetGb;
  const b = Number(String(modelName || '').match(/(?:^|[:\-_])(\d+(?:\.\d+)?)b\b/i)?.[1]);
  if (!Number.isFinite(b) || b <= 0) return null;
  if (b <= 1.5) return 0;
  if (b <= 4) return 3.5;
  if (b <= 5) return 6.5;
  if (b <= 9) return 10;
  return 16;
}

/**
 * @param {number} budgetGb
 * @param {typeof MODEL_TIERS} [tiers]
 */
export function pickModelTierForBudget(budgetGb, tiers = MODEL_TIERS) {
  return tiers.find((t) => budgetGb >= t.minBudgetGb) || tiers[tiers.length - 1];
}

export function tierForModel(modelName) {
  return MODEL_TIERS.find((t) => t.model === modelName) || null;
}

/** Models the app may download by itself (3B and below). Larger ones are Settings-only. */
export function isAutoDownloadModel(modelName) {
  const t = tierForModel(modelName);
  return !!t && t.minBudgetGb <= 5;
}

export function localHasModel(localModels, name) {
  if (!name) return false;
  return (localModels || []).some(
    (m) => m === name || m === `${name}:latest` || m.startsWith(`${name}:`),
  );
}

export async function listLocalOllamaModels(baseUrl) {
  const root = (baseUrl || process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${root}/api/tags`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models || []).map((m) => m.name);
  } catch {
    return [];
  }
}

/**
 * Prefer an already-installed model that fits. Does not pick a 9B download.
 * Used only at process startup so we never pull without confirmation.
 */
export function pickInstalledFitTier(budgetGb, localModels = []) {
  const fit = MODEL_TIERS.filter((t) => budgetGb >= t.minBudgetGb);
  const installedFit = fit.filter((t) => localHasModel(localModels, t.model));
  return installedFit[0] || null;
}

/**
 * Keep a requested model if it is already on disk. Otherwise use the best
 * installed fit. Never implies a download — missing models wait for confirmation.
 */
export function resolveStartupOllamaModel({ requestedModel, localModels = [], budgetGb }) {
  if (requestedModel && localHasModel(localModels, requestedModel)) {
    return { model: requestedModel, reason: 'keep-installed' };
  }
  const installed = pickInstalledFitTier(budgetGb, localModels);
  if (installed) {
    return {
      model: installed.model,
      reason: requestedModel ? `skip-download:${requestedModel}` : 'installed',
    };
  }
  return {
    model: requestedModel || pickModelTierForBudget(budgetGb).model,
    reason: 'await-confirm',
  };
}

/**
 * Check a model against the RAM budget. Warns when over budget but keeps the requested model.
 * When no model is requested, returns the largest tier that fits the budget.
 * @param {string} [requestedModel]
 */
export function resolveSafeOllamaModel(requestedModel) {
  const availableRamGb = getAvailableRamGb();
  const pressure = getMemoryPressureLevel();
  const budgetGb = computeModelBudgetGb(availableRamGb, pressure);
  const safeTier = pickModelTierForBudget(budgetGb);

  const reqMinBudget = requestedModel ? estimatedMinBudgetGb(requestedModel) : null;
  const fits = reqMinBudget != null && budgetGb >= reqMinBudget;
  const numCtx = numCtxForBudget(budgetGb);

  let model;
  let warning = null;

  if (requestedModel) {
    model = requestedModel;
    if (pressure === 'critical') {
      warning = 'Memory pressure is high — this model may make your Mac less responsive.';
    } else if (!fits) {
      warning = `${requestedModel} needs more free RAM than the safe budget (~${budgetGb} GB). It may run slowly or cause memory pressure.`;
    }
  } else if (pressure === 'critical') {
    model = MODEL_TIERS[MODEL_TIERS.length - 1].model;
    warning = 'Memory pressure is high — defaulting to the smallest model for new setups.';
  } else {
    model = safeTier.model;
  }

  return {
    model,
    budgetGb,
    availableRamGb,
    pressure,
    numCtx,
    downgraded: false,
    exceedsBudget: !!requestedModel && !fits,
    suggestedModel: requestedModel && !fits ? safeTier.model : null,
    requestedModel: requestedModel || null,
    warning,
  };
}

let _gpuPromise;
/** GPU never changes while the process runs, so probe it once. */
function detectGpu() {
  if (!_gpuPromise) _gpuPromise = detectGpuUncached();
  return _gpuPromise;
}

async function detectGpuUncached() {
  try {
    if (process.platform === 'darwin') {
      const { stdout: out } = await execFileAsync('system_profiler', ['SPDisplaysDataType'], { encoding: 'utf8', timeout: 5000 });
      const chip = out.match(/Chip(?:set)? Model:\s*(.+)/i)?.[1]?.trim();
      const vram = out.match(/VRAM.*?:\s*(\d+)/i)?.[1];
      if (chip) return { name: chip, vramGb: vram ? parseInt(vram, 10) / 1024 : null, type: 'apple' };
    }
    if (process.platform === 'linux') {
      try {
        const { stdout: nv } = await execFileAsync('nvidia-smi', [
          '--query-gpu=name,memory.total',
          '--format=csv,noheader,nounits',
        ], { encoding: 'utf8', timeout: 5000 });
        const [name, memMb] = nv.trim().split(',').map((s) => s.trim());
        if (name) return { name, vramGb: memMb ? Math.round(parseInt(memMb, 10) / 1024) : null, type: 'nvidia' };
      } catch { /* no nvidia */ }
    }
  } catch { /* silent */ }
  return null;
}

function buildReason(tier, availableRamGb, budgetGb, pressure) {
  const avail = roundGb(availableRamGb);
  const budget = roundGb(budgetGb);
  const pct = Math.round(RAM_BUDGET_RATIO * 100);
  const headroom = 100 - pct;
  let base = `${tier.reason} Using ~${budget} GB of ~${avail} GB available (${pct}% cap — ~${headroom}% left for macOS and apps).`;
  if (pressure === 'warn') base += ' Memory is tight; recommendation adjusted down.';
  if (pressure === 'critical') base += ' Memory pressure is critical; using minimal model.';
  return base;
}

export async function getHardwareRecommendation(ollamaProvider) {
  const totalRamGb = roundGb(os.totalmem() / (1024 ** 3));
  const freeRamGb = roundGb(os.freemem() / (1024 ** 3));
  const [availableRamGb, pressure, gpu] = await Promise.all([
    getAvailableRamGbAsync(),
    getMemoryPressureLevelAsync(),
    detectGpu(),
  ]);
  const budgetGb = computeModelBudgetGb(availableRamGb, pressure);
  const cpuCores = os.cpus().length;
  const cpuModel = os.cpus()[0]?.model || 'Unknown';

  let localModels = [];
  try {
    if (ollamaProvider) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const baseUrl = ollamaProvider._baseUrl || 'http://localhost:11434';
      const res = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        localModels = (data.models || []).map((m) => m.name);
      }
    }
  } catch { /* ollama not running */ }

  const recommended = pickModelTierForBudget(budgetGb);
  const numCtx = numCtxForBudget(budgetGb);
  const modelAvailable = localHasModel(localModels, recommended.model);

  return {
    hardware: {
      ram: totalRamGb,
      availableRam: availableRamGb,
      budgetRam: budgetGb,
      budgetRatio: RAM_BUDGET_RATIO,
      memoryPressure: pressure,
      numCtx,
      freeRam: freeRamGb,
      cpuCores,
      cpuModel: cpuModel.replace(/\s+/g, ' ').trim(),
      gpu: gpu ? { name: gpu.name, vramGb: gpu.vramGb, type: gpu.type } : null,
      platform: process.platform,
      arch: process.arch,
    },
    recommended: {
      model: recommended.model,
      sizeGb: recommended.sizeGb,
      label: 'Best for this Mac',
      reason: buildReason(recommended, availableRamGb, budgetGb, pressure),
      available: modelAvailable,
      numCtx,
    },
    localModels,
    allTiers: MODEL_TIERS.map((t) => ({
      model: t.model,
      sizeGb: t.sizeGb,
      minBudgetGb: t.minBudgetGb,
      label: t.label,
      fits: budgetGb >= t.minBudgetGb,
    })),
  };
}

let _lastMemoryVerdict = null;

/** Apply memory-safe Ollama settings to env + DB. */
export function applyOllamaMemorySettings(db, safe) {
  process.env.OLLAMA_NUM_CTX = String(safe.numCtx);
  _lastMemoryVerdict = safe;
  if (db?.setSetting) {
    db.setSetting('ollama_num_ctx', String(safe.numCtx));
  }
}

/**
 * True when the last startup / settings check found this model over the RAM budget or the
 * Mac under memory pressure. Parallel requests multiply Ollama's KV cache, so callers
 * should not fan out in that state.
 */
export function isOllamaModelMemoryConstrained(modelName) {
  const v = _lastMemoryVerdict;
  if (!v || !modelName || v.model !== modelName) return false;
  return !!v.exceedsBudget || (v.pressure && v.pressure !== 'normal');
}
