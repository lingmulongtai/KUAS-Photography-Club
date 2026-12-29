import * as THREE from 'three';

const BYTES_PER_MIB = 1024 * 1024;
const MIPMAP_CHAIN_MULTIPLIER = 4 / 3;
const BUDGET_30FPS_MS = 1000 / 30;
const MONOTONIC_EPSILON = 1e-6;

/** Per-subsystem residency and GPU/CPU memory telemetry snapshot. */
export interface SubsystemMemorySnapshot {
  terrainTiles: number;
  cityTiles: number;
  buildingMeshes: number;
  treeChunks: number | null;
  workerCacheEntries: number | null;
  pendingRequests: number;
  estimatedGpuGeometryMB: number;
  estimatedGpuTextureMB: number;
  estimatedGpuRenderTargetMB?: number;
  estimatedGpuTotalMB: number;
  jsHeapUsedMB: number | null;
  processMemoryMB: number | null;
  drawCallsTotal: number;
  trianglesTotal: number;
  rendererInfo?: { geometries: number; textures: number } | null;
}

/** Percentile and hitch breakdown computed strictly from measured frame intervals. */
export interface FramePercentileSummary {
  count: number;
  avgFps: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  over33ms: number;
  over50ms: number;
  over100ms: number;
  over250ms: number;
}

/** Resident memory sample recorded after resting at the origin on a round-trip lap. */
export interface RoundTripLapSnapshot {
  lap: number;
  estimatedGpuTotalMB: number;
  jsHeapUsedMB: number | null;
}

/** Growth & monotonic-leak evaluation across round-trip soak laps. */
export interface RoundTripGrowthReport {
  lapCount: number;
  baselineLap: number | null;
  finalLap: number | null;
  baselineGpuMB: number | null;
  finalGpuMB: number | null;
  gpuDeltaMB: number | null;
  gpuGrowthRatio: number | null;
  gpuGrowthPercent: number | null;
  monotonicGpuGrowth: boolean;
  baselineJsHeapMB: number | null;
  finalJsHeapMB: number | null;
  jsHeapDeltaMB: number | null;
  jsHeapGrowthRatio: number | null;
  jsHeapGrowthPercent: number | null;
  monotonicJsHeapGrowth: boolean;
  targetMaxGrowthRatio: number;
  withinTarget: boolean | null;
}

/** Summary returned by recursive Object3D GPU accounting. */
export interface ObjectGpuBytesSummary {
  geometryBytes: number;
  textureBytes: number;
  totalBytes: number;
  meshCount: number;
  textureCount: number;
}

/** Live navigation/quality state exposed via window.__HERO_TELEMETRY__.getState(). */
export interface HeroTelemetryState {
  actualMode?: string | null;
  view?: string | null;
  flightVehicle?: 'eagle' | 'airliner' | 'cat' | 'car' | null;
  flightCameraMode?: string | null;
  cameraOrbitYaw?: number | null;
  cameraOrbitPitch?: number | null;
  cameraDistScale?: number | null;
  cameraZoomScale?: number | null;
  cameraFov?: number | null;
  selectedQuality?: string | null;
  effectiveQualityTier?: number | null;
  areaLoading?: boolean;
  drawCallsTotal?: number | null;
  trianglesTotal?: number | null;
}

/** Shared browser telemetry hook contract consumed by tools/perf/bench.mjs and wired by scene.ts. */
export interface HeroTelemetryHook {
  onFrameSubmitted?: (nowMs?: number) => void;
  getMemorySnapshot?: () => SubsystemMemorySnapshot;
  getState?: () => HeroTelemetryState;
}

interface CompressedBlockSpec {
  blockW: number;
  blockH: number;
  bytesPerBlock: number;
  pvrtcBpp?: 2 | 4;
}

const COMPRESSED_BLOCK_SPECS = new Map<number, CompressedBlockSpec>([
  // S3TC / BC1-BC3
  [THREE.RGB_S3TC_DXT1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.RGBA_S3TC_DXT1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.RGBA_S3TC_DXT3_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  [THREE.RGBA_S3TC_DXT5_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  // RGTC / BC4-BC5
  [THREE.RED_RGTC1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.SIGNED_RED_RGTC1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.RED_GREEN_RGTC2_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  [THREE.SIGNED_RED_GREEN_RGTC2_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  // BPTC / BC6H-BC7
  [THREE.RGBA_BPTC_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  [THREE.RGB_BPTC_SIGNED_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  [THREE.RGB_BPTC_UNSIGNED_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  // ETC1 / ETC2 / EAC
  [THREE.RGB_ETC1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.RGB_ETC2_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8 }],
  [THREE.RGBA_ETC2_EAC_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  // PVRTC
  [THREE.RGB_PVRTC_4BPPV1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8, pvrtcBpp: 4 }],
  [THREE.RGBA_PVRTC_4BPPV1_Format, { blockW: 4, blockH: 4, bytesPerBlock: 8, pvrtcBpp: 4 }],
  [THREE.RGB_PVRTC_2BPPV1_Format, { blockW: 8, blockH: 4, bytesPerBlock: 8, pvrtcBpp: 2 }],
  [THREE.RGBA_PVRTC_2BPPV1_Format, { blockW: 8, blockH: 4, bytesPerBlock: 8, pvrtcBpp: 2 }],
  // ASTC (all ASTC block footprints are 16 bytes per block)
  [THREE.RGBA_ASTC_4x4_Format, { blockW: 4, blockH: 4, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_5x4_Format, { blockW: 5, blockH: 4, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_5x5_Format, { blockW: 5, blockH: 5, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_6x5_Format, { blockW: 6, blockH: 5, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_6x6_Format, { blockW: 6, blockH: 6, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_8x5_Format, { blockW: 8, blockH: 5, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_8x6_Format, { blockW: 8, blockH: 6, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_8x8_Format, { blockW: 8, blockH: 8, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_10x5_Format, { blockW: 10, blockH: 5, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_10x6_Format, { blockW: 10, blockH: 6, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_10x8_Format, { blockW: 10, blockH: 8, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_10x10_Format, { blockW: 10, blockH: 10, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_12x10_Format, { blockW: 12, blockH: 10, bytesPerBlock: 16 }],
  [THREE.RGBA_ASTC_12x12_Format, { blockW: 12, blockH: 12, bytesPerBlock: 16 }],
]);

/** Convert raw bytes to MiB rounded to 2 decimal places. */
export function bytesToMB(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return +(bytes / BYTES_PER_MIB).toFixed(2);
}

/** Read Chromium's performance.memory.usedJSHeapSize in MiB, or strictly null when unavailable. */
export function readJsHeapUsedMB(
  perf: { memory?: { usedJSHeapSize?: number } } | null | undefined =
    typeof performance !== 'undefined'
      ? (performance as unknown as { memory?: { usedJSHeapSize?: number } })
      : null,
): number | null {
  const used = perf?.memory?.usedJSHeapSize;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  return bytesToMB(used);
}

function accountBufferAttribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | THREE.GLBufferAttribute | null | undefined,
  seenBuffers: Set<ArrayBufferLike>,
  seenReleasedTargets: Set<object>,
): number {
  if (!attr) return 0;
  if ((attr as { isGLBufferAttribute?: boolean }).isGLBufferAttribute) {
    const glAttr = attr as THREE.GLBufferAttribute;
    if (seenReleasedTargets.has(glAttr)) return 0;
    seenReleasedTargets.add(glAttr);
    return Math.max(0, glAttr.count) * Math.max(1, glAttr.itemSize) * Math.max(1, glAttr.elementSize);
  }
  const isInterleaved =
    attr instanceof THREE.InterleavedBufferAttribute ||
    Boolean((attr as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute);
  const target = isInterleaved
    ? (attr as THREE.InterleavedBufferAttribute).data
    : (attr as THREE.BufferAttribute);
  if (!target) return 0;
  const arr = target.array as ArrayBufferView & { BYTES_PER_ELEMENT?: number } | undefined;
  if (arr && arr.byteLength > 0 && arr.buffer) {
    if (seenBuffers.has(arr.buffer)) return 0;
    seenBuffers.add(arr.buffer);
    return arr.buffer.byteLength;
  }
  // Post-upload released static attributes replace `array` with a shared zero-length sentinel
  // while keeping `count`, `itemSize`/`stride`, and TypedArray `BYTES_PER_ELEMENT` intact.
  const count = target.count ?? 0;
  if (count <= 0 || seenReleasedTargets.has(target)) return 0;
  seenReleasedTargets.add(target);
  const bpe = arr?.BYTES_PER_ELEMENT ?? 4;
  const width = isInterleaved
    ? (target as THREE.InterleavedBuffer).stride
    : (target as THREE.BufferAttribute).itemSize;
  return count * Math.max(1, width) * bpe;
}

/**
 * Estimate GPU vertex/index buffer bytes for a BufferGeometry.
 * Counts each unique ArrayBuffer (via `seenBuffers`) at most once so shared buffers
 * across interleaved, indexed, or instanced geometries are never double-counted.
 */
export function estimateGeometryBytes(
  geo: THREE.BufferGeometry | null | undefined,
  seenBuffers?: Set<ArrayBufferLike>,
  seenReleasedTargets?: Set<object>,
): number {
  if (!geo) return 0;
  const buffers = seenBuffers ?? new Set<ArrayBufferLike>();
  const releasedTargets = seenReleasedTargets ?? new Set<object>();
  let total = 0;

  if (geo.index) {
    total += accountBufferAttribute(geo.index, buffers, releasedTargets);
  }
  for (const attr of Object.values(geo.attributes)) {
    total += accountBufferAttribute(attr, buffers, releasedTargets);
  }
  if (geo.morphAttributes) {
    for (const morphList of Object.values(geo.morphAttributes)) {
      if (!Array.isArray(morphList)) continue;
      for (const morphAttr of morphList) {
        total += accountBufferAttribute(morphAttr, buffers, releasedTargets);
      }
    }
  }
  return total;
}

/** Estimate the GPU byte footprint of a single block-compressed mip level. */
export function estimateCompressedMipBytes(width: number, height: number, format: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  const spec = COMPRESSED_BLOCK_SPECS.get(format);
  if (spec?.pvrtcBpp === 4) {
    return (Math.max(width, 8) * Math.max(height, 8) * 4) / 8;
  }
  if (spec?.pvrtcBpp === 2) {
    return (Math.max(width, 16) * Math.max(height, 8) * 2) / 8;
  }
  const blockW = spec?.blockW ?? 4;
  const blockH = spec?.blockH ?? 4;
  const bytesPerBlock = spec?.bytesPerBlock ?? 16;
  return Math.ceil(width / blockW) * Math.ceil(height / blockH) * bytesPerBlock;
}

function estimateCompressedMipChainBytes(width: number, height: number, format: number, mipmapped: boolean): number {
  if (width <= 0 || height <= 0) return 0;
  if (!mipmapped) return estimateCompressedMipBytes(width, height, format);
  let total = 0;
  let w = Math.max(1, Math.floor(width));
  let h = Math.max(1, Math.floor(height));
  while (true) {
    total += estimateCompressedMipBytes(w, h, format);
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  return total;
}

function bytesPerUncompressedPixel(format: number, type: number): number {
  if (type === THREE.UnsignedShort4444Type || type === THREE.UnsignedShort5551Type) return 2;
  if (type === THREE.UnsignedInt248Type) return 4;

  let componentBytes = 1;
  switch (type) {
    case THREE.UnsignedByteType:
    case THREE.ByteType:
      componentBytes = 1;
      break;
    case THREE.UnsignedShortType:
    case THREE.ShortType:
    case THREE.HalfFloatType:
      componentBytes = 2;
      break;
    case THREE.UnsignedIntType:
    case THREE.IntType:
    case THREE.FloatType:
      componentBytes = 4;
      break;
    default:
      componentBytes = 1;
      break;
  }

  if (format === THREE.DepthFormat) {
    return type === THREE.UnsignedShortType ? 2 : 4;
  }
  if (format === THREE.DepthStencilFormat) {
    return type === THREE.FloatType ? 8 : 4;
  }

  let channels = 4;
  switch (format) {
    case THREE.RedFormat:
    case THREE.RedIntegerFormat:
    case THREE.AlphaFormat:
      channels = 1;
      break;
    case THREE.RGFormat:
    case THREE.RGIntegerFormat:
      channels = 2;
      break;
    case THREE.RGBFormat:
    case THREE.RGBIntegerFormat:
      channels = 3;
      break;
    case THREE.RGBAFormat:
    case THREE.RGBAIntegerFormat:
    default:
      channels = 4;
      break;
  }
  return channels * componentBytes;
}

interface ImageLike {
  width?: number;
  height?: number;
  depth?: number;
  videoWidth?: number;
  videoHeight?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  data?: ArrayBufferView;
}

function imageDimensions(img: ImageLike | null | undefined): { width: number; height: number; depth: number } {
  if (!img) return { width: 0, height: 0, depth: 1 };
  const width = img.width || img.videoWidth || img.naturalWidth || 0;
  const height = img.height || img.videoHeight || img.naturalHeight || 0;
  const depth = typeof img.depth === 'number' && img.depth > 1 ? img.depth : 1;
  return { width, height, depth };
}

function isMipmapMinFilter(filter: number): boolean {
  return (
    filter === THREE.LinearMipmapLinearFilter ||
    filter === THREE.LinearMipmapNearestFilter ||
    filter === THREE.NearestMipmapLinearFilter ||
    filter === THREE.NearestMipmapNearestFilter
  );
}

/**
 * Estimate GPU texture memory footprint in bytes.
 * Accounts for CompressedTexture mipmaps (both populated CPU mip arrays and mip chains whose CPU
 * arrays were released after upload via `releaseCompressedMipmapsOnUpload`) as well as uncompressed
 * 2D, array, 3D, and cube textures using format, type, and mipmap status.
 */
export function estimateTextureBytes(
  tex: THREE.Texture | null | undefined,
  seenTextures?: Set<THREE.Texture>,
): number {
  if (!tex) return 0;
  if (seenTextures) {
    if (seenTextures.has(tex)) return 0;
    seenTextures.add(tex);
  }

  const isCompressed =
    tex instanceof THREE.CompressedTexture ||
    Boolean((tex as { isCompressedTexture?: boolean }).isCompressedTexture) ||
    COMPRESSED_BLOCK_SPECS.has(tex.format);

  if (isCompressed) {
    const img = tex.image as ImageLike | undefined;
    const depth = typeof img?.depth === 'number' && img.depth > 1 ? img.depth : 1;
    const mipmaps = (tex as THREE.CompressedTexture).mipmaps;
    if (Array.isArray(mipmaps) && mipmaps.length > 0) {
      let total = 0;
      for (const mip of mipmaps) {
        if (!mip) continue;
        const dataBytes = mip.data?.byteLength ?? 0;
        if (dataBytes > 0) {
          total += dataBytes;
        } else if (mip.width > 0 && mip.height > 0) {
          total += estimateCompressedMipBytes(mip.width, mip.height, tex.format) * depth;
        }
      }
      if (total > 0) return total;
    }
    const { width, height } = imageDimensions(img);
    if (width <= 0 || height <= 0) return 0;
    const mipmapped = Boolean(tex.generateMipmaps) || isMipmapMinFilter(tex.minFilter);
    return estimateCompressedMipChainBytes(width, height, tex.format, mipmapped) * depth;
  }

  const bpp = bytesPerUncompressedPixel(tex.format, tex.type);
  const rawImage = tex.image as ImageLike | ImageLike[] | null | undefined;
  const explicitMips = Array.isArray(tex.mipmaps) && tex.mipmaps.length > 1;

  if (Array.isArray(rawImage)) {
    let total = 0;
    for (const face of rawImage) {
      const { width, height, depth } = imageDimensions(face);
      if (width <= 0 || height <= 0) continue;
      const mipmapped = (width > 1 || height > 1) && (explicitMips || Boolean(tex.generateMipmaps));
      total += Math.round(width * height * depth * bpp * (mipmapped ? MIPMAP_CHAIN_MULTIPLIER : 1));
    }
    return total;
  }

  let { width, height, depth } = imageDimensions(rawImage);
  if ((width <= 0 || height <= 0) && Array.isArray(tex.mipmaps) && tex.mipmaps.length > 0) {
    const mip0 = tex.mipmaps[0] as ImageLike | undefined;
    ({ width, height, depth } = imageDimensions(mip0));
  }
  if (width <= 0 || height <= 0) return 0;

  const mipmapped = (width > 1 || height > 1) && (explicitMips || Boolean(tex.generateMipmaps));
  return Math.round(width * height * depth * bpp * (mipmapped ? MIPMAP_CHAIN_MULTIPLIER : 1));
}

function collectMaterialTextures(
  material: THREE.Material | null | undefined,
  seenTextures: Set<THREE.Texture>,
): { bytes: number; count: number } {
  if (!material) return { bytes: 0, count: 0 };
  let bytes = 0;
  let count = 0;
  const visit = (value: unknown) => {
    if (!(value instanceof THREE.Texture) || seenTextures.has(value)) return;
    bytes += estimateTextureBytes(value, seenTextures);
    count++;
  };
  for (const value of Object.values(material)) {
    visit(value);
  }
  if (material instanceof THREE.ShaderMaterial && material.uniforms) {
    for (const uniform of Object.values(material.uniforms)) {
      const val = uniform?.value;
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else {
        visit(val);
      }
    }
  }
  return { bytes, count };
}

/** Recursively estimate deduplicated GPU geometry and texture bytes for an Object3D subtree. */
export function estimateObjectGpuBytes(
  root: THREE.Object3D | null | undefined,
  seenBuffers: Set<ArrayBufferLike> = new Set<ArrayBufferLike>(),
  seenTextures: Set<THREE.Texture> = new Set<THREE.Texture>(),
): ObjectGpuBytesSummary {
  if (!root) {
    return { geometryBytes: 0, textureBytes: 0, totalBytes: 0, meshCount: 0, textureCount: 0 };
  }
  const seenGeometries = new Set<THREE.BufferGeometry>();
  const releasedTargets = new Set<object>();
  let geometryBytes = 0;
  let textureBytes = 0;
  let meshCount = 0;
  let textureCount = 0;

  root.traverse((obj) => {
    const maybeMesh = obj as THREE.Mesh & {
      instanceMatrix?: THREE.InstancedBufferAttribute | null;
      instanceColor?: THREE.InstancedBufferAttribute | null;
    };
    const geo = maybeMesh.geometry;
    if (geo instanceof THREE.BufferGeometry) {
      meshCount++;
      if (!seenGeometries.has(geo)) {
        seenGeometries.add(geo);
        geometryBytes += estimateGeometryBytes(geo, seenBuffers, releasedTargets);
      }
    }
    if (maybeMesh.instanceMatrix) {
      geometryBytes += accountBufferAttribute(maybeMesh.instanceMatrix, seenBuffers, releasedTargets);
    }
    if (maybeMesh.instanceColor) {
      geometryBytes += accountBufferAttribute(maybeMesh.instanceColor, seenBuffers, releasedTargets);
    }
    const mat = maybeMesh.material;
    if (mat) {
      const materials = Array.isArray(mat) ? mat : [mat];
      for (const m of materials) {
        const res = collectMaterialTextures(m, seenTextures);
        textureBytes += res.bytes;
        textureCount += res.count;
      }
    }
  });

  return {
    geometryBytes,
    textureBytes,
    totalBytes: geometryBytes + textureBytes,
    meshCount,
    textureCount,
  };
}

function nearestRankPercentile(sorted: readonly number[], percentile: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percentile) - 1));
  return sorted[index];
}

/**
 * Compute exact frame-interval percentiles and hitch counts.
 * Returns strictly `null` for missing/empty metrics — never substitutes `0` or another clock.
 */
export function computePercentiles(intervalsMs: readonly number[]): FramePercentileSummary {
  const valid: number[] = [];
  let sumMs = 0;
  let over33ms = 0;
  let over50ms = 0;
  let over100ms = 0;
  let over250ms = 0;

  for (let i = 0; i < intervalsMs.length; i++) {
    const ms = intervalsMs[i];
    if (!Number.isFinite(ms) || ms <= 0) continue;
    valid.push(ms);
    sumMs += ms;
    if (ms > BUDGET_30FPS_MS) over33ms++;
    if (ms > 50) over50ms++;
    if (ms > 100) over100ms++;
    if (ms > 250) over250ms++;
  }

  if (valid.length === 0) {
    return {
      count: 0,
      avgFps: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      over33ms: 0,
      over50ms: 0,
      over100ms: 0,
      over250ms: 0,
    };
  }

  valid.sort((a, b) => a - b);
  return {
    count: valid.length,
    avgFps: (valid.length * 1000) / sumMs,
    p50Ms: nearestRankPercentile(valid, 0.5),
    p95Ms: nearestRankPercentile(valid, 0.95),
    p99Ms: nearestRankPercentile(valid, 0.99),
    maxMs: valid[valid.length - 1],
    over33ms,
    over50ms,
    over100ms,
    over250ms,
  };
}

function isMonotonicGrowth(values: readonly number[]): boolean {
  if (values.length < 3) return false;
  let hasStrictStep = false;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff < -MONOTONIC_EPSILON) return false;
    if (diff > MONOTONIC_EPSILON) hasStrictStep = true;
  }
  return hasStrictStep && values[values.length - 1] - values[0] > MONOTONIC_EPSILON;
}

/**
 * Evaluate resident memory growth across round-trip soak laps (roadmap target: lap 2 -> final <= 10%).
 * Detects monotonic upward trends and preserves `null` when heap or lap data is absent.
 */
export function evaluateRoundTripGrowth(
  lapSnapshots: readonly RoundTripLapSnapshot[],
  options?: { baselineLap?: number; maxGrowthRatio?: number },
): RoundTripGrowthReport {
  const targetMaxGrowthRatio = options?.maxGrowthRatio ?? 0.1;
  const preferredBaselineLap = options?.baselineLap ?? 2;

  const sorted = [...lapSnapshots]
    .filter((snap) => Number.isFinite(snap.lap) && Number.isFinite(snap.estimatedGpuTotalMB))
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
      targetMaxGrowthRatio,
      withinTarget: null,
    };
  }

  const postWarmup = sorted.filter((s) => s.lap >= preferredBaselineLap);
  const window = postWarmup.length >= 2 ? postWarmup : sorted;
  const baseline = window[0];
  const final = window[window.length - 1];

  const gpuDeltaMB = +(final.estimatedGpuTotalMB - baseline.estimatedGpuTotalMB).toFixed(2);
  let gpuGrowthRatio: number | null;
  let withinTarget: boolean;
  if (baseline.estimatedGpuTotalMB > 0) {
    gpuGrowthRatio = (final.estimatedGpuTotalMB - baseline.estimatedGpuTotalMB) / baseline.estimatedGpuTotalMB;
    withinTarget = gpuGrowthRatio <= targetMaxGrowthRatio + MONOTONIC_EPSILON;
  } else if (final.estimatedGpuTotalMB === 0) {
    gpuGrowthRatio = 0;
    withinTarget = true;
  } else {
    gpuGrowthRatio = null;
    withinTarget = false;
  }

  const monotonicGpuGrowth = isMonotonicGrowth(window.map((s) => s.estimatedGpuTotalMB));

  const baselineJsHeapMB =
    typeof baseline.jsHeapUsedMB === 'number' && Number.isFinite(baseline.jsHeapUsedMB)
      ? baseline.jsHeapUsedMB
      : null;
  const finalJsHeapMB =
    typeof final.jsHeapUsedMB === 'number' && Number.isFinite(final.jsHeapUsedMB)
      ? final.jsHeapUsedMB
      : null;

  let jsHeapDeltaMB: number | null = null;
  let jsHeapGrowthRatio: number | null = null;
  if (baselineJsHeapMB !== null && finalJsHeapMB !== null) {
    jsHeapDeltaMB = +(finalJsHeapMB - baselineJsHeapMB).toFixed(2);
    if (baselineJsHeapMB > 0) {
      jsHeapGrowthRatio = (finalJsHeapMB - baselineJsHeapMB) / baselineJsHeapMB;
    } else if (finalJsHeapMB === 0) {
      jsHeapGrowthRatio = 0;
    }
  }

  const heapValues = window
    .map((s) => s.jsHeapUsedMB)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const monotonicJsHeapGrowth =
    heapValues.length === window.length ? isMonotonicGrowth(heapValues) : false;

  return {
    lapCount: sorted.length,
    baselineLap: baseline.lap,
    finalLap: final.lap,
    baselineGpuMB: baseline.estimatedGpuTotalMB,
    finalGpuMB: final.estimatedGpuTotalMB,
    gpuDeltaMB,
    gpuGrowthRatio,
    gpuGrowthPercent: gpuGrowthRatio !== null ? +(gpuGrowthRatio * 100).toFixed(2) : null,
    monotonicGpuGrowth,
    baselineJsHeapMB,
    finalJsHeapMB,
    jsHeapDeltaMB,
    jsHeapGrowthRatio,
    jsHeapGrowthPercent: jsHeapGrowthRatio !== null ? +(jsHeapGrowthRatio * 100).toFixed(2) : null,
    monotonicJsHeapGrowth,
    targetMaxGrowthRatio,
    withinTarget,
  };
}
