import * as THREE from 'three';
import {lonLat,tileXY} from '../kansai/coordinates';
import expo from '../../../public/kansai/expo-imagery/index.json';
import {M_PER_DEG_LAT,M_PER_DEG_LON,ORIGIN,toLocal,type Box} from './geo';
import {decodedTexture,releaseImageBitmapOnUpload} from './data';
import {hasFrameBudget,yieldFrameWork} from './task-yield';

export interface RegionalPhoto {photo:THREE.Texture;box:Box;raw?:boolean}
export type RegionalPhotoRadius = 1 | 2 | 3;
export interface RegionalPhotoOptions {
  radius?: RegionalPhotoRadius;
  maxZoom?: 16 | 17;
  /** Maximum camera AGL (metres) at which z17 orthophoto tiles remain active (default 220 m). */
  z17MaxAlt?: number;
  /** Zoom level already covered by a harmonized local district sheet at the target. */
  coveredZoom?: number;
  /** True while flying to a destination or orbiting a fixed landmark: never drop zoom due to camera motion. */
  prefetch?: boolean;
  /** True during continuous bird flight: throttle sheet churn and skip high-altitude z16/z17 rebuilds. */
  birdFlying?: boolean;
  /** True during airliner runway approach: keep crisp close-up orthophotos active all the way down final. */
  approach?: boolean;
  /** Optional independent world-space target for the z15 mid layer (defaults to close target x, z). */
  midTarget?: { x: number; z: number };
  /** Optional independent world-space target for the z14 wide layer (defaults to close target x, z). */
  wideTarget?: { x: number; z: number };
  /** Optional independent world-space target for the z13 far layer (defaults to close target x, z). */
  farTarget?: { x: number; z: number };
  /** Tile grid radius for the z14 wide layer (default 3 -> 7x7 = 14.1 km). */
  wideRadius?: RegionalPhotoRadius;
  /** Tile grid radius for the z13 far layer (default radius === 1 ? 2 : 3 -> 20-28 km). */
  farRadius?: RegionalPhotoRadius;
  /** Composited pixel size per tile for the z14 wide layer (default radius === 1 ? 192 : 256). */
  wideTilePx?: number;
  /** Composited pixel size per tile for the z13 far layer (default radius === 1 ? 224 : 256). */
  farTilePx?: number;
  /** Minimum camera AGL (metres) at which the `far` (z13/z12) backdrop layer is needed (default 0 = always active). */
  farMinAlt?: number;
  /** Maximum camera AGL (metres) at which the `close` (z16/z17) layer is needed (default 0 = use built-in 1650 m zoom rule). */
  closeMaxAlt?: number;
  /** Seconds an unneeded `far` or `close` layer stays resident before being disposed (default 10 s). */
  idleDisposeSec?: number;
}

export interface PhotoLayerTargets {
  close: { x: number; z: number };
  mid: { x: number; z: number };
  wide: { x: number; z: number };
  far: { x: number; z: number };
}

function clampValue(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function quantizeAhead(value: number, step: number, maxCap: number): number {
  const rounded = Math.round(value / step) * step;
  return rounded > maxCap ? Math.floor(maxCap / step) * step : rounded;
}

/**
 * Compute per-tier world-space orthophoto centers along the camera sightline so each layer
 * extends progressively further toward the horizon while keeping the camera feet strictly inside
 * the solid non-feathered core of every active sheet.
 */
export function computePhotoLayerTargets(params: {
  x: number;
  z: number;
  altitude: number;
  dirX: number;
  dirZ: number;
  dirY: number;
  destination?: { x: number; z: number };
  birdFlying?: boolean;
  closeRadius: RegionalPhotoRadius;
  midRadius: RegionalPhotoRadius;
  wideRadius: RegionalPhotoRadius;
  farRadius: RegionalPhotoRadius;
}): PhotoLayerTargets {
  if (params.destination) {
    const { x, z } = params.destination;
    return {
      close: { x, z },
      mid: { x, z },
      wide: { x, z },
      far: { x, z },
    };
  }
  const altitude = Math.max(0, params.altitude);
  const horizLen = Math.hypot(params.dirX, params.dirZ);
  const nx = horizLen > 1e-4 ? params.dirX / horizLen : 0;
  const nz = horizLen > 1e-4 ? params.dirZ / horizLen : 0;
  const pitchDown = Math.max(0.14, -params.dirY);
  const sightDist = altitude / pitchDown;

  const closeBaseMax = params.closeRadius === 1 ? 520 : params.closeRadius === 2 ? 950 : 1400;
  const midBaseMax = params.midRadius === 1 ? 700 : params.midRadius === 2 ? 1350 : 2000;
  const wideBaseMax = params.wideRadius === 1 ? 1500 : params.wideRadius === 2 ? 2800 : 4800;
  const farBaseMax = params.farRadius === 1 ? 3000 : params.farRadius === 2 ? 7500 : 11000;

  // For high-altitude overviews (ALT > 1500 m, e.g. 3–12 km over Kyoto/Kameoka), project the
  // mid/wide/far orthophoto sheets dynamically along the sightline (up to 24–38 km ahead) as
  // wide adapts to z13 (~28 km) and far adapts to z12 (~48–57 km), covering Uji, Otsu, Kusatsu,
  // and Lake Biwa without falling back to coarse 50 m/px baked ground patches.
  const highAltT = clampValue((altitude - 1500) / 1300, 0, 1);
  const superAltT = clampValue((altitude - 2800) / 4200, 0, 1);
  const highAltBoost = highAltT * highAltT * (3 - 2 * highAltT);
  const superAltBoost = superAltT * superAltT * (3 - 2 * superAltT);

  const midHighExtra = params.midRadius === 1 ? 2800 : params.midRadius === 2 ? 5600 : 9000;
  const wideHighExtra = params.wideRadius === 1 ? 4500 : params.wideRadius === 2 ? 8500 : 13200;
  const wideSuperExtra = params.wideRadius === 1 ? 2000 : params.wideRadius === 2 ? 3500 : 6000;
  const farHighExtra = params.farRadius === 1 ? 7500 : params.farRadius === 2 ? 13500 : 17000;
  const farSuperExtra = params.farRadius === 1 ? 3500 : params.farRadius === 2 ? 5500 : 10000;

  const closeMaxAhead = closeBaseMax;
  const midMaxAhead = midBaseMax + midHighExtra * superAltBoost;
  const wideMaxAhead = wideBaseMax + wideHighExtra * highAltBoost + wideSuperExtra * superAltBoost;
  const farMaxAhead = farBaseMax + farHighExtra * highAltBoost + farSuperExtra * superAltBoost;

  const closeCap = params.birdFlying ? Math.min(closeMaxAhead, 900) : closeMaxAhead;
  const midCap = params.birdFlying ? Math.min(midMaxAhead, 1400 + 4600 * superAltBoost) : midMaxAhead;
  const wideCap = params.birdFlying ? Math.min(wideMaxAhead, 3600 + 10400 * highAltBoost + 4000 * superAltBoost) : wideMaxAhead;
  const farCap = params.birdFlying ? Math.min(farMaxAhead, 7500 + 13500 * highAltBoost + 7000 * superAltBoost) : farMaxAhead;

  let closeAhead = clampValue(sightDist * 0.65, Math.min(altitude * 0.5, 250), closeCap);
  let midAhead = clampValue(sightDist * 0.85, Math.min(altitude * 0.7, 350), midCap);
  let wideAhead = clampValue(sightDist * 1.15, Math.min(altitude * 0.9, 600), wideCap);
  let farAhead = clampValue(sightDist * 1.65, Math.min(altitude * 1.1, 1200), farCap);

  if (params.birdFlying) {
    closeAhead = quantizeAhead(closeAhead, 400, closeCap);
    midAhead = quantizeAhead(midAhead, 400, midCap);
    wideAhead = quantizeAhead(wideAhead, 800, wideCap);
    farAhead = quantizeAhead(farAhead, 800, farCap);
  }
  if (midAhead < closeAhead && midCap >= closeAhead) midAhead = closeAhead;
  if (wideAhead < midAhead && wideCap >= midAhead) wideAhead = midAhead;
  if (farAhead < wideAhead && farCap >= wideAhead) farAhead = wideAhead;

  return {
    close: { x: params.x + nx * closeAhead, z: params.z + nz * closeAhead },
    mid: { x: params.x + nx * midAhead, z: params.z + nz * midAhead },
    wide: { x: params.x + nx * wideAhead, z: params.z + nz * wideAhead },
    far: { x: params.x + nx * farAhead, z: params.z + nz * farAhead },
  };
}

export interface RegionalPhotoSchedule {
  debounceSec: number;
  minIntervalSec: number;
  skipClose: boolean;
}

/** Decide orthophoto recenter debounce, cooldown, and close-sheet eligibility for current flight speed/altitude. */
export function selectRegionalPhotoSchedule(params: {
  birdFlying?: boolean;
  speedMps?: number;
  altitudeM?: number;
  prefetch?: boolean;
  approach?: boolean;
}): RegionalPhotoSchedule {
  if (params.prefetch) return { debounceSec: 0.12, minIntervalSec: 0, skipClose: false };
  if (params.approach) {
    return {
      debounceSec: 0.2,
      minIntervalSec: 0.8,
      skipClose: false,
    };
  }
  if (params.birdFlying) {
    return {
      debounceSec: 0.6,
      minIntervalSec: 2.0,
      skipClose: (params.altitudeM ?? 0) > 180,
    };
  }
  if ((params.speedMps ?? 0) > 25) {
    return { debounceSec: 0.35, minIntervalSec: 1.0, skipClose: false };
  }
  return { debounceSec: 0.12, minIntervalSec: 0, skipClose: false };
}

const TILE_PX = 256;
const DEFAULT_WORKER_CACHE_LIMIT = 420;
const DEFAULT_IDLE_DISPOSE_SEC = 10;

function normalizeCacheLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 180;
  return Math.max(32, Math.min(500, Math.round(limit)));
}

function normalizeTilePx(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TILE_PX;
  return Math.max(64, Math.min(256, Math.round(value)));
}

interface WorkerReply {
  id: number;
  count?: number;
  bitmap?: ImageBitmap;
  aborted?: boolean;
  error?: string;
}

const pendingWorkerJobs = new Map<number, { resolve: (r: WorkerReply) => void; reject: (e: Error) => void }>();
let photoWorker: Worker | null | undefined;
let photoWorkerJobId = 0;

function configurePhotoWorkerCache(limit: number): void {
  if (photoWorker) {
    photoWorker.postMessage({ type: 'config', maxCacheEntries: normalizeCacheLimit(limit) });
  }
}

function getPhotoWorker(): Worker | null {
  if (photoWorker !== undefined) return photoWorker;
  if (typeof window === 'undefined' || typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
    photoWorker = null;
    return null;
  }
  try {
    photoWorker = new Worker(new URL('./regional-photo.worker.ts', import.meta.url), { type: 'module' });
    photoWorker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      const job = pendingWorkerJobs.get(data.id);
      if (!job) {
        data.bitmap?.close();
        return;
      }
      pendingWorkerJobs.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    photoWorker.onerror = () => {
      photoWorker?.terminate();
      photoWorker = null;
      for (const job of pendingWorkerJobs.values()) job.reject(new Error('Regional photo worker stopped'));
      pendingWorkerJobs.clear();
    };
  } catch {
    photoWorker = null;
  }
  return photoWorker;
}

async function composeSheetInWorker(
  cx: number,
  cy: number,
  zoom: number,
  radius: RegionalPhotoRadius,
  signal: AbortSignal,
  tilePx = TILE_PX,
  cacheLimit = DEFAULT_WORKER_CACHE_LIMIT,
): Promise<{ count: number; bitmap: ImageBitmap | null } | null> {
  const worker = getPhotoWorker();
  if (!worker) return null;
  if (signal.aborted) return { count: 0, bitmap: null };
  const id = ++photoWorkerJobId;
  const destPx = normalizeTilePx(tilePx);
  const onAbort = () => worker.postMessage({ type: 'cancel', id });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      pendingWorkerJobs.set(id, { resolve, reject });
      worker.postMessage({ type: 'compose', id, cx, cy, zoom, radius, tilePx: destPx, cacheLimit: normalizeCacheLimit(cacheLimit) });
    });
    if (signal.aborted || reply.aborted) {
      reply.bitmap?.close();
      return { count: 0, bitmap: null };
    }
    return { count: reply.count ?? 0, bitmap: reply.bitmap ?? null };
  } catch {
    pendingWorkerJobs.delete(id);
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Fetch a GSI seamlessphoto tile, falling back to cropping the parent quadrant on 404 (e.g. open water). */
function createTileCache(initialLimit = DEFAULT_WORKER_CACHE_LIMIT) {
  let limit = normalizeCacheLimit(initialLimit);
  const blobs = new Map<string, Blob | null>();
  function trim() {
    while (blobs.size > limit) {
      const oldest = blobs.keys().next().value;
      if (oldest === undefined) break;
      blobs.delete(oldest);
    }
  }
  function setLimit(nextLimit: number) {
    limit = normalizeCacheLimit(nextLimit);
    trim();
  }
  function remember(key: string, value: Blob | null) {
    blobs.delete(key);
    blobs.set(key, value);
    trim();
  }
  async function loadBlob(zoom: number, x: number, y: number, signal: AbortSignal): Promise<Blob | null> {
    const k = `${zoom}/${x}/${y}`;
    if (blobs.has(k)) {
      const hit = blobs.get(k)!;
      remember(k, hit);
      return hit;
    }
    const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${zoom}/${x}/${y}.jpg`;
    const res = await fetch(url, { signal });
    if (res.status === 404) {
      remember(k, null);
      return null;
    }
    if (!res.ok) throw new Error('Regional aerial photo: ' + res.status);
    const blob = await res.blob();
    remember(k, blob);
    return blob;
  }
  async function drawTile(
    ctx: CanvasRenderingContext2D,
    destX: number,
    destY: number,
    destPx: number,
    zoom: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    let z = zoom, tx = x, ty = y;
    let sx = 0, sy = 0, sw = TILE_PX;
    const minZoom = Math.min(10, zoom);
    while (z >= minZoom) {
      if (signal.aborted) return false;
      const blob = await loadBlob(z, tx, ty, signal);
      if (blob) {
        if (signal.aborted) return false;
        const bitmap = await createImageBitmap(blob);
        try {
          if (!signal.aborted) ctx.drawImage(bitmap, sx, sy, sw, sw, destX, destY, destPx, destPx);
        } finally {
          bitmap.close();
        }
        return !signal.aborted;
      }
      // Step up to parent tile and narrow source crop to the matching child quadrant.
      const half = sw * 0.5;
      sx = (tx & 1) * 128 + sx * 0.5;
      sy = (ty & 1) * 128 + sy * 0.5;
      sw = half;
      tx >>= 1;
      ty >>= 1;
      z--;
    }
    return false;
  }
  return { drawTile, setLimit };
}

/**
 * Choose live close-up GSI orthophoto zoom from camera altitude and quality tier ceiling.
 * Keeps z16 (2.5 km wide at radius=2) across airport & landmark orbit altitudes (220–1650 m)
 * so wide sites stay sharp edge-to-edge instead of shrinking to a narrow 1.25 km z17 patch.
 */
export function selectRegionalPhotoZoom(height: number, fast: boolean, maxZoom: 16 | 17, prefetch = false, z17MaxAlt = 220, approach = false): number {
  if (prefetch || approach) return Math.min(maxZoom, 16);
  if (fast) return 15;
  if (height < z17MaxAlt) return maxZoom;
  if (height < 1650) return 16;
  return 15;
}

export interface BackdropPhotoZooms {
  farZoom: 12 | 13;
  wideZoom: 13 | 14;
  midZoom: 14 | 15;
}

/**
 * Adapt backdrop orthophoto zoom tiers for high-altitude overviews with hysteresis so ALT > 2800 m
 * covers ~56 km (far z12) + ~28 km (wide z13) across Uji, Otsu, Kusatsu, and Lake Biwa cleanly
 * while low/mid-altitude views (<= 2400 m) keep z13/z14/z15 detail untouched.
 */
export function selectBackdropPhotoZooms(
  altitudeM: number,
  activeFarZoom = 0,
  activeWideZoom = 0,
  activeMidZoom = 0,
): BackdropPhotoZooms {
  const highAltFar = altitudeM > 2800 || (activeFarZoom === 12 && altitudeM > 2400);
  const highAltWide = altitudeM > 2800 || (activeWideZoom === 13 && altitudeM > 2400);
  const superAltMid = altitudeM > 4500 || (activeMidZoom === 14 && altitudeM > 3900);
  return {
    farZoom: highAltFar ? 12 : 13,
    wideZoom: highAltWide ? 13 : 14,
    midZoom: superAltMid ? 14 : 15,
  };
}

interface PhotoLayerState {
  controller?: AbortController;
  active: RegionalPhoto | null;
  activeZoom: number;
  activeCx: number;
  activeCy: number;
  inFlightKey: string;
  inFlightZoom: number;
  inFlightCx: number;
  inFlightCy: number;
  inFlightPromise?: Promise<void>;
  candidate: string;
  since: number;
  retryAt: number;
  lastStartAt: number;
  lastNeededAt: number;
}

function createLayerState(): PhotoLayerState {
  return {
    active: null,
    activeZoom: 0,
    activeCx: NaN,
    activeCy: NaN,
    inFlightKey: '',
    inFlightZoom: 0,
    inFlightCx: NaN,
    inFlightCy: NaN,
    candidate: '',
    since: 0,
    retryAt: 0,
    lastStartAt: -Infinity,
    lastNeededAt: -Infinity,
  };
}

/**
 * Four-tier live orthophoto pyramid following the camera's sightline or active orbit target:
 * - `far` (z13, 5x5–7x7 tiles ≈ 20–28 km) covers distant basins and horizons ahead of oblique views.
 * - `wide` (z14, 7x7 tiles ≈ 14.1 km) fills the mid-far corridor seamlessly across district edges.
 * - `mid` (z15, 5x5–7x7 tiles ≈ 5–7 km) provides crisp regional coverage across airports and bays.
 * - `close` (z16/z17, 3x3–7x7 tiles) sharpens the foreground focus area on top of `mid`.
 */
export function regionalPhoto(
  aniso: number,
  onCloseChange: (sheet: RegionalPhoto | null) => void,
  onMidChange?: (sheet: RegionalPhoto | null) => void,
  upload?: (photo: THREE.Texture, needed: () => boolean) => Promise<void>,
  onWideChange?: (sheet: RegionalPhoto | null) => void,
  onFarChange?: (sheet: RegionalPhoto | null) => void,
) {
  let cacheLimit = DEFAULT_WORKER_CACHE_LIMIT;
  const tileCache = createTileCache(cacheLimit);
  const close = createLayerState();
  const mid = createLayerState();
  const wide = createLayerState();
  const far = createLayerState();
  let lastX = NaN, lastZ = NaN, lastTime = 0, fastUntil = 0;

  function setCacheLimit(limit: number): void {
    const normalized = normalizeCacheLimit(limit);
    cacheLimit = normalized;
    tileCache.setLimit(normalized);
    configurePhotoWorkerCache(normalized);
  }

  function toLonLat(x: number, z: number): [number, number] {
    return [ORIGIN.lon + x / M_PER_DEG_LON, ORIGIN.lat - z / M_PER_DEG_LAT];
  }

  function install(state: PhotoLayerState, sheet: RegionalPhoto | null, notify: (s: RegionalPhoto | null) => void, zoom = 0, cx = NaN, cy = NaN) {
    const previous = state.active;
    state.active = sheet;
    state.activeZoom = sheet ? zoom : 0;
    state.activeCx = sheet ? cx : NaN;
    state.activeCy = sheet ? cy : NaN;
    notify(sheet);
    previous?.photo.dispose();
  }

  function clearLayer(state: PhotoLayerState, notify: (s: RegionalPhoto | null) => void) {
    state.controller?.abort();
    state.controller = undefined;
    state.inFlightKey = state.candidate = '';
    state.inFlightZoom = 0;
    state.inFlightCx = state.inFlightCy = NaN;
    state.inFlightPromise = undefined;
    if (state.active) install(state, null, notify);
  }

  function abortPending(state: PhotoLayerState) {
    if (!state.controller && !state.inFlightKey && !state.candidate) return;
    state.controller?.abort();
    state.controller = undefined;
    state.inFlightKey = state.candidate = '';
    state.inFlightZoom = 0;
    state.inFlightCx = state.inFlightCy = NaN;
    state.inFlightPromise = undefined;
  }

  function disposeLayerIfIdle(
    state: PhotoLayerState,
    notify: (s: RegionalPhoto | null) => void,
    now: number,
    idleDisposeSec: number,
  ) {
    abortPending(state);
    if (!state.active) return;
    if (!Number.isFinite(state.lastNeededAt) || now - state.lastNeededAt > idleDisposeSec) {
      clearLayer(state, notify);
    }
  }

  function attachBitmapCleanup(photo: THREE.Texture, bitmap: ImageBitmap) {
    photo.flipY = false;
    photo.addEventListener('dispose', () => {
      if (photo.source.data === bitmap) {
        const width = bitmap.width;
        const height = bitmap.height;
        photo.source.data = { width, height };
        try { bitmap.close(); } catch { /* already closed */ }
      }
    });
    releaseImageBitmapOnUpload(photo);
  }

  async function prepare(
    state: PhotoLayerState,
    notify: (s: RegionalPhoto | null) => void,
    cx: number,
    cy: number,
    zoom: number,
    radius: RegionalPhotoRadius,
    signal: AbortSignal,
    tilePx = TILE_PX,
  ) {
    const destPx = normalizeTilePx(tilePx);
    const grid = radius * 2 + 1;
    const west = cx - radius, north = cy - radius;
    let photo: THREE.Texture | null = null;
    const workerResult = await composeSheetInWorker(cx, cy, zoom, radius, signal, destPx, cacheLimit);
    if (signal.aborted) { workerResult?.bitmap?.close(); return; }
    if (workerResult) {
      if (!workerResult.count || !workerResult.bitmap) {
        state.inFlightKey = '';
        state.inFlightZoom = 0;
        state.inFlightCx = state.inFlightCy = NaN;
        workerResult.bitmap?.close();
        return;
      }
      const bitmap = workerResult.bitmap;
      photo = new THREE.Texture(bitmap);
      attachBitmapCleanup(photo, bitmap);
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = grid * destPx;
      const context = canvas.getContext('2d')!;
      context.clearRect(0, 0, canvas.width, canvas.height);
      const tiles: { x: number; y: number }[] = [];
      for (let y = 0; y < grid; y++) for (let x = 0; x < grid; x++) tiles.push({ x, y });
      tiles.sort((a, b) => Math.hypot(a.x - radius, a.y - radius) - Math.hypot(b.x - radius, b.y - radius));
      let count = 0;
      let sliceStart = performance.now();
      async function read() {
        while (!signal.aborted && tiles.length) {
          const { x, y } = tiles.shift()!;
          if (await tileCache.drawTile(context, x * destPx, y * destPx, destPx, zoom, west + x, north + y, signal)) count++;
          const elapsed = performance.now() - sliceStart;
          if (!hasFrameBudget(elapsed)) {
            await yieldFrameWork(elapsed);
            sliceStart = performance.now();
          }
        }
      }
      const workerCount = radius >= 2 ? 6 : 4;
      const workers = Array.from({ length: workerCount }, () => read());
      await Promise.all(workers);
      if (signal.aborted) { canvas.width = canvas.height = 0; return; }
      // Keep the in-flight mark until install: clearing it here let the next update abort this sheet
      // during bitmap decode/upload and restart it forever, so it never appeared and kept costing frames.
      if (!count) {
        state.inFlightKey = '';
        state.inFlightZoom = 0;
        state.inFlightCx = state.inFlightCy = NaN;
        canvas.width = canvas.height = 0;
        return;
      }
      const bitmap = typeof createImageBitmap === 'function'
        ? await createImageBitmap(canvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).catch(() => null)
        : null;
      if (signal.aborted) { bitmap?.close(); canvas.width = canvas.height = 0; return; }
      if (bitmap) {
        canvas.width = canvas.height = 0;
        photo = new THREE.Texture(bitmap);
        attachBitmapCleanup(photo, bitmap);
      } else {
        photo = new THREE.CanvasTexture(canvas);
      }
    }
    photo.colorSpace = THREE.SRGBColorSpace;
    photo.anisotropy = aniso;
    photo.generateMipmaps = true;
    photo.minFilter = THREE.LinearMipmapLinearFilter;
    photo.needsUpdate = true;
    if (upload) {
      await upload(photo, () => !signal.aborted);
      if (signal.aborted) { photo.dispose(); return; }
      if (photo.source?.dataReady) photo.onUpdate?.(photo);
    }
    const a = lonLat(west, north, zoom), b = lonLat(west + grid, north + grid, zoom);
    const nw = toLocal(a[1], a[0]), se = toLocal(b[1], b[0]);
    state.inFlightKey = '';
    state.inFlightZoom = 0;
    state.inFlightCx = state.inFlightCy = NaN;
    install(state, { photo, box: [nw.x, nw.z, se.x, se.z], raw: true }, notify, zoom, cx, cy);
  }

  function requestLayer(
    state: PhotoLayerState,
    notify: (s: RegionalPhoto | null) => void,
    lon: number,
    lat: number,
    zoom: number,
    radius: RegionalPhotoRadius,
    now: number,
    recenterThreshold: number,
    abortThreshold: number,
    debounceSec = 0.12,
    minIntervalSec = 0,
    tilePx = TILE_PX,
  ) {
    const [cx, cy] = tileXY(lon, lat, zoom).map(Math.floor);
    const activeTileDist = state.active && state.activeZoom === zoom
      ? Math.max(Math.abs(cx - state.activeCx), Math.abs(cy - state.activeCy))
      : Infinity;
    const outOfCoverage = !state.active || activeTileDist > radius;
    const effectiveRecenter = Math.min(recenterThreshold, Math.max(1, radius - 1));
    // Keep existing crisp coverage if target is still well inside the active sheet at the same zoom.
    if (activeTileDist < effectiveRecenter) {
      state.candidate = '';
      return null;
    }
    const inFlightTileDist = state.inFlightKey && state.inFlightZoom === zoom
      ? Math.max(Math.abs(cx - state.inFlightCx), Math.abs(cy - state.inFlightCy))
      : Infinity;
    // Never abort a nearly-compatible in-flight fetch while orbiting or gently turning,
    // and never abort a covering in-flight sheet when currently out of coverage.
    if (
      state.inFlightKey &&
      state.inFlightZoom === zoom &&
      (inFlightTileDist < abortThreshold || (outOfCoverage && inFlightTileDist <= radius))
    ) {
      return state.inFlightPromise ?? null;
    }
    // During continuous flight, avoid kicking off back-to-back texture uploads while the target is still on the active sheet.
    if (!outOfCoverage && minIntervalSec > 0 && activeTileDist <= radius && now - state.lastStartAt < minIntervalSec) {
      return state.inFlightPromise ?? null;
    }
    const key = `${zoom}/${radius}/${cx}/${cy}`;
    if (state.candidate !== key) {
      if (!outOfCoverage || !state.candidate) state.since = now;
      state.candidate = key;
    }
    if (state.inFlightKey === key) return state.inFlightPromise ?? null;
    const effectiveDebounce = outOfCoverage ? Math.min(debounceSec, 0.08) : debounceSec;
    if ((effectiveDebounce > 0 && now - state.since < effectiveDebounce) || now < state.retryAt) return null;
    state.controller?.abort();
    state.controller = new AbortController();
    const signal = state.controller.signal;
    state.candidate = '';
    state.inFlightKey = key;
    state.inFlightZoom = zoom;
    state.inFlightCx = cx;
    state.inFlightCy = cy;
    state.lastStartAt = now;
    const job = prepare(state, notify, cx, cy, zoom, radius, signal, tilePx)
      .catch(() => {
        if (!signal.aborted) {
          state.inFlightKey = '';
          state.inFlightZoom = 0;
          state.inFlightCx = state.inFlightCy = NaN;
          state.retryAt = performance.now() / 1000 + 6;
        }
      })
      .finally(() => {
        if (state.inFlightPromise === job) state.inFlightPromise = undefined;
      });
    state.inFlightPromise = job;
    return job;
  }

  const update = (x: number, z: number, height: number, now: number, enabled: boolean, options: RegionalPhotoOptions = {}) => {
    if (!enabled) {
      lastX = NaN;
      clearLayer(close, onCloseChange);
      if (onMidChange) clearLayer(mid, onMidChange);
      if (onWideChange) clearLayer(wide, onWideChange);
      if (onFarChange) clearLayer(far, onFarChange);
      return;
    }
    const [lon, lat] = toLonLat(x, z);
    const [midLon, midLat] = options.midTarget ? toLonLat(options.midTarget.x, options.midTarget.z) : [lon, lat];
    const [wideLon, wideLat] = options.wideTarget ? toLonLat(options.wideTarget.x, options.wideTarget.z) : [lon, lat];
    const [farLon, farLat] = options.farTarget ? toLonLat(options.farTarget.x, options.farTarget.z) : [lon, lat];
    const radius: RegionalPhotoRadius = options.radius ?? 2;
    const midRadius: RegionalPhotoRadius = radius >= 3 ? 3 : 2;
    const wideRadius: RegionalPhotoRadius = options.wideRadius ?? 3;
    const farRadius: RegionalPhotoRadius = options.farRadius ?? (radius === 1 ? 2 : 3);
    const wideTilePx = normalizeTilePx(options.wideTilePx ?? (radius === 1 ? 192 : 256));
    const farTilePx = normalizeTilePx(options.farTilePx ?? (radius === 1 ? 224 : 256));
    const farMinAlt = Math.max(0, options.farMinAlt ?? 0);
    const closeMaxAlt = Math.max(0, options.closeMaxAlt ?? 0);
    const idleDisposeSec = Math.max(0, options.idleDisposeSec ?? DEFAULT_IDLE_DISPOSE_SEC);
    const farNeeded = farMinAlt <= 0 || height >= farMinAlt;
    const closeAltSuppressed = closeMaxAlt > 0 && height >= closeMaxAlt && !options.approach;
    const { farZoom, wideZoom, midZoom } = selectBackdropPhotoZooms(
      height,
      far.activeZoom,
      wide.activeZoom,
      mid.activeZoom,
    );
    const [w, s, e, n] = expo.bounds;
    if (lon >= w && lon <= e && lat >= s && lat <= n) {
      lastX = x; lastZ = z; lastTime = now;
      if (onFarChange) {
        if (farNeeded) {
          far.lastNeededAt = now;
          requestLayer(far, onFarChange, farLon, farLat, farZoom, farRadius, now, Math.max(1, farRadius - 1), farRadius + 1, 0.12, 0, farTilePx);
        } else {
          disposeLayerIfIdle(far, onFarChange, now, idleDisposeSec);
        }
      }
      if (onWideChange) {
        wide.lastNeededAt = now;
        requestLayer(wide, onWideChange, wideLon, wideLat, wideZoom, wideRadius, now, Math.max(1, wideRadius - 1), wideRadius + 1, 0.12, 0, wideTilePx);
      }
      if (onMidChange) {
        mid.lastNeededAt = now;
        requestLayer(mid, onMidChange, midLon, midLat, midZoom, midRadius, now, Math.max(1, midRadius - 1), midRadius + 1);
      }
      close.lastNeededAt = now;
      if (close.inFlightKey === 'expo' || (close.active && close.activeZoom === 99) || now < close.retryAt) return;
      close.controller?.abort();
      close.inFlightKey = close.candidate = 'expo';
      void decodedTexture('/kansai/expo-imagery/home.webp').then(async (photo) => {
        if (close.inFlightKey !== 'expo') { photo.dispose(); return; }
        photo.colorSpace = THREE.SRGBColorSpace;
        photo.anisotropy = aniso;
        photo.generateMipmaps = true;
        photo.minFilter = THREE.LinearMipmapLinearFilter;
        photo.needsUpdate = true;
        if (upload) {
          await upload(photo, () => close.inFlightKey === 'expo');
          if (close.inFlightKey !== 'expo') { photo.dispose(); return; }
          if (photo.source?.dataReady) photo.onUpdate?.(photo);
        }
        if (close.inFlightKey !== 'expo') { photo.dispose(); return; }
        close.inFlightKey = '';
        const nw = toLocal(n, w), se = toLocal(s, e);
        install(close, { photo, box: [nw.x, nw.z, se.x, se.z] }, onCloseChange, 99, 0, 0);
      }).catch(() => {
        if (close.inFlightKey === 'expo') {
          close.inFlightKey = '';
          close.retryAt = performance.now() / 1000 + 8;
        }
      });
      return;
    }
    const speedMps = now > lastTime && Number.isFinite(lastX)
      ? Math.hypot(x - lastX, z - lastZ) / Math.max(0.05, now - lastTime)
      : 0;
    if (now > lastTime && !options.prefetch && speedMps > 750) {
      fastUntil = now + 0.7;
    }
    lastX = x; lastZ = z; lastTime = now;
    const schedule = selectRegionalPhotoSchedule({
      birdFlying: options.birdFlying,
      speedMps,
      altitudeM: height,
      prefetch: options.prefetch,
      approach: options.approach,
    });
    const maxZoom = options.maxZoom ?? 17;
    const z17MaxAlt = options.z17MaxAlt ?? 220;
    const steadyZoom = selectRegionalPhotoZoom(height, false, maxZoom, !!options.prefetch, z17MaxAlt, !!options.approach);
    const closeZoom = selectRegionalPhotoZoom(height, now < fastUntil, maxZoom, !!options.prefetch, z17MaxAlt, !!options.approach);
    const coveredZoom = options.coveredZoom ?? 0;

    // 1. Maintain wide far (z13 at low/mid alt -> z12 ~56 km at ALT > 2800 m) and wide (z14 -> z13) live backdrops.
    //    When `farMinAlt` is set (e.g. mobile Tier 0-1), dispose an unneeded `far` layer after `idleDisposeSec` (>10 s)
    //    and re-fetch lazily once altitude climbs above `farMinAlt`.
    if (onFarChange) {
      if (farNeeded) {
        far.lastNeededAt = now;
        requestLayer(
          far,
          onFarChange,
          farLon,
          farLat,
          farZoom,
          farRadius,
          now,
          Math.max(1, farRadius - 1),
          farRadius + 1,
          schedule.debounceSec,
          schedule.minIntervalSec,
          farTilePx,
        );
      } else {
        disposeLayerIfIdle(far, onFarChange, now, idleDisposeSec);
      }
    }
    if (onWideChange) {
      wide.lastNeededAt = now;
      requestLayer(
        wide,
        onWideChange,
        wideLon,
        wideLat,
        wideZoom,
        wideRadius,
        now,
        Math.max(1, wideRadius - 1),
        wideRadius + 1,
        schedule.debounceSec,
        schedule.minIntervalSec,
        wideTilePx,
      );
    }

    // 2. Always maintain a mid-range backdrop (z15 -> z14 above 4500 m) unless a local district covers that zoom.
    if (onMidChange) {
      if (coveredZoom >= midZoom) clearLayer(mid, onMidChange);
      else {
        mid.lastNeededAt = now;
        requestLayer(
          mid,
          onMidChange,
          midLon,
          midLat,
          midZoom,
          midRadius,
          now,
          Math.max(1, midRadius - 1),
          midRadius + 1,
          schedule.debounceSec,
          schedule.minIntervalSec,
        );
      }
    }

    // 3. Load the sharper close-up sheet (z16 or z17, up to 3.5 km wide) right over the active focus area.
    if (schedule.skipClose || coveredZoom >= steadyZoom || (onMidChange && steadyZoom <= 15)) {
      clearLayer(close, onCloseChange);
      return;
    }
    if (closeAltSuppressed) {
      disposeLayerIfIdle(close, onCloseChange, now, idleDisposeSec);
      return;
    }
    // Never wipe or abort an active/in-flight close sheet during transient fast pan; pause close rebuilds until motion settles.
    if (now < fastUntil && closeZoom <= 15 && steadyZoom > 15) {
      return;
    }
    if (coveredZoom >= closeZoom || (onMidChange && closeZoom <= 15)) {
      return;
    }
    close.lastNeededAt = now;
    requestLayer(
      close,
      onCloseChange,
      lon,
      lat,
      closeZoom,
      radius,
      now,
      Math.max(1, radius - 1),
      radius,
      schedule.debounceSec,
      schedule.minIntervalSec,
    );
  };

  /** Immediately fetch & upload far (z13), wide (z14), mid (z15), and close (z16) orthophotos around a destination before teleporting there. */
  const preload = async (
    x: number,
    z: number,
    height: number,
    now: number,
    options: RegionalPhotoOptions = {},
  ): Promise<void> => {
    // Anchor velocity tracking to the preloaded destination so cutting from Kyoto to Itami
    // never triggers the fast-pan (>750 m/s) safeguard and clears the preloaded z16 sheet.
    lastX = x;
    lastZ = z;
    lastTime = now;
    fastUntil = 0;
    const [lon, lat] = toLonLat(x, z);
    const [midLon, midLat] = options.midTarget ? toLonLat(options.midTarget.x, options.midTarget.z) : [lon, lat];
    const [wideLon, wideLat] = options.wideTarget ? toLonLat(options.wideTarget.x, options.wideTarget.z) : [lon, lat];
    const [farLon, farLat] = options.farTarget ? toLonLat(options.farTarget.x, options.farTarget.z) : [lon, lat];
    const requestedRadius: RegionalPhotoRadius = options.radius ?? 2;
    const radius: RegionalPhotoRadius = requestedRadius >= 2 ? 2 : 1;
    const midRadius: RegionalPhotoRadius = 2;
    const wideRadius: RegionalPhotoRadius = options.wideRadius ?? 3;
    const farRadius: RegionalPhotoRadius = options.farRadius ?? (requestedRadius === 1 ? 2 : 3);
    const wideTilePx = normalizeTilePx(options.wideTilePx ?? (requestedRadius === 1 ? 192 : 256));
    const farTilePx = normalizeTilePx(options.farTilePx ?? (requestedRadius === 1 ? 224 : 256));
    const maxZoom = options.maxZoom ?? 17;
    const closeZoom = Math.min(maxZoom, 16);
    const coveredZoom = options.coveredZoom ?? 0;
    const farMinAlt = Math.max(0, options.farMinAlt ?? 0);
    const closeMaxAlt = Math.max(0, options.closeMaxAlt ?? 0);
    const farNeeded = farMinAlt <= 0 || height >= farMinAlt;
    const closeNeeded = closeMaxAlt <= 0 || height < closeMaxAlt || !!options.approach;
    const { farZoom, wideZoom, midZoom } = selectBackdropPhotoZooms(height);
    const jobs: Promise<void>[] = [];
    if (onFarChange && farNeeded) {
      far.lastNeededAt = now;
      const farJob = requestLayer(
        far,
        onFarChange,
        farLon,
        farLat,
        farZoom,
        farRadius,
        now,
        Math.max(1, farRadius - 1),
        farRadius + 1,
        0,
        0,
        farTilePx,
      );
      if (farJob) jobs.push(farJob);
    }
    if (onWideChange) {
      wide.lastNeededAt = now;
      const wideJob = requestLayer(
        wide,
        onWideChange,
        wideLon,
        wideLat,
        wideZoom,
        wideRadius,
        now,
        Math.max(1, wideRadius - 1),
        wideRadius + 1,
        0,
        0,
        wideTilePx,
      );
      if (wideJob) jobs.push(wideJob);
    }
    if (onMidChange && coveredZoom < midZoom) {
      mid.lastNeededAt = now;
      const midJob = requestLayer(
        mid,
        onMidChange,
        midLon,
        midLat,
        midZoom,
        midRadius,
        now,
        Math.max(1, midRadius - 1),
        midRadius + 1,
        0,
        0,
      );
      if (midJob) jobs.push(midJob);
    }
    if (closeNeeded && coveredZoom < closeZoom) {
      close.lastNeededAt = now;
      const closeJob = requestLayer(
        close,
        onCloseChange,
        lon,
        lat,
        closeZoom,
        radius,
        now,
        Math.max(1, radius - 1),
        radius,
        0,
        0,
      );
      if (closeJob) jobs.push(closeJob);
    }
    if (jobs.length) await Promise.allSettled(jobs);
  };

  const disposeIdle = (now: number, maxIdleSec = DEFAULT_IDLE_DISPOSE_SEC): void => {
    const idleSec = Math.max(0, maxIdleSec);
    if (onFarChange) disposeLayerIfIdle(far, onFarChange, now, idleSec);
    disposeLayerIfIdle(close, onCloseChange, now, idleSec);
  };

  const dispose = (): void => {
    clearLayer(close, onCloseChange);
    if (onMidChange) clearLayer(mid, onMidChange);
    if (onWideChange) clearLayer(wide, onWideChange);
    if (onFarChange) clearLayer(far, onFarChange);
  };

  return Object.assign(update, { preload, setCacheLimit, disposeIdle, dispose });
}
