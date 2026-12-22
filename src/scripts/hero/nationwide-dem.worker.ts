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

export interface NationwideUpgrade5mRequest {
  type: 'upgrade5m';
  id: number;
  z: 14;
  tx: number;
  ty: number;
  gridSegments: number;
  sxApprox: number;
  cacheLimit?: number;
}

export interface NationwideCancelRequest {
  type: 'cancel';
  id: number;
}

export interface NationwideTrimRequest {
  type: 'trim';
  maxEntries?: number;
}

export type NationwideWorkerRequest =
  | NationwideTileRequest
  | NationwideUpgrade5mRequest
  | NationwideCancelRequest
  | NationwideTrimRequest;

export interface NationwideTileReply {
  id: number;
  isUpgrade?: boolean;
  upgraded?: boolean;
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

// Reusable persistent OffscreenCanvases to avoid per-tile canvas allocations & GC churn.
let demDecodeCanvas: OffscreenCanvas | null = null;
let demDecodeCtx: OffscreenCanvasRenderingContext2D | null = null;
let photoCanvas512: OffscreenCanvas | null = null;
let photoCtx512: OffscreenCanvasRenderingContext2D | null = null;
let photoCanvas256: OffscreenCanvas | null = null;
let photoCtx256: OffscreenCanvasRenderingContext2D | null = null;

function getDemDecodeCtx(): OffscreenCanvasRenderingContext2D {
  if (!demDecodeCtx) {
    demDecodeCanvas = new OffscreenCanvas(DEM_TILE_PX, DEM_TILE_PX);
    demDecodeCtx = demDecodeCanvas.getContext('2d', { willReadFrequently: true });
    if (!demDecodeCtx) throw new Error('OffscreenCanvas 2d context unavailable for DEM decode');
  }
  return demDecodeCtx;
}

function getPhotoCanvas512(): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null {
  if (!photoCanvas512 || !photoCtx512) {
    photoCanvas512 = new OffscreenCanvas(512, 512);
    photoCtx512 = photoCanvas512.getContext('2d');
    if (!photoCtx512) {
      photoCanvas512 = null;
      return null;
    }
  }
  return { canvas: photoCanvas512, ctx: photoCtx512 };
}

function getPhotoCanvas256(): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null {
  if (!photoCanvas256 || !photoCtx256) {
    photoCanvas256 = new OffscreenCanvas(PHOTO_TILE_PX, PHOTO_TILE_PX);
    photoCtx256 = photoCanvas256.getContext('2d');
    if (!photoCtx256) {
      photoCanvas256 = null;
      return null;
    }
  }
  return { canvas: photoCanvas256, ctx: photoCtx256 };
}

function trimCache(limit = maxCacheEntries): void {
  const cap = Math.max(0, Math.round(limit));
  if (cap === 0) {
    blobCache.clear();
    demDecodeCanvas = null;
    demDecodeCtx = null;
    photoCanvas512 = null;
    photoCtx512 = null;
    photoCanvas256 = null;
    photoCtx256 = null;
    return;
  }
  while (blobCache.size > cap) {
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
 * Fetch and decode z15 5 m LiDAR/photogrammetry DEM quadrants (`dem5a_png` / `dem5b_png`)
 * for an asynchronous follow-up upgrade. Returns the decoded non-empty quadrants (or `null` if
 * aborted or if no 5 m data exists). Bounded by a short timeout so slow responses never hang.
 */
async function fetch5mQuadrants(
  tx: number,
  ty: number,
  parentSignal: AbortSignal,
): Promise<Array<{ dx: number; dy: number; heights: Float32Array }> | null> {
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
    if (parentSignal.aborted) return null;
    if (!blobs.some((b) => b !== null)) return null;

    const decoded: Array<{ dx: number; dy: number; heights: Float32Array }> = [];
    for (let i = 0; i < quads.length; i++) {
      const blob = blobs[i];
      if (!blob) continue;
      const hi = await decodeDemBlobToHeights(blob, parentSignal);
      if (!hi || parentSignal.aborted) return null;
      decoded.push({ dx: quads[i].dx, dy: quads[i].dy, heights: hi });
    }
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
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
      // Decode all 4 quadrants BEFORE touching the shared 512x512 OffscreenCanvas so concurrent
      // async jobs never interleave draws across awaits.
      const prepared: Array<{ dx: number; dy: number; bm: ImageBitmap; sx: number; sy: number; sw: number }> = [];
      try {
        for (let i = 0; i < quads.length; i++) {
          if (signal.aborted) return null;
          const q = quads[i];
          const childBlob = results[i];
          if (childBlob) {
            const bm = await createImageBitmap(childBlob);
            if (signal.aborted) {
              bm.close();
              return null;
            }
            prepared.push({ dx: q.dx, dy: q.dy, bm, sx: 0, sy: 0, sw: PHOTO_TILE_PX });
          } else {
            const fb = await fetchPhotoWithFallback(childZ, q.cx, q.cy, signal).catch(() => null);
            if (fb && !signal.aborted) {
              const bm = await createImageBitmap(fb.blob);
              if (signal.aborted) {
                bm.close();
                return null;
              }
              prepared.push({ dx: q.dx, dy: q.dy, bm, sx: fb.sx, sy: fb.sy, sw: fb.sw });
            }
          }
        }
        if (prepared.length > 0 && !signal.aborted) {
          const pair = getPhotoCanvas512();
          if (pair) {
            pair.ctx.clearRect(0, 0, 512, 512);
            for (let i = 0; i < prepared.length; i++) {
              const p = prepared[i];
              pair.ctx.drawImage(p.bm, p.sx, p.sy, p.sw, p.sw, p.dx * 256, p.dy * 256, 256, 256);
            }
            return pair.canvas.transferToImageBitmap();
          }
        }
      } finally {
        for (let i = 0; i < prepared.length; i++) {
          prepared[i].bm.close();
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
    const pair = getPhotoCanvas256();
    if (!pair) return null;
    pair.ctx.clearRect(0, 0, PHOTO_TILE_PX, PHOTO_TILE_PX);
    pair.ctx.drawImage(bm, found.sx, found.sy, found.sw, found.sw, 0, 0, PHOTO_TILE_PX, PHOTO_TILE_PX);
    return pair.canvas.transferToImageBitmap();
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

    // Fast primary path: return the 10 m DEM tile immediately without blocking on 5 m 404 probes.
    // Optional z15 5 m LiDAR upgrades run asynchronously via a follow-up `{ type: 'upgrade5m' }` job.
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

async function runUpgrade5mRequest(req: NationwideUpgrade5mRequest): Promise<void> {
  if (typeof req.cacheLimit === 'number' && Number.isFinite(req.cacheLimit) && req.cacheLimit > 0) {
    maxCacheEntries = Math.max(48, Math.min(800, Math.round(req.cacheLimit)));
    trimCache();
  }

  const controller = new AbortController();
  const { signal } = controller;
  activeJobs.set(req.id, controller);

  try {
    const quads = await fetch5mQuadrants(req.tx, req.ty, signal);
    if (signal.aborted) {
      self.postMessage({ id: req.id, isUpgrade: true, aborted: true } satisfies NationwideTileReply);
      return;
    }
    if (!quads) {
      self.postMessage({ id: req.id, isUpgrade: true, upgraded: false } satisfies NationwideTileReply);
      return;
    }

    const demUrl = `https://cyberjapandata.gsi.go.jp/xyz/dem_png/14/${req.tx}/${req.ty}.png`;
    const demBlob = await fetchCachedBlob(`dem:14/${req.tx}/${req.ty}`, demUrl, signal);
    if (!demBlob || signal.aborted) {
      self.postMessage({
        id: req.id,
        isUpgrade: true,
        ...(signal.aborted ? { aborted: true } : { upgraded: false }),
      } satisfies NationwideTileReply);
      return;
    }

    const baseHeights = await decodeDemBlobToHeights(demBlob, signal);
    if (!baseHeights || signal.aborted) {
      self.postMessage({
        id: req.id,
        isUpgrade: true,
        ...(signal.aborted ? { aborted: true } : { upgraded: false }),
      } satisfies NationwideTileReply);
      return;
    }

    let applied = 0;
    for (let i = 0; i < quads.length; i++) {
      const q = quads[i];
      const ox = q.dx * 128;
      const oy = q.dy * 128;
      const hi = q.heights;
      // Decimate in decoded metre space (never RGB-interpolated!) to preserve exact 5 m shoreline/elevation precision.
      for (let qy = 0; qy < 128; qy++) {
        const dstRow = (oy + qy) * DEM_TILE_PX + ox;
        const srcRow = qy * 2 * DEM_TILE_PX;
        for (let qx = 0; qx < 128; qx++) {
          const h5 = hi[srcRow + qx * 2];
          if (!Number.isNaN(h5)) {
            baseHeights[dstRow + qx] = h5;
            applied++;
          }
        }
      }
    }

    if (applied === 0) {
      self.postMessage({ id: req.id, isUpgrade: true, upgraded: false } satisfies NationwideTileReply);
      return;
    }

    const bounds = tileToLocalBounds(14, req.tx, req.ty);
    const classified = classifyDemHeights(baseHeights, DEM_TILE_PX);
    const isPureOcean = !classified.hasLand && classified.hasWater;
    const segs = isPureOcean ? 2 : req.gridSegments;
    const mesh = buildDemTileMeshData(classified.heights, DEM_TILE_PX, bounds, segs, req.sxApprox);

    if (signal.aborted) {
      self.postMessage({ id: req.id, isUpgrade: true, aborted: true } satisfies NationwideTileReply);
      return;
    }

    const reply: NationwideTileReply = {
      id: req.id,
      isUpgrade: true,
      upgraded: true,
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
    };
    const transfer: Transferable[] = [
      mesh.positions.buffer,
      mesh.normals.buffer,
      mesh.uvs.buffer,
      mesh.indices.buffer,
      mesh.cpuHeights.buffer,
      classified.waterMask128.buffer,
    ];
    self.postMessage(reply, { transfer });
  } catch (error) {
    if (signal.aborted) {
      self.postMessage({ id: req.id, isUpgrade: true, aborted: true } satisfies NationwideTileReply);
    } else {
      self.postMessage({
        id: req.id,
        isUpgrade: true,
        upgraded: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies NationwideTileReply);
    }
  } finally {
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
  if (data.type === 'trim') {
    trimCache(typeof data.maxEntries === 'number' && Number.isFinite(data.maxEntries) ? data.maxEntries : 0);
    return;
  }
  if (data.type === 'upgrade5m') {
    void runUpgrade5mRequest(data);
    return;
  }
  void runTileRequest(data);
};
