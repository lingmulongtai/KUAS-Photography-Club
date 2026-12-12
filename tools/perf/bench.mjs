#!/usr/bin/env node
/**
 * Repeatable 3D hero benchmark harness (cold + warm) for rtx, igpu, and phone profiles.
 *
 * Usage:
 *   node tools/perf/bench.mjs <url> <profile: rtx|igpu|phone> [options]
 *
 * Options:
 *   --mode=both|cold|warm   Run cold only, warm only, or cold then warm (default: both)
 *   --label=<name>          Optional label recorded in JSON output
 *   --out=<path>            Write JSON result to file
 *   --screenshots=<dir>     Capture 3 viewpoint PNGs (home, explore, bird) during final run
 *   --quality=<auto|light|standard|high>  Optional manual quality override in localStorage
 *   --explore-sec=<n>       Seconds of explore W-walk before heap snapshot (default: 30)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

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

function parseArgs(argv) {
  const positional = [];
  const opts = {
    mode: 'both',
    label: '',
    out: '',
    screenshots: '',
    quality: '',
    exploreSec: 30,
  };
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    else if (arg.startsWith('--label=')) opts.label = arg.slice(8);
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg.startsWith('--screenshots=')) opts.screenshots = arg.slice(14);
    else if (arg.startsWith('--quality=')) opts.quality = arg.slice(10);
    else if (arg.startsWith('--explore-sec=')) opts.exploreSec = Math.max(6, Number(arg.slice(14)) || 30);
    else positional.push(arg);
  }
  const [url, prof = 'igpu'] = positional;
  if (!url || !['rtx', 'igpu', 'phone'].includes(prof)) {
    console.error('Usage: node tools/perf/bench.mjs <url> <rtx|igpu|phone> [--mode=both|cold|warm] [--label=...] [--out=...] [--screenshots=dir] [--quality=auto|light|standard|high]');
    process.exit(1);
  }
  return { url, prof, opts };
}

const { chromium } = loadPlaywright();
const { url, prof, opts } = parseArgs(process.argv.slice(2));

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

async function measureFps(page, durationMs) {
  return page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        let frames = 0;
        let worst = 0;
        let last = performance.now();
        const start = last;
        const tick = () => {
          const now = performance.now();
          const delta = now - last;
          if (frames > 0 && delta > worst) worst = delta;
          last = now;
          frames++;
          if (now - start < ms) requestAnimationFrame(tick);
          else {
            const elapsed = Math.max(1, now - start) / 1000;
            resolve({ fps: +(frames / elapsed).toFixed(1), worst: Math.round(worst) });
          }
        };
        requestAnimationFrame(tick);
      }),
    durationMs,
  );
}

async function runSingle(userDataDir, cacheState, captureShots) {
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'msedge',
    headless: false,
    args: launchArgs,
    ...ctxOpt,
  });

  await context.addInitScript((qualityPref) => {
    localStorage.setItem('kuas-map-tour-v1', '1');
    if (qualityPref) localStorage.setItem('kuas-hero-quality-v1', qualityPref);
    else localStorage.removeItem('kuas-hero-quality-v1');
    const tNav = performance.now();
    window.__BENCH__ = {
      firstFrameMs: null,
      readyEventMs: null,
      renderer: '',
    };
    document.addEventListener('hero:first-frame', () => {
      if (window.__BENCH__.firstFrameMs === null) window.__BENCH__.firstFrameMs = Math.round(performance.now() - tNav);
    });
    document.addEventListener('hero:ready', () => {
      if (window.__BENCH__.readyEventMs === null) window.__BENCH__.readyEventMs = Math.round(performance.now() - tNav);
      if (window.__BENCH__.firstFrameMs === null) window.__BENCH__.firstFrameMs = window.__BENCH__.readyEventMs;
    });
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      const ctx = origGetCtx.apply(this, args);
      if (ctx && (args[0] === 'webgl2' || args[0] === 'webgl')) {
        try {
          const dbg = ctx.getExtension('WEBGL_debug_renderer_info');
          window.__BENCH__.renderer = String(
            dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ctx.getParameter(ctx.RENDERER),
          );
        } catch {
          // Ignore renderer query failure.
        }
      }
      return ctx;
    };
  }, opts.quality);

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

  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 300000 });
  await page.waitForSelector('.explore-toggle:not([disabled])', { timeout: 300000 });
  const readySec = +((Date.now() - t0) / 1000).toFixed(2);
  isReady = true;

  await page.waitForTimeout(6000);
  const idle = await measureFps(page, 8000);

  if (captureShots) {
    fs.mkdirSync(captureShots, { recursive: true });
    await page.screenshot({ path: path.join(captureShots, `${opts.label || prof}-home.png`) });
  }

  // Enter explore and walk forward (W)
  await page.locator('.explore-toggle').click();
  await page.waitForTimeout(2500);
  await page.keyboard.down('KeyW');
  const walk = await measureFps(page, 6000);
  await page.keyboard.up('KeyW');

  if (captureShots) {
    // Drop to street level preset if available for a clear street-level comparison shot.
    const streetBtn = page.locator('[data-alt-preset="street"]');
    if (await streetBtn.isVisible().catch(() => false)) {
      await streetBtn.click();
      await page.waitForTimeout(1200);
    }
    await page.screenshot({ path: path.join(captureShots, `${opts.label || prof}-explore.png`) });
  }

  // Continue exploring up to opts.exploreSec total before sampling JS heap.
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

  const heapAfterExploreMB = await page.evaluate(() =>
    Math.round((performance.memory?.usedJSHeapSize || 0) / 1e6),
  );

  // Enter bird flight and measure FPS + worst frame.
  await page.locator('[data-bird-toggle]').click();
  await page.waitForTimeout(1500);
  const bird = await measureFps(page, 6000);

  if (captureShots) {
    await page.screenshot({ path: path.join(captureShots, `${opts.label || prof}-bird.png`) });
  }

  const info = await page.evaluate(() => {
    const cv = document.querySelector('canvas');
    const stage = document.querySelector('.stage[data-demo="hero"]');
    const tierAttr = stage?.getAttribute('data-quality-tier');
    const presetAttr = stage?.getAttribute('data-quality-preset');
    return {
      firstFrameSec: window.__BENCH__.firstFrameMs !== null ? +(window.__BENCH__.firstFrameMs / 1000).toFixed(2) : null,
      readyEventSec: window.__BENCH__.readyEventMs !== null ? +(window.__BENCH__.readyEventMs / 1000).toFixed(2) : null,
      renderer: window.__BENCH__.renderer,
      dpr: cv && cv.clientWidth ? +(cv.width / cv.clientWidth).toFixed(2) : 0,
      tier: tierAttr !== null && tierAttr !== undefined ? Number(tierAttr) : null,
      preset: presetAttr ?? null,
      canvasPx: cv ? `${cv.width}x${cv.height}` : '',
    };
  });

  await context.close();

  return {
    label: opts.label || prof,
    prof,
    cache: cacheState,
    renderer: info.renderer,
    readySec,
    firstFrameSec: info.firstFrameSec ?? readySec,
    MB_ready: +(bytesReady / 1e6).toFixed(1),
    MB_total: +(bytesTotal / 1e6).toFixed(1),
    idle,
    walk,
    bird,
    heapMB: heapAfterExploreMB,
    tier: info.tier,
    preset: info.preset,
    dpr: info.dpr,
    canvasPx: info.canvasPx,
  };
}

const tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), `kuas-bench-${prof}-`));
const results = [];
try {
  if (opts.mode === 'cold') {
    results.push(await runSingle(tempProfileDir, 'cold', opts.screenshots));
  } else if (opts.mode === 'warm') {
    await runSingle(tempProfileDir, 'warmup', '');
    results.push(await runSingle(tempProfileDir, 'warm', opts.screenshots));
  } else {
    results.push(await runSingle(tempProfileDir, 'cold', ''));
    results.push(await runSingle(tempProfileDir, 'warm', opts.screenshots));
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
