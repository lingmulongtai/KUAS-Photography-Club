const TILE_PX = 256;

interface ComposeRequest {
  type: 'compose';
  id: number;
  cx: number;
  cy: number;
  zoom: number;
  radius: 1 | 2 | 3;
  tilePx?: number;
  cacheLimit?: number;
}

interface CancelRequest {
  type: 'cancel';
  id: number;
}

interface ConfigRequest {
  type: 'config';
  maxCacheEntries: number;
}

type WorkerRequest = ComposeRequest | CancelRequest | ConfigRequest;

const activeJobs = new Map<number, AbortController>();
const blobCache = new Map<string, Blob | null>();
let maxCacheEntries = 180;

function applyCacheLimit(limit?: number) {
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    maxCacheEntries = Math.max(32, Math.min(500, Math.round(limit)));
    trimCache();
  }
}

function normalizeTilePx(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return TILE_PX;
  return Math.max(64, Math.min(256, Math.round(value)));
}

function trimCache() {
  while (blobCache.size > maxCacheEntries) {
    const oldest = blobCache.keys().next().value;
    if (oldest === undefined) break;
    blobCache.delete(oldest);
  }
}

function remember(key: string, value: Blob | null) {
  blobCache.delete(key);
  blobCache.set(key, value);
  trimCache();
}

async function loadBlob(zoom: number, x: number, y: number, signal: AbortSignal): Promise<Blob | null> {
  const k = `${zoom}/${x}/${y}`;
  if (blobCache.has(k)) {
    const hit = blobCache.get(k)!;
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
  ctx: OffscreenCanvasRenderingContext2D,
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

async function runCompose(req: ComposeRequest) {
  applyCacheLimit(req.cacheLimit);
  const controller = new AbortController();
  const { signal } = controller;
  activeJobs.set(req.id, controller);

  try {
    const tilePx = normalizeTilePx(req.tilePx);
    const grid = req.radius * 2 + 1;
    const size = grid * tilePx;
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');

    // Flip vertically during compositing so transferToImageBitmap() matches WebGL flipY=false directly.
    ctx.setTransform(1, 0, 0, -1, 0, size);

    const west = req.cx - req.radius;
    const north = req.cy - req.radius;
    const tiles: { x: number; y: number }[] = [];
    for (let y = 0; y < grid; y++) {
      for (let x = 0; x < grid; x++) tiles.push({ x, y });
    }
    tiles.sort((a, b) => Math.hypot(a.x - req.radius, a.y - req.radius) - Math.hypot(b.x - req.radius, b.y - req.radius));

    let count = 0;
    async function workerLoop() {
      while (!signal.aborted && tiles.length) {
        const next = tiles.shift()!;
        if (await drawTile(ctx!, next.x * tilePx, next.y * tilePx, tilePx, req.zoom, west + next.x, north + next.y, signal)) {
          count++;
        }
      }
    }
    const concurrency = req.radius >= 2 ? 6 : 4;
    await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

    if (signal.aborted) {
      self.postMessage({ id: req.id, aborted: true });
      return;
    }
    if (!count) {
      self.postMessage({ id: req.id, count: 0 });
      return;
    }
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ id: req.id, count, bitmap }, { transfer: [bitmap] });
  } catch (error) {
    if (signal.aborted) {
      self.postMessage({ id: req.id, aborted: true });
    } else {
      self.postMessage({ id: req.id, error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    activeJobs.delete(req.id);
  }
}

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === 'config') {
    applyCacheLimit(data.maxCacheEntries);
    return;
  }
  if (data.type === 'cancel') {
    const ctrl = activeJobs.get(data.id);
    if (ctrl) {
      ctrl.abort();
      activeJobs.delete(data.id);
    }
    return;
  }
  void runCompose(data);
};
