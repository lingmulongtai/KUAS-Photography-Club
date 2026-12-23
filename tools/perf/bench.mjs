#!/usr/bin/env node
/**
 * Repeatable 3D hero benchmark harness (cold + warm) for rtx, igpu, and phone profiles.
 *
 * Tracks browser rAF opportunities separately from actual submitted WebGL frames,
 * preserves `null` for any unmeasured metric (never fabricating timestamps or heap values),
 * splits flight entry first-1.5s burst from steady-state, and supports optional airliner,
 * touch, multi-lap round-trip leak checks, and previously-looping route verification.
 *
 * Usage:
 *   node tools/perf/bench.mjs <url> <profile: rtx|igpu|phone> [options]
 *
 * Options:
 *   --help, -h                     Show usage and exit
 *   --mode=both|cold|warm          Run cold only, warm only, or cold then warm (default: both)
 *   --label=<name>                 Optional label recorded in JSON output
 *   --out=<path>                   Write JSON result to file
 *   --screenshots=<dir>            Capture viewpoint PNGs during final run
 *   --quality=<preset>             auto|lowest|low|medium|high|ultra (legacy: light|standard)
 *   --explore-sec=<n>              Seconds of explore W-walk before heap snapshot (default: 30)
 *   --flight-sec=<n>               Seconds of steady bird/airliner window after 1.5s burst (default: 6)
 *   --rest-sec=<n>                 Seconds to rest at Kyoto per round-trip lap (default: 5)
 *   --suite=default|full           `full` enables --airliner, --touch, --round-trip=5, --routes
 *   --airliner                     Enter airliner mode and measure 1.5s entry burst + steady descent/cruise
 *   --touch                        Simulate touch drag/pinch pan on mobile/explore canvas
 *   --round-trip=<laps>            Run Kyoto->Tokyo->Sapporo->Naha->Kyoto for N laps + memory growth check
 *   --routes                       Verify the 4 previously-looping routes arrive cleanly with zero stuck spinners
 *   --route-timeout-ms=<ms>        Per-leg destination timeout in ms (default: 45000)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

export const VALID_PROFILES = Object.freeze(['rtx', 'igpu', 'phone']);
export const VALID_MODES = Object.freeze(['both', 'cold', 'warm']);
export const VALID_SUITES = Object.freeze(['default', 'full']);
export const VALID_QUALITIES = Object.freeze([
  'auto',
  'lowest',
  'low',
  'medium',
  'high',
  'ultra',
  'light',
  'standard',
]);
export const LEGACY_QUALITY_ALIASES = Object.freeze({
  light: 'lowest',
  standard: 'medium',
});

export const ROUND_TRIP_WAYPOINTS = Object.freeze([
  'shogunzuka',
  'tokyoSkytree',
  'sapporo',
  'naha',
  'shogunzuka',
]);

export const LOOPING_ROUTES = Object.freeze([
  Object.freeze({ from: 'nagoyaCastle', to: 'centrair' }),
  Object.freeze({ from: 'sapporo', to: 'newChitose' }),
  Object.freeze({ from: 'tokyoSkytree', to: 'yokohama' }),
  Object.freeze({ from: 'tokyoSkytree', to: 'narita' }),
]);

const PANORAMA_VIEW_IDS = new Set([
  'shogunzuka',
  'inariRidge',
  'daimonji',
  'arashiyama',
  'atago',
  'kameokaTerrace',
  'tennozan',
]);

const BUDGET_30FPS_MS = 1000 / 30;
const ENTRY_BURST_MS = 1500;
const DEFAULT_ROUTE_TIMEOUT_MS = 45000;
const MONOTONIC_EPSILON = 1e-6;

export function formatUsage() {
  return [
    'Usage: node tools/perf/bench.mjs <url> <rtx|igpu|phone> [options]',
    '',
    'Options:',
    '  --help, -h                     Show this help message',
    '  --mode=both|cold|warm          Cache mode (default: both)',
    '  --label=<name>                 Label recorded in JSON output',
    '  --out=<path>                   Write JSON result to file',
    '  --screenshots=<dir>            Save PNG screenshots during final run',
    '  --quality=<preset>             auto|lowest|low|medium|high|ultra (plus legacy: light|standard)',
    '  --explore-sec=<n>              Seconds of explore W-walk (default: 30)',
    '  --flight-sec=<n>               Seconds of steady flight after 1.5s burst (default: 6)',
    '  --rest-sec=<n>                 Seconds to rest at Kyoto each round-trip lap (default: 5)',
    '  --suite=default|full           `full` enables --airliner, --touch, --round-trip=5, --routes',
    '  --airliner                     Measure airliner 1.5s entry burst + steady descent/cruise',
    '  --touch                        Measure realistic touch drag/pinch pan pacing',
    '  --round-trip=<laps>            Run Kyoto->Tokyo->Sapporo->Naha->Kyoto for N laps',
    '  --routes                       Verify the 4 previously-looping routes arrive without stuck spinners',
    '  --route-timeout-ms=<ms>        Timeout per destination leg in ms (default: 45000)',
  ].join('\n');
}

export function normalizeQualityPreset(raw) {
  if (!raw) return 'auto';
  const key = String(raw).trim().toLowerCase();
  if (!VALID_QUALITIES.includes(key)) {
    throw new Error(
      `Invalid --quality="${raw}". Expected one of: ${VALID_QUALITIES.join(', ')}.`,
    );
  }
  return LEGACY_QUALITY_ALIASES[key] ?? key;
}

export function parseBenchArgs(argv) {
  const positional = [];
  let help = false;
  let suite = 'default';
  let airlinerFlag = null;
  let touchFlag = null;
  let roundTripFlag = null;
  let routesFlag = null;
  const opts = {
    mode: 'both',
    label: '',
    out: '',
    screenshots: '',
    quality: '',
    normalizedQuality: 'auto',
    exploreSec: 30,
    flightSec: 6,
    restSec: 5,
    suite: 'default',
    airliner: false,
    touch: false,
    roundTripLaps: 0,
    routes: false,
    routeTimeoutMs: DEFAULT_ROUTE_TIMEOUT_MS,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice(7).trim().toLowerCase();
    } else if (arg.startsWith('--label=')) {
      opts.label = arg.slice(8);
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice(6);
    } else if (arg.startsWith('--screenshots=')) {
      opts.screenshots = arg.slice(14);
    } else if (arg.startsWith('--quality=')) {
      const raw = arg.slice(10).trim().toLowerCase();
      opts.normalizedQuality = normalizeQualityPreset(raw);
      opts.quality = raw;
    } else if (arg.startsWith('--explore-sec=')) {
      const parsed = Number(arg.slice(14));
      opts.exploreSec = Number.isFinite(parsed) && parsed >= 0 ? Math.max(6, parsed) : 30;
    } else if (arg.startsWith('--flight-sec=')) {
      const parsed = Number(arg.slice(13));
      opts.flightSec = Number.isFinite(parsed) && parsed > 0 ? Math.max(2, parsed) : 6;
    } else if (arg.startsWith('--rest-sec=')) {
      const parsed = Number(arg.slice(11));
      opts.restSec = Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
    } else if (arg.startsWith('--suite=')) {
      suite = arg.slice(8).trim().toLowerCase();
    } else if (arg === '--airliner') {
      airlinerFlag = true;
    } else if (arg === '--no-airliner') {
      airlinerFlag = false;
    } else if (arg === '--touch') {
      touchFlag = true;
    } else if (arg === '--no-touch') {
      touchFlag = false;
    } else if (arg === '--routes') {
      routesFlag = true;
    } else if (arg === '--no-routes') {
      routesFlag = false;
    } else if (arg.startsWith('--round-trip=')) {
      const laps = Number(arg.slice(13));
      if (!Number.isInteger(laps) || laps < 1) {
        throw new Error(`Invalid --round-trip="${arg.slice(13)}". Expected a positive integer.`);
      }
      roundTripFlag = laps;
    } else if (arg === '--round-trip') {
      roundTripFlag = 5;
    } else if (arg.startsWith('--route-timeout-ms=')) {
      const ms = Number(arg.slice(19));
      opts.routeTimeoutMs = Number.isFinite(ms) && ms >= 5000 ? Math.round(ms) : DEFAULT_ROUTE_TIMEOUT_MS;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (help) return { help: true, url: '', prof: 'igpu', opts };

  if (!VALID_MODES.includes(opts.mode)) {
    throw new Error(`Invalid --mode="${opts.mode}". Expected one of: ${VALID_MODES.join(', ')}.`);
  }
  if (!VALID_SUITES.includes(suite)) {
    throw new Error(`Invalid --suite="${suite}". Expected one of: ${VALID_SUITES.join(', ')}.`);
  }

  opts.suite = suite;
  const full = suite === 'full';
  opts.airliner = airlinerFlag ?? full;
  opts.touch = touchFlag ?? full;
  opts.routes = routesFlag ?? full;
  opts.roundTripLaps = roundTripFlag ?? (full ? 5 : 0);

  const [url, prof = 'igpu'] = positional;
  if (!url || !VALID_PROFILES.includes(prof)) {
    throw new Error(
      `Invalid positional arguments. Expected <url> <${VALID_PROFILES.join('|')}>.`,
    );
  }
  return { help: false, url, prof, opts };
}

function nearestRank(sorted, p) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

/**
 * Compute percentile & hitch stats from raw intervals.
 * Strictly preserves `null` when empty or unhooked (never fakes stats with 0 or rAF).
 */
export function computeWindowStats(intervalsMs, meta = {}) {
  const hooked = meta.hooked !== undefined ? Boolean(meta.hooked) : true;
  const rawFrameCount = meta.frameCount !== undefined ? meta.frameCount : null;

  if (!hooked) {
    return {
      hooked: false,
      count: 0,
      submittedFrames: null,
      fps: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      worstMs: null,
      over33ms: null,
      over50ms: null,
      over100ms: null,
      over250ms: null,
    };
  }

  const valid = [];
  let sum = 0;
  let over33ms = 0;
  let over50ms = 0;
  let over100ms = 0;
  let over250ms = 0;

  for (let i = 0; i < intervalsMs.length; i++) {
    const ms = intervalsMs[i];
    if (!Number.isFinite(ms) || ms <= 0) continue;
    valid.push(ms);
    sum += ms;
    if (ms > BUDGET_30FPS_MS) over33ms++;
    if (ms > 50) over50ms++;
    if (ms > 100) over100ms++;
    if (ms > 250) over250ms++;
  }

  if (valid.length === 0) {
    return {
      hooked: true,
      count: 0,
      submittedFrames: rawFrameCount,
      fps: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      worstMs: null,
      over33ms: 0,
      over50ms: 0,
      over100ms: 0,
      over250ms: 0,
    };
  }

  valid.sort((a, b) => a - b);
  return {
    hooked: true,
    count: valid.length,
    submittedFrames: rawFrameCount !== null ? rawFrameCount : valid.length + 1,
    fps: +((valid.length * 1000) / sum).toFixed(1),
    p50Ms: +nearestRank(valid, 0.5).toFixed(2),
    p95Ms: +nearestRank(valid, 0.95).toFixed(2),
    p99Ms: +nearestRank(valid, 0.99).toFixed(2),
    worstMs: +valid[valid.length - 1].toFixed(2),
    over33ms,
    over50ms,
    over100ms,
    over250ms,
  };
}

/** Combine rAF opportunity metrics and true submitted WebGL frame metrics side-by-side. */
export function summarizeDualWindow(rawWindow) {
  const raf = computeWindowStats(rawWindow?.rafIntervals ?? [], {
    hooked: true,
    frameCount: rawWindow?.rafFrames ?? 0,
  });
  const submittedHooked = Boolean(rawWindow?.submittedHooked);
  const submitted = computeWindowStats(rawWindow?.submittedIntervals ?? [], {
    hooked: submittedHooked,
    frameCount: submittedHooked ? (rawWindow?.submittedFrames ?? 0) : null,
  });
  return {
    name: rawWindow?.name ?? null,
    durationMs: rawWindow?.durationMs ?? null,
    raf,
    submitted,
  };
}

function isMonotonicUp(values) {
  if (values.length < 3) return false;
  let strict = false;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff < -MONOTONIC_EPSILON) return false;
    if (diff > MONOTONIC_EPSILON) strict = true;
  }
  return strict && values[values.length - 1] - values[0] > MONOTONIC_EPSILON;
}

/** Evaluate lap-2 -> final resident memory growth (mirrors gpu-budget.ts evaluateRoundTripGrowth). */
export function evaluateLapGrowth(lapSnapshots, { baselineLap = 2, maxGrowthRatio = 0.1 } = {}) {
  const sorted = [...lapSnapshots]
    .filter((s) => Number.isFinite(s?.lap))
    .sort((a, b) => a.lap - b.lap);

  if (sorted.length < 2) {
    return {
      lapCount: sorted.length,
      baselineLap: null,
      finalLap: null,
      baselineGpuMB: null,
      finalGpuMB: null,
      gpuDeltaMB: null,
      gpuGrowthRatio: null,
      gpuGrowthPercent: null,
      monotonicGpuGrowth: false,
      baselineJsHeapMB: null,
      finalJsHeapMB: null,
      jsHeapDeltaMB: null,
      jsHeapGrowthRatio: null,
      jsHeapGrowthPercent: null,
      monotonicJsHeapGrowth: false,
      targetMaxGrowthRatio: maxGrowthRatio,
      withinTarget: null,
    };
  }

  const postWarmup = sorted.filter((s) => s.lap >= baselineLap);
  const win = postWarmup.length >= 2 ? postWarmup : sorted;
  const base = win[0];
  const last = win[win.length - 1];

  const baseGpu = typeof base.estimatedGpuTotalMB === 'number' && Number.isFinite(base.estimatedGpuTotalMB)
    ? base.estimatedGpuTotalMB
    : null;
  const lastGpu = typeof last.estimatedGpuTotalMB === 'number' && Number.isFinite(last.estimatedGpuTotalMB)
    ? last.estimatedGpuTotalMB
    : null;

  let gpuDeltaMB = null;
  let gpuGrowthRatio = null;
  let withinTarget = null;
  if (baseGpu !== null && lastGpu !== null) {
    gpuDeltaMB = +(lastGpu - baseGpu).toFixed(2);
    if (baseGpu > 0) {
      gpuGrowthRatio = (lastGpu - baseGpu) / baseGpu;
      withinTarget = gpuGrowthRatio <= maxGrowthRatio + MONOTONIC_EPSILON;
    } else if (lastGpu === 0) {
      gpuGrowthRatio = 0;
      withinTarget = true;
    } else {
      withinTarget = false;
    }
  }

  const gpuSeries = win
    .map((s) => s.estimatedGpuTotalMB)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const monotonicGpuGrowth = gpuSeries.length === win.length ? isMonotonicUp(gpuSeries) : false;

  const baseHeap = typeof base.jsHeapUsedMB === 'number' && Number.isFinite(base.jsHeapUsedMB)
    ? base.jsHeapUsedMB
    : null;
  const lastHeap = typeof last.jsHeapUsedMB === 'number' && Number.isFinite(last.jsHeapUsedMB)
    ? last.jsHeapUsedMB
    : null;

  let jsHeapDeltaMB = null;
  let jsHeapGrowthRatio = null;
  if (baseHeap !== null && lastHeap !== null) {
    jsHeapDeltaMB = +(lastHeap - baseHeap).toFixed(2);
    if (baseHeap > 0) jsHeapGrowthRatio = (lastHeap - baseHeap) / baseHeap;
    else if (lastHeap === 0) jsHeapGrowthRatio = 0;
  }

  const heapSeries = win
    .map((s) => s.jsHeapUsedMB)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const monotonicJsHeapGrowth = heapSeries.length === win.length ? isMonotonicUp(heapSeries) : false;

  return {
    lapCount: sorted.length,
    baselineLap: base.lap,
    finalLap: last.lap,
    baselineGpuMB: baseGpu,
    finalGpuMB: lastGpu,
    gpuDeltaMB,
    gpuGrowthRatio,
    gpuGrowthPercent: gpuGrowthRatio !== null ? +(gpuGrowthRatio * 100).toFixed(2) : null,
    monotonicGpuGrowth,
    baselineJsHeapMB: baseHeap,
    finalJsHeapMB: lastHeap,
    jsHeapDeltaMB,
    jsHeapGrowthRatio,
    jsHeapGrowthPercent: jsHeapGrowthRatio !== null ? +(jsHeapGrowthRatio * 100).toFixed(2) : null,
    monotonicJsHeapGrowth,
    targetMaxGrowthRatio: maxGrowthRatio,
    withinTarget,
  };
}

/**
 * Self-contained browser & unit-testable telemetry collector.
 * Strictly preserves `null` for missing events/hooks and deduplicates simultaneous
 * hook + DOM-event frame submissions without double-counting.
 */
export function createBenchCollector(nowFn) {
  const now = typeof nowFn === 'function' ? nowFn : () => performance.now();
  const navStart = now();

  const state = {
    navStart,
    firstFrameMs: null,
    readyEventMs: null,
    destinationVisibleMs: null,
    renderer: null,
    submittedHooked: false,
    totalSubmittedFrames: 0,
    lastSubmittedAt: null,
    lastSubmittedSource: null,
    activeWindow: null,
    completedWindows: [],
  };

  function onFirstFrame(ts) {
    if (state.firstFrameMs === null) {
      const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
      state.firstFrameMs = Math.max(0, Math.round(t - navStart));
    }
  }

  function onReady(ts) {
    if (state.readyEventMs === null) {
      const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
      state.readyEventMs = Math.max(0, Math.round(t - navStart));
    }
    // Never fabricate firstFrameMs from readyEventMs!
  }

  function onDestinationVisible(ts) {
    if (state.destinationVisibleMs === null) {
      const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
      state.destinationVisibleMs = Math.max(0, Math.round(t - navStart));
    }
  }

  function onFrameSubmitted(ts, source) {
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
    const src = source || 'hook';
    // Deduplicate when scene.ts fires multiple hooks (e.g. __HERO_TELEMETRY__.onFrameSubmitted,
    // __HERO_FRAME_HOOK__, and/or `hero:frame-submitted` event) synchronously for the same frame.
    if (
      state.lastSubmittedAt !== null &&
      state.lastSubmittedSource !== src &&
      Math.abs(t - state.lastSubmittedAt) < 0.5
    ) {
      return false;
    }
    state.submittedHooked = true;
    state.totalSubmittedFrames++;
    state.lastSubmittedAt = t;
    state.lastSubmittedSource = src;

    const win = state.activeWindow;
    if (win) {
      if (win.lastSubmittedAt !== null) {
        const dt = t - win.lastSubmittedAt;
        if (dt > 0) win.submittedIntervals.push(dt);
      }
      win.lastSubmittedAt = t;
      win.submittedFrames++;
    }
    return true;
  }

  function onRafTick(ts) {
    const win = state.activeWindow;
    if (!win) return;
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
    if (win.lastRafAt !== null) {
      const dt = t - win.lastRafAt;
      if (dt > 0) win.rafIntervals.push(dt);
    }
    win.lastRafAt = t;
    win.rafFrames++;
  }

  function beginWindow(name, ts) {
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
    state.activeWindow = {
      name: String(name || 'window'),
      startedAt: t,
      rafFrames: 0,
      lastRafAt: null,
      rafIntervals: [],
      submittedFrames: 0,
      lastSubmittedAt: null,
      submittedIntervals: [],
    };
  }

  function endWindow(ts) {
    const win = state.activeWindow;
    if (!win) return null;
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now();
    state.activeWindow = null;
    const snapshot = {
      name: win.name,
      durationMs: Math.max(0, Math.round(t - win.startedAt)),
      rafFrames: win.rafFrames,
      rafIntervals: win.rafIntervals,
      submittedHooked: state.submittedHooked,
      submittedFrames: state.submittedHooked ? win.submittedFrames : null,
      submittedIntervals: win.submittedIntervals,
    };
    state.completedWindows.push(snapshot);
    return snapshot;
  }

  function getSnapshot() {
    return {
      firstFrameMs: state.firstFrameMs,
      readyEventMs: state.readyEventMs,
      destinationVisibleMs: state.destinationVisibleMs,
      renderer: state.renderer,
      submittedHooked: state.submittedHooked,
      totalSubmittedFrames: state.submittedHooked ? state.totalSubmittedFrames : null,
      completedWindows: state.completedWindows,
    };
  }

  return {
    state,
    onFirstFrame,
    onReady,
    onDestinationVisible,
    onFrameSubmitted,
    onRafTick,
    beginWindow,
    endWindow,
    getSnapshot,
  };
}

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_CORE_DIR) candidates.push(process.env.PLAYWRIGHT_CORE_DIR);
  for (const cmd of process.platform === 'win32' ? ['npm.cmd root -g', 'npm root -g'] : ['npm root -g']) {
    try {
      const root = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (root) {
        candidates.push(path.join(root, '@playwright', 'cli', 'node_modules'));
        candidates.push(root);
      }
    } catch {
      // Try next resolver.
    }
  }
  for (const dir of candidates) {
    try {
      const req = createRequire(path.join(dir, 'package.json'));
      return req('playwright-core');
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    'Unable to resolve playwright-core. Install @playwright/cli globally or set PLAYWRIGHT_CORE_DIR.',
  );
}

async function beginBrowserWindow(page, name) {
  await page.evaluate((segName) => {
    window.__BENCH__.startWindow(segName);
  }, name);
}

async function finishBrowserWindow(page) {
  const raw = await page.evaluate(() => window.__BENCH__.stopWindow());
  return summarizeDualWindow(raw);
}

async function measureDualWindow(page, name, durationMs) {
  await beginBrowserWindow(page, name);
  await page.waitForTimeout(durationMs);
  return finishBrowserWindow(page);
}

async function readPageState(page) {
  return page.evaluate(() => {
    const hero = document.querySelector('.hero');
    const stage = document.querySelector('.stage[data-demo="hero"]');
    const cv = document.querySelector('canvas');
    const areaStatus = document.querySelector('[data-area-status]');
    const spotSelect = document.querySelector('#hero-spot');
    const viewSelect = document.querySelector('#hero-view');
    const activeViewBtn = document.querySelector('button[data-view][aria-pressed="true"]');
    const telemetry = window.__HERO_TELEMETRY__;
    let telemetryState = null;
    try {
      telemetryState = typeof telemetry?.getState === 'function' ? telemetry.getState() : null;
    } catch {
      telemetryState = null;
    }

    let domMode = 'city';
    if (hero?.classList.contains('is-flying') && hero?.classList.contains('is-airliner')) {
      domMode = 'airliner';
    } else if (hero?.classList.contains('is-flying')) {
      domMode = 'bird';
    } else if (hero?.classList.contains('is-exploring')) {
      domMode = 'explore';
    } else if (hero?.classList.contains('is-cinema')) {
      domMode = 'cinema';
    } else if (hero?.classList.contains('is-riding')) {
      domMode = 'ride';
    } else if (hero?.dataset.view === 'campus') {
      domMode = 'campus';
    } else if (hero?.dataset.view === 'spot') {
      domMode = 'spot';
    }

    const tierAttr = stage?.getAttribute('data-quality-tier');
    const parsedTierAttr =
      tierAttr !== null && tierAttr !== undefined && tierAttr.trim() !== '' && Number.isFinite(Number(tierAttr))
        ? Number(tierAttr)
        : null;
    const effectiveQualityTier =
      typeof telemetryState?.effectiveQualityTier === 'number' && Number.isFinite(telemetryState.effectiveQualityTier)
        ? telemetryState.effectiveQualityTier
        : parsedTierAttr;

    const presetAttr = stage?.getAttribute('data-quality-preset') || null;
    const actualView =
      telemetryState?.view ??
      (spotSelect && spotSelect.value ? spotSelect.value : null) ??
      activeViewBtn?.getAttribute('data-view') ??
      (viewSelect && viewSelect.value ? viewSelect.value : null) ??
      null;

    const areaLoading =
      typeof telemetryState?.areaLoading === 'boolean'
        ? telemetryState.areaLoading
        : Boolean(areaStatus && !areaStatus.hidden);

    return {
      actualMode: telemetryState?.actualMode ?? domMode,
      actualView,
      areaLoading,
      effectiveQualityTier,
      presetAttr,
      dpr: cv && cv.clientWidth ? +(cv.width / cv.clientWidth).toFixed(2) : null,
      canvasPx: cv ? `${cv.width}x${cv.height}` : null,
    };
  });
}

async function readMemoryBreakdown(page) {
  return page.evaluate(() => {
    const toMB = (bytes) =>
      typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
        ? +(bytes / (1024 * 1024)).toFixed(2)
        : null;
    const finiteOrNull = (val) =>
      typeof val === 'number' && Number.isFinite(val) ? val : null;

    const jsHeapUsedMB = toMB(performance.memory?.usedJSHeapSize);
    const telemetry = window.__HERO_TELEMETRY__;
    let snap = null;
    try {
      snap = typeof telemetry?.getMemorySnapshot === 'function' ? telemetry.getMemorySnapshot() : null;
    } catch {
      snap = null;
    }
    let state = null;
    try {
      state = typeof telemetry?.getState === 'function' ? telemetry.getState() : null;
    } catch {
      state = null;
    }
    const rawRendererInfo = window.__HERO_RENDERER_INFO__ ?? null;
    const rendererInfo =
      rawRendererInfo && typeof rawRendererInfo === 'object'
        ? {
            geometries: finiteOrNull(rawRendererInfo.memory?.geometries ?? rawRendererInfo.geometries),
            textures: finiteOrNull(rawRendererInfo.memory?.textures ?? rawRendererInfo.textures),
            calls: finiteOrNull(rawRendererInfo.render?.calls ?? rawRendererInfo.calls),
            triangles: finiteOrNull(rawRendererInfo.render?.triangles ?? rawRendererInfo.triangles),
          }
        : null;

    const estimatedGpuGeometryMB = finiteOrNull(snap?.estimatedGpuGeometryMB);
    const estimatedGpuTextureMB = finiteOrNull(snap?.estimatedGpuTextureMB);
    const estimatedGpuTotalMB = finiteOrNull(snap?.estimatedGpuTotalMB);
    const drawCallsTotal =
      finiteOrNull(snap?.drawCallsTotal) ??
      finiteOrNull(state?.drawCallsTotal) ??
      rendererInfo?.calls ??
      null;
    const trianglesTotal =
      finiteOrNull(snap?.trianglesTotal) ??
      finiteOrNull(state?.trianglesTotal) ??
      rendererInfo?.triangles ??
      null;

    const hasTelemetry = snap !== null;
    const hasPartial = jsHeapUsedMB !== null || rendererInfo !== null;

    return {
      source: hasTelemetry ? 'telemetry' : hasPartial ? 'partial' : 'none',
      terrainTiles: finiteOrNull(snap?.terrainTiles),
      cityTiles: finiteOrNull(snap?.cityTiles),
      buildingMeshes: finiteOrNull(snap?.buildingMeshes),
      treeChunks: finiteOrNull(snap?.treeChunks),
      workerCacheEntries: finiteOrNull(snap?.workerCacheEntries),
      pendingRequests: finiteOrNull(snap?.pendingRequests),
      estimatedGpuGeometryMB,
      estimatedGpuTextureMB,
      estimatedGpuTotalMB,
      jsHeapUsedMB: finiteOrNull(snap?.jsHeapUsedMB) ?? jsHeapUsedMB,
      processMemoryMB: finiteOrNull(snap?.processMemoryMB),
      drawCallsTotal,
      trianglesTotal,
      rendererInfo,
    };
  });
}

async function exitTransientModes(page) {
  const state = await readPageState(page);
  if (state.actualMode === 'bird' || state.actualMode === 'airliner') {
    const exitBtn = page.locator('[data-bird-exit]');
    if (await exitBtn.isVisible().catch(() => false)) {
      await exitBtn.click();
      await page.waitForTimeout(400);
    }
  }
  const afterFlight = await readPageState(page);
  if (afterFlight.actualMode === 'explore') {
    const exploreBtn = page.locator('.explore-toggle');
    if (await exploreBtn.isVisible().catch(() => false)) {
      await exploreBtn.click();
      await page.waitForTimeout(300);
    }
  }
}

async function navigateToDestination(page, destId, timeoutMs) {
  const isPanorama = PANORAMA_VIEW_IDS.has(destId);
  const initialState = await readPageState(page);
  if (initialState.actualView === destId && !initialState.areaLoading) {
    return {
      destination: destId,
      triggered: true,
      arrived: true,
      destinationVisibleMs: 0,
      spinnerStuck: false,
      timedOut: false,
      actualView: initialState.actualView,
      areaLoadingAfterSettle: false,
    };
  }
  const tStart = Date.now();
  const baseSubmitted = await page.evaluate(() => window.__BENCH__.getTotalSubmittedFrames());

  const triggered = await page.evaluate(
    ({ id, panorama }) => {
      if (panorama) {
        const btn = document.querySelector(`button[data-view="${id}"]`);
        if (btn && !btn.disabled) {
          btn.click();
          return true;
        }
        const viewSelect = document.querySelector('#hero-view');
        if (viewSelect && !viewSelect.disabled) {
          viewSelect.value = id;
          viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        return false;
      }
      const spotSelect = document.querySelector('#hero-spot');
      if (!spotSelect || spotSelect.disabled) return false;
      const hasOption = Array.from(spotSelect.options).some((opt) => opt.value === id);
      if (!hasOption) return false;
      spotSelect.value = id;
      spotSelect.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    { id: destId, panorama: isPanorama },
  );

  if (!triggered) {
    return {
      destination: destId,
      triggered: false,
      arrived: false,
      destinationVisibleMs: null,
      spinnerStuck: false,
      timedOut: false,
      actualView: null,
      areaLoadingAfterSettle: null,
    };
  }

  let arrivedAt = null;
  let stableSince = null;
  const deadline = tStart + timeoutMs;

  while (Date.now() < deadline) {
    const check = await page.evaluate(
      ({ id, panorama, minSubmitted }) => {
        const telemetry = window.__HERO_TELEMETRY__;
        let tState = null;
        try {
          tState = typeof telemetry?.getState === 'function' ? telemetry.getState() : null;
        } catch {
          tState = null;
        }
        const areaStatus = document.querySelector('[data-area-status]');
        const loading =
          typeof tState?.areaLoading === 'boolean'
            ? tState.areaLoading
            : Boolean(areaStatus && !areaStatus.hidden);

        let viewMatches = false;
        let actualView = tState?.view ?? null;
        if (tState?.view) {
          viewMatches = tState.view === id;
        } else if (panorama) {
          const btn = document.querySelector(`button[data-view="${id}"]`);
          const pressed = btn?.getAttribute('aria-pressed') === 'true';
          const viewSelect = document.querySelector('#hero-view');
          actualView = pressed ? id : viewSelect?.value || null;
          viewMatches = pressed || viewSelect?.value === id;
        } else {
          const spotSelect = document.querySelector('#hero-spot');
          actualView = spotSelect?.value || null;
          viewMatches = spotSelect?.value === id;
        }

        const totalSub = window.__BENCH__.getTotalSubmittedFrames();
        const painted = minSubmitted === null || totalSub === null || totalSub > minSubmitted;
        return { viewMatches, loading, painted, actualView };
      },
      { id: destId, panorama: isPanorama, minSubmitted: baseSubmitted },
    );

    if (check.viewMatches && !check.loading && check.painted) {
      if (stableSince === null) stableSince = Date.now();
      if (Date.now() - stableSince >= 400) {
        arrivedAt = stableSince;
        break;
      }
    } else {
      stableSince = null;
    }
    await page.waitForTimeout(100);
  }

  const finalState = await readPageState(page);
  const arrived = arrivedAt !== null;
  return {
    destination: destId,
    triggered: true,
    arrived,
    destinationVisibleMs: arrived ? Math.max(0, arrivedAt - tStart) : null,
    spinnerStuck: Boolean(finalState.areaLoading),
    timedOut: !arrived,
    actualView: finalState.actualView,
    areaLoadingAfterSettle: finalState.areaLoading,
  };
}

async function runTouchScenario(page, cdp, prof) {
  await exitTransientModes(page);
  await page.locator('.explore-toggle').click();
  await page.waitForTimeout(1000);

  if (prof !== 'phone') {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  try {
  const box = await page.evaluate(() => {
    const cv = document.querySelector('canvas');
    if (!cv) return null;
    const r = cv.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  if (!box || box.w < 40 || box.h < 40) {
    return {
      actualMode: (await readPageState(page)).actualMode,
      profile: prof,
      gestures: ['canvas-unavailable'],
      window: null,
    };
  }

  const cx = Math.round(box.x + box.w * 0.5);
  const cy = Math.round(box.y + box.h * 0.55);
  const spanX = Math.round(Math.min(140, box.w * 0.32));
  const spanY = Math.round(Math.min(120, box.h * 0.22));

  await beginBrowserWindow(page, 'touch-pan-pinch');

  // 1-finger pan strokes (left, diagonal up-right, back)
  const panStrokes = [
    { x0: cx + spanX * 0.4, y0: cy, x1: cx - spanX * 0.6, y1: cy - spanY * 0.2 },
    { x0: cx - spanX * 0.4, y0: cy + spanY * 0.3, x1: cx + spanX * 0.5, y1: cy - spanY * 0.4 },
  ];
  for (const s of panStrokes) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(s.x0), y: Math.round(s.y0), id: 1 }],
    });
    const steps = 16;
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          {
            x: Math.round(s.x0 + (s.x1 - s.x0) * f),
            y: Math.round(s.y0 + (s.y1 - s.y0) * f),
            id: 1,
          },
        ],
      });
      await page.waitForTimeout(32);
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
    await page.waitForTimeout(250);
  }

  // 2-finger pinch zoom-in then zoom-out with slight rotation
  const pinchStartHalf = Math.max(24, Math.round(spanX * 0.3));
  const pinchEndHalf = Math.max(56, Math.round(spanX * 0.8));
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: cx - pinchStartHalf, y: cy, id: 1 },
      { x: cx + pinchStartHalf, y: cy, id: 2 },
    ],
  });
  for (let i = 1; i <= 14; i++) {
    const f = i / 14;
    const half = Math.round(pinchStartHalf + (pinchEndHalf - pinchStartHalf) * f);
    const twistY = Math.round(14 * f);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: cx - half, y: cy - twistY, id: 1 },
        { x: cx + half, y: cy + twistY, id: 2 },
      ],
    });
    await page.waitForTimeout(36);
  }
  for (let i = 1; i <= 14; i++) {
    const f = i / 14;
    const half = Math.round(pinchEndHalf - (pinchEndHalf - pinchStartHalf) * f);
    const twistY = Math.round(14 * (1 - f));
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: cx - half, y: cy - twistY, id: 1 },
        { x: cx + half, y: cy + twistY, id: 2 },
      ],
    });
    await page.waitForTimeout(36);
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await page.waitForTimeout(400);

  const windowStats = await finishBrowserWindow(page);
  const modeState = await readPageState(page);
  return {
    actualMode: modeState.actualMode,
    profile: prof,
    gestures: ['1-finger-pan-x2', '2-finger-pinch-twist'],
    window: windowStats,
  };
  } finally {
    if (prof !== 'phone') {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    }
  }
}

async function runAirlinerScenario(page, flightSec, captureShots, shotBase) {
  const stateBefore = await readPageState(page);
  if (
    stateBefore.actualMode !== 'bird' &&
    stateBefore.actualMode !== 'airliner' &&
    stateBefore.actualMode !== 'flight'
  ) {
    await page.locator('[data-bird-toggle]').click();
    await page.waitForTimeout(600);
  }

  const airlinerBtn = page.locator('[data-flight-vehicle="airliner"]');
  if (!(await airlinerBtn.isVisible().catch(() => false))) {
    return {
      actualMode: (await readPageState(page)).actualMode,
      entered: false,
      entryBurst1500ms: null,
      steady: null,
      memoryBreakdown: await readMemoryBreakdown(page),
    };
  }

  // Record entryBurst1500ms starting BEFORE clicking the airliner toggle.
  await beginBrowserWindow(page, 'airliner-entry-1500ms');
  const tClick = Date.now();
  await airlinerBtn.click();
  const remainingBurstMs = Math.max(0, ENTRY_BURST_MS - (Date.now() - tClick));
  if (remainingBurstMs > 0) await page.waitForTimeout(remainingBurstMs);
  const entryBurst1500ms = await finishBrowserWindow(page);

  await page
    .waitForFunction(
      () => {
        const s = window.__HERO_TELEMETRY__?.getState?.();
        return s?.actualMode === 'airliner' || s?.flightVehicle === 'airliner';
      },
      null,
      { timeout: 6000 },
    )
    .catch(() => {});

  // Trigger descent / approach if available so steady window exercises descent & cruise.
  const approachBtn = page.locator('[data-itami-approach]');
  if (await approachBtn.isVisible().catch(() => false)) {
    await approachBtn.click().catch(() => {});
  }

  const steady = await measureDualWindow(page, 'airliner-steady', flightSec * 1000);
  const afterState = await readPageState(page);
  const memoryBreakdown = await readMemoryBreakdown(page);

  if (captureShots) {
    fs.mkdirSync(captureShots, { recursive: true });
    await page.screenshot({ path: path.join(captureShots, `${shotBase}-airliner.png`) });
  }

  return {
    actualMode: afterState.actualMode,
    entered: afterState.actualMode === 'airliner',
    entryBurst1500ms,
    steady,
    memoryBreakdown,
  };
}

async function runRoundTripScenario(page, lapsCount, restSec, routeTimeoutMs) {
  await exitTransientModes(page);
  const legsOrder = ROUND_TRIP_WAYPOINTS.slice(1); // tokyoSkytree -> sapporo -> naha -> shogunzuka
  const laps = [];

  for (let lap = 1; lap <= lapsCount; lap++) {
    const legResults = [];
    for (const destId of legsOrder) {
      await beginBrowserWindow(page, `round-trip-lap${lap}-${destId}`);
      const nav = await navigateToDestination(page, destId, routeTimeoutMs);
      const pacing = await finishBrowserWindow(page);
      legResults.push({ ...nav, pacing });
    }
    if (restSec > 0) {
      await page.waitForTimeout(restSec * 1000);
    }
    const memoryBreakdown = await readMemoryBreakdown(page);
    laps.push({
      lap,
      legs: legResults,
      estimatedGpuTotalMB: memoryBreakdown.estimatedGpuTotalMB,
      jsHeapUsedMB: memoryBreakdown.jsHeapUsedMB,
      memoryBreakdown,
    });
  }

  const growth = evaluateLapGrowth(
    laps.map((l) => ({
      lap: l.lap,
      estimatedGpuTotalMB: l.estimatedGpuTotalMB,
      jsHeapUsedMB: l.jsHeapUsedMB,
    })),
  );

  return {
    lapsRequested: lapsCount,
    restSec,
    waypoints: [...ROUND_TRIP_WAYPOINTS],
    laps,
    growth,
  };
}

async function runRoutesScenario(page, routeTimeoutMs) {
  await exitTransientModes(page);
  const cases = [];

  for (const route of LOOPING_ROUTES) {
    const setup = await navigateToDestination(page, route.from, routeTimeoutMs);
    await page.waitForTimeout(300);
    await beginBrowserWindow(page, `route-${route.from}-to-${route.to}`);
    const leg = await navigateToDestination(page, route.to, routeTimeoutMs);
    const pacing = await finishBrowserWindow(page);
    const passed = Boolean(setup.arrived && leg.arrived && !leg.spinnerStuck && !leg.timedOut);
    cases.push({
      from: route.from,
      to: route.to,
      passed,
      fromArrived: setup.arrived,
      arrived: leg.arrived,
      destinationVisibleMs: leg.destinationVisibleMs,
      spinnerStuck: leg.spinnerStuck,
      timedOut: leg.timedOut,
      areaLoadingAfterSettle: leg.areaLoadingAfterSettle,
      actualView: leg.actualView,
      pacing,
    });
  }

  const failedCount = cases.filter((c) => !c.passed).length;
  return {
    passed: failedCount === 0,
    failedCount,
    cases,
  };
}

function buildInitScriptPayload(qualityPref) {
  return {
    qualityPref,
    collectorSource: createBenchCollector.toString(),
  };
}

function installPageBenchHooks({ qualityPref, collectorSource }) {
  localStorage.setItem('kuas-map-tour-v1', '1');
  if (qualityPref) localStorage.setItem('kuas-hero-quality-v1', qualityPref);
  else localStorage.removeItem('kuas-hero-quality-v1');

  const createCollector = new Function(`return (${collectorSource});`)();
  const collector = createCollector(() => performance.now());

  let rafRunning = false;
  let rafId = 0;
  function rafLoop() {
    if (!rafRunning) return;
    collector.onRafTick(performance.now());
    rafId = requestAnimationFrame(rafLoop);
  }

  const benchApi = {
    startWindow(name) {
      collector.beginWindow(name, performance.now());
      if (!rafRunning) {
        rafRunning = true;
        rafId = requestAnimationFrame(rafLoop);
      }
    },
    stopWindow() {
      rafRunning = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      return collector.endWindow(performance.now());
    },
    getSnapshot() {
      return collector.getSnapshot();
    },
    getTotalSubmittedFrames() {
      return collector.state.submittedHooked ? collector.state.totalSubmittedFrames : null;
    },
  };
  window.__BENCH__ = benchApi;

  const handleFrameHook = (ts) => collector.onFrameSubmitted(ts, 'frame-hook');
  const handleTelemetryHook = (ts) => collector.onFrameSubmitted(ts, 'telemetry-hook');
  window.__HERO_FRAME_HOOK__ = handleFrameHook;

  // Preserve `onFrameSubmitted` even if scene.ts assigns `window.__HERO_TELEMETRY__ = { ... }`.
  let telemetryBacking = {
    onFrameSubmitted: handleTelemetryHook,
  };
  try {
    Object.defineProperty(window, '__HERO_TELEMETRY__', {
      configurable: true,
      enumerable: true,
      get() {
        return telemetryBacking;
      },
      set(next) {
        if (next && typeof next === 'object') {
          const userOnFrame = typeof next.onFrameSubmitted === 'function' ? next.onFrameSubmitted : null;
          telemetryBacking = {
            ...next,
            onFrameSubmitted(ts) {
              handleTelemetryHook(ts);
              if (userOnFrame && userOnFrame !== handleTelemetryHook) userOnFrame(ts);
            },
          };
        } else {
          telemetryBacking = { onFrameSubmitted: handleTelemetryHook };
        }
      },
    });
  } catch {
    window.__HERO_TELEMETRY__ = telemetryBacking;
  }

  document.addEventListener('hero:first-frame', () => collector.onFirstFrame(performance.now()));
  document.addEventListener('hero:ready', () => collector.onReady(performance.now()));
  document.addEventListener('hero:destination-visible', () =>
    collector.onDestinationVisible(performance.now()),
  );
  document.addEventListener('hero:frame-submitted', (ev) => {
    const detailNow = ev && typeof ev.detail?.now === 'number' ? ev.detail.now : performance.now();
    collector.onFrameSubmitted(detailNow, 'event');
  });

  const origGetCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (...args) {
    const ctx = origGetCtx.apply(this, args);
    if (ctx && (args[0] === 'webgl2' || args[0] === 'webgl')) {
      try {
        const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
        collector.state.renderer = String(
          dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER),
        );
      } catch {
        // Ignore renderer query failure.
      }
    }
    return ctx;
  };
}

async function runSingle(chromium, url, prof, opts, userDataDir, cacheState, captureShots) {
  const launchArgs = [
    '--window-position=-3000,0',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    '--enable-precise-memory-info',
  ];
  if (prof === 'rtx') launchArgs.push('--force_high_performance_gpu');

  const ctxOpt =
    prof === 'phone'
      ? {
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        }
      : { viewport: { width: 1440, height: 900 } };

  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless: false,
    args: launchArgs,
    ...ctxOpt,
  });

  await context.addInitScript(installPageBenchHooks, buildInitScriptPayload(opts.quality));

  const page = context.pages()[0] || (await context.newPage());
  const cdp = await context.newCDPSession(page);

  let bytesTotal = 0;
  let bytesReady = 0;
  let isReady = false;
  await cdp.send('Network.enable');
  cdp.on('Network.loadingFinished', (e) => {
    bytesTotal += e.encodedDataLength;
    if (!isReady) bytesReady = bytesTotal;
  });

  if (prof === 'phone') {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 60,
      downloadThroughput: 9e6 / 8,
      uploadThroughput: 1.5e6 / 8,
    });
  }

  const shotBase = opts.label || prof;
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 300000 });
  let interactiveMs = null;
  try {
    await page.waitForSelector('.explore-toggle:not([disabled])', { timeout: 300000 });
    interactiveMs = Date.now() - t0;
  } catch {
    interactiveMs = null;
  }
  isReady = true;

  await page.waitForTimeout(6000);
  const idleWindow = await measureDualWindow(page, 'idle', 8000);
  const idleState = await readPageState(page);

  if (captureShots) {
    fs.mkdirSync(captureShots, { recursive: true });
    await page.screenshot({ path: path.join(captureShots, `${shotBase}-home.png`) });
  }

  // Enter explore and walk forward (W)
  await page.locator('.explore-toggle').click();
  await page.waitForTimeout(2500);
  await page.keyboard.down('KeyW');
  const walkWindow = await measureDualWindow(page, 'walk', 6000);
  await page.keyboard.up('KeyW');
  const walkState = await readPageState(page);

  if (captureShots) {
    const streetBtn = page.locator('[data-alt-preset="street"]');
    if (await streetBtn.isVisible().catch(() => false)) {
      await streetBtn.click();
      await page.waitForTimeout(1200);
    }
    await page.screenshot({ path: path.join(captureShots, `${shotBase}-explore.png`) });
  }

  const remainingExploreMs = Math.max(0, opts.exploreSec * 1000 - 8500);
  if (remainingExploreMs > 0) {
    const chunks = Math.max(1, Math.ceil(remainingExploreMs / 5000));
    const stepMs = Math.round(remainingExploreMs / chunks);
    for (let i = 0; i < chunks; i++) {
      await page.keyboard.down('KeyW');
      await page.waitForTimeout(Math.round(stepMs * 0.7));
      await page.keyboard.up('KeyW');
      await page.waitForTimeout(Math.round(stepMs * 0.3));
    }
  }

  const memoryAfterExplore = await readMemoryBreakdown(page);

  // Bird flight: capture first 1,500 ms entry burst separately from steady-state flight!
  await beginBrowserWindow(page, 'bird-entry-1500ms');
  const tBirdClick = Date.now();
  await page.locator('[data-bird-toggle]').click();
  const remainingBirdBurst = Math.max(0, ENTRY_BURST_MS - (Date.now() - tBirdClick));
  if (remainingBirdBurst > 0) await page.waitForTimeout(remainingBirdBurst);
  const birdEntryBurst = await finishBrowserWindow(page);

  const birdSteady = await measureDualWindow(page, 'bird-steady', opts.flightSec * 1000);
  const birdState = await readPageState(page);

  if (captureShots) {
    await page.screenshot({ path: path.join(captureShots, `${shotBase}-bird.png`) });
  }

  // Optional scenarios
  let airlinerResult = null;
  if (opts.airliner) {
    airlinerResult = await runAirlinerScenario(page, opts.flightSec, captureShots, shotBase);
  }

  let touchResult = null;
  if (opts.touch) {
    touchResult = await runTouchScenario(page, cdp, prof);
  }

  let roundTripResult = null;
  if (opts.roundTripLaps > 0) {
    roundTripResult = await runRoundTripScenario(page, opts.roundTripLaps, opts.restSec, opts.routeTimeoutMs);
  }

  let routesResult = null;
  if (opts.routes) {
    routesResult = await runRoutesScenario(page, opts.routeTimeoutMs);
  }

  const finalState = await readPageState(page);
  const finalMemory = await readMemoryBreakdown(page);
  const benchSnap = await page.evaluate(() => window.__BENCH__.getSnapshot());

  await context.close();

  const segments = (benchSnap.completedWindows ?? []).map((w) => summarizeDualWindow(w));
  const primaryMemory = finalMemory.source !== 'none' ? finalMemory : memoryAfterExplore;

  return {
    label: opts.label || prof,
    prof,
    cache: cacheState,
    actualMode: finalState.actualMode,
    selectedQuality: opts.quality || finalState.presetAttr || 'auto',
    normalizedQuality: opts.normalizedQuality,
    effectiveQualityTier: finalState.effectiveQualityTier,
    renderer: benchSnap.renderer,
    firstFrameMs: benchSnap.firstFrameMs,
    readyEventMs: benchSnap.readyEventMs,
    interactiveMs,
    destinationVisibleMs: benchSnap.destinationVisibleMs,
    bytesReady,
    bytesTotal,
    MB_ready: +(bytesReady / 1e6).toFixed(1),
    MB_total: +(bytesTotal / 1e6).toFixed(1),
    submittedHookDetected: benchSnap.submittedHooked,
    dpr: finalState.dpr,
    canvasPx: finalState.canvasPx,
    jsHeapUsedMB: primaryMemory.jsHeapUsedMB,
    gpuEstimateMB: primaryMemory.estimatedGpuTotalMB,
    memoryBreakdown: primaryMemory,
    memoryAfterExplore,
    idle: { actualMode: idleState.actualMode, ...idleWindow },
    walk: { actualMode: walkState.actualMode, ...walkWindow },
    bird: {
      actualMode: birdState.actualMode,
      entryBurst1500ms: birdEntryBurst,
      steady: birdSteady,
    },
    airliner: airlinerResult,
    touch: touchResult,
    roundTrip: roundTripResult,
    routes: routesResult,
    segments,
  };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseBenchArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error('');
    console.error(formatUsage());
    process.exit(1);
  }

  if (parsed.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  const { url, prof, opts } = parsed;
  const { chromium } = loadPlaywright();

  const tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), `kuas-bench-${prof}-`));
  const results = [];
  try {
    if (opts.mode === 'cold') {
      results.push(await runSingle(chromium, url, prof, opts, tempProfileDir, 'cold', opts.screenshots));
    } else if (opts.mode === 'warm') {
      await runSingle(chromium, url, prof, opts, tempProfileDir, 'warmup', '');
      results.push(await runSingle(chromium, url, prof, opts, tempProfileDir, 'warm', opts.screenshots));
    } else {
      results.push(await runSingle(chromium, url, prof, opts, tempProfileDir, 'cold', ''));
      results.push(await runSingle(chromium, url, prof, opts, tempProfileDir, 'warm', opts.screenshots));
    }
  } finally {
    try {
      fs.rmSync(tempProfileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    } catch {
      // Windows Edge may hold a profile lock briefly after context.close(); ignore cleanup EPERM.
    }
  }

  const payload = results.length === 1 ? results[0] : results;
  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify(payload, null, 2));
  }
  console.log(JSON.stringify(payload, null, 2));
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  await main(process.argv.slice(2));
}
