import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from '../valley-mist-glsl.ts';
import { yieldFrameWork } from '../task-yield.ts';
import type { VoxelTreeTemplate } from './voxel-trees.ts';

export const IMPOSTOR_GRID = 8;
export const IMPOSTOR_ATLAS_SIZE = 512;
export const IMPOSTOR_ATLAS_SIZE_LITE = 256;
export const IMPOSTOR_CELL_SIZE = IMPOSTOR_ATLAS_SIZE / IMPOSTOR_GRID; // 64 px per octahedral cell
export const IMPOSTOR_BAKE_MARGIN = 1.04;

export const IMPOSTOR_SPECIES = ['broadleaf', 'cedar', 'sakura', 'bamboo'] as const;
export type ImpostorSpecies = (typeof IMPOSTOR_SPECIES)[number];

export const IMPOSTOR_SPECIES_INDEX: Record<ImpostorSpecies, number> = {
  broadleaf: 0,
  cedar: 1,
  sakura: 2,
  bamboo: 3,
};

export interface ImpostorSpeciesGeometry {
  species: ImpostorSpecies;
  layer: number;
  geometry: THREE.BufferGeometry;
  vertexCount: number;
  triangleCount: number;
  /** 2D convex hull polygon vertices in normalized `[-1, 1]` ortho-cell coordinates (CCW). */
  hull2D: readonly (readonly [number, number])[];
  /** Vertical center of the hero template crown in template metres. */
  centerY: number;
  /** Bounding sphere radius around `(0, centerY, 0)` in template metres. */
  bakeRadius: number;
  /** Orthographic capture half-extent (`bakeRadius * IMPOSTOR_BAKE_MARGIN`) in template metres. */
  orthoHalf: number;
  /** Hero template natural crown radius for scale normalization. */
  naturalRadius: number;
  /** Hero template natural crown height for scale normalization. */
  naturalHeight: number;
}

export interface CreateVoxelTreeImpostorAtlasOptions {
  /** Allocate array render targets & hulls with zero GL draw calls until `bakeAsync()` runs. */
  deferBake?: boolean;
  /** Use compact 256x256x4 atlas (4x VRAM savings: ~3.2 MB vs ~12.7 MB) for mobile Tier 0–1. */
  lite?: boolean;
  /** Explicit square atlas texture resolution in pixels (multiple of `IMPOSTOR_GRID`, default `lite ? 256 : 512`). */
  atlasSize?: number;
  /** Optional hook invoked immediately after CPU hull computation and before any GPU bake draws. */
  onHullsReady?: () => void;
}

export interface VoxelTreeImpostorAtlas {
  readonly surfaceTexture: THREE.DataArrayTexture;
  readonly normalMetaTexture: THREE.DataArrayTexture;
  readonly atlasSize: number;
  readonly cellSize: number;
  readonly species: Readonly<Record<ImpostorSpecies, ImpostorSpeciesGeometry>>;
  /** True once all 4 species layers x 64 octahedral cells have been rendered into both array targets. */
  readonly isBaked: boolean;
  /** Lightweight meshes exposing the two bake shaders (surface + normalMeta) for async precompilation before `bakeAsync()`. */
  getBakeWarmupMeshes(): THREE.Object3D[];
  /** Cooperatively bake all 512 draws in short slices so startup never incurs a single Long Task. */
  bakeAsync(yieldSlice?: () => Promise<void>): Promise<void>;
  /** Re-render all 4 species layers (e.g. after WebGL context loss/restore). */
  restored(): void;
  /** Release WebGL array render targets, bake resources, hull geometries, and listeners. */
  dispose(): void;
}

/**
 * Bijective upper-hemisphere octahedral mapping: unit direction `(x, y >= 0, z)` -> `[0, 1]^2`.
 * Zenith `(0, 1, 0)` maps to `(0.5, 0.5)`; horizon `y = 0` maps to the square perimeter.
 */
export function hemiOctEncode(dx: number, dy: number, dz: number): [number, number] {
  const cy = dy > 0 ? dy : 0;
  const l1 = Math.abs(dx) + cy + Math.abs(dz);
  const inv = l1 > 1e-6 ? 1 / l1 : 0;
  const px = dx * inv;
  const pz = dz * inv;
  return [(px + pz) * 0.5 + 0.5, (px - pz) * 0.5 + 0.5];
}

/** Inverse upper-hemisphere octahedral mapping: `[0, 1]^2` -> unit direction `(x, y >= 0, z)`. */
export function hemiOctDecode(u: number, v: number): [number, number, number] {
  const ox = u * 2 - 1;
  const oy = v * 2 - 1;
  const px = (ox + oy) * 0.5;
  const pz = (ox - oy) * 0.5;
  const y = Math.max(0, 1 - Math.abs(px) - Math.abs(pz));
  const len = Math.hypot(px, y, pz) || 1;
  return [px / len, y / len, pz / len];
}

/** Deterministic orthonormal tangent basis `(right, up)` for an octahedral view direction `dir`. */
export function impostorBasis(
  dx: number,
  dy: number,
  dz: number,
): { right: [number, number, number]; up: [number, number, number] } {
  // Matches Three.js OrthographicCamera.lookAt when camera.up = refUp and +Z = dir.
  // refUp = (0, 1, 0):  cross((0,1,0),  (dx,dy,dz)) = (dz, 0, -dx)
  // refUp = (0, 0, -1): cross((0,0,-1), (dx,dy,dz)) = (dy, -dx, 0)
  const nearZenith = Math.abs(dy) > 0.999;
  let rX: number;
  let rY: number;
  let rZ: number;
  if (nearZenith) {
    rX = dy;
    rY = -dx;
    rZ = 0;
  } else {
    rX = dz;
    rY = 0;
    rZ = -dx;
  }
  const rLen = Math.hypot(rX, rY, rZ) || 1;
  rX /= rLen;
  rY /= rLen;
  rZ /= rLen;
  // up = cross(dir, right)
  const uX = dy * rZ - dz * rY;
  const uY = dz * rX - dx * rZ;
  const uZ = dx * rY - dy * rX;
  return { right: [rX, rY, rZ], up: [uX, uY, uZ] };
}

/** Clip a 2D CCW convex polygon against half-plane `x * nx + y * ny <= d`. */
function clipPolyHalfPlane(
  poly: [number, number][],
  nx: number,
  ny: number,
  d: number,
): [number, number][] {
  if (poly.length === 0) return poly;
  const out: [number, number][] = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = a[0] * nx + a[1] * ny - d;
    const db = b[0] * nx + b[1] * ny - d;
    const inA = da <= 1e-6;
    const inB = db <= 1e-6;
    if (inA && inB) {
      out.push(b);
    } else if (inA && !inB) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    } else if (!inA && inB) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      out.push(b);
    }
  }
  return out;
}

interface CachedImpostorHull {
  positions: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  vertexCount: number;
  triangleCount: number;
  hull2D: readonly (readonly [number, number])[];
  centerY: number;
  bakeRadius: number;
  orthoHalf: number;
  naturalRadius: number;
  naturalHeight: number;
}

const cachedImpostorHulls = new WeakMap<ArrayBufferView, Map<ImpostorSpecies, CachedImpostorHull>>();

function materializeImpostorHull(species: ImpostorSpecies, cached: CachedImpostorHull): ImpostorSpeciesGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(cached.positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(cached.uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(cached.indices, 1));
  return {
    species,
    layer: IMPOSTOR_SPECIES_INDEX[species],
    geometry,
    vertexCount: cached.vertexCount,
    triangleCount: cached.triangleCount,
    hull2D: cached.hull2D,
    centerY: cached.centerY,
    bakeRadius: cached.bakeRadius,
    orthoHalf: cached.orthoHalf,
    naturalRadius: cached.naturalRadius,
    naturalHeight: cached.naturalHeight,
  };
}

/**
 * Compute a tight 6–8 sided enclosing convex hull polygon in normalized `[-1, 1]^2` ortho-cell space
 * across all 64 upper-hemisphere octahedral projections of a hero voxel tree template.
 * Emits 4–6 triangles per instance (8x–14x fewer than 3D far meshes) with minimal transparent corner overdraw.
 */
export function buildImpostorHullGeometry(
  template: VoxelTreeTemplate,
  species: ImpostorSpecies,
): ImpostorSpeciesGeometry {
  const posAttr = template.geometry.getAttribute('position');
  const cacheKey = posAttr?.array as ArrayBufferView | undefined;
  let speciesMap = cacheKey ? cachedImpostorHulls.get(cacheKey) : undefined;
  const hit = speciesMap?.get(species);
  if (hit) {
    return materializeImpostorHull(species, hit);
  }

  const partAttr = template.geometry.getAttribute('aPart');
  const verts: number[] = [];

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    if (partAttr && partAttr.getX(i) > 1.5) continue; // Exclude fallen ground sakura petals
    const y = posAttr.getY(i);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minY)) {
    minY = 0;
    maxY = template.naturalHeight;
  }
  const centerY = (minY + maxY) * 0.5;

  let maxR2 = 0;
  for (let i = 0; i < posAttr.count; i++) {
    if (partAttr && partAttr.getX(i) > 1.5) continue;
    const x = posAttr.getX(i);
    const y = posAttr.getY(i) - centerY;
    const z = posAttr.getZ(i);
    verts.push(x, y, z);
    const r2 = x * x + y * y + z * z;
    if (r2 > maxR2) maxR2 = r2;
  }
  const bakeRadius = Math.max(0.5, Math.sqrt(maxR2));
  const orthoHalf = bakeRadius * IMPOSTOR_BAKE_MARGIN;
  const invHalf = 1 / orthoHalf;

  // Compute maximal directional support along 8 evenly spaced angles across all 64 octahedral views.
  const NUM_PLANES = 8;
  const planeNx = new Float64Array(NUM_PLANES);
  const planeNy = new Float64Array(NUM_PLANES);
  const support = new Float64Array(NUM_PLANES);
  support.fill(-Infinity);
  for (let k = 0; k < NUM_PLANES; k++) {
    const a = (k * Math.PI * 2) / NUM_PLANES;
    planeNx[k] = Math.cos(a);
    planeNy[k] = Math.sin(a);
  }

  for (let iy = 0; iy < IMPOSTOR_GRID; iy++) {
    for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
      const [dx, dy, dz] = hemiOctDecode(ix / (IMPOSTOR_GRID - 1), iy / (IMPOSTOR_GRID - 1));
      const { right, up } = impostorBasis(dx, dy, dz);
      const rX = right[0], rY = right[1], rZ = right[2];
      const uX = up[0], uY = up[1], uZ = up[2];
      for (let i = 0; i < verts.length; i += 3) {
        const vx = verts[i], vy = verts[i + 1], vz = verts[i + 2];
        const px = (vx * rX + vy * rY + vz * rZ) * invHalf;
        const py = (vx * uX + vy * uY + vz * uZ) * invHalf;
        for (let k = 0; k < NUM_PLANES; k++) {
          const d = px * planeNx[k] + py * planeNy[k];
          if (d > support[k]) support[k] = d;
        }
      }
    }
  }

  // Start with full [-1, 1]^2 cell square and clip tightly against the 8 supporting half-planes (+2.5% safety margin).
  let poly: [number, number][] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  const pad = 0.025;
  for (let k = 0; k < NUM_PLANES; k++) {
    const d = Math.min(1, support[k] + pad);
    poly = clipPolyHalfPlane(poly, planeNx[k], planeNy[k], d);
  }

  // Deduplicate near-coincident vertices while preserving 6..8 convex corners.
  const cleaned: [number, number][] = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.025) {
      cleaned.push(p);
    }
  }
  if (
    cleaned.length > 6 &&
    Math.hypot(
      cleaned[0][0] - cleaned[cleaned.length - 1][0],
      cleaned[0][1] - cleaned[cleaned.length - 1][1],
    ) <= 0.025
  ) {
    cleaned.pop();
  }

  // Ensure strictly 6..8 vertices (if a clip produced < 6 due to extreme thinness, keep full 8-gon from clip).
  const hull = cleaned.length >= 6 && cleaned.length <= 8 ? cleaned : poly.slice(0, 8);
  const vCount = hull.length;
  const positions = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  for (let i = 0; i < vCount; i++) {
    positions[i * 3] = hull[i][0];
    positions[i * 3 + 1] = hull[i][1];
    positions[i * 3 + 2] = 0;
    uvs[i * 2] = hull[i][0] * 0.5 + 0.5;
    uvs[i * 2 + 1] = hull[i][1] * 0.5 + 0.5;
  }

  const triCount = Math.max(0, vCount - 2);
  const indices = new Uint16Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    indices[t * 3] = 0;
    indices[t * 3 + 1] = t + 1;
    indices[t * 3 + 2] = t + 2;
  }

  const cached: CachedImpostorHull = {
    positions,
    uvs,
    indices,
    vertexCount: vCount,
    triangleCount: triCount,
    hull2D: hull,
    centerY,
    bakeRadius,
    orthoHalf,
    naturalRadius: template.naturalRadius,
    naturalHeight: template.naturalHeight,
  };
  if (cacheKey) {
    if (!speciesMap) {
      speciesMap = new Map();
      cachedImpostorHulls.set(cacheKey, speciesMap);
    }
    speciesMap.set(species, cached);
  }
  return materializeImpostorHull(species, cached);
}

/** Shared GLSL octahedral helpers used by both bake shaders and runtime impostor shaders. */
export const IMPOSTOR_OCT_GLSL = /* glsl */ `
vec2 hemiOctEncode(vec3 d){
  d.y = max(d.y, 0.0);
  float l1 = abs(d.x) + d.y + abs(d.z);
  vec2 p = d.xz / max(l1, 1e-6);
  return vec2(p.x + p.y, p.x - p.y) * .5 + .5;
}
vec3 hemiOctDecode(vec2 uv){
  vec2 oct = uv * 2.0 - 1.0;
  vec2 p = vec2(oct.x + oct.y, oct.x - oct.y) * .5;
  float y = max(0.0, 1.0 - abs(p.x) - abs(p.y));
  return normalize(vec3(p.x, y, p.y));
}
void impBasis(vec3 dir, out vec3 right, out vec3 up){
  vec3 refUp = abs(dir.y) > .999 ? vec3(0., 0., -1.) : vec3(0., 1., 0.);
  right = normalize(cross(refUp, dir));
  up = cross(dir, right);
}
vec2 octEncodeNormal(vec3 n){
  n /= max(abs(n.x) + abs(n.y) + abs(n.z), 1e-6);
  vec2 p = n.y >= 0.0
    ? n.xz
    : (1.0 - abs(n.zx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.z >= 0.0 ? 1.0 : -1.0);
  return p * .5 + .5;
}
vec3 octDecodeNormal(vec2 f){
  f = f * 2.0 - 1.0;
  vec3 n = vec3(f.x, 1.0 - abs(f.x) - abs(f.y), f.y);
  float t = max(-n.y, 0.0);
  n.x += n.x >= 0.0 ? -t : t;
  n.z += n.z >= 0.0 ? -t : t;
  return normalize(n);
}
`;

function createBakeSurfaceMaterial(): THREE.RawShaderMaterial {
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uSpecies: { value: 0 },
    },
    vertexShader: /* glsl */ `
      precision highp float;
      uniform mat4 projectionMatrix;
      uniform mat4 modelViewMatrix;
      in vec3 position;
      in vec3 aColor;
      in vec4 aVoxel;
      in float aPart;
      in float aLocalY;
      out vec3 vColor;
      out float vAo;
      out float vPart;
      out float vLocalY;
      void main(){
        if (aPart > 1.5) {
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        vColor = aColor;
        vAo = aVoxel.z;
        vPart = aPart;
        vLocalY = aLocalY;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uSpecies;
      in vec3 vColor;
      in float vAo;
      in float vPart;
      in float vLocalY;
      out vec4 outColor;
      void main(){
        float shadeLevel;
        if (uSpecies < .5) {
          shadeLevel = clamp((vColor.g - .078) / .117, 0., 1.);
        } else if (uSpecies < 1.5) {
          shadeLevel = clamp((vColor.g - .050) / .098, 0., 1.);
        } else if (uSpecies < 2.5) {
          shadeLevel = clamp((vColor.r - .320) / .380, 0., 1.);
        } else {
          shadeLevel = clamp((vColor.g - .145) / .140, 0., 1.);
        }
        // Encode bark as < 0.04 in G; foliage maps cleanly into [0.06, 1.0] so linear edge filtering never triggers bark.
        float encLocalY = vPart > .5 ? .01 : mix(.06, 1., clamp(vLocalY, 0., 1.));
        outColor = vec4(shadeLevel, encLocalY, clamp(vAo, 0., 1.), 1.0);
      }
    `,
    depthTest: true,
    depthWrite: true,
    transparent: false,
    toneMapped: false,
  });
  mat.customProgramCacheKey = () => 'voxel-trees-impostor-bake-surface';
  return mat;
}

function createBakeNormalMetaMaterial(): THREE.RawShaderMaterial {
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uCenter: { value: new THREE.Vector3() },
      uViewDir: { value: new THREE.Vector3(0, 1, 0) },
      uOrthoHalf: { value: 1 },
    },
    vertexShader: /* glsl */ `
      precision highp float;
      uniform mat4 projectionMatrix;
      uniform mat4 modelViewMatrix;
      in vec3 position;
      in vec3 normal;
      in float aPart;
      in vec3 aCell;
      in float aLocalY;
      uniform vec3 uCenter;
      uniform vec3 uViewDir;
      out vec3 vNormalL;
      out vec3 vGeoNormal;
      out vec3 vCell;
      out float vDepth;
      void main(){
        if (aPart > 1.5) {
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        // Metric-balanced outward domed canopy direction matching voxel-trees.ts (position in metres, aLocalY in [0..1])
        vec3 crownRaw = vec3(position.x, (aLocalY - .48) * 3.4, position.z);
        float crownLen = length(crownRaw);
        vec3 crownDir = crownLen > 1e-4 ? crownRaw / crownLen : vec3(0., 1., 0.);
        vec3 blendedN = mix(normal, crownDir, .78);
        vNormalL = aPart < .5
          ? (dot(blendedN, blendedN) > 1e-4 ? normalize(blendedN) : crownDir)
          : normal;
        vGeoNormal = normal;
        vCell = aCell;
        vDepth = dot(position - uCenter, uViewDir);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      ${IMPOSTOR_OCT_GLSL}
      uniform float uOrthoHalf;
      in vec3 vNormalL;
      in vec3 vGeoNormal;
      in vec3 vCell;
      in float vDepth;
      out vec4 outColor;
      float impHash13(vec3 p3){
        p3 = fract(p3 * .1031);
        p3 += dot(p3, p3.zyx + 31.32);
        return fract((p3.x + p3.y) * p3.z);
      }
      void main(){
        vec3 nLoc = dot(vNormalL, vNormalL) > 1e-4 ? normalize(vNormalL) : vec3(0., 1., 0.);
        vec3 nGeo = dot(vGeoNormal, vGeoNormal) > 1e-4 ? normalize(vGeoNormal) : vec3(0., 1., 0.);
        vec2 encN = octEncodeNormal(nLoc);
        float encD = clamp(.5 + vDepth / (2.0 * max(uOrthoHalf, 1e-4)), 0., 1.);
        vec3 voxelCell = floor(vCell - nGeo * .02);
        float clusterHash = impHash13(floor(voxelCell * .35) + vec3(1.7, 3.3, 5.1));
        outColor = vec4(encN, encD, clusterHash);
      }
    `,
    depthTest: true,
    depthWrite: true,
    transparent: false,
    toneMapped: false,
  });
  mat.customProgramCacheKey = () => 'voxel-trees-impostor-bake-normal-meta';
  return mat;
}

const MAX_BAKE_DRAWS_PER_SLICE = 16; // 8 cells x 2 passes equivalent per slice
const BAKE_SLICE_BUDGET_MS = 3;

function resolveAtlasSize(options?: { lite?: boolean; atlasSize?: number }): number {
  const raw = options?.atlasSize ?? (options?.lite ? IMPOSTOR_ATLAS_SIZE_LITE : IMPOSTOR_ATLAS_SIZE);
  const finite = Number.isFinite(raw) ? raw : IMPOSTOR_ATLAS_SIZE;
  return Math.max(
    IMPOSTOR_GRID * 8,
    Math.min(1024, Math.round(finite / IMPOSTOR_GRID) * IMPOSTOR_GRID),
  );
}

/**
 * Bake the 8×8 upper-hemisphere octahedral impostor atlas into two `atlasSize×atlasSize×4`
 * (`512²` desktop / `256²` mobile lite) `WebGLArrayRenderTarget`s directly from the high-detail hero voxel templates.
 *
 * When `options?.deferBake` is true, targets and hull geometries are allocated with zero GL draw
 * calls (`isBaked === false`) so the caller can drive cooperative sliced baking via `bakeAsync()`.
 */
export function createVoxelTreeImpostorAtlas(
  renderer: THREE.WebGLRenderer,
  heroTemplates: Readonly<Record<ImpostorSpecies, VoxelTreeTemplate>>,
  options?: CreateVoxelTreeImpostorAtlasOptions,
): VoxelTreeImpostorAtlas {
  const atlasSize = resolveAtlasSize(options);
  const cellSize = atlasSize / IMPOSTOR_GRID;

  const speciesGeos: Record<ImpostorSpecies, ImpostorSpeciesGeometry> = {
    broadleaf: buildImpostorHullGeometry(heroTemplates.broadleaf, 'broadleaf'),
    cedar: buildImpostorHullGeometry(heroTemplates.cedar, 'cedar'),
    sakura: buildImpostorHullGeometry(heroTemplates.sakura, 'sakura'),
    bamboo: buildImpostorHullGeometry(heroTemplates.bamboo, 'bamboo'),
  };

  // Capture ONLY the BufferGeometry handles (never retain full VoxelTreeTemplate / DenseVoxelGrid / raw arrays).
  const heroGeometries: Record<ImpostorSpecies, THREE.BufferGeometry> = {
    broadleaf: heroTemplates.broadleaf.geometry,
    cedar: heroTemplates.cedar.geometry,
    sakura: heroTemplates.sakura.geometry,
    bamboo: heroTemplates.bamboo.geometry,
  };

  options?.onHullsReady?.();

  const targetOpts = {
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    generateMipmaps: true,
    depthBuffer: true,
    stencilBuffer: false,
  } as const;

  const surfaceTarget = new THREE.WebGLArrayRenderTarget(
    atlasSize,
    atlasSize,
    IMPOSTOR_SPECIES.length,
    targetOpts,
  );
  surfaceTarget.texture.wrapS = THREE.ClampToEdgeWrapping;
  surfaceTarget.texture.wrapT = THREE.ClampToEdgeWrapping;

  const normalMetaTarget = new THREE.WebGLArrayRenderTarget(
    atlasSize,
    atlasSize,
    IMPOSTOR_SPECIES.length,
    targetOpts,
  );
  normalMetaTarget.texture.wrapS = THREE.ClampToEdgeWrapping;
  normalMetaTarget.texture.wrapT = THREE.ClampToEdgeWrapping;

  const surfaceMat = createBakeSurfaceMaterial();
  const normalMetaMat = createBakeNormalMetaMaterial();
  const surfaceMesh = new THREE.Mesh(heroGeometries.broadleaf, surfaceMat);
  surfaceMesh.name = 'voxel-tree-impostor-bake-surface';
  surfaceMesh.frustumCulled = false;
  const normalMetaMesh = new THREE.Mesh(heroGeometries.broadleaf, normalMetaMat);
  normalMetaMesh.name = 'voxel-tree-impostor-bake-normal-meta';
  normalMetaMesh.frustumCulled = false;
  const bakeScene = new THREE.Scene();
  const bakeMesh = new THREE.Mesh(heroGeometries.broadleaf, surfaceMat);
  bakeMesh.frustumCulled = false;
  bakeScene.add(bakeMesh);
  const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);

  const prevClearColor = new THREE.Color();
  const prevViewport = new THREE.Vector4();
  const prevScissor = new THREE.Vector4();
  const centerVec = new THREE.Vector3();
  const deferBake = Boolean(options?.deferBake);
  let disposed = false;
  let baked = false;
  let bakeGen = 0;
  let bakePromise: Promise<void> | null = null;
  let restartAsyncBake = false;

  // Neutral clear colors prevent dark borders or false bark hits when linear-filtering silhouette edges.
  const surfaceBg = new THREE.Color(0.45, 0.55, 0.88);
  const normalBg = new THREE.Color(0.5, 0.5, 0.5);

  const saveAndRunSlice = (fn: () => void) => {
    const prevTarget = renderer.getRenderTarget();
    const prevAlpha = renderer.getClearAlpha();
    const prevAutoClear = renderer.autoClear;
    const prevTone = renderer.toneMapping;
    const prevScissorTest = renderer.getScissorTest();
    renderer.getClearColor(prevClearColor);
    renderer.getViewport(prevViewport);
    renderer.getScissor(prevScissor);

    try {
      renderer.autoClear = false;
      renderer.toneMapping = THREE.NoToneMapping;
      fn();
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.setScissorTest(prevScissorTest);
      renderer.setViewport(prevViewport);
      renderer.setScissor(prevScissor);
      renderer.setClearColor(prevClearColor, prevAlpha);
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevTone;
    }
  };

  const configureLayer = (
    target: THREE.WebGLArrayRenderTarget,
    mat: THREE.RawShaderMaterial,
    bgColor: THREE.Color,
    bgAlpha: number,
    isNormalMeta: boolean,
    layer: number,
    clearLayer: boolean,
  ) => {
    const sp = IMPOSTOR_SPECIES[layer];
    const info = speciesGeos[sp];
    const half = info.orthoHalf;

    bakeMesh.material = mat;
    bakeMesh.geometry = heroGeometries[sp];
    if (isNormalMeta) {
      normalMetaMat.uniforms.uCenter.value.set(0, info.centerY, 0);
      normalMetaMat.uniforms.uOrthoHalf.value = half;
    } else {
      surfaceMat.uniforms.uSpecies.value = layer;
    }

    bakeCam.left = -half;
    bakeCam.right = half;
    bakeCam.top = half;
    bakeCam.bottom = -half;
    bakeCam.near = 0.05;
    bakeCam.far = half * 4.5;
    bakeCam.updateProjectionMatrix();

    renderer.setRenderTarget(target, layer);
    if (clearLayer) {
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, atlasSize, atlasSize);
      renderer.setClearColor(bgColor, bgAlpha);
      renderer.clear(true, true, false);
    }
    renderer.setScissorTest(true);
  };

  const renderCell = (isNormalMeta: boolean, layer: number, ix: number, iy: number) => {
    const sp = IMPOSTOR_SPECIES[layer];
    const info = speciesGeos[sp];
    const dist = info.orthoHalf * 2.25;
    centerVec.set(0, info.centerY, 0);

    const [dx, dy, dz] = hemiOctDecode(ix / (IMPOSTOR_GRID - 1), iy / (IMPOSTOR_GRID - 1));
    bakeCam.up.set(0, Math.abs(dy) > 0.999 ? 0 : 1, Math.abs(dy) > 0.999 ? -1 : 0);
    bakeCam.position.set(dx * dist, info.centerY + dy * dist, dz * dist);
    bakeCam.lookAt(centerVec);
    bakeCam.updateMatrixWorld(true);

    if (isNormalMeta) {
      normalMetaMat.uniforms.uViewDir.value.set(dx, dy, dz);
    }

    const vx = ix * cellSize;
    const vy = iy * cellSize;
    renderer.setViewport(vx, vy, cellSize, cellSize);
    renderer.setScissor(vx, vy, cellSize, cellSize);
    renderer.render(bakeScene, bakeCam);
  };

  const renderPass = (
    target: THREE.WebGLArrayRenderTarget,
    mat: THREE.RawShaderMaterial,
    bgColor: THREE.Color,
    bgAlpha: number,
    isNormalMeta: boolean,
  ) => {
    for (let layer = 0; layer < IMPOSTOR_SPECIES.length; layer++) {
      target.texture.generateMipmaps = layer === IMPOSTOR_SPECIES.length - 1;
      configureLayer(target, mat, bgColor, bgAlpha, isNormalMeta, layer, true);
      for (let iy = 0; iy < IMPOSTOR_GRID; iy++) {
        for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
          renderCell(isNormalMeta, layer, ix, iy);
        }
      }
    }
  };

  const bake = () => {
    if (disposed) return;
    bakeGen++;
    bakePromise = null;
    restartAsyncBake = false;
    surfaceTarget.texture.generateMipmaps = true;
    normalMetaTarget.texture.generateMipmaps = true;
    saveAndRunSlice(() => {
      renderPass(surfaceTarget, surfaceMat, surfaceBg, 0, false);
      renderPass(normalMetaTarget, normalMetaMat, normalBg, 0.5, true);
    });
    baked = true;
  };

  const bakeAsync = (
    yieldSlice: () => Promise<void> = () => yieldFrameWork(4),
  ): Promise<void> => {
    if (disposed || baked) return Promise.resolve();
    if (bakePromise) return bakePromise;
    const myGen = ++bakeGen;
    restartAsyncBake = false;

    let finished = false;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const cellsPerLayer = IMPOSTOR_GRID * IMPOSTOR_GRID;
        const stepsPerPass = IMPOSTOR_SPECIES.length * cellsPerLayer;
        const totalSteps = 2 * stepsPerPass;
        let step = 0;

        while (step < totalSteps) {
          if (disposed || myGen !== bakeGen) return;
          if (restartAsyncBake) {
            restartAsyncBake = false;
            step = 0;
          }

          const sliceStart = performance.now();
          let drawsInSlice = 0;

          saveAndRunSlice(() => {
            let activePass = -1;
            let activeLayer = -1;

            while (step < totalSteps && drawsInSlice < MAX_BAKE_DRAWS_PER_SLICE) {
              if (drawsInSlice > 0 && performance.now() - sliceStart >= BAKE_SLICE_BUDGET_MS) break;

              const passIdx = step < stepsPerPass ? 0 : 1;
              const passOffset = passIdx === 0 ? step : step - stepsPerPass;
              const layer = Math.floor(passOffset / cellsPerLayer);
              const cell = passOffset - layer * cellsPerLayer;
              const isNormalMeta = passIdx === 1;
              const target = isNormalMeta ? normalMetaTarget : surfaceTarget;
              const mat = isNormalMeta ? normalMetaMat : surfaceMat;
              const bgColor = isNormalMeta ? normalBg : surfaceBg;
              const bgAlpha = isNormalMeta ? 0.5 : 0;

              // Only trigger mipmap generation once all 4 species layers of this target are complete.
              target.texture.generateMipmaps = passOffset === stepsPerPass - 1;

              if (passIdx !== activePass || layer !== activeLayer) {
                configureLayer(target, mat, bgColor, bgAlpha, isNormalMeta, layer, cell === 0);
                activePass = passIdx;
                activeLayer = layer;
              }

              const iy = Math.floor(cell / IMPOSTOR_GRID);
              const ix = cell - iy * IMPOSTOR_GRID;
              renderCell(isNormalMeta, layer, ix, iy);

              step++;
              drawsInSlice++;
            }
          });

          if (step < totalSteps && !disposed && myGen === bakeGen) {
            await yieldSlice();
          }
        }

        if (!disposed && myGen === bakeGen) {
          surfaceTarget.texture.generateMipmaps = true;
          normalMetaTarget.texture.generateMipmaps = true;
          baked = true;
        }
      } finally {
        finished = true;
        if (bakePromise === run) bakePromise = null;
      }
    })();

    if (!finished) bakePromise = run;
    return run;
  };

  if (!deferBake) {
    bake();
  }

  const canRebakeHeroes = (): boolean => {
    for (let i = 0; i < IMPOSTOR_SPECIES.length; i++) {
      const pos = heroGeometries[IMPOSTOR_SPECIES[i]].getAttribute('position');
      if (!pos || !pos.array || pos.array.byteLength === 0) return false;
    }
    return true;
  };

  const handleRestore = () => {
    if (disposed || !canRebakeHeroes()) return;
    if (bakePromise) {
      restartAsyncBake = true;
      return;
    }
    if (baked || !deferBake) {
      bake();
    }
  };

  const domEl = renderer.domElement;
  if (domEl && typeof domEl.addEventListener === 'function') {
    domEl.addEventListener('webglcontextrestored', handleRestore);
  }

  return {
    surfaceTexture: surfaceTarget.texture,
    normalMetaTexture: normalMetaTarget.texture,
    atlasSize,
    cellSize,
    species: speciesGeos,
    get isBaked() {
      return baked;
    },
    getBakeWarmupMeshes(): THREE.Object3D[] {
      return disposed ? [] : [surfaceMesh, normalMetaMesh];
    },
    bakeAsync,
    restored() {
      handleRestore();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      bakeGen++;
      bakePromise = null;
      baked = false;
      if (domEl && typeof domEl.removeEventListener === 'function') {
        domEl.removeEventListener('webglcontextrestored', handleRestore);
      }
      surfaceTarget.dispose();
      normalMetaTarget.dispose();
      surfaceMat.dispose();
      normalMetaMat.dispose();
      for (const sp of IMPOSTOR_SPECIES) {
        speciesGeos[sp].geometry.dispose();
      }
    },
  };
}

export interface ImpostorMaterialOptions {
  species: ImpostorSpecies;
  /** True for L2 (3-cell octahedral blend + 1-tap shadow map), false for L3–L6 (1-tap nearest cell, cloud shadow only). */
  highDetail: boolean;
  /** True on L3–L6 far stands where spring hillside cherry-blossom clusters can appear on broadleaf stands. */
  allowFarBlossom: boolean;
  level: number;
  farness: number;
  innerSq: number;
  outerSq: number;
  fallbackInnerSq: number;
  chunkSize: number;
  centerY: number;
  orthoHalf: number;
  scaleXZMax: number;
  scaleYMax: number;
  /** Square atlas resolution in pixels (defaults to `IMPOSTOR_ATLAS_SIZE` = 512). */
  atlasSize?: number;
  /** Optional `(scaleXZ, scaleY)` multiplier converting instance `iSize` units into hero-template units (default `[1, 1]`). */
  scaleRatio?: readonly [number, number];
}

/** Build the runtime impostor color `ShaderMaterial` for L2 (3-cell blend) or L3–L6 (1-tap nearest). */
export function createImpostorColorMaterial(
  env: Env,
  uForestEye: { value: THREE.Vector2 },
  uChunkMeta: { value: THREE.DataTexture },
  surfaceTex: THREE.DataArrayTexture,
  normalMetaTex: THREE.DataArrayTexture,
  opts: ImpostorMaterialOptions,
): THREE.ShaderMaterial {
  const { species, highDetail, allowFarBlossom, level } = opts;
  const layer = IMPOSTOR_SPECIES_INDEX[species];
  const atlasSize = resolveAtlasSize({ atlasSize: opts.atlasSize });
  const cellSize = atlasSize / IMPOSTOR_GRID;
  const cellPad = 0.5 / cellSize;
  const cellMax = 1 - cellPad;
  const maxMip = Math.max(1, Math.min(3, Math.log2(cellSize) - 3));
  const gridMax = (IMPOSTOR_GRID - 1).toFixed(1);
  const invGrid = (1 / IMPOSTOR_GRID).toFixed(6);

  const vertexShader = /* glsl */ `
    attribute vec3 iPos;
    attribute vec2 iSize;
    attribute vec4 iTint;
    attribute vec4 iShape;
    attribute float iChunkSlot;
    uniform float uTime;
    uniform vec3 uSunDir;
    uniform vec2 uForestEye;
    uniform float uInnerSq;
    uniform float uOuterSq;
    uniform float uFallbackInnerSq;
    uniform float uChunkSize;
    uniform sampler2D uChunkMeta;
    uniform float uCenterY;
    uniform float uOrthoHalf;
    uniform float uCellPad;
    uniform float uCellMax;
    uniform float uCellSize;
    uniform float uMaxMip;

    ${IMPOSTOR_OCT_GLSL}

    float forestHash12(vec2 p){
      vec3 p3 = fract(vec3(p.xyx) * .1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    bool treeVisible(vec2 xz, float childMask){
      vec2 dEye = xz - uForestEye;
      float distSq = dot(dEye, dEye);
      float tr = .9 + .2 * forestHash12(xz);
      float trSq = tr * tr;
      float effInnerSq = uInnerSq;
      if (uChunkSize > 0. && childMask < 14.5) {
        vec2 q = clamp(floor(mod(xz, uChunkSize) / (uChunkSize * .5)), 0., 1.);
        int bit = int(q.y + .5) * 2 + int(q.x + .5);
        float ready = float((int(childMask + .5) >> bit) & 1);
        effInnerSq = mix(uFallbackInnerSq, uInnerSq, ready);
      }
      return distSq >= effInnerSq * trSq && distSq < uOuterSq * trSq;
    }
    float streamScale(float fadeStart, float seed){
      if (fadeStart < 0.) return 1.;
      float t = clamp((uTime - fadeStart - seed * .12) / .36, 0., 1.);
      float inv = 1. - t;
      return 1. - inv * inv * inv;
    }
    vec2 rot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(-v.y, v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(v.y, -v.x);
    }
    vec2 invRot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(v.y, -v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(-v.y, v.x);
    }
    vec2 aspectScaleXZ(float z){
      float q = floor(z * 6. + .5) / 6.;
      return vec2(mix(.92, 1.08, q), mix(1.08, .92, q));
    }
    vec2 projectCellAtlasUv(vec3 localOffsetNorm, vec2 cellIdx){
      vec3 cellDir = hemiOctDecode(cellIdx / ${gridMax});
      vec3 cR, cU;
      impBasis(cellDir, cR, cU);
      vec2 cellUv = vec2(dot(localOffsetNorm, cR), dot(localOffsetNorm, cU)) * .5 + .5;
      cellUv = clamp(cellUv, vec2(uCellPad), vec2(uCellMax));
      return (cellIdx + cellUv) * ${invGrid};
    }

    varying vec3 vWorld;
    varying vec3 vDepthVec;
    varying vec2 vUvA;
    ${highDetail ? `
    varying vec2 vUvB;
    varying vec2 vUvC;
    varying vec3 vWeights;
    ` : ''}
    varying float vMip;
    varying vec3 vTint;
    varying float vBlossom;
    varying vec4 vTreeMeta;
    varying float vRot;

    void main(){
      vec4 cMeta = texelFetch(uChunkMeta, ivec2(int(iChunkSlot + .5), 0), 0);
      if (!treeVisible(iPos.xz, cMeta.x)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      float grow = streamScale(cMeta.y, iShape.y);
      if (grow <= .001) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }

      vec2 sc = iSize * vec2(${opts.scaleXZMax.toFixed(1)}, ${opts.scaleYMax.toFixed(1)});
      vec2 xzAspect = aspectScaleXZ(iShape.z);
      float growXZ = mix(.35, 1., grow);
      vec3 instScale = vec3(sc.x * xzAspect.x * growXZ, sc.y * grow, sc.x * xzAspect.y * growXZ);
      vec3 centerW = iPos + vec3(0., uCenterY * instScale.y, 0.);
      vec3 centerR = (modelMatrix * vec4(centerW, 1.)).xyz;

      vec3 toCamW = cameraPosition - centerR;
      float distCam = max(length(toCamW), 1.);
      // Use true upper-hemisphere world view direction (NEVER divided by anisotropic horizontal spread)
      // so oblique overlooks sample side-elevation cells instead of top-down roof cells, and build the
      // billboard strictly perpendicular to the view ray with analytical ellipsoid projected axes so
      // trees stand upright with zero diagonal shear or ground-slicing at any angle.
      vec3 toCamSafe = normalize(vec3(toCamW.x, max(toCamW.y, 0.), toCamW.z));
      vec2 unrotXZ = invRot90XZ(toCamSafe.xz, iShape.x);
      vec3 viewDirW = normalize(vec3(unrotXZ.x, toCamSafe.y, unrotXZ.y));

      vec3 rTpl, uTpl;
      impBasis(viewDirW, rTpl, uTpl);
      vec3 localOffsetNorm = rTpl * position.x + uTpl * position.y;
      float rScale = length(rTpl * instScale);
      float uScale = length(uTpl * instScale);
      float dScale = length(viewDirW * instScale);
      vec3 offsetWorld = rTpl * (position.x * rScale * uOrthoHalf) + uTpl * (position.y * uScale * uOrthoHalf);
      offsetWorld.xz = rot90XZ(offsetWorld.xz, iShape.x);
      vec3 wp = centerW + offsetWorld;

      vec3 depthWorld = viewDirW * (dScale * uOrthoHalf);
      depthWorld.xz = rot90XZ(depthWorld.xz, iShape.x);

      vec2 oct = hemiOctEncode(viewDirW);
      vec2 gridCoord = oct * ${gridMax};
      ${highDetail ? `
      vec2 baseCell = clamp(floor(gridCoord), vec2(0.), vec2(${(IMPOSTOR_GRID - 2).toFixed(1)}));
      vec2 f = clamp(gridCoord - baseCell, vec2(0.), vec2(1.));
      vec2 cellA = baseCell;
      vec2 cellB = baseCell + vec2(1., 1.);
      vec2 cellC = f.x > f.y ? baseCell + vec2(1., 0.) : baseCell + vec2(0., 1.);
      float wA = 1. - max(f.x, f.y);
      float wB = min(f.x, f.y);
      float wC = abs(f.x - f.y);
      vUvA = projectCellAtlasUv(localOffsetNorm, cellA);
      vUvB = projectCellAtlasUv(localOffsetNorm, cellB);
      vUvC = projectCellAtlasUv(localOffsetNorm, cellC);
      vWeights = vec3(wA, wB, wC);
      ` : `
      vec2 cellA = clamp(floor(gridCoord + .5), vec2(0.), vec2(${gridMax}));
      vUvA = projectCellAtlasUv(localOffsetNorm, cellA);
      `}

      // Explicit analytical mip level (zero fragment derivatives needed -> legal early discard).
      float worldDia = 2. * max(max(instScale.x, instScale.z), instScale.y) * uOrthoHalf;
      float screenPx = worldDia * abs(projectionMatrix[1][1]) * 540. / distCam;
      vMip = clamp(log2(uCellSize / max(screenPx, 1.)), 0., uMaxMip);

      float groveBand = sin(iPos.x * .0042 + sin(iPos.z * .0031) * 1.9) * .25
                      + sin(iPos.z * .0053 - iPos.x * .0027) * .25 + .5;
      float treeHue = clamp(mix(groveBand, iShape.y, .55), 0., 1.);

      vec4 wpR = modelMatrix * vec4(wp, 1.);
      vWorld = wpR.xyz;
      vDepthVec = depthWorld;
      vTint = iTint.rgb;
      vBlossom = iTint.a;
      vTreeMeta = vec4(iShape.y, iShape.w, 0., treeHue);
      vRot = iShape.x;
      gl_Position = projectionMatrix * viewMatrix * wpR;
    }
  `;

  const speciesAlbedoBlock =
    species === 'sakura'
      ? /* glsl */ `
        vec3 baseSakura = shadeLevel < .25
          ? mix(vec3(.320, .072, .138), vec3(.465, .142, .228), shadeLevel * 4.)
          : (shadeLevel < .5
            ? mix(vec3(.465, .142, .228), vec3(.575, .235, .330), (shadeLevel - .25) * 4.)
            : (shadeLevel < .75
              ? mix(vec3(.575, .235, .330), vec3(.640, .355, .435), (shadeLevel - .5) * 4.)
              : mix(vec3(.640, .355, .435), vec3(.700, .485, .555), (shadeLevel - .75) * 4.)));
        vec3 summerLeaf = shadeLevel < .45
          ? mix(vec3(.034, .078, .021), vec3(.062, .128, .030), shadeLevel / .45)
          : mix(vec3(.062, .128, .030), vec3(.112, .195, .048), (shadeLevel - .45) / .55);
        vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
        summerLeaf = mix(summerLeaf, linTint * mix(.62, 1.40, shadeLevel) * 1.12, mix(.38, .55, uTreeFarness));
        summerLeaf = mix(summerLeaf, summerLeaf * vec3(.90, 1.12, .86), uSummer * .55);
        vec3 offSeason = summerLeaf;
        if (uAutumn > .001) {
          float treeProg = uAutumn * (.72 + .45 * vSeed);
          float crownBias = (vLocalY - .45) * .28 + (ch - .5) * .16;
          float turn = smoothstep(.18, .62, treeProg + crownBias) * smoothstep(.02, .18, uAutumn);
          float hSel = clamp(mix(.25, .82, vTreeHue) + (ch - .5) * .16 + (vLocalY - .5) * .12, 0., 1.);
          vec3 autHue = hSel < .33
            ? mix(vec3(.240, .016, .014), vec3(.440, .048, .014), hSel / .33)
            : (hSel < .66
              ? mix(vec3(.440, .048, .014), vec3(.560, .145, .020), (hSel - .33) / .33)
              : mix(vec3(.560, .145, .020), vec3(.620, .310, .034), (hSel - .66) / .34));
          offSeason = mix(offSeason, autHue * mix(.58, 1.22, shadeLevel), turn);
        }
        if (uSnow > .001) {
          vec3 twig = mix(vec3(.078, .058, .048), vec3(.135, .108, .090), shadeLevel);
          offSeason = mix(offSeason, twig, uSnow * .82);
        }
        vec3 alb = isBark ? vec3(.068, .030, .021) : mix(offSeason, baseSakura, smoothstep(.05, .75, uSpring));
      `
      : species === 'cedar'
        ? /* glsl */ `
          vec3 fol = shadeLevel < .5
            ? mix(vec3(.019, .050, .023), vec3(.036, .092, .034), shadeLevel * 2.)
            : mix(vec3(.036, .092, .034), vec3(.072, .148, .048), (shadeLevel - .5) * 2.);
          vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
          fol = mix(fol, linTint * mix(.66, 1.38, shadeLevel) * 1.12, mix(.42, .60, uTreeFarness));
          fol = mix(fol, fol * vec3(.92, 1.08, .90), uSummer * .40);
          fol = mix(fol, fol * vec3(1.04, .98, .92), uAutumn * .18);
          fol = mix(fol, fol * vec3(.80, .93, .90), uSnow * .42);
          vec3 alb = isBark ? vec3(.235, .125, .064) : fol;
        `
        : species === 'bamboo'
          ? /* glsl */ `
            vec3 fol = shadeLevel < .5
              ? mix(vec3(.052, .145, .036), vec3(.098, .218, .052), shadeLevel * 2.)
              : mix(vec3(.098, .218, .052), vec3(.158, .285, .074), (shadeLevel - .5) * 2.);
            vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
            fol = mix(fol, mix(fol, linTint * mix(.72, 1.28, shadeLevel) * 1.35, .45), mix(.42, .56, uTreeFarness));
            fol = mix(fol, fol * vec3(.92, 1.09, .90), uSummer * .42);
            fol = mix(fol, fol * vec3(1.04, .98, .92), uAutumn * .18);
            fol = mix(fol, fol * vec3(.82, .94, .90), uSnow * .38);
            vec3 alb = fol;
          `
          : /* glsl */ `
            vec3 fol = shadeLevel < .5
              ? mix(vec3(.034, .078, .021), vec3(.062, .128, .030), shadeLevel * 2.)
              : mix(vec3(.062, .128, .030), vec3(.112, .195, .048), (shadeLevel - .5) * 2.);
            vec3 linTint = pow(max(vTint, vec3(.01)), vec3(2.2));
            fol = mix(fol, linTint * mix(.62, 1.42, shadeLevel) * 1.15, mix(.56, .66, uTreeFarness));
            fol = mix(fol, fol * vec3(.88, 1.12, .86), uSummer * (.5 + .5 * vDeciduous));
            if (uAutumn > .001) {
              float treeProg = uAutumn * vDeciduous * (.72 + .48 * vSeed);
              float crownBias = (vLocalY - .45) * .28 + (ch - .5) * .16;
              float turn = smoothstep(.18, .62, treeProg + crownBias) * smoothstep(.02, .18, uAutumn * vDeciduous);
              float hSel = clamp(vTreeHue + (ch - .5) * .18 + (vLocalY - .5) * .14, 0., 1.);
              vec3 autHue = hSel < .33
                ? mix(vec3(.240, .016, .014), vec3(.440, .048, .014), hSel / .33)
                : (hSel < .66
                  ? mix(vec3(.440, .048, .014), vec3(.560, .145, .020), (hSel - .33) / .33)
                  : mix(vec3(.560, .145, .020), vec3(.620, .310, .034), (hSel - .66) / .34));
              fol = mix(fol, autHue * mix(.58, 1.24, shadeLevel), turn);
              fol = mix(fol, fol * vec3(1.03, .98, .92), uAutumn * (1. - vDeciduous) * .25);
            }
            if (uSnow > .001) {
              vec3 winterTwig = mix(vec3(.082, .062, .052), vec3(.142, .114, .095), shadeLevel);
              fol = mix(fol, mix(fol * vec3(.82, .94, .90), winterTwig, vDeciduous * .82), uSnow);
            }
            ${allowFarBlossom ? `
            if (uSpring > .01 && vBlossom > .01) {
              float sakHash = fract(ch * 1.37 + vSeed * .41);
              float blossomTurn = smoothstep(vBlossom * 1.15, vBlossom * .25, sakHash)
                                * smoothstep(.05, .75, uSpring)
                                * smoothstep(.02, .18, vBlossom);
              vec3 sakCol = shadeLevel < .35 ? vec3(.420, .145, .220)
                : (shadeLevel < .7 ? vec3(.560, .255, .335) : vec3(.645, .395, .465));
              fol = mix(fol, sakCol, blossomTurn);
            }
            ` : ''}
            // On L2-L6 stands, blend lower bark toward under-canopy shade so distant groves never look like dark stilts.
            vec3 barkCol = ${level >= 3 ? 'fol * .55' : 'mix(vec3(.095, .058, .034), fol * .48, .45)'};
            vec3 alb = isBark ? barkCol : fol;
          `;

  const fragmentShader = /* glsl */ `
    ${ENV_GLSL}
    ${SHADOW_GLSL}
    ${VALLEY_MIST_GLSL}
    ${SURFACE_WEATHER_GLSL}
    ${IMPOSTOR_OCT_GLSL}
    uniform highp sampler2DArray tImpSurface;
    uniform highp sampler2DArray tImpNormalMeta;
    uniform float uSpeciesLayer;
    uniform float uTreeFarness;
    uniform float uMaxMip;
    uniform float uGroundFar;

    varying vec3 vWorld;
    varying vec3 vDepthVec;
    varying vec2 vUvA;
    ${highDetail ? `
    varying vec2 vUvB;
    varying vec2 vUvC;
    varying vec3 vWeights;
    ` : ''}
    varying float vMip;
    varying vec3 vTint;
    varying float vBlossom;
    varying vec4 vTreeMeta;
    varying float vRot;

    vec2 rot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(-v.y, v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(v.y, -v.x);
    }

    void main(){
      // Explicit analytical textureLod() allows early silhouette discard BEFORE normal fetch, shadows, or lighting.
      float alphaCut = mix(.48, .24, clamp(vMip / max(uMaxMip, 1.), 0., 1.));
      ${highDetail ? `
      vec4 sA = textureLod(tImpSurface, vec3(vUvA, uSpeciesLayer), vMip);
      vec4 sB = textureLod(tImpSurface, vec3(vUvB, uSpeciesLayer), vMip);
      vec4 sC = textureLod(tImpSurface, vec3(vUvC, uSpeciesLayer), vMip);
      float aSum = sA.a * vWeights.x + sB.a * vWeights.y + sC.a * vWeights.z;
      if (aSum < alphaCut) discard;
      vec3 wa = vec3(sA.a * vWeights.x, sB.a * vWeights.y, sC.a * vWeights.z) / max(aSum, 1e-4);
      vec3 surf = sA.rgb * wa.x + sB.rgb * wa.y + sC.rgb * wa.z;

      vec4 nA = textureLod(tImpNormalMeta, vec3(vUvA, uSpeciesLayer), vMip);
      vec4 nB = textureLod(tImpNormalMeta, vec3(vUvB, uSpeciesLayer), vMip);
      vec4 nC = textureLod(tImpNormalMeta, vec3(vUvC, uSpeciesLayer), vMip);
      vec3 nBlend = octDecodeNormal(nA.rg) * wa.x + octDecodeNormal(nB.rg) * wa.y + octDecodeNormal(nC.rg) * wa.z;
      vec3 nLoc = dot(nBlend, nBlend) > 1e-4 ? normalize(nBlend) : vec3(0., 1., 0.);
      float depthNorm = nA.b * wa.x + nB.b * wa.y + nC.b * wa.z;
      float clusterHash = nA.a * wa.x + nB.a * wa.y + nC.a * wa.z;
      ` : `
      vec4 sA = textureLod(tImpSurface, vec3(vUvA, uSpeciesLayer), vMip);
      if (sA.a < alphaCut) discard;
      vec3 surf = sA.rgb;
      vec4 nA = textureLod(tImpNormalMeta, vec3(vUvA, uSpeciesLayer), vMip);
      vec3 nLoc = octDecodeNormal(nA.rg);
      float depthNorm = nA.b;
      float clusterHash = nA.a;
      `}

      vec3 n = vec3(nLoc.x, nLoc.y, nLoc.z);
      n.xz = rot90XZ(n.xz, vRot);
      n = normalize(n);

      vec3 surfPos = vWorld + vDepthVec * (depthNorm * 2. - 1.);
      float shadeLevel = surf.r;
      bool isBark = surf.g < .04;
      float vLocalY = isBark ? .25 : clamp((surf.g - .06) / .94, 0., 1.);
      float ao = clamp(surf.b, .34, 1.);

      float vSeed = vTreeMeta.x;
      float vDeciduous = vTreeMeta.y;
      float vTreeHue = vTreeMeta.w;
      float ch = fract(clusterHash + vSeed * .618034);

      // L2 uses derivative-free 1-tap hardware PCF + cloudShadow; L3-L6 skip uShadowMap beyond shadow box.
      ${highDetail ? `
      float sh = 1.;
      if (uShadowOn > .5) {
        vec4 sc = uShadowMatrix * vec4(surfPos + n * uShadowWorld * 1.5, 1.);
        vec3 sp = sc.xyz / sc.w * .5 + .5;
        if (sp.x > 0. && sp.x < 1. && sp.y > 0. && sp.y < 1. && sp.z < 1.) {
          sh = textureLod(uShadowMap, vec3(sp.xy, sp.z - uShadowBias), 0.);
        }
        sh *= cloudShadow(surfPos);
      }
      ` : `
      float sh = uShadowOn > .5 ? cloudShadow(surfPos) : 1.;
      `}

      ${speciesAlbedoBlock}

      float vertOcc = isBark ? mix(.76, 1., vLocalY) : mix(.56, 1., smoothstep(0., .95, vLocalY));
      alb *= vertOcc;
      if (!isBark) {
        // Subtle world-space + baked cluster leaf-pocket tonal richness matching L0/L1 canopies
        float impCluster = vnoise(surfPos.xz * .38 + surfPos.y * .28) * .55 + ch * .45;
        float impPocket = mix(.80, 1.12, clamp(impCluster * .68 + vLocalY * .38, 0., 1.));
        alb *= mix(impPocket, 1., uTreeFarness * .45);
        vec3 impCool = vec3(.90, .99, .94);
        vec3 impWarm = ${species === 'sakura'
          ? 'mix(vec3(1.08, 1.05, .86), vec3(1.05, 1.00, 1.02), smoothstep(.05, .75, uSpring))'
          : 'vec3(1.08, 1.05, .86)'};
        alb *= mix(impCool, impWarm, smoothstep(.35, .88, impCluster * .55 + vLocalY * .52));
      }

      vec3 dryAlb = alb;
      float sCov = 0.;
      if (uSnow > .001 && !isBark) {
        float mottle = vnoise(surfPos.xz * .018) * .62 + vnoise(surfPos.xz * .095 + 17.3) * .38;
        float rawS = snowCoverFrom(n, surfPos, 0., mottle);
        float speciesKeep = mix(.34, .68, vDeciduous);
        float farAtten = mix(.85, .52, uTreeFarness);
        float crownTop = smoothstep(.42, .95, vLocalY) * step(.65, n.y);
        sCov = rawS * speciesKeep * farAtten * crownTop;
        if (sCov > .01) alb = snowMixAlbedo(alb, surfPos, sCov);
      }

      vec3 lit = shade(alb, n, surfPos, sh);
      float sunT = max(dot(n, uSunDir), 0.) * sh;
      vec3 an = abs(nLoc);
      float barkFaceK = nLoc.y > .5 ? 1.0 : (nLoc.y < -.5 ? .52 : (an.x > .5 ? .86 : .74));
      float faceK = isBark ? barkFaceK : mix(.72, 1.0, smoothstep(-.25, .85, nLoc.y));
      float appliedK = mix(1., faceK, .55 * (1. - .60 * sunT));
      float targetK = mix(1., .90, .42 * (1. - .60 * sunT));
      lit *= mix(appliedK, targetK, uTreeFarness * .75);
      float folAo = isBark ? ao : mix(1.0, ao, .40);
      lit *= mix(1., folAo, 1. - .45 * sunT);

      // Cool cyan-teal nocturnal shadow floor matching shadeVoxelSurface.
      lit += alb * vec3(.020, .026, .040) * uCity * folAo * faceK;

      float litPeak = max(max(lit.r, lit.g), lit.b);
      if (litPeak > .74) {
        float compressed = .74 + .22 * (1. - exp(-(litPeak - .74) * 1.8));
        lit *= compressed / litPeak;
      }

      if (uWetness > .004) {
        lit = applySurfaceRainWeather(lit, dryAlb, n, surfPos, sh, sCov);
      }

      vec3 col = applyValleyMist(applyHaze(lit, vec3(0.), surfPos), surfPos);

      if (!isBark) {
        vec3 viewDelta = cameraPosition - surfPos;
        vec3 viewDir = viewDelta / max(length(viewDelta), 1e-4);
        float backDot = max(dot(-viewDir, uSunDir), 0.);
        float back = backDot * backDot * backDot;
        float crownThin = smoothstep(.18, .92, vLocalY);
        float goldenSun = smoothstep(-.03, .08, uSunDir.y) * (1. - smoothstep(.18, .55, uSunDir.y));
        float rimBase = max(1.0 - abs(dot(viewDir, n)), 0.0);
        float leafRim = rimBase > 1e-4 ? pow(max(rimBase, 1e-4), 2.5) : 0.;
        float rimAlign = .28 + .72 * backDot * .75 + .25 * max(dot(n, uSunDir), 0.);
        vec3 sssTint = ${species === 'sakura'
          ? 'mix(mix(vec3(.96, 1.18, .42), vec3(1.22, 1.04, .36), goldenSun), vec3(1.10, .78, .86), smoothstep(.05, .75, uSpring))'
          : 'mix(vec3(.96, 1.18, .42), vec3(1.22, 1.04, .36), goldenSun)'};
        float sssVis = (.28 + .72 * sh) * (.46 + .28 * uSummer + .20 * goldenSun) * (1. - uSnow * .80 * vDeciduous);
        float trans = hazeTransmittance(surfPos) * valleyMistTransmittance(surfPos);
        vec3 backlit = uSunLight * alb * sssTint * back * crownThin * sssVis * .58;
        float rimGate = smoothstep(.24, .94, vLocalY) * (.32 + .68 * sh) * (1. - uCity * .85) * (1. - uSnow * .75 * vDeciduous);
        vec3 rimGlow = uSunLight * mix(alb, alb * vec3(1.18, 1.12, .52), .65) * leafRim * rimAlign * rimGate * (.15 + .22 * goldenSun) * (1. - uTreeFarness * .35);
        col += (backlit + rimGlow) * trans;
        // Soft highlight shoulder (caps asymptotically at 1.04 < 1.05 daytime bloom threshold, matching voxel-trees.ts)
        float fLuma = dot(col, vec3(.2126, .7152, .0722));
        if (fLuma > .92) {
          float softF = .92 + (.12 * (fLuma - .92)) / (.12 + (fLuma - .92));
          col *= softF / max(fLuma, 1e-4);
        }
      }

      vec3 toSurf = surfPos - cameraPosition;
      float radialDist = length(toSurf);
      float hFade = smoothstep(uGroundFar * .84, uGroundFar, radialDist);
      if (hFade > 0.) col = mix(col, skyBackground(toSurf / max(radialDist, 1e-4)), hFade);

      gl_FragColor = vec4(col, 1.);
    }
  `;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uForestEye,
      uChunkMeta,
      tImpSurface: { value: surfaceTex },
      tImpNormalMeta: { value: normalMetaTex },
      uSpeciesLayer: { value: layer },
      uTreeFarness: { value: opts.farness },
      uInnerSq: { value: opts.innerSq },
      uOuterSq: { value: opts.outerSq },
      uFallbackInnerSq: { value: opts.fallbackInnerSq },
      uChunkSize: { value: opts.chunkSize },
      uCenterY: { value: opts.centerY },
      uOrthoHalf: { value: opts.orthoHalf },
      uCellPad: { value: cellPad },
      uCellMax: { value: cellMax },
      uCellSize: { value: cellSize },
      uMaxMip: { value: maxMip },
    },
    vertexShader,
    fragmentShader,
    transparent: false,
    side: THREE.DoubleSide,
  });
  const key = `voxel-trees-impostor-${species}-${highDetail ? 'l2' : 'far'}`;
  mat.customProgramCacheKey = () => key;
  return mat;
}

/** Build the L1/L2 impostor shadow-caster depth material (sun-aligned 1-tap alpha test). */
export function createImpostorDepthMaterial(
  env: Env,
  uForestEye: { value: THREE.Vector2 },
  uChunkMeta: { value: THREE.DataTexture },
  surfaceTex: THREE.DataArrayTexture,
  opts: ImpostorMaterialOptions,
): THREE.ShaderMaterial {
  const layer = IMPOSTOR_SPECIES_INDEX[opts.species];
  const atlasSize = resolveAtlasSize({ atlasSize: opts.atlasSize });
  const cellSize = atlasSize / IMPOSTOR_GRID;
  const cellPad = 0.5 / cellSize;
  const cellMax = 1 - cellPad;
  const depthMip = cellSize >= 64 ? 1.0 : 0.0;
  const scaleRatio = new THREE.Vector2(
    opts.scaleRatio ? opts.scaleRatio[0] : 1,
    opts.scaleRatio ? opts.scaleRatio[1] : 1,
  );
  const gridMax = (IMPOSTOR_GRID - 1).toFixed(1);
  const invGrid = (1 / IMPOSTOR_GRID).toFixed(6);

  const vertexShader = /* glsl */ `
    attribute vec3 iPos;
    attribute vec2 iSize;
    attribute vec4 iShape;
    attribute float iChunkSlot;
    uniform float uTime;
    uniform vec3 uSunDir;
    uniform vec2 uForestEye;
    uniform float uInnerSq;
    uniform float uOuterSq;
    uniform float uFallbackInnerSq;
    uniform float uChunkSize;
    uniform sampler2D uChunkMeta;
    uniform float uCenterY;
    uniform float uOrthoHalf;
    uniform vec2 uScaleRatio;
    uniform float uCellPad;
    uniform float uCellMax;

    ${IMPOSTOR_OCT_GLSL}

    float forestHash12(vec2 p){
      vec3 p3 = fract(vec3(p.xyx) * .1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    bool treeVisible(vec2 xz, float childMask){
      vec2 dEye = xz - uForestEye;
      float distSq = dot(dEye, dEye);
      float tr = .9 + .2 * forestHash12(xz);
      float trSq = tr * tr;
      float effInnerSq = uInnerSq;
      if (uChunkSize > 0. && childMask < 14.5) {
        vec2 q = clamp(floor(mod(xz, uChunkSize) / (uChunkSize * .5)), 0., 1.);
        int bit = int(q.y + .5) * 2 + int(q.x + .5);
        float ready = float((int(childMask + .5) >> bit) & 1);
        effInnerSq = mix(uFallbackInnerSq, uInnerSq, ready);
      }
      return distSq >= effInnerSq * trSq && distSq < uOuterSq * trSq;
    }
    float streamScale(float fadeStart, float seed){
      if (fadeStart < 0.) return 1.;
      float t = clamp((uTime - fadeStart - seed * .12) / .36, 0., 1.);
      float inv = 1. - t;
      return 1. - inv * inv * inv;
    }
    vec2 rot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(-v.y, v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(v.y, -v.x);
    }
    vec2 invRot90XZ(vec2 v, float q){
      if (q < .125) return v;
      if (q < .375) return vec2(v.y, -v.x);
      if (q < .625) return vec2(-v.x, -v.y);
      return vec2(-v.y, v.x);
    }
    vec2 aspectScaleXZ(float z){
      float q = floor(z * 6. + .5) / 6.;
      return vec2(mix(.92, 1.08, q), mix(1.08, .92, q));
    }
    varying vec2 vUv;

    void main(){
      vec4 cMeta = texelFetch(uChunkMeta, ivec2(int(iChunkSlot + .5), 0), 0);
      if (!treeVisible(iPos.xz, cMeta.x)) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      float grow = streamScale(cMeta.y, iShape.y);
      if (grow <= .001) {
        gl_Position = vec4(2., 2., 2., 1.);
        return;
      }
      vec2 sc = iSize * vec2(${opts.scaleXZMax.toFixed(1)}, ${opts.scaleYMax.toFixed(1)}) * uScaleRatio;
      vec2 xzAspect = aspectScaleXZ(iShape.z);
      float growXZ = mix(.35, 1., grow);
      vec3 instScale = vec3(sc.x * xzAspect.x * growXZ, sc.y * grow, sc.x * xzAspect.y * growXZ);
      vec3 centerW = iPos + vec3(0., uCenterY * instScale.y, 0.);
      vec3 sunDirSafe = normalize(vec3(uSunDir.x, max(uSunDir.y, .018), uSunDir.z));
      vec2 unrotXZ = invRot90XZ(sunDirSafe.xz, iShape.x);
      vec3 viewDirW = normalize(vec3(unrotXZ.x, sunDirSafe.y, unrotXZ.y));

      vec3 rTpl, uTpl;
      impBasis(viewDirW, rTpl, uTpl);
      vec3 localOffsetNorm = rTpl * position.x + uTpl * position.y;
      float rScale = length(rTpl * instScale);
      float uScale = length(uTpl * instScale);
      vec3 offsetWorld = rTpl * (position.x * rScale * uOrthoHalf) + uTpl * (position.y * uScale * uOrthoHalf);
      offsetWorld.xz = rot90XZ(offsetWorld.xz, iShape.x);
      vec3 wp = centerW + offsetWorld;

      vec2 cell = clamp(floor(hemiOctEncode(viewDirW) * ${gridMax} + .5), vec2(0.), vec2(${gridMax}));
      vec3 cellDir = hemiOctDecode(cell / ${gridMax});
      vec3 cR, cU;
      impBasis(cellDir, cR, cU);
      vec2 cellUv = clamp(vec2(dot(localOffsetNorm, cR), dot(localOffsetNorm, cU)) * .5 + .5, vec2(uCellPad), vec2(uCellMax));
      vUv = (cell + cellUv) * ${invGrid};
      gl_Position = projectionMatrix * viewMatrix * (modelMatrix * vec4(wp, 1.));
    }
  `;

  const fragmentShader = /* glsl */ `
    #include <packing>
    uniform highp sampler2DArray tImpSurface;
    uniform float uSpeciesLayer;
    uniform float uDepthMip;
    varying vec2 vUv;
    void main(){
      if (textureLod(tImpSurface, vec3(vUv, uSpeciesLayer), uDepthMip).a < .42) discard;
      gl_FragColor = packDepthToRGBA(gl_FragCoord.z);
    }
  `;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uForestEye,
      uChunkMeta,
      tImpSurface: { value: surfaceTex },
      uSpeciesLayer: { value: layer },
      uInnerSq: { value: opts.innerSq },
      uOuterSq: { value: opts.outerSq },
      uFallbackInnerSq: { value: opts.fallbackInnerSq },
      uChunkSize: { value: opts.chunkSize },
      uCenterY: { value: opts.centerY },
      uOrthoHalf: { value: opts.orthoHalf },
      uScaleRatio: { value: scaleRatio },
      uCellPad: { value: cellPad },
      uCellMax: { value: cellMax },
      uDepthMip: { value: depthMip },
    },
    vertexShader,
    fragmentShader,
    side: THREE.DoubleSide,
  });
  mat.customProgramCacheKey = () => 'voxel-trees-impostor-depth';
  return mat;
}
