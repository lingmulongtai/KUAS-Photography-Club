/**
 * Web Worker for Nationwide Japan GSI `experimental_bvmap` z16 MVT tile fetching &
 * Option-B orthogonal voxel compilation.
 *
 * - Fetches `https://cyberjapandata.gsi.go.jp/xyz/experimental_bvmap/{z}/{x}/{y}.pbf`
 *   with `AbortController` cancellation.
 * - Caches raw PBF blobs and HTTP 404 empty/ocean tiles in a configurable LRU cache
 *   so empty tiles never refetch and `{ type: 'trim' }` frees memory on return to Kyoto.
 * - Packs indices directly into Uint16Array when vertexCount <= 65535 and transfers
 *   compiled typed-array buffers zero-copy back to the main thread.
 */

import {
  GSI_BVMAP_BASE_URL,
  collectCompiledTileTransferables,
  compileMvtVoxelTile,
  createExclusionMatcher,
  type CompileMvtOptions,
  type CompiledMvtVoxelTile,
  type ExclusionCircle,
  type ExclusionMatcher,
  type ExclusionObb,
  type SkylineCbd,
  type SkylineTower,
} from './nationwide-city-math.ts';

const DEFAULT_MAX_BLOB_CACHE_ENTRIES = 256;

export type NationwideCityWorkerRequest =
  | {
      type: 'init';
      cbds: SkylineCbd[];
      towers?: SkylineTower[];
      exclusionCircles?: ExclusionCircle[];
      roadExclusionCircles?: ExclusionCircle[];
      exclusionObbs?: ExclusionObb[];
      maxBlobCacheEntries?: number;
    }
  | {
      type: 'compile';
      id: number;
      x: number;
      y: number;
      zoom: number;
      gridN: number;
      elevations: Float32Array;
      baseUrl?: string;
    }
  | {
      type: 'cancel';
      id: number;
    }
  | {
      type: 'trim';
      keepEntries?: number;
    };

export type NationwideCityWorkerResponse =
  | {
      type: 'result';
      id: number;
      x: number;
      y: number;
      zoom: number;
      empty: boolean;
      tile: CompiledMvtVoxelTile | null;
    }
  | {
      type: 'cancelled';
      id: number;
    }
  | {
      type: 'error';
      id: number;
      x: number;
      y: number;
      error: string;
    };

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<NationwideCityWorkerRequest>) => void) | null;
  postMessage: (message: NationwideCityWorkerResponse, transfer?: Transferable[]) => void;
}

const scope: WorkerScopeLike | null =
  typeof self !== 'undefined' ? (self as unknown as WorkerScopeLike) : null;

let cachedCbds: SkylineCbd[] = [];
let cachedTowers: SkylineTower[] = [];
let cachedIsExcluded: ExclusionMatcher | null = null;
let cachedIsRoadExcluded: ExclusionMatcher | null = null;
let maxBlobCacheEntries = DEFAULT_MAX_BLOB_CACHE_ENTRIES;
/** LRU cache: key `z/x/y` -> raw PBF bytes, or `null` for cached HTTP 404/204 ocean/empty tile. */
const blobCache = new Map<string, Uint8Array | null>();
const inFlight = new Map<number, AbortController>();

function trimBlobCache(limit: number): void {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) {
    blobCache.clear();
    return;
  }
  while (blobCache.size > safeLimit) {
    const oldest = blobCache.keys().next().value;
    if (oldest !== undefined) blobCache.delete(oldest);
    else break;
  }
}

function lruGet(key: string): Uint8Array | null | undefined {
  if (!blobCache.has(key)) return undefined;
  const val = blobCache.get(key)!;
  blobCache.delete(key);
  blobCache.set(key, val);
  return val;
}

function lruSet(key: string, val: Uint8Array | null): void {
  if (blobCache.has(key)) blobCache.delete(key);
  blobCache.set(key, val);
  trimBlobCache(maxBlobCacheEntries);
}

async function maybeInflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === 'function') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const ab = await new Response(new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return new Uint8Array(ab);
  }
  return bytes;
}

async function handleCompile(req: Extract<NationwideCityWorkerRequest, { type: 'compile' }>): Promise<void> {
  const { id, x, y, zoom, gridN, elevations } = req;
  const key = `${zoom}/${x}/${y}`;
  const controller = new AbortController();
  inFlight.set(id, controller);

  try {
    let raw = lruGet(key);
    if (raw === undefined) {
      const base = req.baseUrl || GSI_BVMAP_BASE_URL;
      const url = `${base}/${zoom}/${x}/${y}.pbf`;
      const res = await fetch(url, { signal: controller.signal });
      if (res.status === 404 || res.status === 204) {
        lruSet(key, null);
        raw = null;
      } else if (!res.ok) {
        throw new Error(`GSI MVT ${key} HTTP ${res.status}`);
      } else {
        const ab = await res.arrayBuffer();
        const bytes = await maybeInflate(new Uint8Array(ab));
        raw = bytes.byteLength > 0 ? bytes : null;
        lruSet(key, raw);
      }
    }

    if (controller.signal.aborted) {
      scope?.postMessage({ type: 'cancelled', id });
      return;
    }

    if (!raw || raw.byteLength === 0) {
      scope?.postMessage({ type: 'result', id, x, y, zoom, empty: true, tile: null });
      return;
    }

    const compileOpts: CompileMvtOptions = {};
    if (cachedTowers.length > 0) compileOpts.skylineTowers = cachedTowers;
    if (cachedIsExcluded) compileOpts.isExcluded = cachedIsExcluded;
    if (cachedIsRoadExcluded) compileOpts.isRoadExcluded = cachedIsRoadExcluded;

    const compiled = compileMvtVoxelTile(
      raw,
      x,
      y,
      zoom,
      { n: gridN, samples: elevations },
      cachedCbds,
      compileOpts,
    );

    if (controller.signal.aborted) {
      scope?.postMessage({ type: 'cancelled', id });
      return;
    }

    const empty =
      compiled.buildingCount === 0 &&
      compiled.ribbons.triangleCount === 0 &&
      compiled.water.triangleCount === 0;
    if (empty) {
      scope?.postMessage({ type: 'result', id, x, y, zoom, empty: true, tile: null });
      return;
    }

    const transfer = collectCompiledTileTransferables(compiled);
    scope?.postMessage({ type: 'result', id, x, y, zoom, empty: false, tile: compiled }, transfer);
  } catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      scope?.postMessage({ type: 'cancelled', id });
      return;
    }
    scope?.postMessage({
      type: 'error',
      id,
      x,
      y,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (inFlight.get(id) === controller) {
      inFlight.delete(id);
    }
  }
}

if (scope) {
  scope.onmessage = ({ data }: MessageEvent<NationwideCityWorkerRequest>) => {
    if (!data) return;
    if (data.type === 'init') {
      cachedCbds = Array.isArray(data.cbds) ? data.cbds : [];
      cachedTowers = Array.isArray(data.towers) ? data.towers : [];
      if (typeof data.maxBlobCacheEntries === 'number' && Number.isFinite(data.maxBlobCacheEntries)) {
        maxBlobCacheEntries = Math.max(16, Math.min(512, Math.round(data.maxBlobCacheEntries)));
        trimBlobCache(maxBlobCacheEntries);
      }
      if (
        data.exclusionCircles !== undefined ||
        data.roadExclusionCircles !== undefined ||
        data.exclusionObbs !== undefined
      ) {
        const circles = Array.isArray(data.exclusionCircles) ? data.exclusionCircles : [];
        const roadCircles = Array.isArray(data.roadExclusionCircles) ? data.roadExclusionCircles : circles;
        const obbs = Array.isArray(data.exclusionObbs) ? data.exclusionObbs : [];
        cachedIsExcluded =
          circles.length > 0 || obbs.length > 0
            ? createExclusionMatcher(circles, obbs)
            : null;
        cachedIsRoadExcluded =
          roadCircles.length > 0 || obbs.length > 0
            ? createExclusionMatcher(roadCircles, obbs)
            : null;
      }
      return;
    }
    if (data.type === 'trim') {
      trimBlobCache(typeof data.keepEntries === 'number' ? data.keepEntries : 0);
      return;
    }
    if (data.type === 'cancel') {
      const ctrl = inFlight.get(data.id);
      if (ctrl) {
        ctrl.abort();
        inFlight.delete(data.id);
      }
      return;
    }
    if (data.type === 'compile') {
      void handleCompile(data);
    }
  };
}
