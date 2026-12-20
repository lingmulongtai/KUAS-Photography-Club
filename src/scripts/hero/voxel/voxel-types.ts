/**
 * Shared types and palette constants for the MagicaVoxel-inspired 3D Voxel World prototype (/voxel/).
 * Pure TypeScript (no DOM/WebGL side effects) so offline tools and Node unit tests can import directly.
 */

export type LinearRGB = readonly [number, number, number];

export interface VoxelMaterialEntry {
  /** Linear sRGB albedo (0..1 per channel, calibrated to ENV_GLSL HDR sun/sky). */
  rgb: LinearRGB;
  /**
   * Emissive strength (0 = matte diffuse, > 0 = glowing at night/always).
   * Combined with `alwaysLit` into signed `aVoxel.w`:
   *   `0`   = non-emissive
   *   `> 0` = night-modulated emissive (scaled by `uCity` in shader, e.g. lanterns, windows, vending glow)
   *   `< 0` = always-lit emissive (`abs(w)`, e.g. traffic signals, aircraft beacons, warning lights)
   */
  emit?: number;
  /** When true, emission stays lit during daytime as well as night (encoded as negative `aVoxel.w`). */
  alwaysLit?: boolean;
  /** Optional bounce-light weight hint (0..1) for warm nocturnal pseudo-GI. */
  warmBounce?: number;
}

/** 4-level ambient occlusion lookup table indexed by neighbor occlusion count (0..3). */
export type VoxelAoCurve = readonly [number, number, number, number];

export interface VoxelMeshOptions {
  /** Side length of one voxel cube in metres (default 1.0). */
  voxelSize?: number;
  /** World/local origin offset of voxel `(0, 0, 0)` corner in metres (default `[0, 0, 0]`). */
  origin?: readonly [number, number, number];
  /**
   * 4-neighbor vertex AO curve for occlusion count `[0, 1, 2, 3]`.
   * Default `[1.0, 0.80, 0.62, 0.42]` gives crisp MagicaVoxel corner crevices without crushing shadows.
   */
  aoCurve?: VoxelAoCurve;
  /** Emit bottom (`-Y`) faces at `y === 0`? Default `false` for ground-resting structures (saves triangles). */
  emitBottomAtZero?: boolean;
  /** Enable greedy merging of coplanar faces sharing material & AO corners (default `true`). */
  greedy?: boolean;
}

export interface RawVoxelMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  /** Packed vec4 per vertex: `[uVoxel, vVoxel, ao, signedEmit]`. */
  voxels: Float32Array;
  indices: Uint32Array;
  voxelCount: number;
  quadCount: number;
  triangleCount: number;
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
  };
}

export interface VoxelTriangleInput {
  /** Non-indexed or indexed flat vertex positions `[x0, y0, z0, ...]`. */
  positions: ArrayLike<number>;
  /** Optional triangle indices. */
  indices?: ArrayLike<number>;
  /** Per-vertex linear RGB colors `[r0, g0, b0, ...]` (same vertex count as positions). */
  colors?: ArrayLike<number>;
  /** Fallback uniform color when `colors` is omitted. */
  defaultColor?: LinearRGB;
  /** Optional per-vertex emissive intensity (same vertex count as positions). */
  emits?: ArrayLike<number>;
  /** Fallback uniform emissive intensity. */
  defaultEmit?: number;
  /** Whether emissive triangles are always lit (negative signedEmit) instead of night-only. */
  alwaysLit?: boolean;
  /** Optional rasterization priority (higher wins when sharing a voxel; default 0). */
  priority?: number;
}

export interface VoxelizeTrianglesOptions {
  /** Voxel edge size in metres (must be > 0). */
  voxelSize: number;
  /** Maximum grid dimension on any single axis to guard memory (default 256). */
  maxDim?: number;
  /** Color quantization levels per channel for greedy-friendly palette merging (default 24). */
  colorSteps?: number;
  /** Emit quantization levels (default 12). */
  emitSteps?: number;
  /** Remove completely enclosed interior voxels before meshing (default `true`). */
  hollow?: boolean;
  /** Optional origin override; defaults to tight AABB min snapped to `voxelSize`. */
  origin?: readonly [number, number, number];
  /** When true, later triangles at equal priority/emit overwrite earlier ones (preserves exterior trim). */
  preferLater?: boolean;
}
