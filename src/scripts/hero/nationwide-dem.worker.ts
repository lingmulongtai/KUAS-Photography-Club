import {
  WATER_MASK_SEA,
  buildDemTileMeshData,
  classifyDemHeights,
  decodeGsiDemRgb,
  tileToLocalBounds,
  type NationwideDemZoom,
} from './nationwide-dem-math.ts';

const DEM_TILE_PX = 256;
const PHOTO_TILE_PX = 256;
const UPGRADE_5M_TIMEOUT_MS = 900;

export interface NationwideTileRequest {
  type: 'tile';
  id: number;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  gridSegments: number;
  maxTexturePx: number;
  sxApprox: number;
  upgrade5m?: boolean;
  cacheLimit?: number;
}

export interface NationwideCancelRequest {
  type: 'cancel';
  id: number;
}

export type NationwideWorkerRequest = NationwideTileRequest | NationwideCancelRequest;

export interface NationwideTileReply {
  id: number;
  aborted?: boolean;
  error?: string;
  isOcean?: boolean;
  hasLand?: boolean;
  hasWater?: boolean;
  gridSegments?: number;
  minY?: number;
  maxY?: number;
  positions?: Float32Array;
  normals?: Float32Array;
  uvs?: Float32Array;
  indices?: Uint16Array | Uint32Array;
  cpuHeights?: Float32Array;
  waterMask128?: Uint8Array;
  photoBitmap?: ImageBitmap | null;
}

const activeJobs = new Map<number, AbortController>();
const blobCache = new Map<string, Blob | null>();
let maxCacheEntries = 320;

// Reusable 256x256 canvas for reading raw GSI DEM RGB pixels without per-tile canvas churn.
let demDecodeCanvas: OffscreenCanvas | null = null;
let demDecodeCtx: OffscreenCanvasRenderingContext2D | null = null;

function getDemDecodeCtx(): OffscreenCanvasRenderingContext2D {
  if (!demDecodeCtx) {
    demDecodeCanvas = new OffscreenCanvas(DEM_TILE_PX, DEM_TILE_PX);
    demDecodeCtx = demDecodeCanvas.getContext('2d', { willReadFrequently: true });
    if (!demDecodeCtx) throw new Error('OffscreenCanvas 2d context unavailable for DEM decode');
  }
  return demDecodeCtx;
}

function trimCache(): void {
  while (blobCache.size > maxCacheEntries) {
    const oldest = blobCache.keys().next().value;
    if (oldest === undefined) break;
    blobCache.delete(oldest);
  }
}

function remember(key: string, value: Blob | null): void {
  blobCache.delete(key);
  blobCache.set(key, value);
  trimCache();
}

async function fetchCachedBlob(cacheKey: string, url: string, signal: AbortSignal): Promise<Blob | null> {
  if (blobCache.has(cacheKey)) {
    const hit = blobCache.get(cacheKey)!;
    remember(cacheKey, hit);
    return hit;
  }
  const res = await fetch(url, { signal });
  if (res.status === 404) {
    remember(cacheKey, null);
    return null;
  }
  if (!res.ok) throw new Error(`GSI tile fetch ${res.status}: ${cacheKey}`);
  const blob = await res.blob();
  remember(cacheKey, blob);
  return blob;
}

async function decodeDemBlobToHeights(blob: Blob, signal: AbortSignal): Promise<Float32Array | null> {
  if (signal.aborted) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    if (signal.aborted) return null;
    const ctx = getDemDecodeCtx();
    ctx.clearRect(0, 0, DEM_TILE_PX, DEM_TILE_PX);
    ctx.drawImage(bitmap, 0, 0, DEM_TILE_PX, DEM_TILE_PX);
    const rgba = ctx.getImageData(0, 0, DEM_TILE_PX, DEM_TILE_PX).data;
    const heights = new Float32Array(DEM_TILE_PX * DEM_TILE_PX);
    for (let i = 0; i < heights.length; i++) {
      const off = i * 4;
      heights[i] = decodeGsiDemRgb(rgba[off], rgba[off + 1], rgba[off + 2]);
    }
    return heights;
  } finally {
    bitmap.close();
  }
}

async function fetch5mQuadrantBlob(x15: number, y15: number, signal: AbortSignal): Promise<Blob | null> {
  try {
    const a = await fetchCachedBlob(
      `dem5a:15/${x15}/${y15}`,
      `https://cyberjapandata.gsi.go.jp/xyz/dem5a_png/15/${x15}/${y15}.png`,
      signal,
    );
    if (a) return a;
    if (signal.aborted) return null;
    return await fetchCachedBlob(
      `dem5b:15/${x15}/${y15}`,
      `https://cyberjapandata.gsi.go.jp/xyz/dem5b_png/15/${x15}/${y15}.png`,
      signal,
    );
  } catch {
    return null;
  }
}

/**
 * Optionally overlay z15 5 m LiDAR/photogrammetry DEM (`dem5a_png` / `dem5b_png`) onto a z14 10 m height grid.
 * Bounded by a short timeout so 404s or slow responses never stall the tile.
 */
async function tryOverlay5mDem(
  baseHeights: Float32Array,
  tx: number,
  ty: number,
  parentSignal: AbortSignal,
): Promise<void> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), UPGRADE_5M_TIMEOUT_MS);
  try {
    const quads = [
      { dx: 0, dy: 0, x15: tx * 2, y15: ty * 2 },
      { dx: 1, dy: 0, x15: tx * 2 + 1, y15: ty * 2 },
      { dx: 0, dy: 1, x15: tx * 2, y15: ty * 2 + 1 },
      { dx: 1, dy: 1, x15: tx * 2 + 1, y15: ty * 2 + 1 },
    ];
    const blobs = await Promise.all(quads.map((q) => fetch5mQuadrantBlob(q.x15, q.y15, ctrl.signal)));
    if (parentSignal.aborted) return;
    for (let i = 0; i < quads.length; i++) {
      const blob = blobs[i];
      if (!blob) continue;
      const hi = await decodeDemBlobToHeights(blob, parentSignal);
      if (!hi || parentSignal.aborted) return;
      const ox = quads[i].dx * 128;
      const oy = quads[i].dy * 128;
      // Decimate in decoded metre space (never RGB-interpolated!) to preserve exact 5 m shoreline/elevation precision.
      for (let qy = 0; qy < 128; qy++) {
        const dstRow = (oy + qy) * DEM_TILE_PX + ox;
        const srcRow = qy * 2 * DEM_TILE_PX;
        for (let qx = 0; qx < 128; qx++) {
          const h5 = hi[srcRow + qx * 2];
          if (!Number.isNaN(h5)) {
            baseHeights[dstRow + qx] = h5;
          }
        }
      }
    }
  } catch {
    // 5 m upgrade is best-effort; fall back cleanly to 10 m DEM.
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

async function fetchPhotoWithFallback(
  zoom: number,
  tx: number,
  ty: number,
  signal: AbortSignal,
): Promise<{ blob: Blob; sx: number; sy: number; sw: number; exact: boolean } | null> {
  let z = zoom;
  let x = tx;
  let y = ty;
  let sx = 0;
  let sy = 0;
  let sw = PHOTO_TILE_PX;
  const minZoom = Math.min(9, zoom);

  while (z >= minZoom) {
    if (signal.aborted) return null;
    const blob = await fetchCachedBlob(
      `photo:${z}/${x}/${y}`,
      `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${z}/${x}/${y}.jpg`,
      signal,
    );
    if (blob) {
      return { blob, sx, sy, sw, exact: z === zoom };
    }
    const half = sw * 0.5;
    sx = (x & 1) * 128 + sx * 0.5;
    sy = (y & 1) * 128 + sy * 0.5;
    sw = half;
    x >>= 1;
    y >>= 1;
    z--;
  }
  return null;
}

async function buildPhotoBitmap(
  zoom: number,
  tx: number,
  ty: number,
  maxTexturePx: number,
  signal: AbortSignal,
): Promise<ImageBitmap | null> {
  if (signal.aborted) return null;

  // On High/Ultra (512 px), composite 2x2 child orthophotos at z+1 for crisp close-range detail when available.
  if (maxTexturePx >= 512 && zoom >= 12 && zoom <= 14) {
    const childZ = zoom + 1;
    const quads = [
      { dx: 0, dy: 0, cx: tx * 2, cy: ty * 2 },
      { dx: 1, dy: 0, cx: tx * 2 + 1, cy: ty * 2 },
      { dx: 0, dy: 1, cx: tx * 2, cy: ty * 2 + 1 },
      { dx: 1, dy: 1, cx: tx * 2 + 1, cy: ty * 2 + 1 },
    ];
    const results = await Promise.all(
      quads.map((q) =>
        fetchCachedBlob(
          `photo:${childZ}/${q.cx}/${q.cy}`,
          `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${childZ}/${q.cx}/${q.cy}.jpg`,
          signal,
        ).catch(() => null),
      ),
    );
    if (signal.aborted) return null;
    const anyChild = results.some((b) => b !== null);
    if (anyChild) {
      const canvas = new OffscreenCanvas(512, 512);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        let drawn = 0;
        for (let i = 0; i < quads.length; i++) {
          if (signal.aborted) return null;
          const q = quads[i];
          const childBlob = results[i];
          if (childBlob) {
            const bm = await createImageBitmap(childBlob);
            try {
              if (!signal.aborted) {
                ctx.drawImage(bm, 0, 0, PHOTO_TILE_PX, PHOTO_TILE_PX, q.dx * 256, q.dy * 256, 256, 256);
                drawn++;
              }
            } finally {
              bm.close();
            }
          } else {
            const fb = await fetchPhotoWithFallback(childZ, q.cx, q.cy, signal).catch(() => null);
            if (fb && !signal.aborted) {
              const bm = await createImageBitmap(fb.blob);
              try {
                if (!signal.aborted) {
                  ctx.drawImage(bm, fb.sx, fb.sy, fb.sw, fb.sw, q.dx * 256, q.dy * 256, 256, 256);
                  drawn++;
                }
              } finally {
                bm.close();
              }
            }
          }
        }
        if (drawn > 0 && !signal.aborted) {
          return canvas.transferToImageBitmap();
        }
      }
    }
  }

  const found = await fetchPhotoWithFallback(zoom, tx, ty, signal);
  if (!found || signal.aborted) return null;
  if (found.exact) {
    const bm = await createImageBitmap(found.blob);
    if (signal.aborted) {
      bm.close();
      return null;
    }
    return bm;
  }
  const bm = await createImageBitmap(found.blob);
  try {
    if (signal.aborted) return null;
    const outPx = PHOTO_TILE_PX;
    const canvas = new OffscreenCanvas(outPx, outPx);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bm, found.sx, found.sy, found.sw, found.sw, 0, 0, outPx, outPx);
    return canvas.transferToImageBitmap();
  } finally {
    bm.close();
  }
}

async function runTileRequest(req: NationwideTileRequest): Promise<void> {
  if (typeof req.cacheLimit === 'number' && Number.isFinite(req.cacheLimit) && req.cacheLimit > 0) {
    maxCacheEntries = Math.max(48, Math.min(800, Math.round(req.cacheLimit)));
    trimCache();
  }

  const controller = new AbortController();
  const { signal } = controller;
  activeJobs.set(req.id, controller);

  const photoCtrl = new AbortController();
  const abortPhoto = () => photoCtrl.abort();
  signal.addEventListener('abort', abortPhoto, { once: true });

  let photoBitmap: ImageBitmap | null = null;
  let photoPromise: Promise<ImageBitmap | null> | null = null;
  let transferredBitmap = false;
  try {
    const bounds = tileToLocalBounds(req.z, req.tx, req.ty);
    const demUrl = `https://cyberjapandata.gsi.go.jp/xyz/dem_png/${req.z}/${req.tx}/${req.ty}.png`;

    // Fetch DEM PNG and orthophoto JPG in parallel; abort photo early if DEM 404s (open ocean).
    const demPromise = fetchCachedBlob(`dem:${req.z}/${req.tx}/${req.ty}`, demUrl, signal);
    photoPromise = buildPhotoBitmap(req.z, req.tx, req.ty, req.maxTexturePx, photoCtrl.signal).catch(() => null);

    const demBlob = await demPromise;
    if (signal.aborted) {
      photoCtrl.abort();
      self.postMessage({ id: req.id, aborted: true } satisfies NationwideTileReply);
      return;
    }

    // Open-ocean tile: GSI dem_png returns 404 over deep water -> lightweight 2x2 sea mesh.
    if (!demBlob) {
      photoCtrl.abort();
      if (signal.aborted) {
        self.postMessage({ id: req.id, aborted: true } satisfies NationwideTileReply);
        return;
      }
      const oceanHeights = new Float32Array(4);
      const mesh = buildDemTileMeshData(oceanHeights, 2, bounds, 2, req.sxApprox);
      const waterMask128 = new Uint8Array(128 * 128);
      waterMask128.fill(WATER_MASK_SEA);
      const reply: NationwideTileReply = {
        id: req.id,
        isOcean: true,
        hasLand: false,
        hasWater: true,
        gridSegments: mesh.gridSegments,
        minY: mesh.minY,
        maxY: mesh.maxY,
        positions: mesh.positions,
        normals: mesh.normals,
        uvs: mesh.uvs,
        indices: mesh.indices,
        cpuHeights: mesh.cpuHeights,
        waterMask128,
        photoBitmap: null,
      };
      const transfer: Transferable[] = [
        mesh.positions.buffer,
        mesh.normals.buffer,
        mesh.uvs.buffer,
        mesh.indices.buffer,
        mesh.cpuHeights.buffer,
        waterMask128.buffer,
      ];
      self.postMessage(reply, { transfer });
      return;
    }

    const baseHeights = await decodeDemBlobToHeights(demBlob, signal);
    if (!baseHeights || signal.aborted) {
      photoCtrl.abort();
      self.postMessage({ id: req.id, aborted: true } satisfies NationwideTileReply);
      return;
    }

    // Optional z15 5 m LiDAR/photogrammetry upgrade for close z14 land tiles, running alongside orthophoto fetch.
    if (req.z === 14 && req.upgrade5m) {
      await tryOverlay5mDem(baseHeights, req.tx, req.ty, signal);
    }

    const classified = classifyDemHeights(baseHeights, DEM_TILE_PX);
    const isPureOcean = !classified.hasLand && classified.hasWater;
    const segs = isPureOcean ? 2 : req.gridSegments;
    const mesh = buildDemTileMeshData(classified.heights, DEM_TILE_PX, bounds, segs, req.sxApprox);

    if (isPureOcean) {
      photoCtrl.abort();
      photoBitmap = null;
    } else {
      photoBitmap = await photoPromise;
    }

    if (signal.aborted) {
      self.postMessage({ id: req.id, aborted: true } satisfies NationwideTileReply);
      return;
    }

    const reply: NationwideTileReply = {
      id: req.id,
      isOcean: isPureOcean,
      hasLand: classified.hasLand,
      hasWater: classified.hasWater,
      gridSegments: mesh.gridSegments,
      minY: mesh.minY,
      maxY: mesh.maxY,
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      indices: mesh.indices,
      cpuHeights: mesh.cpuHeights,
      waterMask128: classified.waterMask128,
      photoBitmap,
    };
    const transfer: Transferable[] = [
      mesh.positions.buffer,
      mesh.normals.buffer,
      mesh.uvs.buffer,
      mesh.indices.buffer,
      mesh.cpuHeights.buffer,
      classified.waterMask128.buffer,
    ];
    if (photoBitmap) transfer.push(photoBitmap);
    self.postMessage(reply, { transfer });
    if (photoBitmap) {
      transferredBitmap = true;
      photoBitmap = null;
    }
  } catch (error) {
    photoCtrl.abort();
    if (signal.aborted) {
      self.postMessage({ id: req.id, aborted: true } satisfies NationwideTileReply);
    } else {
      self.postMessage({
        id: req.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies NationwideTileReply);
    }
  } finally {
    if (!transferredBitmap) {
      photoCtrl.abort();
      const ownedBitmap = photoBitmap;
      photoBitmap = null;
      ownedBitmap?.close();
      if (photoPromise) {
        void photoPromise
          .then((bm) => {
            if (bm && bm !== ownedBitmap) bm.close();
          })
          .catch(() => {});
      }
    }
    signal.removeEventListener('abort', abortPhoto);
    activeJobs.delete(req.id);
  }
}

self.onmessage = ({ data }: MessageEvent<NationwideWorkerRequest>) => {
  if (data.type === 'cancel') {
    const ctrl = activeJobs.get(data.id);
    if (ctrl) {
      ctrl.abort();
      activeJobs.delete(data.id);
    }
    return;
  }
  void runTileRequest(data);
};
