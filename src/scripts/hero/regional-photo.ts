import * as THREE from 'three';
import {lonLat,tileXY} from '../kansai/coordinates';
import expo from '../../../public/kansai/expo-imagery/index.json';
import {M_PER_DEG_LAT,M_PER_DEG_LON,ORIGIN,toLocal,type Box} from './geo';
import {decodedTexture} from './data';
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
): Promise<{ count: number; bitmap: ImageBitmap | null } | null> {
  const worker = getPhotoWorker();
  if (!worker) return null;
  if (signal.aborted) return { count: 0, bitmap: null };
  const id = ++photoWorkerJobId;
  const onAbort = () => worker.postMessage({ type: 'cancel', id });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      pendingWorkerJobs.set(id, { resolve, reject });
      worker.postMessage({ type: 'compose', id, cx, cy, zoom, radius, cacheLimit: radius >= 3 ? 220 : 120 });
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
function createTileCache(limit = 180) {
  const blobs = new Map<string, Blob | null>();
  function remember(key: string, value: Blob | null) {
    blobs.delete(key);
    blobs.set(key, value);
    if (blobs.size > limit) blobs.delete(blobs.keys().next().value!);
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
    zoom: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    let z = zoom, tx = x, ty = y;
    let sx = 0, sy = 0, sw = TILE_PX;
    while (z >= 14) {
      if (signal.aborted) return false;
      const blob = await loadBlob(z, tx, ty, signal);
      if (blob) {
        if (signal.aborted) return false;
        const bitmap = await createImageBitmap(blob);
        try {
          if (!signal.aborted) ctx.drawImage(bitmap, sx, sy, sw, sw, destX, destY, TILE_PX, TILE_PX);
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
  return { drawTile };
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
  };
}

/**
 * Two-tier live orthophoto pyramid following the camera's sightline or active orbit target:
 * - `mid` (z15, 5×5 tiles ≈ 5 km × 5 km) provides wide, rock-solid regional coverage across entire
 *   airports, bays and mountain valleys without dropping to coarse base imagery while orbiting.
 * - `close` (z16/z17, 5×5 or 3×3 tiles) sharpens the foreground focus area on top of `mid`.
 */
export function regionalPhoto(
  aniso: number,
  onCloseChange: (sheet: RegionalPhoto | null) => void,
  onMidChange?: (sheet: RegionalPhoto | null) => void,
  upload?: (photo: THREE.Texture, needed: () => boolean) => Promise<void>,
) {
  const tileCache = createTileCache(320);
  const close = createLayerState();
  const mid = createLayerState();
  let lastX = NaN, lastZ = NaN, lastTime = 0, fastUntil = 0;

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

  async function prepare(
    state: PhotoLayerState,
    notify: (s: RegionalPhoto | null) => void,
    cx: number,
    cy: number,
    zoom: number,
    radius: RegionalPhotoRadius,
    signal: AbortSignal,
  ) {
    const grid = radius * 2 + 1;
    const west = cx - radius, north = cy - radius;
    let photo: THREE.Texture | null = null;
    const workerResult = await composeSheetInWorker(cx, cy, zoom, radius, signal);
    if (signal.aborted) { workerResult?.bitmap?.close(); return; }
    if (workerResult) {
      if (!workerResult.count || !workerResult.bitmap) {
        state.inFlightKey = '';
        state.inFlightZoom = 0;
        workerResult.bitmap?.close();
        return;
      }
      const bitmap = workerResult.bitmap;
      photo = new THREE.Texture(bitmap);
      photo.flipY = false;
      photo.addEventListener('dispose', () => bitmap.close());
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = grid * TILE_PX;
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
          if (await tileCache.drawTile(context, x * TILE_PX, y * TILE_PX, zoom, west + x, north + y, signal)) count++;
          const elapsed = performance.now() - sliceStart;
          if (!hasFrameBudget(elapsed)) {
            await yieldFrameWork(elapsed);
            sliceStart = performance.now();
          }
        }
      }
      const workerCount = radius >= 3 ? 6 : radius >= 2 ? 5 : 3;
      const workers = Array.from({ length: workerCount }, () => read());
      await Promise.all(workers);
      if (signal.aborted) { canvas.width = canvas.height = 0; return; }
      // Keep the in-flight mark until install: clearing it here let the next update abort this sheet
      // during bitmap decode/upload and restart it forever, so it never appeared and kept costing frames.
      if (!count) { state.inFlightKey = ''; state.inFlightZoom = 0; canvas.width = canvas.height = 0; return; }
      const bitmap = typeof createImageBitmap === 'function'
        ? await createImageBitmap(canvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).catch(() => null)
        : null;
      if (signal.aborted) { bitmap?.close(); canvas.width = canvas.height = 0; return; }
      if (bitmap) {
        canvas.width = canvas.height = 0;
        photo = new THREE.Texture(bitmap);
        photo.flipY = false;
        photo.addEventListener('dispose', () => bitmap.close());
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
    }
    const a = lonLat(west, north, zoom), b = lonLat(west + grid, north + grid, zoom);
    const nw = toLocal(a[1], a[0]), se = toLocal(b[1], b[0]);
    state.inFlightKey = '';
    state.inFlightZoom = 0;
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
  ) {
    const [cx, cy] = tileXY(lon, lat, zoom).map(Math.floor);
    const activeTileDist = state.active && state.activeZoom === zoom
      ? Math.max(Math.abs(cx - state.activeCx), Math.abs(cy - state.activeCy))
      : Infinity;
    // Keep existing crisp coverage if target is still well inside the active sheet at the same zoom.
    if (activeTileDist < recenterThreshold) {
      return null;
    }
    // Never abort a nearly-compatible in-flight fetch while orbiting or gently turning.
    if (
      state.inFlightKey &&
      state.inFlightZoom === zoom &&
      Math.max(Math.abs(cx - state.inFlightCx), Math.abs(cy - state.inFlightCy)) < abortThreshold
    ) {
      return state.inFlightPromise ?? null;
    }
    // During continuous flight, avoid kicking off back-to-back texture uploads while the target is still on the active sheet.
    if (minIntervalSec > 0 && activeTileDist <= radius && now - state.lastStartAt < minIntervalSec) {
      return state.inFlightPromise ?? null;
    }
    const key = `${zoom}/${radius}/${cx}/${cy}`;
    if (state.candidate !== key) {
      state.candidate = key;
      state.since = now;
    }
    if (state.inFlightKey === key) return state.inFlightPromise ?? null;
    if (now - state.since < debounceSec || now < state.retryAt) return null;
    state.controller?.abort();
    state.controller = new AbortController();
    const signal = state.controller.signal;
    state.inFlightKey = key;
    state.inFlightZoom = zoom;
    state.inFlightCx = cx;
    state.inFlightCy = cy;
    state.lastStartAt = now;
    const job = prepare(state, notify, cx, cy, zoom, radius, signal)
      .catch(() => {
        if (!signal.aborted) {
          state.inFlightKey = '';
          state.inFlightZoom = 0;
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
      return;
    }
    const lon = ORIGIN.lon + x / M_PER_DEG_LON, lat = ORIGIN.lat - z / M_PER_DEG_LAT;
    const radius: RegionalPhotoRadius = options.radius ?? 2;
    const midRadius: RegionalPhotoRadius = radius >= 3 ? 3 : 2;
    const [w, s, e, n] = expo.bounds;
    if (lon >= w && lon <= e && lat >= s && lat <= n) {
      if (onMidChange) requestLayer(mid, onMidChange, lon, lat, 15, midRadius, now, midRadius, midRadius + 1);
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
        if (upload) await upload(photo, () => close.inFlightKey === 'expo');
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
    const closeZoom = selectRegionalPhotoZoom(height, now < fastUntil, maxZoom, !!options.prefetch, options.z17MaxAlt ?? 220, !!options.approach);
    const coveredZoom = options.coveredZoom ?? 0;

    // 1. Always maintain a wide 5–7 km z15 mid-range backdrop unless a local district covers z15+.
    if (onMidChange) {
      if (coveredZoom >= 15) clearLayer(mid, onMidChange);
      else requestLayer(mid, onMidChange, lon, lat, 15, midRadius, now, midRadius, midRadius + 1, schedule.debounceSec, schedule.minIntervalSec);
    }

    // 2. Load the sharper close-up sheet (z16 or z17, up to 3.5 km wide) right over the active focus area.
    if (schedule.skipClose || coveredZoom >= closeZoom || (onMidChange && closeZoom <= 15)) {
      clearLayer(close, onCloseChange);
      return;
    }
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

  /** Immediately fetch & upload mid (z15) + close (z16) orthophotos around a destination before teleporting there. */
  const preload = async (
    x: number,
    z: number,
    _height: number,
    now: number,
    options: RegionalPhotoOptions = {},
  ): Promise<void> => {
    // Anchor velocity tracking to the preloaded destination so cutting from Kyoto to Itami
    // never triggers the fast-pan (>750 m/s) safeguard and clears the preloaded z16 sheet.
    lastX = x;
    lastZ = z;
    lastTime = now;
    fastUntil = 0;
    const lon = ORIGIN.lon + x / M_PER_DEG_LON;
    const lat = ORIGIN.lat - z / M_PER_DEG_LAT;
    const requestedRadius: RegionalPhotoRadius = options.radius ?? 2;
    const radius: RegionalPhotoRadius = requestedRadius >= 2 ? 2 : 1;
    const midRadius: RegionalPhotoRadius = 2;
    const maxZoom = options.maxZoom ?? 17;
    const closeZoom = Math.min(maxZoom, 16);
    const coveredZoom = options.coveredZoom ?? 0;
    const jobs: Promise<void>[] = [];
    if (onMidChange && coveredZoom < 15) {
      const midJob = requestLayer(mid, onMidChange, lon, lat, 15, midRadius, now, midRadius, midRadius + 1, 0, 0);
      if (midJob) jobs.push(midJob);
    }
    if (coveredZoom < closeZoom) {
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

  return Object.assign(update, { preload });
}
