import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from '../valley-mist-glsl.ts';
import { WET_ROAD_GLSL } from '../wet-road-glsl.ts';
import { BUILT_GLSL } from '../building-occlusion.ts';
import { STREET_LAMPS_GLSL } from '../street-lamps-glsl.ts';
import { RAIL_BALLAST } from '../rail-ballast.ts';
import { BAY_HANDOFF, type Box } from '../geo.ts';
import { releaseGeometryOnUpload } from '../geometry-memory.ts';
import type { Heightfield } from '../heightfield.ts';
import type { BasinSheet, GridMeta } from '../data.ts';
import type { KamoChannel } from '../kamo-channel.ts';
import { LINE, type LineFeature } from '../lines-data.ts';
import { SHADOW_LAYER } from '../shadow.ts';
import { terrainPositions, terrainPositionsAsync } from '../terrain-grid.ts';
import { terrainTiles } from '../terrain-tiles.ts';
import { yieldFrameWork } from '../task-yield.ts';
import {
  MAX_VOXEL_LIGHTS,
  VOXEL_SHADE_GLSL,
  VoxelLightRig,
  createVoxelMaterial,
} from './voxel-shader.ts';
import {
  DAIMONJI_STROKES,
  KINKAKU_LOCAL,
  KIYOMIZU_LOCAL,
  TERRACE_RINGS,
  TERRACE_RINGS_LITE,
  hasRoadCell,
  ringShelfOffset,
  sampleTerraceCellHeight,
  snapTerraceAnchor,
  terraceRadialOffset,
  terraceRingsForMode,
  type BuildTerracedShellOptions,
  type BuiltTerraceQuadrantRing,
  type BuiltTerraceRing,
  type ChannelLike,
  type HeightfieldLike,
  type PackedTerraceMesh,
  type PackedTerraceRoadLines,
  type RoadCellBitfield,
  type RoadCellLookup,
  type SerializedTerraceRing,
  type TerraceCellSample,
  type TerraceRingConfig,
  type TerraceRingSpec,
  type TerraceWorkerReq,
  type TerraceWorkerRes,
  type TerracedShellQuadrantsResult,
  type TerracedShellResult,
  type WoodlandCpuSampler,
} from './voxel-terrace-config.ts';

type TerraceWorkerModule = typeof import('./voxel-terrace.worker.ts');

let syncTerraceModule: TerraceWorkerModule | null = null;
let syncTerraceModulePromise: Promise<TerraceWorkerModule> | null = null;

function tryLoadSyncTerraceModuleNode(): TerraceWorkerModule | null {
  if (syncTerraceModule) return syncTerraceModule;
  if (typeof Worker !== 'undefined') return null;
  const proc = (globalThis as {
    process?: {
      getBuiltinModule?: (id: string) => { createRequire?: (url: string) => (spec: string) => unknown } | undefined;
    };
  }).process;
  const nodeModule = proc?.getBuiltinModule?.('node:module');
  if (typeof nodeModule?.createRequire !== 'function') return null;
  try {
    const req = nodeModule.createRequire(import.meta.url);
    syncTerraceModule = req('./voxel-terrace.worker.ts') as TerraceWorkerModule;
    return syncTerraceModule;
  } catch {
    return null;
  }
}

async function loadTerraceFallbackModule(): Promise<TerraceWorkerModule> {
  if (syncTerraceModule) return syncTerraceModule;
  const nodeMod = tryLoadSyncTerraceModuleNode();
  if (nodeMod) return nodeMod;
  if (!syncTerraceModulePromise) {
    syncTerraceModulePromise = import('./voxel-terrace.worker.ts').then((mod) => {
      syncTerraceModule = mod;
      return mod;
    });
  }
  return syncTerraceModulePromise;
}

function requireSyncTerraceModule(): TerraceWorkerModule {
  const mod = tryLoadSyncTerraceModuleNode();
  if (!mod) {
    throw new Error('Synchronous terrace mesh builders require Node or a preloaded voxel-terrace.worker.ts fallback');
  }
  return mod;
}

export function buildRoadCellSet(lines: readonly LineFeature[]): RoadCellBitfield {
  return requireSyncTerraceModule().buildRoadCellSet(lines);
}

export function buildTerraceRingMesh(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts?: BuildTerracedShellOptions,
): BuiltTerraceRing {
  return requireSyncTerraceModule().buildTerraceRingMesh(hf, anchor, ring, opts);
}

export function buildTerraceRingQuadrants(
  hf: HeightfieldLike,
  anchor: { x: number; z: number },
  ring: TerraceRingConfig,
  opts?: BuildTerracedShellOptions,
): BuiltTerraceQuadrantRing {
  return requireSyncTerraceModule().buildTerraceRingQuadrants(hf, anchor, ring, opts);
}

export function buildTerracedNearShell(
  hf: HeightfieldLike,
  eye: { x: number; z: number },
  opts?: BuildTerracedShellOptions,
): TerracedShellResult {
  return requireSyncTerraceModule().buildTerracedNearShell(hf, eye, opts);
}

export function buildTerracedNearShellQuadrants(
  hf: HeightfieldLike,
  eye: { x: number; z: number },
  opts?: BuildTerracedShellOptions,
): TerracedShellQuadrantsResult {
  return requireSyncTerraceModule().buildTerracedNearShellQuadrants(hf, eye, opts);
}

export {
  TERRACE_RINGS,
  TERRACE_RINGS_LITE,
  hasRoadCell,
  ringShelfOffset,
  sampleTerraceCellHeight,
  snapTerraceAnchor,
  terraceRadialOffset,
  terraceRingsForMode,
  type BuildTerracedShellOptions,
  type BuiltTerraceQuadrantRing,
  type BuiltTerraceRing,
  type ChannelLike,
  type HeightfieldLike,
  type PackedTerraceMesh,
  type RoadCellBitfield,
  type RoadCellLookup,
  type TerraceCellSample,
  type TerraceRingConfig,
  type TerraceRingSpec,
  type TerracedShellQuadrantsResult,
  type TerracedShellResult,
  type WoodlandCpuSampler,
};

/** Camera move distance (metres) that triggers a synchronous shell rebuild (Node/fallback mode). */
export const TERRACE_REBUILD_DIST_SYNC = 80;

/** Camera move distance (metres) that triggers an async Web Worker shell rebuild in browsers (Ring 0 = 384 m -> >= 176 m ahead). */
export const TERRACE_REBUILD_DIST_WORKER = 208;

/** Minimum ms between consecutive worker shell dispatches during smooth walking/panning (bypassed on >320m jumps). */
const TERRACE_WORKER_COOLDOWN_MS = 850;

/** Leaf renderOrder for base mosaic terrain tiles (after buildings/roads/terraces/water for hardware Early-Z). */
export const BASE_TERRAIN_RENDER_ORDER = 12;

/** Leaf renderOrder for the 3D terraced near voxel shell (after buildings/roads at 0, before base terrain at 12). */
export const TERRACE_SHELL_RENDER_ORDER = 1;

/** Road field GLSL helper matching `roads.ts` without extensionless transitive imports on Node 26. */
const VOXEL_TERRAIN_ROAD_GLSL = /* glsl */ `
uniform highp sampler2DArray uRoads;
uniform vec4 uRoadBox;
uniform float uRoadsOn;
uniform sampler2D uRegionRoads;
uniform vec4 uRegionRoadBox;
uniform float uRegionRoadsOn;

struct Road { float edge; float avenue; float centre; float rail; };

Road roadAt(vec2 p){
  vec2 uv = (p - uRoadBox.xy) / (uRoadBox.zw - uRoadBox.xy);
  ivec3 grid = textureSize(uRoads, 0);
  float pages = float(grid.z), page = clamp(floor(uv.y * pages), 0., pages - 1.);
  float interior = grid.z > 1 ? 1. - 8. / float(grid.y) : 1.;
  vec2 st = vec2(uv.x, .5 + (.5 - (uv.y * pages - page)) * interior);
  vec2 scale = vec2(1., -pages * interior);
  vec4 f = textureGrad(uRoads, vec3(st, page), dFdx(uv) * scale, dFdy(uv) * scale);
  if (uRoadsOn < .5 || uv.x <= 0. || uv.x >= 1. || uv.y <= 0. || uv.y >= 1.) f = vec4(1.);
  vec2 ru = (p - uRegionRoadBox.xy) / (uRegionRoadBox.zw - uRegionRoadBox.xy);
  vec2 rdx = dFdx(ru) * vec2(1., -1.), rdy = dFdy(ru) * vec2(1., -1.);
  if (uRegionRoadsOn > .5) {
    vec4 rf = textureGrad(uRegionRoads, vec2(ru.x, 1. - ru.y), rdx, rdy);
    if (ru.x > 0. && ru.x < 1. && ru.y > 0. && ru.y < 1.) f = min(f, rf);
  }
  Road r;
  r.edge = f.r * 40. - 8.;
  r.avenue = f.g * 40. - 8.;
  r.centre = f.b * 32.;
  r.rail = f.a * 40. - 8.;
  return r;
}
`;

export interface TerrainTextures {
  aerialWide: THREE.Texture;
  aerialWideBox: Box;
  aerialCity: THREE.Texture | null;
  aerialCityBox: Box;
  sheets?: BasinSheet[];
  normalFar: THREE.Texture;
  normalFarBox: Box;
  normalNear: THREE.Texture;
  normalNearBox: Box;
  regional?: { normal: THREE.Texture; box: Box };
  outer?: { normal: THREE.Texture; photo: THREE.Texture; box: Box };
  photos?: Box[];
}

const v4 = (b: Box) => new THREE.Vector4(b[0], b[1], b[2], b[3]);

function writeRegionalNormalLayer(
  bytes: Uint8Array,
  w: number,
  h: number,
  regional?: THREE.Texture,
): void {
  const layerBytes = w * h * 2;
  const regImg = regional?.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const rw = regImg?.width ?? 0;
  const rh = regImg?.height ?? 0;
  if (regImg?.data && rw > 0 && rh > 0 && regImg.data.length >= rw * rh * 4) {
    const src = regImg.data;
    if (rw === w && rh === h) {
      for (let p = 0, n = w * h; p < n; p++) {
        bytes[layerBytes + p * 2] = src[p * 4];
        bytes[layerBytes + p * 2 + 1] = src[p * 4 + 2];
      }
    } else {
      for (let y = 0; y < h; y++) {
        const v = ((y + 0.5) / h) * rh - 0.5;
        const y0 = Math.max(0, Math.min(rh - 1, Math.floor(v)));
        const y1 = Math.max(0, Math.min(rh - 1, y0 + 1));
        const fy = Math.max(0, Math.min(1, v - y0));
        for (let x = 0; x < w; x++) {
          const u = ((x + 0.5) / w) * rw - 0.5;
          const x0 = Math.max(0, Math.min(rw - 1, Math.floor(u)));
          const x1 = Math.max(0, Math.min(rw - 1, x0 + 1));
          const fx = Math.max(0, Math.min(1, u - x0));
          const i00 = (y0 * rw + x0) * 4;
          const i10 = (y0 * rw + x1) * 4;
          const i01 = (y1 * rw + x0) * 4;
          const i11 = (y1 * rw + x1) * 4;
          const dst = layerBytes + (y * w + x) * 2;
          const topX = src[i00] + (src[i10] - src[i00]) * fx;
          const botX = src[i01] + (src[i11] - src[i01]) * fx;
          bytes[dst] = Math.round(topX + (botX - topX) * fy);
          const topZ = src[i00 + 2] + (src[i10 + 2] - src[i00 + 2]) * fx;
          const botZ = src[i01 + 2] + (src[i11 + 2] - src[i01 + 2]) * fx;
          bytes[dst + 1] = Math.round(topZ + (botZ - topZ) * fy);
        }
      }
    }
  } else {
    bytes.fill(128, layerBytes);
  }
}

function finalizeLocalNormalsTexture(bytes: Uint8Array, w: number, h: number): THREE.DataArrayTexture {
  const tex = new THREE.DataArrayTexture(bytes, w, h, 2);
  tex.format = THREE.RGFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function packLocalNormals(near: THREE.Texture, regional?: THREE.Texture): THREE.DataArrayTexture {
  const nearImg = near.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const w = Math.max(1, nearImg?.width ?? 1);
  const h = Math.max(1, nearImg?.height ?? 1);
  const layerBytes = w * h * 2;
  const bytes = new Uint8Array(layerBytes * 2);
  if (nearImg?.data && nearImg.data.length >= w * h * 4) {
    const src = nearImg.data;
    for (let p = 0, n = w * h; p < n; p++) {
      bytes[p * 2] = src[p * 4];
      bytes[p * 2 + 1] = src[p * 4 + 2];
    }
  } else {
    bytes.fill(128, 0, layerBytes);
  }
  writeRegionalNormalLayer(bytes, w, h, regional);
  return finalizeLocalNormalsTexture(bytes, w, h);
}

/** Rebuild `uLocalNormals` preserving layer 0 directly from the existing packed DataArrayTexture so `normalNear` can be disposed right after init. */
function repackLocalNormalsFromExisting(
  prev: THREE.DataArrayTexture,
  regional?: THREE.Texture,
): THREE.DataArrayTexture {
  const prevImg = prev.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
  const w = Math.max(1, prevImg?.width ?? 1);
  const h = Math.max(1, prevImg?.height ?? 1);
  const layerBytes = w * h * 2;
  const bytes = new Uint8Array(layerBytes * 2);
  if (prevImg?.data && prevImg.data.length >= layerBytes) {
    bytes.set(prevImg.data.subarray(0, layerBytes), 0);
  } else {
    bytes.fill(128, 0, layerBytes);
  }
  writeRegionalNormalLayer(bytes, w, h, regional);
  return finalizeLocalNormalsTexture(bytes, w, h);
}

export function normalTexture(meta: GridMeta, data: Uint8Array): THREE.DataTexture {
  const { nx, nz } = meta;
  const tex = new THREE.DataTexture(data, nx, nz, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function createTerraceWarmupGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0, 0.01]), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 127, 0, 0, 127, 0, 0, 127, 0]), 3, true));
  geo.setAttribute('aColor', new THREE.BufferAttribute(new Uint8Array([25, 25, 25, 25, 25, 25, 25, 25, 25]), 3, true));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0]), 4));
  geo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
  return geo;
}

function packedTerraceToGeometry(packed: PackedTerraceMesh): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(packed.positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(packed.normals, 3, true));
  geo.setAttribute('aColor', new THREE.BufferAttribute(packed.colors, 3, true));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(packed.voxels, 4));
  geo.setIndex(new THREE.BufferAttribute(packed.indices, 1));
  const box = new THREE.Box3(
    new THREE.Vector3(packed.bounds.min[0], packed.bounds.min[1], packed.bounds.min[2]),
    new THREE.Vector3(packed.bounds.max[0], packed.bounds.max[1], packed.bounds.max[2]),
  );
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  // boundingBox & boundingSphere are pre-populated from packed.bounds -> safe skipBounds
  releaseGeometryOnUpload(geo, { skipBounds: true });
  return geo;
}

function extractChannelWaterLines(channel: KamoChannel): LineFeature[] {
  const out: LineFeature[] = [];
  for (let i = 0; i < channel.polygons.length; i++) {
    const poly = channel.polygons[i];
    out.push({ kind: LINE.water, attr: 2, pts: poly.outer });
    for (let h = 0; h < poly.holes.length; h++) {
      out.push({ kind: LINE.waterHole, attr: 0, pts: poly.holes[h] });
    }
  }
  return out;
}

function packTerraceRoadLines(lines: readonly LineFeature[]): PackedTerraceRoadLines {
  let count = 0;
  let totalFloats = 0;
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind === LINE.road && (f.attr & 15) >= 1) {
      count++;
      totalFloats += f.pts.length;
    }
  }
  const pts = new Float32Array(totalFloats);
  const offsets = new Uint32Array(count + 1);
  const attrs = new Uint8Array(count);
  let idx = 0;
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind === LINE.road && (f.attr & 15) >= 1) {
      offsets[idx] = cursor;
      attrs[idx] = f.attr;
      pts.set(f.pts, cursor);
      cursor += f.pts.length;
      idx++;
    }
  }
  offsets[count] = cursor;
  return { pts, offsets, attrs };
}

function buildMosaicFragmentShader(
  sheetsLen: number,
  photoCount: number,
  photoOrder: readonly number[],
  allowCutout: boolean,
): string {
  return /* glsl */ `
    ${ENV_GLSL}
    ${SHADOW_GLSL}
    ${WET_ROAD_GLSL}
    ${VALLEY_MIST_GLSL}
    ${SURFACE_WEATHER_GLSL}
    uniform vec4 uVLPos[${MAX_VOXEL_LIGHTS}];
    uniform vec4 uVLCol[${MAX_VOXEL_LIGHTS}];
    uniform int uVLN;
    uniform vec4 uVLBounds;
    uniform vec4 uTerrainBounds;
    uniform float uSurveyOn;
    uniform sampler2D uAerialWide;
    uniform vec4 uAerialWideBox;
    uniform sampler2D uAerialCity;
    uniform vec4 uSheetBoxes[${sheetsLen}];
    uniform vec4 uSheetUVs[${sheetsLen}];
    uniform float uRegionClose;
    uniform float uCityOn;
    uniform sampler2D uWoodland;
    uniform vec4 uWoodlandBox;
    uniform float uWoodlandOn;
    uniform vec4 uTempleGrounds;
    uniform sampler2D uNormalFar;
    uniform vec4 uNormalFarBox;
    uniform highp sampler2DArray uLocalNormals;
    uniform vec4 uNormalNearBox;
    uniform vec4 uRegionalBox;
    uniform float uRegionalOn;
    uniform sampler2D uOuterNormal;
    uniform sampler2D uOuterPhoto;
    uniform vec4 uOuterBox;
    uniform float uOuterOn;
    uniform float uOuterFadeStart;
    ${allowCutout ? `
    uniform float uBayHandoff;
    uniform sampler2D uKamoMask;
    uniform vec4 uKamoBox;
    uniform float uKamoOn;
    ` : ''}
    ${Array.from({ length: photoCount }, (_, i) => `uniform vec4 uPhotoBox${i}; uniform sampler2D uPhoto${i}; uniform float uPhotoOn${i}; uniform float uPhotoRaw${i};`).join('\n')}
    ${VOXEL_TERRAIN_ROAD_GLSL}
    ${BUILT_GLSL}
    ${STREET_LAMPS_GLSL}
    uniform vec4 uStrokes[4];
    varying vec3 vWorld;
    varying vec2 vGeo;
    varying float vElevRaw;

    vec2 boxUv(vec4 b, vec2 p){ return (p - b.xy) / (b.zw - b.xy); }
    vec3 blockPhoto(sampler2D image, vec4 box, vec2 p, vec2 dx, vec2 dy){
      vec2 scale = vec2(1., -1.) / (box.zw - box.xy);
      vec2 uv = boxUv(box, p) * vec2(1., -1.) + vec2(0., 1.);
      return textureGrad(image, uv, dx * scale, dy * scale).rgb;
    }
    float segment(vec2 p, vec4 s){
      vec2 ab = s.zw - s.xy;
      return length(p - s.xy - ab * clamp(dot(p - s.xy, ab) / dot(ab, ab), 0., 1.));
    }
    float boxInset(vec4 b, vec2 p){
      vec2 d = min(p - b.xy, b.zw - p);
      return min(d.x, d.y);
    }
    float inside(vec4 b, vec2 p, float m){
      return smoothstep(0., m, boxInset(b, p));
    }
    void overlayPhoto(inout vec3 photo, sampler2D image, vec4 box, vec2 qp,
                      vec2 dx, vec2 dy, float raw, float localWeight, vec3 baseLow){
      vec2 uv = boxUv(box, qp);
      vec2 edge = min(uv, 1. - uv);
      if (min(edge.x, edge.y) <= 0.) return;
      float k = raw > .5 ? smoothstep(0., .10, min(edge.x, edge.y))
                         : inside(box, qp, 120.) * localWeight;
      if (k <= 0.) return;
      vec2 scale = vec2(1., -1.) / (box.zw - box.xy);
      uv.y = 1. - uv.y;
      vec4 samplePhoto = textureGrad(image, uv, dx * scale, dy * scale);
      if (samplePhoto.a <= .02) return;
      vec3 rgb = samplePhoto.a < .99 ? clamp(samplePhoto.rgb / samplePhoto.a, 0., 1.) : samplePhoto.rgb;
      if (raw > .5) {
        vec4 low = textureGrad(image, uv, vec2(.026, 0.), vec2(0., .026));
        vec3 gain = clamp((baseLow + .05) / (low.rgb + .05), vec3(.62), vec3(1.56));
        rgb = clamp(rgb * mix(vec3(1.), gain, smoothstep(.82, .99, low.a)), 0., 1.);
      }
      photo = mix(photo, rgb, k * samplePhoto.a);
    }
    float forestEvergreenMask(vec2 p, float elev, float nz){
      float grove = smoothstep(.30, .70, vnoise(p * .004545) * .72 + vnoise(p * .01333) * .28);
      float elevBias = smoothstep(180., 580., elev) * .34;
      float northBias = (1. - smoothstep(-.32, .18, nz)) * .16;
      return clamp(grove * .48 + elevBias + northBias, .06, .94);
    }
    vec3 unpackLocalNormal(vec2 rg){
      vec2 xz = rg * 2. - 1.;
      return vec3(xz.x, sqrt(max(1e-4, 1. - dot(xz, xz))), xz.y);
    }

    // Sample aerial ground & woodland at quantized voxel-mosaic cell center qp while preserving
    // continuous screen-space gradients (dx, dy) so mip selection never spikes or shimmers at cell edges.
    vec4 sampleMosaicAerial(vec2 qp, vec2 dx, vec2 dy){
      vec3 photo = vec3(0.);
      float remaining = 1., coverage = 0.;
      for (int i = ${sheetsLen - 1}; i >= 0; i--) {
        vec4 box = uSheetBoxes[i], rect = uSheetUVs[i];
        float weight = inside(box, qp, 160.) * uCityOn;
        if (weight > 0. && remaining > 0.) {
          vec2 uv = mix(rect.xy, rect.zw, boxUv(box, qp) * vec2(1., -1.) + vec2(0., 1.));
          vec2 scale = (rect.zw - rect.xy) / (box.zw - box.xy) * vec2(1., -1.);
          photo += remaining * weight * textureGrad(uAerialCity, uv, dx * scale, dy * scale).rgb;
          coverage = max(coverage, weight);
          remaining *= 1. - weight;
        }
      }
      if (remaining > 0.) {
        float outer = uOuterOn * (1. - inside(uAerialWideBox, qp, 300.));
        if (outer < 1.) photo += remaining * (1. - outer) * blockPhoto(uAerialWide, uAerialWideBox, qp, dx, dy);
        if (outer > 0.) {
          float mapped = max(uSurveyOn, inside(uOuterBox, qp, 1000.));
          vec3 background = vec3(.22, .25, .22);
          if (mapped > 0.) background = mix(background, blockPhoto(uOuterPhoto, uOuterBox, qp, dx, dy), mapped);
          photo += remaining * outer * background;
        }
      }
      vec2 forestUV = (qp - uWoodlandBox.xy) / (uWoodlandBox.zw - uWoodlandBox.xy);
      float forest = textureLod(uWoodland, clamp(forestUV, 0., 1.), 0.).r * uWoodlandOn * inside(uWoodlandBox, qp, 5.);

      ${photoCount > 0 ? `
      vec3 baseLow = vec3(0.);
      if (${photoOrder.map(i => `(uPhotoOn${i} > 0. && uPhotoRaw${i} > .5)`).join(' || ')}) {
        baseLow = uOuterOn > .5 && inside(uAerialWideBox, qp, 300.) < .5
          ? textureGrad(uOuterPhoto, clamp(boxUv(uOuterBox, qp) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.012, 0.), vec2(0., .012)).rgb
          : textureGrad(uAerialWide, clamp(boxUv(uAerialWideBox, qp) * vec2(1., -1.) + vec2(0., 1.), 0., 1.), vec2(.018, 0.), vec2(0., .018)).rgb;
      }
      ${photoOrder.map(i => `
      if (uPhotoOn${i} > 0.) overlayPhoto(photo, uPhoto${i}, uPhotoBox${i}, qp, dx, dy,
        uPhotoRaw${i}, ${i === 0 ? '1. - coverage * (1. - uRegionClose)' : '1.'}, baseLow);`).join('')}` : ''}
      return vec4(photo, forest);
    }

    void main(){
      // 1. Uniform-flow screen derivatives (MUST precede any cutout branch)
      vec2 p = vGeo;
      float dist = length(vWorld - cameraPosition);
      vec2 dx = dFdx(p), dy = dFdy(p);
      float fwWorld = max(length(dx), length(dy));
      float fwy = max(fwidth(vElevRaw), 1e-3);

      // Adaptive power-of-two voxel-mosaic cell sizes:
      // C = 16 * exp2(ceil(log2(max(fwWorld * 5.0, 4.0) / 16.0))) with C1-smooth octave crossfade.
      // Fade mosaic quantization out cleanly at high-altitude footprints (fwWorld > 4.5..14 m/px)
      // AND on distant forested mountain slopes (> 320 m) so Arashiyama, Kameoka, and Atago
      // read as lush continuous canopy ridges instead of coarse checkerboard tiles.
      float octTarget = log2(max(fwWorld * 5.0, 4.0) / 16.0);
      float octHi = ceil(octTarget);
      float octLo = octHi - 1.0;
      float C1 = 16.0 * exp2(octHi);
      float C0 = max(4.0, 16.0 * exp2(octLo));
      float octMix = C1 > C0 + 0.01 ? smoothstep(0.12, 0.88, 1.0 - (octHi - octTarget)) : 0.0;
      float woodlandHint = 0.0;
      if (uWoodlandOn > 0.5 && dist > 180.0) {
        vec2 woodlandHintUv = (p - uWoodlandBox.xy) / (uWoodlandBox.zw - uWoodlandBox.xy);
        woodlandHint = textureLod(uWoodland, clamp(woodlandHintUv, 0., 1.), 0.).r * inside(uWoodlandBox, p, 5.);
      }
      float distantHillSmooth = smoothstep(0.18, 0.55, woodlandHint) * smoothstep(180.0, 950.0, dist);
      // Smooth continuous aerial photography (zero coarse 4-16 m square mosaic quantization -> faster 1-tap sampling)
      float mosaicWeight = 0.0;

      vec2 cell0 = floor(p / C0);
      vec2 cell1 = floor(p / C1);
      vec2 p0 = mix(p, (cell0 + 0.5) * C0, mosaicWeight);
      vec2 p1 = mix(p, (cell1 + 0.5) * C1, mosaicWeight);
      vec2 pMosaic = mix(p0, p1, octMix);

      ${allowCutout ? `
      bool bayDiscard = uBayHandoff > .5 && p.x < ${BAY_HANDOFF.x}. && p.y > ${BAY_HANDOFF.z}.;
      vec2 riverUv = boxUv(uKamoBox, p);
      vec2 river = texture2D(uKamoMask, riverUv).rg * inside(uKamoBox, p, 1.) * uKamoOn;
      ` : ''}

      // Sample overview normal/night-light sheets at continuous p so high-altitude Uji/Otsu
      // night lights and mountain ridges never quantize into giant square blocks.
      vec4 basinSurface = textureLod(uNormalFar, boxUv(uNormalFarBox, p), 0.);
      vec4 outerSurface = textureLod(uOuterNormal, boxUv(uOuterBox, p), 0.);
      vec3 nf = basinSurface.xyz * 2. - 1.;
      vec3 nn = unpackLocalNormal(textureLod(uLocalNormals, vec3(boxUv(uNormalNearBox, pMosaic), 0.), 0.).rg);
      vec3 no = outerSurface.xyz * 2. - 1.;
      float basin = inside(uNormalFarBox, p, 300.);
      nf = mix(nf, mix(no, nf, basin), uOuterOn);
      vec3 n = normalize(mix(nf, nn, inside(uNormalNearBox, p, 300.)));
      float regional = inside(uRegionalBox, p, 120.) * uRegionalOn;
      vec3 nr = unpackLocalNormal(textureLod(uLocalNormals, vec3(boxUv(uRegionalBox, pMosaic), 1.), 0.).rg);
      n = normalize(mix(n, nr, regional));

      // One call site keeps ANGLE/FXC from inlining the entire atlas and
      // regional photo stack twice. Only the octave transition needs two taps.
      int taps = octMix > .001 && mosaicWeight > .001 ? 2 : 1;
      vec4 mosaic = vec4(0.);
      for (int tap = 0; tap < taps; ++tap) {
        vec4 sampleValue = sampleMosaicAerial(tap == 0 ? p0 : p1, dx, dy);
        vec2 cell = tap == 0 ? cell0 : cell1;
        sampleValue.rgb *= 1. + (hash12(cell + 19.7) * 2. - 1.) * .048 * mosaicWeight;
        mosaic = tap == 0 ? sampleValue : mix(mosaic, sampleValue, octMix * mosaicWeight);
      }
      vec3 surveyPhoto = mosaic.rgb;
      vec3 photo = surveyPhoto;
      float mappedForest = mosaic.a;

      float photoLuma = dot(photo, vec3(.2126, .7152, .0722));
      photo = max(photo - vec3(.006, .007, .009) * smoothstep(.02, .18, photoLuma), vec3(0.));
      float photoGreen = smoothstep(.0, .05, photo.g - max(photo.r, photo.b * .9)) * (1. - smoothstep(.05, .2, dot(photo, vec3(.33))));
      float green = max(photoGreen, mappedForest);
      // Harmonize woodland toward clean Kyoto cedar/moss greens without khaki mud
      photo = mix(photo, mix(photo, vec3(.068, .165, .062), mix(.65, .40, photoGreen)), mappedForest);

      vec3 albedo = photo * .75 * mix(vec3(1.), vec3(.92, 1.08, .94), green);
      float albChroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
      float albNeutral = 1. - smoothstep(.025, .095, albChroma);
      float albLuma = dot(albedo, vec3(.2126, .7152, .0722));
      albedo = max(mix(vec3(albLuma), albedo, mix(1.14, 1.0, albNeutral)), vec3(0.));

      ${allowCutout ? `
      // Kamo riverbank masonry/gravel fringe
      float bank = clamp((river.g - river.r) * 2.2, 0., .92);
      albedo = mix(albedo, vec3(.254, .223, .168), bank);
      ` : `
      float bank = 0.;
      `}

      float garden = max(
        1. - smoothstep(120., 240., length(p - uTempleGrounds.xy)),
        1. - smoothstep(100., 220., length(p - uTempleGrounds.zw))
      );
      float chroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
      float neutral = 1. - smoothstep(.025, .095, chroma);
      float luminance = dot(albedo, vec3(.3, .55, .15));
      albedo = mix(albedo, albedo / (1. + luminance * 2.8), neutral * garden);

      float dense = builtAt(pMosaic, 40.);
      float urban = smoothstep(.04, .3, dense);
      luminance = dot(albedo, vec3(.3, .55, .15));
      float squeeze = mix(1.8, 3.8, urban);
      albedo = mix(albedo, albedo / (1. + luminance * squeeze) * vec3(1.00, 1.00, .98), neutral);

      // Daimonji firebed mown strips
      float fireBed = 0.;
      if (length(p - uStrokes[0].xy) < 260.) {
        float bedDist = min(min(segment(p, uStrokes[0]), segment(p, uStrokes[1])), min(segment(p, uStrokes[2]), segment(p, uStrokes[3])));
        fireBed = 1. - smoothstep(4.5, 7.5 + fwWorld, bedDist);
        albedo = mix(albedo, vec3(.19, .16, .095), fireBed * .9);
      }

      // Streets & railways from distance field (uniform control flow for roadAt)
      Road rd = roadAt(p);
      float roadCoverage = max(
        uRoadsOn * inside(uRoadBox, p, 30.),
        uRegionRoadsOn * inside(uRegionRoadBox, p, 30.)
      );
      // Cap SDF anti-aliasing width strictly below the 32 m no-road sentinel so oblique far mountain
      // faces (fwWorld > 53 m/px) never trigger false road/avenue asphalt or night-lamp glow.
      float aa = clamp(fwWorld * .6, .12, 14.);
      float onRoad = (1. - smoothstep(-aa, aa, rd.edge)) * roadCoverage;
      float onAve = (1. - smoothstep(-aa, aa, rd.avenue)) * roadCoverage;
      float walk = (1. - smoothstep(-aa, aa, rd.avenue - 3.2)) * (1. - onAve) * roadCoverage;
      float railAA = clamp(fwidth(rd.rail) * .6, .12, 6.);
      float onRail = (1. - smoothstep(-railAA, railAA, rd.rail)) * roadCoverage;
      float fine = 1. - smoothstep(.6, 2.5, fwWorld);

      // Wave Q: Weathered Japanese asphalt aggregate grain, repair patches, dual tire-wear tracks,
      // and authentic orange-yellow centerlines + traffic-white lane dashes (0 extra draw calls).
      float aspPatch = mix(.5, vnoise(p * .072 + 1.9), 1. - smoothstep(4., 14., fwWorld));
      float aspGrain = mix(.5, vnoise(p * 1.45 + 6.3), 1. - smoothstep(.16, .68, fwWorld * 1.45));
      float aspCrack = smoothstep(.76, .92, vnoise(p * .28 + 11.4)) * (1. - smoothstep(.5, 2.8, fwWorld));
      vec3 asphalt = vec3(.050, .055, .066) * (.84 + .22 * aspPatch + .14 * aspGrain - .09 * aspCrack);
      asphalt = mix(asphalt, asphalt * 1.22, onAve);
      float halfW = max(rd.centre - rd.avenue, 1.);
      vec2 e = vec2(1.5, 0.);
      vec2 grad = vec2(roadAt(p + e.xy).centre - roadAt(p - e.xy).centre, roadAt(p + e.yx).centre - roadAt(p - e.yx).centre);
      vec2 along = normalize(vec2(-grad.y, grad.x) + 1e-5);
      if (along.x < 0. || (abs(along.x) < 1e-4 && along.y < 0.)) along = -along;
      if (abs(along.x) > .985) along = vec2(1., 0.);
      else if (abs(along.y) > .985) along = vec2(0., 1.);
      float straight = smoothstep(.75, .95, length(grad) / 3.);
      float s = dot(p, along);
      straight *= 1. - smoothstep(1.6, 3., fwidth(s) / max(fwWorld, .05));
      float rutWander = (vnoise(p * .022 + 3.7) - .5) * .54;
      float rutSig = .50 + min(fwWorld * .32, .52);
      float rutBelly = 1.18 + min(fwWorld * .36, .58);
      float dLane1 = rd.centre - (1.85 + rutWander);
      float dLane2 = rd.centre - (5.45 - rutWander * .85);
      float uL1A = (dLane1 + .68) / rutSig;
      float uL1B = (dLane1 - .68) / rutSig;
      float uL1C = dLane1 / rutBelly;
      float uL2A = (dLane2 + .68) / rutSig;
      float uL2B = (dLane2 - .68) / rutSig;
      float uL2C = dLane2 / rutBelly;
      float wLane1 = max(max(exp(-(uL1A * uL1A)), exp(-(uL1B * uL1B))), exp(-(uL1C * uL1C)) * .76);
      float wLane2 = max(max(exp(-(uL2A * uL2A)), exp(-(uL2B * uL2B))), exp(-(uL2C * uL2C)) * .68) * .80 * step(6.2, halfW);
      float tireRut = max(wLane1, wLane2)
        * step(.55, rd.centre) * step(rd.centre, halfW - 1.1)
        * straight * onAve * (1. - smoothstep(2.0, 9.5, fwWorld));
      asphalt *= 1. - .12 * tireRut;
      float phase = fract(s / 10.);
      float dash = smoothstep(.45, .5, phase) * (1. - smoothstep(.95, 1., phase));
      float lane = abs(fract(rd.centre / 3.4 + .5) - .5) * 3.4;
      float lineFade = onAve * fine * min(1., .25 / aa);
      float paintWear = .86 + .14 * aspGrain;
      float centreMark = (1. - smoothstep(.13 - aa, .13 + aa, rd.centre)) * lineFade;
      float whiteMark = 0.;
      whiteMark += (1. - smoothstep(.08 - aa, .08 + aa, lane)) * dash * straight * step(2.5, rd.centre) * step(rd.centre, halfW - 2.);
      whiteMark += 1. - smoothstep(.08 - aa, .08 + aa, abs(rd.avenue + .7));
      whiteMark = clamp(whiteMark, 0., 1.) * lineFade;
      float mark = clamp(centreMark + whiteMark, 0., 1.);
      vec3 street = mix(asphalt, vec3(.52, .52, .49) * paintWear, whiteMark);
      street = mix(street, vec3(.62, .36, .055) * paintWear, centreMark);
      vec3 paving = mix(vec3(.262, .238, .216), vec3(.16, .145, .12), garden);
      albedo = mix(albedo, paving * (.91 + .18 * aspPatch), walk * .85);
      albedo = mix(albedo, street, onRoad * .98);
      albedo = mix(albedo, vec3(${RAIL_BALLAST.join(',')}), onRail * .9);

      float contact = builtAt(pMosaic, 9.);
      albedo *= 1. - .42 * smoothstep(.06, .62, contact) - .12 * urban;

      // Seasonal MagicaVoxel hillside foliage palette
      float farForest = smoothstep(.18, .55, mappedForest)
        * (1. - max(max(onRoad, onRail), max(bank, fireBed)))
        * (1. - urban)
        * smoothstep(850., 3400., dist);
      float evgCached = 0.;
      if (uAutumn > .001 || uSummer > .001 || uSnow > .001 || farForest > .001) {
        evgCached = forestEvergreenMask(pMosaic, vElevRaw, n.z);
        if (uAutumn > .001) {
          float decGreen = green * (1. - evgCached * .74);
          float smoothAutumnPatch = vnoise(p * .018 + 5.1) * .62 + vnoise(p * .052 + 13.7) * .38;
          float autumnPatch = mix(smoothAutumnPatch, hash12(cell0 * .27 + 5.1), mosaicWeight * .45);
          vec3 autumnHue = mix(vec3(1.62, .58, .28), vec3(1.82, .96, .38), autumnPatch);
          albedo = mix(albedo, albedo * autumnHue, decGreen * uAutumn * .70);
        }
        if (uSummer > .001) {
          albedo = mix(albedo, albedo * mix(vec3(.82, 1.20, .78), vec3(.78, 1.05, .82), evgCached), green * uSummer * .72);
        }
      }

      vec3 farCanopyAlb = vec3(0.);
      float farCanopyWeight = 0.;
      if (farForest > .001) {
        // Wave O: Nyquist-filtered continuous multi-scale canopy clumps (eliminates 32m/64m checkerboard blocks)
        float canopyBroad = vnoise(p * .011 + 3.1);
        float canopyMidWeight = 1. - smoothstep(6., 24., fwWorld);
        float canopyMid = mix(.5, vnoise(p * .032 + 11.7), canopyMidWeight);
        float patchTone = canopyBroad * .58 + canopyMid * .42;
        vec3 conAlb = vec3(.026, .072, .030);
        vec3 decAlb = vec3(.052, .118, .034);
        if (uSpring > .001) decAlb = mix(decAlb, vec3(.092, .115, .052), uSpring * .45);
        if (uSummer > .001) {
          conAlb = mix(conAlb, vec3(.022, .084, .026), uSummer);
          decAlb = mix(decAlb, vec3(.042, .138, .026), uSummer);
        }
        if (uAutumn > .001) {
          conAlb = mix(conAlb, conAlb * vec3(1.04, .97, .88), uAutumn * .25);
          vec3 autDec = mix(vec3(.22, .042, .013), vec3(.34, .148, .023), patchTone);
          decAlb = mix(decAlb, autDec, uAutumn * .72);
        }
        conAlb = mix(conAlb, vec3(.018, .054, .022), uSnow);
        decAlb = mix(decAlb, mix(vec3(.038, .028, .020), vec3(.062, .046, .033), patchTone), uSnow);
        float ridgeSunLift = smoothstep(.44, .86, canopyMid) * smoothstep(.02, .26, uSunDir.y) * (1. - uCity) * .12;
        farCanopyAlb = mix(decAlb, conAlb, evgCached) * (.84 + .32 * patchTone + ridgeSunLift);
        farCanopyWeight = farForest * mix(.48, .82, smoothstep(2400., 10500., dist));
        albedo = mix(albedo, farCanopyAlb, farCanopyWeight);
      }

      // Keep elevation terrace contour bands ultra-subtle (0.0 visual blockiness on smooth lawns, parks & hills)
      float terraceStep = vElevRaw * 0.5;
      float duStep = clamp(fwy * 0.5, 0.012, 0.48);
      float slopeVis = smoothstep(0.004, 0.045, 1.0 - n.y) * (1.0 - onRoad * 0.85);
      float terraceVis = (1.0 - smoothstep(0.65, 1.85, fwy)) * slopeVis;
      float twoBand = fract(terraceStep * 0.5) * 2.0;
      float shelfParity = smoothstep(0.5 - duStep, 0.5 + duStep, twoBand)
                        * (1.0 - smoothstep(1.5 - duStep, 1.5 + duStep, twoBand));
      float riserCrease = 1.0 - smoothstep(0.15 - duStep, 0.15 + duStep, fract(terraceStep));
      float terraceBand = clamp(max(shelfParity, riserCrease * 0.85), 0.0, 1.0) * terraceVis * 0.0;
      albedo *= 1.0 - 0.06 * terraceBand;

      // Subtle voxel-mosaic grid micro-lines (faded cleanly by fwidth across both octaves)
      vec2 g0 = fract(p / C0);
      vec2 e0 = min(g0, 1.0 - g0);
      float fw0 = fwWorld / C0;
      vec2 l0 = 1.0 - smoothstep(vec2(0.036) - fw0, vec2(0.036) + fw0, e0);
      float grid0 = max(l0.x, l0.y) * (1.0 - octMix) * (1.0 - smoothstep(0.18, 0.34, fw0));

      vec2 g1 = fract(p / C1);
      vec2 e1 = min(g1, 1.0 - g1);
      float fw1 = fwWorld / C1;
      vec2 l1 = 1.0 - smoothstep(vec2(0.036) - fw1, vec2(0.036) + fw1, e1);
      float grid1 = max(l1.x, l1.y) * octMix * (1.0 - smoothstep(0.18, 0.34, fw1));
      float voxelGridLine = clamp(grid0 + grid1, 0.0, 1.0) * (1.0 - onRoad * 0.65) * mosaicWeight;

      // Snow cover (keep snowy Kyoto mountains frosty white while clearing patchy winter snow off plowed urban lowlands)
      float lowlandUrban = clamp(max(urban, (1. - basinSurface.a) * basin), 0., 1.);
      float snowCover = 0.;
      float snowSheenCover = 0.;
      float snowWetRut = 0.;
      if (uSnow > .001) {
        albedo = mix(albedo, albedo * vec3(.86, .74, .68) + vec3(.018, .014, .012), green * (1. - evgCached) * uSnow * .52);
        float smoothSnowMottle = vnoise(p * .022 + 41.3) * .64 + vnoise(p * .065 + 17.1) * .36;
        float discreteSnowMottle = mix(hash12(cell0 + 41.3), hash12(cell1 + 41.3), octMix);
        float cellMottle = mix(smoothSnowMottle, discreteSnowMottle, mosaicWeight * .35);
        snowCover = snowCoverFrom(n, vec3(p.x, vElevRaw, p.y), 0., cellMottle)
                  * (1. - green * evgCached * .26 * (1. - smoothstep(.78, .96, n.y)));
        snowCover *= 1. - smoothstep(.05, .32, lowlandUrban) * (1. - smoothstep(95., 210., vElevRaw)) * .80;
        snowCover *= mix(1., mix(.28, .11, evgCached), farForest);
        // Winter snowy-road slush + organic lane-aligned wet tire tracks (雪道タイヤ轍, 0 extra draw calls)
        float snowRoadAmt = smoothstep(.22, .75, uSnow * uSnowLatScale) * onRoad * (1. - smoothstep(2.2, 12., fwWorld));
        if (snowRoadAmt > .01) {
          float narrowD = rd.centre - (2.0 + rutWander * .65);
          float uNA = (narrowD + .68) / rutSig;
          float uNB = (narrowD - .68) / rutSig;
          float narrowRut = max(exp(-(uNA * uNA)), exp(-(uNB * uNB)))
            * step(.45, rd.centre) * step(rd.centre, 3.6)
            * (1. - onAve) * straight * (1. - smoothstep(2.0, 9.5, fwWorld));
          float snowTireRut = clamp(max(tireRut, narrowRut * .82), 0., 1.);
          float roadSlush = snowRoadAmt * (.46 + .30 * smoothSnowMottle);
          snowCover = max(snowCover, roadSlush) * (1. - snowTireRut * .86);
          snowWetRut = snowTireRut * snowRoadAmt;
          albedo *= 1. - snowWetRut * .30;
        }
        snowSheenCover = snowCover * (1. - farForest * .78) * (1. - uCity * .78);
      }

      // Photorealistic botanical park lawn & grass turf micro-detail (0 extra draw calls)
      float lawnChroma = max(photo.r, max(photo.g, photo.b)) - min(photo.r, min(photo.g, photo.b));
      float sunlitLawn = smoothstep(.010, .085, photo.g - max(photo.r * 1.02, photo.b * 1.08))
                       * smoothstep(.022, .095, lawnChroma)
                       * (1. - smoothstep(.22, .42, dot(photo, vec3(.333))));
      float grassPresence = max(green * .85, sunlitLawn);
      float parkLawnMask = smoothstep(.05, .72, grassPresence)
        * (1. - smoothstep(.01, .05, onRoad))
        * (1. - smoothstep(.01, .05, onRail))
        * smoothstep(.80, .94, n.y)
        * (1. - bank * .85)
        * (1. - fireBed)
        * (1. - smoothstep(450., 1600., dist));
      if (parkLawnMask > .005) {
        float grassMacro = vnoise(p * .045 + vec2(3.7, 9.1));
        float grassSwath = vnoise(p * .017 + vec2(14.3, -5.2));
        float turfPatch = grassMacro * .64 + grassSwath * .36;
        vec3 mossOlive = vec3(.88, .96, .85);
        vec3 sunlitEmerald = vec3(.96, 1.07, .88);
        vec3 cloverEarth = vec3(1.03, .99, .89);
        vec3 lawnTint = turfPatch < .55
          ? mix(mossOlive, sunlitEmerald, turfPatch / .55)
          : mix(sunlitEmerald, cloverEarth, (turfPatch - .55) / .45);
        float turfFineVis = 1. - smoothstep(.18, .85, fwWorld);
        float turfMicroVis = 1. - smoothstep(.07, .36, fwWorld);
        float tuft1 = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.3, 5.7)) : .5;
        float tuft2 = turfMicroVis > .005 ? vnoise(p * 4.2 + vec2(11.9, 3.1)) : .5;
        float tuft1X = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.65, 5.7)) : tuft1;
        float tuft1Z = turfFineVis > .005 ? vnoise(p * 1.65 + vec2(2.3, 6.05)) : tuft1;
        float tuftGrain = mix(1., .86 + .20 * tuft1 + .10 * tuft2, turfFineVis * .85);
        float dryLawnMask = parkLawnMask * (1. - snowCover * .88);
        albedo *= mix(vec3(1.), lawnTint * tuftGrain, dryLawnMask);
        vec2 turfSlope = vec2(tuft1 - tuft1X, tuft1 - tuft1Z) * (1.15 * turfFineVis)
                       + vec2(tuft2 - .5, grassMacro - .5) * (.32 * turfMicroVis);
        n = normalize(n + vec3(turfSlope.x, 0., turfSlope.y) * (dryLawnMask * .42));
      }

      // Uniform-flow sun shadow evaluation
      float sh = sunShadow(vWorld, n);
      float litLift = 1. + .13 * smoothstep(.64, .96, sh) * uSunbreak;
      float outerBlend = uSurveyOn * uOuterOn > .5 ? 1. - inside(uAerialWideBox, p, 1200.) : 0.;
      // Only the survey seam needs two lighting evaluations. A dynamic loop
      // shares the nonlinear Fresnel, snow and sunbreak code without blending
      // the albedos prematurely or lighting the covered layer.
      vec3 col = vec3(0.);
      int lastLayer = outerBlend > 0. ? 1 : 0;
      for (int layer = outerBlend >= 1. ? 1 : 0; layer <= lastLayer; ++layer) {
        vec3 surface = albedo;
        if (layer == 1) {
          surface = surveyedGroundAlbedo(surveyPhoto);
        }
        if (uCity > .01) {
          // Compress midday-baked pale concrete/roof glare AND harmonize aerial orthophoto white-balance
          // across sheets (aerial-wide / aerial-south / aerial-otokuni) at dusk/night so zero sheet seams show.
          float albLuma = dot(surface, vec3(.2126, .7152, .0722));
          float albChroma = max(surface.r, max(surface.g, surface.b)) - min(surface.r, min(surface.g, surface.b));
          float paleGround = (1. - smoothstep(.03, .14, albChroma)) * smoothstep(.06, .26, albLuma);
          surface *= (1. - .68 * paleGround * uCity) * mix(1., .64, uCity * smoothstep(.05, .20, albLuma) * (1. - green));
          float unifyNight = smoothstep(.30, .85, uCity);
          vec3 nocturnalBase = vec3(dot(surface, vec3(.2126, .7152, .0722))) * vec3(.86, .92, 1.02);
          surface = mix(surface, nocturnalBase, .58 * unifyNight * (1. - green * .65));
        }
        if (layer == 1) {
          if (farCanopyWeight > .001) surface = mix(surface, farCanopyAlb, farCanopyWeight);
          surface *= 1.0 - 0.06 * terraceBand;
        }
        if (uSnow > .001) surface = snowMixAlbedo(surface, vWorld, snowCover);
        surface *= litLift;
        vec3 lit = shade(surface, n, vWorld, sh) * (1.0 - 0.068 * voxelGridLine);
        if (uSnow > .001) lit = applySnowShading(lit, n, vWorld, sh, snowSheenCover);
        if (uCity > .01) {
          // Keep snow-dusted lowlands softly toned at night so winter ground never reads as dusty grey patches.
          vec3 nightSurf = mix(surface, surface * .42, snowCover * uCity);
          vec3 night = layer == 0 ? vec3(.018, .024, .036) : vec3(.016, .022, .034);
          lit += nightSurf * night * uCity;
        }
        if (layer == 0) albedo = surface;
        col = layer == 0 ? lit : mix(col, lit, outerBlend);
      }

      // Whisper-subtle photographic velvet grass grazing sheen on park lawns & Kamo riverbanks
      if (parkLawnMask > .005 && uSunDir.y > -.02 && uCity < .85) {
        vec3 turfViewDelta = cameraPosition - vWorld;
        vec3 viewDir = turfViewDelta / max(length(turfViewDelta), 1e-4);
        float g = clamp(1.0 - max(dot(viewDir, n), 0.0), 0.0, 1.0);
        float g3 = g * g * g;
        float sDot = max(dot(-viewDir, uSunDir), 0.0);
        float sDot3 = sDot * sDot * sDot;
        float grassGrazing = g3 * sDot3;
        float goldenLow = smoothstep(-.02, .08, uSunDir.y) * (1. - smoothstep(.18, .58, uSunDir.y));
        float sheenVis = parkLawnMask * (.28 + .72 * sh) * (1. - snowCover * .92) * (1. - uCity * .85);
        vec3 turfSheenCol = vec3(.82, .78, .42) * min(albedo.g * 2.5, .45);
        col += uSunLight * turfSheenCol * grassGrazing * sheenVis * 0.14 * (.58 + .42 * goldenLow);
      }

      if (uCity > .01 && outerBlend < 1.) {
        vec3 vlDelta = vWorld - uVLBounds.xyz;
        if (uVLN > 0 && dot(vlDelta, vlDelta) < uVLBounds.w) {
          vec3 bounce = vec3(0.);
          for (int i = 0; i < min(uVLN, ${MAX_VOXEL_LIGHTS}); i++) {
            vec3 L = uVLPos[i].xyz - vWorld;
            float d2 = dot(L, L);
            float R = uVLPos[i].w;
            if (d2 >= R * R) continue;
            float wrap = clamp((dot(n, L * inversesqrt(max(d2, 1e-4))) + .42) / 1.42, 0., 1.);
            float win = 1. - d2 / (R * R);
            float r0 = uVLCol[i].w;
            bounce += uVLCol[i].rgb * wrap / (1. + d2 / (r0 * r0)) * (win * win);
          }
          col += albedo * bounce * uCity * (1. - outerBlend);
        }
      }

      vec3 emit = vec3(0.);
      // Natural sunset-to-night ramp (ZERO dot grids): stays 100% off in daylight (uCity <= 0.16),
      // warms up visibly at golden sunset (16:50, SUN 0 deg, uCity ~ 0.42 -> ~60%), and hits 100% at blue hour/night.
      float nightRoadGate = smoothstep(.16, .62, uCity);
      float nightGroundGate = smoothstep(.18, .66, uCity);
      float shimmer = nightRoadGate > .001 ? cityLightShimmer(vWorld) : 0.;
      float distantLight = 0.;
      float closeDetail = 0.;
      if (nightRoadGate > .001) {
        float inTamba = 1. - smoothstep(-13500., -10500., p.x);
        float roadBoost = 1. + 2.4 * inTamba;
        float coreInset = boxInset(uBuiltBox, p);
        float roadInset = boxInset(uRoadBox, p);
        float core = uRoadsOn * smoothstep(-120., 280., coreInset);
        float detailed = max(
          uRoadsOn * smoothstep(-30., 0., roadInset),
          uRegionRoadsOn * smoothstep(-30., 0., boxInset(uRegionRoadBox, p))
        );
        // Anisotropic grazing-aware footprint: oblique viewpoints (e.g. Mt. Tennozan at -8.3 deg)
        // stretch length(dy) 6-8x while length(dx) stays 6-9 m/px across mid-distance suburbs.
        float fpAniso = mix(min(length(dx), length(dy)), fwWorld, .28);
        float resolved = 1. - smoothstep(26., 92., fpAniso);
        closeDetail = detailed * resolved;
        float coreResolved = core * resolved;
        float regionalCrisp = (1. - core) * detailed;

        float inKerb = max(-rd.avenue, 0.);
        float ph = fract(s / 28.) - .5;
        float pool = exp(-inKerb * inKerb / 14.) * exp(-ph * ph * 40.);
        pool = mix(.3, pool * 1.7, (1. - smoothstep(3., 9., fwWorld)) * straight);
        float roadTex = mix(1.0, .74 + .48 * vnoise(p * .042 + 2.1), regionalCrisp);
        emit += vec3(1., .64, .32) * (.036 * roadBoost) * (onRoad - onAve * onRoad) * mix(1.0, .82, regionalCrisp);
        emit += vec3(1., .80, .52) * onAve * ((.020 + .12 * pool) * roadBoost * roadTex) * (1. + mark * .6);
        emit += vec3(1., .82, .60) * walk * ((.014 + .06 * pool) * roadBoost);
        // Tight luminous arterial ribbon (crisp expressways/avenues without 80 m blurry chalk smears)
        float halo = smoothstep(700., 3200., dist) * (1. - .42 * smoothstep(6500., 13500., dist));
        float haloScale = mix(7.2, 3.4, regionalCrisp);
        float haloCutLo = mix(9.5, 4.2, regionalCrisp);
        float haloCutHi = mix(19., 9.5, regionalCrisp);
        float haloStrength = mix(.13, .085, regionalCrisp);
        emit += vec3(1., .74, .42) * exp(-max(rd.avenue, 0.) / haloScale) * (1. - smoothstep(haloCutLo, haloCutHi, rd.avenue)) * halo * (haloStrength * roadBoost * roadTex);

        distantLight = (1. - basinSurface.a) * basin
          + (1. - outerSurface.a) * (1. - basin) * uOuterOn * inside(uOuterBox, p, 120.);
        // Never fade core Kyoto roads to zero at grazing ranges where southern-night-lights.bin is zero,
        // and strictly zero road-SDF emission outside mapped road coverage (uRoadBox / uRegionRoadBox).
        float hasOverview = smoothstep(.015, .07, distantLight);
        float roadRetain = mix(max(resolved, .62), resolved, hasOverview);
        emit *= max(core, detailed) * roadRetain * nightRoadGate;

        // Zero-dot crisp urban night tapestry across South Kyoto / Muko / Nagaokakyo / Fushimi:
        // NEVER gate on aerial photo blue-cast (which varies across GSI sheets and sliced sharp seams);
        // southern-night-lights.bin already encodes zero on Katsura/Uji/Kizu rivers, and energy-conserving
        // dual-scale ribbons + sparkles keep mid-distance suburbs (6-11 km) seamlessly luminous from
        // foreground highways all the way into central Kyoto while rivers and forests stay crisp dark.
        if (nightGroundGate > .001) {
          float nonWoods = 1. - smoothstep(.22, .60, mappedForest);
          float overviewGain = mix(.55, 1., smoothstep(500., 2600., dist));
          float dlBase = distantLight > 1e-5 ? pow(distantLight, .82) : 0.;
          // Keep zones with real OSM roads + 3D buildings + 3D streetlamps (including basinTransport
          // mid-band and active regional cities) crisp dark slate with a wide 320 m soft feather
          // at the southern road edge so procedural ground noise recedes smoothly to the far horizon.
          float detailedSoft = max(
            uRoadsOn * smoothstep(-240., 80., roadInset),
            uRegionRoadsOn * smoothstep(-240., 80., boxInset(uRegionRoadBox, p))
          );
          float regDamp = mix(1., .22, detailedSoft * resolved * (1. - core));
          float farCoreFill = core * smoothstep(.08, .38, dense) * smoothstep(6800., 10800., dist) * .26;
          float rawOverview = max(dlBase * overviewGain * (1. - coreResolved) * regDamp, farCoreFill) * nonWoods;
          float overview = (1. - exp(-rawOverview * (1.65 + 1.0 * inTamba))) / 1.65 * (.62 + .34 * inTamba);
          if (overview > .006) {
            float streetMask = clamp(max(onRoad * .55 + onAve * .45, smoothstep(.05, .36, overview)), 0., 1.);
            float avenueBias = clamp(onAve * .85 + overview * .48, 0., 1.);
            vec3 organicGlow = evalStreetLamps(p, dx, dy, streetMask, avenueBias);

            const mat2 R_SUB1 = mat2(.985, -.174, .174, .985);
            const mat2 R_SUB2 = mat2(.174, .985, -.985, .174);
            float midVis = 1. - smoothstep(22., 96., fpAniso);
            float microVis = 1. - smoothstep(10., 52., fpAniso);
            float net = 0.;
            float sparkle = 0.;
            if (midVis > .01) {
              float mA = vnoise((R_SUB1 * p) * .028 + 2.3);
              float mB = vnoise((R_SUB2 * p) * .021 + 7.1);
              float mRibA = (mA - .5) / mix(.042, .095, 1. - midVis);
              float mRibB = (mB - .5) / mix(.048, .105, 1. - midVis);
              net = max(exp(-(mRibA * mRibA)), exp(-(mRibB * mRibB)) * .72) * midVis * .72;
            }
            if (microVis > .01) {
              float cA = vnoise((R_SUB1 * p) * .062 + 1.7);
              float cB = vnoise((R_SUB2 * p) * .088 + 6.9);
              float ribA = (cA - .5) / mix(.048, .11, 1. - microVis);
              float ribB = (cB - .5) / mix(.055, .12, 1. - microVis);
              net = max(net, max(exp(-(ribA * ribA)), exp(-(ribB * ribB)) * .68) * microVis);
              float sRaw = clamp((cA * .52 + cB * .48 - .56) / .38, 0., 1.);
              sparkle = sRaw * sRaw * microVis;
            }
            float baseFill = mix(.15, .055, max(midVis * .7, microVis));
            float duskGroundScale = nightGroundGate * mix(.28, 1., smoothstep(.42, .82, uCity));
            vec3 warmCol = mix(vec3(1.0, .62, .24), vec3(1.0, .86, .58), clamp(net * .6 + overview * .35, 0., 1.));
            vec3 sparkCol = mix(vec3(1.0, .80, .48), vec3(.98, .95, .88), smoothstep(.18, .52, overview));
            vec3 basinGlow = (
              warmCol * (overview * (baseFill + .38 * net))
              + sparkCol * (sparkle * overview * .95)
              + organicGlow * mix(.08, .20, overview) * (.32 + .68 * max(net, sparkle))
            ) * duskGroundScale;
            emit = max(emit, basinGlow);
          }
        }
        emit *= shimmer;
      }

      vec3 roadLampEmit = emit;
      if (uHighlight > 0. && uCampusDetail < .5) {
        float d = length(p - uCampus);
        float wave = mod(uTime * 40., 160.);
        float r0 = (d - 175.) / 3.5;
        float r1 = (d - 175. - wave) / 6.;
        float ring = exp(-r0 * r0) + .5 * exp(-r1 * r1) * (1. - wave / 160.);
        emit += vec3(.39, .86, .9) * ring * uHighlight * 0.55;
      }

      ${allowCutout ? `if (river.r > .5 || bayDiscard) discard;` : ''}

      if (outerBlend > 0.) {
        // Seamless orthophoto-driven zero-dot organic night-light fallback where southern-night-lights.bin
        // has zero coverage (western Otsu x in [9000..14000] & Joyo/northern Nara/Tamba), matching regional-ground.ts.
        if (nightGroundGate > .001 && distantLight < .06) {
          float fallbackGate = outerBlend * (1. - smoothstep(.015, .06, distantLight)) * (1. - closeDetail);
          if (fallbackGate > .005) {
            vec2 itmD = p - vec2(-29138., 24612.);
            float itmAlong = dot(itmD, vec2(-.706, -.708));
            float itmAcross = dot(itmD, vec2(.708, -.706));
            float airfieldMask = (itmAlong > -1720. && itmAlong < 2120. && itmAcross > -180. && itmAcross < 680.) ? 0. : 1.;
            float oGreen = smoothstep(.005, .036, surveyPhoto.g - max(surveyPhoto.r, surveyPhoto.b * .92));
            float oLuma = dot(surveyPhoto, vec3(.2126, .7152, .0722));
            float oChroma = max(surveyPhoto.r, max(surveyPhoto.g, surveyPhoto.b)) - min(surveyPhoto.r, min(surveyPhoto.g, surveyPhoto.b));
            float oNeutral = 1. - smoothstep(.026, .125, oChroma);
            float oWater = smoothstep(.012, .048, surveyPhoto.b - max(surveyPhoto.r, surveyPhoto.g * .96));
            float oOliveForest = smoothstep(-.004, .016, surveyPhoto.g - surveyPhoto.b * 1.02) * (1. - smoothstep(.11, .21, oLuma));
            float oSoil = smoothstep(.026, .085, surveyPhoto.r - surveyPhoto.b) * smoothstep(.010, .048, surveyPhoto.g - surveyPhoto.b);
            float oInTamba = 1. - smoothstep(-14000., -10500., p.x);
            float oElevLo = mix(115., 148., oInTamba);
            float oElevHi = mix(168., 198., oInTamba);
            // Strictly restrict orthophoto urban-light fallback to genuine flat basin/valley floors
            // (slope <= ~14 deg, n.y >= 0.968) so forested 100 m DEM mountain ridges stay dark at night.
            float oFlat = smoothstep(.968, .994, n.y) * (1. - smoothstep(oElevLo, oElevHi, vElevRaw));
            float oForest = 1. - smoothstep(.18, .55, mappedForest);
            float oUrban = (1. - oGreen) * (1. - oOliveForest * .90) * (1. - oWater) * (1. - oSoil * .75)
              * smoothstep(.115, .26, oLuma) * (.22 + .78 * oNeutral) * oFlat * oForest * airfieldMask;
            if (oUrban > .01) {
              vec2 oWarp = vec2(vnoise(p * .0016 + 3.1), vnoise(p * .0016 + 17.4)) * 220.;
              float oFilD = (vnoise((p + oWarp) * .0024) - .5) * 16.;
              float oFil = exp(-(oFilD * oFilD)) * smoothstep(.28, .72, vnoise(p * .0009 + 5.2));
              float oCluster = smoothstep(.26, .76, vnoise(p * .00062 + 2.1));
              // Gentle warmth on flat valley-floor towns (Yagi & Sonobe in Tamba) without lighting hillsides.
              float yagiHub = exp(-dot(p - vec2(-21383., -7378.), p - vec2(-21383., -7378.)) / (2800. * 2800.));
              float sonobeHub = exp(-dot(p - vec2(-25400., -11100.), p - vec2(-25400., -11100.)) / (4000. * 4000.));
              float tambaTown = 1. + .65 * max(yagiHub, sonobeHub) + .22 * oInTamba;
              vec3 oCol = mix(vec3(.98, .60, .24), vec3(1., .84, .58), clamp(oFil * .55 + oCluster * .35, 0., 1.));
              vec3 oOrganic = evalStreetLamps(p, dx, dy, oUrban, clamp(oFil * .75 + .25, 0., 1.));
              float oStrength = (.016 + .022 * oCluster + .046 * oFil) * tambaTown;
              float oEnergy = (1. - exp(-oStrength * oUrban * 2.3)) / 2.3;
              vec3 fallbackEmit = (oCol * oEnergy + oOrganic * (.072 * tambaTown)) * nightGroundGate * shimmer;
              emit = mix(emit, max(emit, fallbackEmit), fallbackGate);
            }
          }
        }
      }

      if (uSpring > .05 && dist < 260. && (onRoad > .01 || walk > .01)) {
        // Spring Kyoto sakura corridors (p is vec2 vGeo: p.x = East, p.y = South):
        // dappled canopy sunlight (木漏れ日) & fallen cherry petals (散り桜) on stone edges
        float inKamo = smoothstep(720., 840., p.x) * (1. - smoothstep(1220., 1340., p.x))
                     * smoothstep(-2000., -1820., p.y) * (1. - smoothstep(820., 980., p.y));
        float inGion = smoothstep(1140., 1240., p.x) * (1. - smoothstep(1540., 1660., p.x))
                     * smoothstep(-280., -180., p.y) * (1. - smoothstep(260., 360., p.y));
        float inPhil = smoothstep(2850., 2960., p.x) * (1. - smoothstep(3440., 3560., p.x))
                     * smoothstep(-1920., -1780., p.y) * (1. - smoothstep(-1140., -1020., p.y));
        float inArashi = smoothstep(-7850., -7720., p.x) * (1. - smoothstep(-7220., -7100., p.x))
                       * smoothstep(-1320., -1200., p.y) * (1. - smoothstep(-860., -740., p.y));
        float sakCorridor = clamp(max(max(inKamo, inGion), max(inPhil, inArashi)), 0., 1.);
        float sakNear = (1. - smoothstep(110., 250., dist)) * (1. - snowCover) * sakCorridor;
        if (sakNear > .01) {
          float sunDappleVis = smoothstep(.08, .26, uSunDir.y) * smoothstep(.18, .65, sh) * (1. - uCity);
          if (sunDappleVis > .01) {
            vec2 proj = p - uSunDir.xz * (4.4 / max(uSunDir.y, .22));
            float sway = sin(mod(uTime, 6283.1853) * .45 + proj.x * .08) * .18;
            float nLeaf = vnoise(proj * .44 + vec2(sway, -sway * .7)) * .62
                        + vnoise(proj * 1.18 - vec2(sway * 1.2, sway)) * .38;
            float dapple = smoothstep(.30, .74, nLeaf);
            col *= mix(1., mix(.72, 1.08, dapple), sakNear * sunDappleVis * smoothstep(.05, .55, uSpring) * .78);
          }
          // Scattered fallen sakura petals nestled along stone curb, promenade & narrow Gion lane edges
          float narrowEdge = (1. - smoothstep(.6, 2.8, abs(rd.edge))) * onRoad;
          float aveEdge = (1. - smoothstep(1.2, 4.2, abs(rd.avenue))) * onRoad;
          float edgeAffinity = clamp(walk * .95 + max(aveEdge * .65, narrowEdge * .72), 0., 1.);
          float petalAmt = smoothstep(.15, .72, uSpring) * sakNear * edgeAffinity * (1. - smoothstep(.35, 1.8, fwWorld));
          if (petalAmt > .01) {
            float driftPatch = smoothstep(.42, .76, vnoise(p * .32 + vec2(4.7, 11.3)));
            float specks = smoothstep(.64, .88, vnoise(p * 3.8 + vec2(19.1, 7.3)));
            float pCov = clamp(driftPatch * specks * petalAmt * .72, 0., .58);
            vec3 petalLit = vec3(.56, .40, .46) * (skyLight(n) + uSunLight * max(dot(n, uSunDir), 0.) * sh + vec3(.12, .08, .08) * uCity);
            float pLuma = dot(petalLit, vec3(.2126, .7152, .0722));
            if (pLuma > .88) {
              float pSoft = .88 + (.14 * (pLuma - .88)) / (.14 + (pLuma - .88));
              petalLit *= pSoft / max(pLuma, 1e-4);
            }
            col = mix(col, petalLit, pCov);
          }
        }
      }

      if (snowWetRut > .01) {
        // Subtle icy-slush grazing sky sheen inside carved winter tire ruts
        vec3 dCamR = cameraPosition - vWorld;
        vec3 vDirR = dCamR * inversesqrt(max(dot(dCamR, dCamR), 1e-6));
        vec3 reflR = reflect(-vDirR, n);
        float omvR = 1. - clamp(dot(n, vDirR), 0., 1.);
        float fresR = .04 + .52 * (omvR * omvR * omvR);
        vec3 rutRefl = min(skyColor(normalize(vec3(reflR.x, max(reflR.y, .05), reflR.z))), vec3(1.1));
        col = mix(col, rutRefl * .82, clamp(fresR * snowWetRut * .44, 0., .42));
      }

      if (uWetness > .004) {
        vec3 dryCol = col;
        float roadMask = clamp(onRoad + walk * .68, 0., 1.);
        if (onRoad > .01 || walk > .01) {
          float wetCurb = clamp(1. - smoothstep(0., 2.2, abs(rd.avenue)), 0., 1.) * onRoad;
          col = applyWetRoadShading(col, n, vWorld, p, sh, fwWorld, clamp(onRoad + walk * .68, 0., 1.), wetCurb, roadLampEmit);
        }
        float nonRoadW = 1. - roadMask;
        if (nonRoadW > .01) {
          vec3 nonRoadCol = applySurfaceRainWeather(dryCol, albedo, n, vWorld, sh, snowCover);
          col = roadMask > .01 ? mix(col, nonRoadCol, nonRoadW) : nonRoadCol;
        }
      }

      vec3 ground = applyValleyMistEmit(applyHaze(col, emit, vWorld), emit, vWorld);
      float inset = boxInset(uTerrainBounds, p);
      float edgeWidth = clamp(dist * .08, 40., 1500.);
      float skyMix = inset < edgeWidth ? smoothstep(0., edgeWidth, inset) : 1.;
      if (uOuterFadeStart >= 0.) {
        float outerAlpha = clamp((uTime - uOuterFadeStart) / .65, 0., 1.);
        if (outerAlpha < .999) {
          float outsideFar = 1. - inside(uAerialWideBox, p, 300.);
          skyMix *= mix(1., outerAlpha, outsideFar);
        }
      }
      if (skyMix < .999) {
        ground = mix(skyBackground(normalize(vWorld - cameraPosition)), ground, skyMix);
      }
      gl_FragColor = vec4(ground, 1.);
    }
  `;
}

/**
 * Option 2 Voxel Terrain:
 * - Zero-shimmer adaptive power-of-two Voxel-Mosaic base terrain shader split into Early-Z opaque tiles
 *   (ZERO `discard;`) and cutout tiles (ONLY tiles overlapping Kamo River or Osaka Bay handoff) with leaf `renderOrder = 12`.
 * - Genuine 3D Terraced Near Voxel Shell (`terraceGroup`, 3 rings out to ~1550 m, leaf `renderOrder = 1`, no SHADOW_LAYER),
 *   built asynchronously in a dedicated Web Worker (`voxel-terrace.worker.ts`) with Transferable buffers in browsers
 *   (clean synchronous fallback in Node tests).
 * - Depressed Kamo River channel bed + Kyoto stone masonry embankments (`VOXEL_PALETTE.riverStone*`) so realistic
 *   reflective water (`water.ts`) stays 100% unchanged with ZERO z-fighting.
 */
export interface BuildVoxelTerrainOptions {
  /** Initial quality tier (0..4). Tier 0-1 enables lite 2-ring terrace profile, stride=2 coarse base tiles, and 1-entry cache cap. */
  tier?: number;
  /**
   * Mobile-safe coarse mode: keeps base terrain at stride=2 and terrace shell on the compact 2-ring lite profile
   * even when adaptive quality promotes to Tier 2+ on mobile devices.
   */
  coarse?: boolean;
  /**
   * When true, defer spawning `voxel-terrace.worker` and building the 3D terraced near shell
   * until `startTerraceWorker()` is called so Frame 1 stays free of worker boot overhead.
   * Defaults to `false`.
   */
  deferTerraceStart?: boolean;
}

export function buildVoxelTerrain(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  initialEye: { x: number; y?: number; z: number },
  tex: TerrainTextures,
  segments = 640,
  initialPositions?: Float32Array,
  options?: BuildVoxelTerrainOptions,
) {
  let channel: KamoChannel | undefined;
  let woodlandSampler: WoodlandCpuSampler | null = null;
  let roadCells: RoadCellBitfield | null = null;
  let pendingRoadLines: LineFeature[] | null = null;
  let activeCenter = { x: initialEye.x, z: initialEye.z };
  let activeAnchored = false;
  const center = { x: initialEye.x, z: initialEye.z };

  const expectedLen = (segments + 1) * (segments + 1) * 3;
  const pos =
    initialPositions && initialPositions.length === expectedLen
      ? initialPositions
      : terrainPositions(hf, center, segments);

  let currentRegionalNormal: THREE.Texture | null = tex.regional?.normal ?? null;
  const localNormals = packLocalNormals(tex.normalNear, currentRegionalNormal ?? undefined);
  // `normalNear` is packed losslessly into layer 0 of `uLocalNormals` and never bound elsewhere.
  // Dispose its standalone texture and drop its CPU backing array immediately unless shared with another slot.
  const normalNearShared =
    tex.normalNear === tex.normalFar ||
    tex.normalNear === tex.aerialWide ||
    tex.normalNear === tex.aerialCity ||
    tex.normalNear === tex.regional?.normal ||
    tex.normalNear === tex.outer?.normal;
  if (!normalNearShared) {
    tex.normalNear.dispose();
    const nearImg = tex.normalNear.image as { data?: Uint8Array | null } | undefined;
    if (nearImg && 'data' in nearImg) {
      nearImg.data = null;
    }
  }

  let qualityTier: number | null =
    options?.tier !== undefined && Number.isFinite(options.tier)
      ? Math.max(0, Math.min(4, Math.round(options.tier)))
      : null;
  let mobileSafe = Boolean(options?.coarse);
  let liteMode = mobileSafe || (qualityTier !== null && qualityTier <= 1);
  let tierCoarse = mobileSafe || (qualityTier !== null && qualityTier <= 1);
  let reflectionActive = false;

  const sheets = tex.sheets ?? [{ id: 'city', box: tex.aerialCityBox, uv: [0, 0, 1, 1] as Box }];
  const initialAnchor = snapTerraceAnchor(initialEye.x, initialEye.z);

  const uniforms = {
    ...env,
    ...voxelLights.uniforms,
    uTerrainBounds: { value: v4(hf.bounds) },
    uSurveyOn: { value: 0 },
    uAerialWide: { value: tex.aerialWide },
    uAerialWideBox: { value: v4(tex.aerialWideBox) },
    uAerialCity: { value: tex.aerialCity ?? tex.aerialWide },
    uSheetBoxes: { value: sheets.map((sheet) => v4(sheet.box)) },
    uSheetUVs: { value: sheets.map((sheet) => v4(sheet.uv)) },
    uRegionClose: { value: 0 },
    uCityOn: { value: tex.aerialCity ? 1 : 0 },
    uWoodland: { value: tex.aerialWide },
    uWoodlandBox: { value: v4(tex.aerialWideBox) },
    uWoodlandOn: { value: 0 },
    uTempleGrounds: { value: new THREE.Vector4(KINKAKU_LOCAL.x, KINKAKU_LOCAL.z, KIYOMIZU_LOCAL.x, KIYOMIZU_LOCAL.z) },
    uNormalFar: { value: tex.normalFar },
    uNormalFarBox: { value: v4(tex.normalFarBox) },
    uLocalNormals: { value: localNormals },
    uNormalNearBox: { value: v4(tex.normalNearBox) },
    uRegionalBox: { value: v4(tex.regional?.box ?? tex.normalFarBox) },
    uRegionalOn: { value: tex.regional ? 1 : 0 },
    uOuterNormal: { value: tex.outer?.normal ?? tex.normalFar },
    uOuterPhoto: { value: tex.outer?.photo ?? tex.aerialWide },
    uOuterBox: { value: v4(tex.outer?.box ?? tex.normalFarBox) },
    uOuterOn: { value: tex.outer ? 1 : 0 },
    uOuterFadeStart: { value: -10 },
    uBayHandoff: { value: 0 },
    uKamoMask: { value: tex.aerialWide },
    uKamoBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uKamoOn: { value: 0 },
    uStrokes: { value: DAIMONJI_STROKES.map((s) => new THREE.Vector4(...s)) },
    uRoads: { value: null as THREE.Texture | null },
    uRoadBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRoadsOn: { value: 0 },
    uRegionRoads: { value: tex.aerialWide },
    uRegionRoadBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRegionRoadsOn: { value: 0 },
    /** `(anchorX, anchorZ, activeFlag)` so the smooth base mesh yields cleanly underneath the 3D terraced shell. */
    uTerraceAnchor: { value: new THREE.Vector3(initialAnchor.x, initialAnchor.z, 0) },
    /** `(yieldInner, yieldOuter)` radial blend bounds matching either desktop 3-ring or mobile lite 2-ring terrace shell. */
    uTerraceRadii: { value: liteMode ? new THREE.Vector2(730, 875) : new THREE.Vector2(1340, 1515) },
  };

  const photos = (tex.photos ?? []).map((box) => ({
    box: { value: v4(box) },
    map: { value: tex.aerialWide },
    on: { value: 0 },
    raw: { value: 0 },
  }));
  const photoUniforms = Object.fromEntries(
    photos.flatMap((u, i) => [
      [`uPhotoBox${i}`, u.box],
      [`uPhoto${i}`, u.map],
      [`uPhotoOn${i}`, u.on],
      [`uPhotoRaw${i}`, u.raw],
    ]),
  );
  const photoOrder = photos.length === 3 ? [0, 2, 1] : photos.map((_, i) => i);

  const baseVertexShader = /* glsl */ `
    uniform vec3 uTerraceAnchor;
    uniform vec2 uTerraceRadii;
    varying vec3 vWorld;
    varying vec2 vGeo;
    varying float vElevRaw;

    void main(){
      vGeo = position.xz;
      vec4 wp = modelMatrix * vec4(position, 1.);
      vElevRaw = wp.y;
      // Yield slightly underneath the opaque 3D stepped near voxel shell (restoring smoothly across
      // the outer ring's blend skirt) so diagonal DEM triangles never slice across flat terrace treads.
      if (uTerraceAnchor.z > .5) {
        float rShell = length(position.xz - uTerraceAnchor.xy);
        float shellYield = 2.65 * (1. - smoothstep(uTerraceRadii.x, uTerraceRadii.y, rShell));
        wp.y -= shellYield;
      }
      vWorld = wp.xyz;
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const sharedBaseUniforms = { ...uniforms, ...photoUniforms };

  // Full Early-Z opaque base terrain shader (ZERO `discard;`, no Kamo/Bay cutout tests) for ~92%+ of tiles.
  const opaqueTerrainMaterial = new THREE.ShaderMaterial({
    uniforms: sharedBaseUniforms,
    vertexShader: baseVertexShader,
    fragmentShader: buildMosaicFragmentShader(sheets.length, photos.length, photoOrder, false),
  });
  opaqueTerrainMaterial.depthFunc = THREE.LessDepth;
  opaqueTerrainMaterial.customProgramCacheKey = () => `voxel-mosaic-terrain-opaque-${sheets.length}-${photos.length}`;

  // Cutout base terrain shader (keeps Kamo River + Osaka Bay discard) assigned ONLY to overlapping ~4-8 tiles + distant mesh.
  const cutoutTerrainMaterial = new THREE.ShaderMaterial({
    uniforms: sharedBaseUniforms,
    vertexShader: baseVertexShader,
    fragmentShader: buildMosaicFragmentShader(sheets.length, photos.length, photoOrder, true),
  });
  cutoutTerrainMaterial.depthFunc = THREE.LessDepth;
  cutoutTerrainMaterial.customProgramCacheKey = () => `voxel-mosaic-terrain-cutout-${sheets.length}-${photos.length}`;

  const tilesApi = terrainTiles(
    pos,
    segments,
    opaqueTerrainMaterial,
  );
  const { mesh, position, shadowMesh, setPositions, patchBox, setDistant: baseSetDistant } = tilesApi;
  const baseTileMeshes = mesh.children.slice(0, Math.max(0, mesh.children.length - 1)) as THREE.Mesh[];
  const distantMesh = (mesh.children[mesh.children.length - 1] as THREE.Mesh | undefined) ?? null;

  // Apply renderOrder directly to leaf meshes (Three.js ignores renderOrder on Group nodes).
  for (let i = 0; i < baseTileMeshes.length; i++) {
    baseTileMeshes[i].renderOrder = BASE_TERRAIN_RENDER_ORDER;
  }
  if (distantMesh) {
    distantMesh.material = cutoutTerrainMaterial;
    distantMesh.renderOrder = BASE_TERRAIN_RENDER_ORDER;
  }
  if (tierCoarse) tilesApi.setCoarseMode(true);

  // Wrap coarse shadow-only mesh in a Group child so base tile lists keep exact leaf Mesh counts.
  const shadowGroup = new THREE.Group();
  shadowGroup.name = 'voxel-terrain-shadow-group';
  shadowGroup.add(shadowMesh);
  mesh.add(shadowGroup);

  let lastSyncKamoOn = false;
  let lastSyncBayOn = false;
  const syncBaseTileMaterials = () => {
    const kamoOn = uniforms.uKamoOn.value > 0.5;
    const bayOn = uniforms.uBayHandoff.value > 0.5;
    const kamo = uniforms.uKamoBox.value;
    const kMinX = kamo.x - 4;
    const kMinZ = kamo.y - 4;
    const kMaxX = kamo.z + 4;
    const kMaxZ = kamo.w + 4;

    for (let i = 0; i < baseTileMeshes.length; i++) {
      const tile = baseTileMeshes[i];
      const bb = tile.geometry.boundingBox;
      let needsCutout = false;
      if (bb) {
        if (kamoOn && bb.max.x >= kMinX && bb.min.x <= kMaxX && bb.max.z >= kMinZ && bb.min.z <= kMaxZ) {
          needsCutout = true;
        }
        if (!needsCutout && bayOn && bb.min.x < BAY_HANDOFF.x && bb.max.z > BAY_HANDOFF.z) {
          needsCutout = true;
        }
      }
      const desired = needsCutout ? cutoutTerrainMaterial : opaqueTerrainMaterial;
      if (tile.material !== desired) tile.material = desired;
    }
    lastSyncKamoOn = kamoOn;
    lastSyncBayOn = bayOn;
  };
  syncBaseTileMaterials();

  // 3D Terraced Near Voxel Shell (`terraceGroup` inside `mesh`, shaded with `VOXEL_SHADE_GLSL`)
  const terraceMaterial = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.045,
    hueAmp: 0.018,
    seamStrength: 0.85,
    snow: true,
    cacheKey: 'voxel-terrace-shell',
  });
  terraceMaterial.depthFunc = THREE.LessDepth;
  void VOXEL_SHADE_GLSL;

  const terraceGroup = new THREE.Group();
  terraceGroup.name = 'voxel-terrace-shell';
  const QUAD_LABELS = ['nw', 'ne', 'sw', 'se'] as const;
  const ringMeshes: THREE.Mesh[] = [];
  for (let r = 0; r < TERRACE_RINGS.length; r++) {
    for (let q = 0; q < 4; q++) {
      const rm = new THREE.Mesh(new THREE.BufferGeometry(), terraceMaterial);
      rm.name = `voxel-terrace-ring-${r}-${QUAD_LABELS[q]}`;
      rm.renderOrder = TERRACE_SHELL_RENDER_ORDER;
      // Base `terrain.mesh` tiles already cast complete terrain shadows; never add terrace rings to SHADOW_LAYER.
      ringMeshes.push(rm);
      terraceGroup.add(rm);
    }
  }
  mesh.add(terraceGroup);

  const enforceShadowLayers = () => {
    tilesApi.setBaseShadowCasting(false);
    for (let i = 0; i < ringMeshes.length; i++) {
      ringMeshes[i].layers.disable(SHADOW_LAYER);
    }
  };
  enforceShadowLayers();

  let lastShellEyeX = initialEye.x;
  let lastShellEyeZ = initialEye.z;
  let lastShellAnchorX = initialAnchor.x;
  let lastShellAnchorZ = initialAnchor.z;
  let latestEyeX = initialEye.x;
  let latestEyeZ = initialEye.z;
  let distantActive = false;
  let highAltitudeHidden = false;
  let shellDirty = false;
  let hasBuiltShellOnce = false;
  let hasVisibleTerraceCells = false;
  let builtLite = liteMode;
  let builtOuterRadius = 0;
  let builtFullCoverage = false;
  let disposed = false;

  const syncTerraceVisibility = () => {
    const active =
      qualityTier !== 0 &&
      !reflectionActive &&
      !distantActive &&
      !highAltitudeHidden &&
      hasBuiltShellOnce &&
      hasVisibleTerraceCells;
    terraceGroup.visible = active;
    uniforms.uTerraceAnchor.value.set(lastShellAnchorX, lastShellAnchorZ, active ? 1 : 0);
    if (builtLite) {
      uniforms.uTerraceRadii.value.set(730, 875);
    } else {
      uniforms.uTerraceRadii.value.set(1340, 1515);
    }
    const bayOverlap =
      uniforms.uBayHandoff.value > 0.5 &&
      lastShellAnchorX - builtOuterRadius < BAY_HANDOFF.x &&
      lastShellAnchorZ + builtOuterRadius > BAY_HANDOFF.z;
    if (active && builtFullCoverage && builtOuterRadius > 60 && !bayOverlap) {
      // Conservative 60 m overlap margin so zero seams can ever appear at the terrace perimeter.
      tilesApi.setInnerOccludeRadius(lastShellAnchorX, lastShellAnchorZ, builtOuterRadius, 60);
    } else {
      tilesApi.setInnerOccludeRadius(0, 0, 0);
    }
  };

  const applySerializedRings = (
    anchor: { x: number; z: number },
    rings: readonly SerializedTerraceRing[],
    isLite: boolean,
    outerRadius: number,
  ) => {
    let anyCells = false;
    const expectedRingCount = isLite ? TERRACE_RINGS_LITE.length : TERRACE_RINGS.length;
    let allExpectedQuadsFilled = expectedRingCount > 0;
    for (let r = 0; r < TERRACE_RINGS.length; r++) {
      const builtRing = rings.find((entry) => entry.ringIndex === r);
      for (let q = 0; q < 4; q++) {
        const meshIdx = r * 4 + q;
        const rm = ringMeshes[meshIdx];
        const prevGeo = rm.geometry;
        const packed = builtRing?.quadrants[q];
        if (packed && packed.quadCount > 0) {
          const nextGeo = packedTerraceToGeometry(packed);
          releaseGeometryOnUpload(nextGeo, { skipBounds: true });
          rm.geometry = nextGeo;
          rm.visible = true;
          anyCells = true;
        } else {
          rm.geometry = new THREE.BufferGeometry();
          rm.visible = false;
          if (r < expectedRingCount) allExpectedQuadsFilled = false;
        }
        rm.layers.disable(SHADOW_LAYER);
        prevGeo.dispose();
      }
    }
    hasBuiltShellOnce = true;
    hasVisibleTerraceCells = anyCells;
    lastShellAnchorX = anchor.x;
    lastShellAnchorZ = anchor.z;
    builtLite = isLite;
    builtOuterRadius = anyCells ? outerRadius : 0;
    const insideHf =
      builtOuterRadius > 0 &&
      anchor.x - builtOuterRadius >= hf.bounds[0] &&
      anchor.x + builtOuterRadius <= hf.bounds[2] &&
      anchor.z - builtOuterRadius >= hf.bounds[1] &&
      anchor.z + builtOuterRadius <= hf.bounds[3];
    builtFullCoverage = anyCells && allExpectedQuadsFilled && insideHf;
    syncTerraceVisibility();
  };

  const runSyncBuildWith = (mod: TerraceWorkerModule, ex: number, ez: number) => {
    if (disposed || worker || !terraceStarted) return;
    if (pendingRoadLines !== null) {
      roadCells = mod.buildRoadCellSet(pendingRoadLines);
      pendingRoadLines = null;
    }
    lastShellEyeX = ex;
    lastShellEyeZ = ez;
    shellDirty = false;
    const isLite = liteMode;
    const ringConfigs = terraceRingsForMode(isLite);
    const outerRadius = ringConfigs[ringConfigs.length - 1]?.blendEnd ?? 1550;
    const shell = mod.buildTerracedNearShellQuadrants(
      hf,
      { x: ex, z: ez },
      {
        channel,
        woodland: woodlandSampler,
        roadCells,
        bayHandoff: uniforms.uBayHandoff.value > 0.5,
        lite: isLite,
        rings: ringConfigs,
      },
    );
    applySerializedRings(
      shell.anchor,
      shell.rings.map((b) => ({ ringIndex: b.ring.index, activeCells: b.activeCells, quadrants: b.quadrants })),
      isLite,
      outerRadius,
    );
  };

  let syncBuildPending = false;
  const rebuildShellAtSync = (ex: number, ez: number) => {
    if (disposed || !terraceStarted) return;
    const mod = syncTerraceModule ?? tryLoadSyncTerraceModuleNode();
    if (mod) {
      runSyncBuildWith(mod, ex, ez);
      return;
    }
    lastShellEyeX = ex;
    lastShellEyeZ = ez;
    shellDirty = true;
    if (syncBuildPending) return;
    syncBuildPending = true;
    void loadTerraceFallbackModule()
      .then((loaded) => {
        syncBuildPending = false;
        if (disposed || worker || !terraceStarted || highAltitudeHidden || distantActive) return;
        runSyncBuildWith(loaded, latestEyeX, latestEyeZ);
      })
      .catch(() => {
        syncBuildPending = false;
      });
  };

  // Dedicated browser Web Worker with single-flight coalescing & stale-result discarding
  let worker: Worker | null = null;
  let terraceStarted = false;
  let nextWorkerReqId = 0;
  let inFlightBuildId = 0;
  let inFlightEyeX = initialEye.x;
  let inFlightEyeZ = initialEye.z;
  let lastDispatchMs = -Infinity;
  let pendingBuild: { x: number; z: number; force: boolean } | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearDebounceTimer = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const postToWorker = (msg: TerraceWorkerReq, transfer?: Transferable[]) => {
    if (!worker || disposed) return;
    try {
      if (transfer && transfer.length > 0) worker.postMessage(msg, transfer);
      else worker.postMessage(msg);
    } catch {
      teardownWorker(true);
    }
  };

  const teardownWorker = (fallbackSync: boolean) => {
    clearDebounceTimer();
    if (worker) {
      worker.terminate();
      worker = null;
    }
    inFlightBuildId = 0;
    const queued = pendingBuild;
    pendingBuild = null;
    if (fallbackSync && terraceStarted && !disposed && !highAltitudeHidden && !distantActive) {
      const targetX = queued?.x ?? latestEyeX;
      const targetZ = queued?.z ?? latestEyeZ;
      rebuildShellAtSync(targetX, targetZ);
    }
  };

  const dispatchWorkerBuild = (ex: number, ez: number, force = false) => {
    if (disposed || !terraceStarted) return;
    if (!worker) {
      rebuildShellAtSync(ex, ez);
      return;
    }
    if (highAltitudeHidden || distantActive) {
      pendingBuild = null;
      return;
    }
    if (inFlightBuildId !== 0) {
      pendingBuild = { x: ex, z: ez, force: force || Boolean(pendingBuild?.force) };
      return;
    }

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const distFromAnchor = Math.hypot(ex - lastShellAnchorX, ez - lastShellAnchorZ);
    const elapsed = now - lastDispatchMs;
    if (!force && hasBuiltShellOnce && elapsed < TERRACE_WORKER_COOLDOWN_MS && distFromAnchor < 320) {
      pendingBuild = { x: ex, z: ez, force: false };
      if (debounceTimer === null) {
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (disposed || !pendingBuild) return;
          const next = pendingBuild;
          pendingBuild = null;
          dispatchWorkerBuild(next.x, next.z, next.force);
        }, Math.max(16, TERRACE_WORKER_COOLDOWN_MS - elapsed));
      }
      return;
    }

    clearDebounceTimer();
    const id = ++nextWorkerReqId;
    inFlightBuildId = id;
    inFlightEyeX = ex;
    inFlightEyeZ = ez;
    lastShellEyeX = ex;
    lastShellEyeZ = ez;
    shellDirty = false;
    lastDispatchMs = now;
    postToWorker({
      id,
      kind: 'build',
      eyeX: ex,
      eyeZ: ez,
      bayHandoff: uniforms.uBayHandoff.value > 0.5,
      lite: liteMode,
    });
  };

  const scheduleDebouncedWorkerBuild = (ex: number, ez: number, force: boolean, delayMs: number) => {
    if (disposed || !terraceStarted) return;
    if (!worker) {
      shellDirty = true;
      return;
    }
    pendingBuild = { x: ex, z: ez, force: force || Boolean(pendingBuild?.force) };
    if (inFlightBuildId !== 0) return;
    clearDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (disposed || !pendingBuild) return;
      const next = pendingBuild;
      pendingBuild = null;
      dispatchWorkerBuild(next.x, next.z, next.force);
    }, delayMs);
  };

  // Keep 1-triangle warmup geometry on ring 0 while invisible so `warmProgram(terrain.mesh)` links `terraceMaterial`.
  ringMeshes[0].geometry.dispose();
  ringMeshes[0].geometry = createTerraceWarmupGeometry();
  terraceGroup.visible = false;
  uniforms.uTerraceAnchor.value.set(initialAnchor.x, initialAnchor.z, 0);

  const startTerraceWorker = () => {
    if (disposed || terraceStarted) return;
    terraceStarted = true;

    const canUseWorker =
      typeof window !== 'undefined' &&
      typeof Worker === 'function' &&
      typeof (hf as Partial<Heightfield>).snapshot === 'function';

    if (canUseWorker) {
      try {
        worker = new Worker(new URL('./voxel-terrace.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<TerraceWorkerRes>) => {
          if (disposed) return;
          if (data.kind === 'error') {
            teardownWorker(true);
            return;
          }
          if (data.kind !== 'built') return;
          if (data.id !== inFlightBuildId) return;
          inFlightBuildId = 0;

          // Discard obsolete worker buffers if camera jumped far away while this job was running.
          const staleJump =
            pendingBuild !== null &&
            Math.hypot(latestEyeX - data.anchor.x, latestEyeZ - data.anchor.z) > 400;
          if (!staleJump) {
            lastShellEyeX = inFlightEyeX;
            lastShellEyeZ = inFlightEyeZ;
            const resLite = Boolean(data.lite);
            const resOuter = Number.isFinite(data.outerRadius)
              ? data.outerRadius
              : (resLite ? TERRACE_RINGS_LITE[TERRACE_RINGS_LITE.length - 1].blendEnd : TERRACE_RINGS[TERRACE_RINGS.length - 1].blendEnd);
            applySerializedRings(data.anchor, data.rings, resLite, resOuter);
          }

          if (pendingBuild || shellDirty) {
            const next = pendingBuild ?? { x: latestEyeX, z: latestEyeZ, force: shellDirty };
            pendingBuild = null;
            const nextAnchor = snapTerraceAnchor(next.x, next.z);
            const needFollowup =
              next.force ||
              shellDirty ||
              ((nextAnchor.x !== data.anchor.x || nextAnchor.z !== data.anchor.z) &&
                Math.hypot(next.x - data.anchor.x, next.z - data.anchor.z) > TERRACE_REBUILD_DIST_WORKER);
            if (needFollowup && !highAltitudeHidden && !distantActive) {
              dispatchWorkerBuild(next.x, next.z, next.force || shellDirty);
            }
          }
        };
        worker.onerror = () => teardownWorker(true);
        worker.onmessageerror = () => teardownWorker(true);

        postToWorker({ id: ++nextWorkerReqId, kind: 'init', terrain: hf.snapshot(), lite: liteMode });
        if (channel) {
          postToWorker({ id: ++nextWorkerReqId, kind: 'channel', waterLines: extractChannelWaterLines(channel) });
        }
        if (woodlandSampler) {
          postToWorker({ id: ++nextWorkerReqId, kind: 'woodland', sampler: woodlandSampler });
        }
        if (pendingRoadLines !== null) {
          const queuedRoads = pendingRoadLines;
          pendingRoadLines = null;
          roadCells = null;
          if (queuedRoads.length > 0) {
            const packed = packTerraceRoadLines(queuedRoads);
            postToWorker(
              { id: ++nextWorkerReqId, kind: 'roads', packed },
              [packed.pts.buffer, packed.offsets.buffer, packed.attrs.buffer],
            );
          }
        }
        if (!highAltitudeHidden && !distantActive) {
          scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 32);
        } else {
          shellDirty = true;
        }
      } catch {
        worker = null;
      }
    }

    if (!worker) {
      if (!highAltitudeHidden && !distantActive) {
        rebuildShellAtSync(latestEyeX, latestEyeZ);
      } else {
        shellDirty = true;
      }
    }
  };

  if (!options?.deferTerraceStart) {
    startTerraceWorker();
  }

  const updateVoxelCamera = (eye: THREE.Vector3 | { x: number; y?: number; z: number }) => {
    if (disposed) return;
    enforceShadowLayers();

    // Catch direct uniform mutations (e.g. `scene.ts` toggling `terrain.uniforms.uBayHandoff.value`)
    const curKamoOn = uniforms.uKamoOn.value > 0.5;
    const curBayOn = uniforms.uBayHandoff.value > 0.5;
    if (curKamoOn !== lastSyncKamoOn || curBayOn !== lastSyncBayOn) {
      const bayChanged = curBayOn !== lastSyncBayOn;
      syncBaseTileMaterials();
      if (bayChanged) {
        shellDirty = true;
        syncTerraceVisibility();
      }
    }

    latestEyeX = eye.x;
    latestEyeZ = eye.z;

    // At high flight altitude (e.g. 787-8 cruise/approach > 320 m AGL), hide the near terrace shell and skip
    // rebuilds so fast flight stays completely hitch-free.
    const groundY = hf.height(eye.x, eye.z);
    const agl = eye.y !== undefined ? eye.y - groundY : 0;
    const nextHigh = highAltitudeHidden ? agl > 290 : agl > 320;
    if (nextHigh !== highAltitudeHidden) {
      highAltitudeHidden = nextHigh;
      syncTerraceVisibility();
      if (highAltitudeHidden) pendingBuild = null;
    }
    if (highAltitudeHidden || distantActive || !terraceStarted) return;

    if (worker) {
      const refX = inFlightBuildId !== 0 ? inFlightEyeX : lastShellAnchorX;
      const refZ = inFlightBuildId !== 0 ? inFlightEyeZ : lastShellAnchorZ;
      const dx = eye.x - refX;
      const dz = eye.z - refZ;
      const needInitial = !hasBuiltShellOnce && inFlightBuildId === 0 && pendingBuild === null;
      if (shellDirty || needInitial || dx * dx + dz * dz > TERRACE_REBUILD_DIST_WORKER * TERRACE_REBUILD_DIST_WORKER) {
        dispatchWorkerBuild(eye.x, eye.z, shellDirty || needInitial);
      }
      return;
    }

    const dx = eye.x - lastShellEyeX;
    const dz = eye.z - lastShellEyeZ;
    if (shellDirty || !hasBuiltShellOnce || dx * dx + dz * dz > TERRACE_REBUILD_DIST_SYNC * TERRACE_REBUILD_DIST_SYNC) {
      rebuildShellAtSync(eye.x, eye.z);
    }
  };

  const setDistant = (value: boolean) => {
    distantActive = value;
    baseSetDistant(value);
    syncTerraceVisibility();
    if (value) pendingBuild = null;
  };

  /** Toggle lightweight planar reflection mode: hides `terraceGroup`, clears inner occlusion, and switches base tiles to stride=2. */
  const setReflectionMode = (active: boolean) => {
    const next = Boolean(active);
    if (next === reflectionActive) return;
    reflectionActive = next;
    tilesApi.setCoarseMode(reflectionActive || tierCoarse);
    syncTerraceVisibility();
  };

  // Base terrain viewpoint caching & streaming hooks (100% compatible with `buildTerrain`)
  const cache = new Map<string, Float32Array>([[`${center.x},${center.z}`, pos]]);
  const effectiveCacheCap = () =>
    mobileSafe || (qualityTier !== null && qualityTier <= 1)
      ? 1
      : qualityTier !== null
        ? 2
        : (segments <= 420 ? 1 : 2);
  let requestedCacheLimit = effectiveCacheCap();
  let cacheLimit = requestedCacheLimit;
  const trimCache = () => {
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  };

  const applyTerrainQualityMode = () => {
    const prevLite = liteMode;
    const lowTier = qualityTier !== null && qualityTier <= 1;
    liteMode = lowTier || mobileSafe;
    tierCoarse = lowTier || mobileSafe;
    cacheLimit = Math.min(requestedCacheLimit, effectiveCacheCap());
    trimCache();
    tilesApi.setCoarseMode(reflectionActive || tierCoarse);
    syncTerraceVisibility();
    if (liteMode !== prevLite && !disposed) {
      shellDirty = true;
      if (qualityTier !== 0 && terraceStarted && !highAltitudeHidden && !distantActive) {
        if (worker) {
          scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 16);
        } else {
          rebuildShellAtSync(latestEyeX, latestEyeZ);
        }
      }
    }
  };

  /** Apply quality tier (0..4): switches Tier 0-1 (or mobile-safe mode) to lite 2-ring terrace profile, stride=2 base tiles, and 1-entry cache cap. */
  const setQualityTier = (tier: number, coarse?: boolean) => {
    const clamped = Math.max(0, Math.min(4, Math.round(Number.isFinite(tier) ? tier : 2)));
    qualityTier = clamped;
    if (typeof coarse === 'boolean') mobileSafe = coarse;
    applyTerrainQualityMode();
  };

  /** Toggle mobile-safe coarse terrain mode (keeps stride=2 base tiles & compact 2-ring terrace across adaptive tier promotions). */
  const setMobileSafeMode = (coarse: boolean) => {
    const next = Boolean(coarse);
    if (next === mobileSafe) return;
    mobileSafe = next;
    applyTerrainQualityMode();
  };
  let generation = 0;
  const prepare = (c: { x: number; z: number }, anchored = false) => {
    const key = `${anchored ? 'travel:' : ''}${c.x},${c.z}`;
    const prepared = cache.get(key) ?? terrainPositions(hf, c, segments, channel, anchored);
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
    return prepared;
  };
  const recenter = (c: { x: number; z: number }, anchored = false) => {
    generation++;
    activeCenter = { ...c };
    activeAnchored = anchored;
    setPositions(prepare(c, anchored));
    syncBaseTileMaterials();
    updateVoxelCamera(c);
  };
  const recenterAsync = async (c: { x: number; z: number }, onReady: () => void, anchored = true) => {
    const request = ++generation;
    const target = { x: c.x, z: c.z };
    const key = `${anchored ? 'travel:' : ''}${target.x},${target.z}`;
    const prepared =
      cache.get(key) ??
      (await terrainPositionsAsync(
        hf,
        target,
        segments,
        channel,
        () => request === generation,
        (elapsed = 0) => yieldFrameWork(elapsed),
        anchored,
      ));
    if (!prepared || request !== generation) return;
    activeCenter = target;
    activeAnchored = anchored;
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
    setPositions(prepared);
    syncBaseTileMaterials();
    updateVoxelCamera(target);
    onReady();
  };
  let prefetchGen = 0;
  const cancelRecenter = () => {
    generation++;
    prefetchGen++;
  };
  const prefetchAsync = async (c: { x: number; z: number }, anchored = false) => {
    const target = { x: c.x, z: c.z };
    const key = `${anchored ? 'travel:' : ''}${target.x},${target.z}`;
    if (cacheLimit === 0 || cache.has(key)) return;
    const request = ++prefetchGen;
    const startChannel = channel;
    const prepared = await terrainPositionsAsync(
      hf,
      target,
      segments,
      startChannel,
      () => request === prefetchGen && channel === startChannel,
      (elapsed = 0) => yieldFrameWork(elapsed),
      anchored,
    );
    if (!prepared || request !== prefetchGen || channel !== startChannel) return;
    cache.delete(key);
    cache.set(key, prepared);
    trimCache();
  };
  const setCacheLimit = (limit: number) => {
    requestedCacheLimit = Math.max(0, Math.round(limit));
    if (requestedCacheLimit === 0) prefetchGen++;
    cacheLimit = Math.min(requestedCacheLimit, effectiveCacheCap());
    trimCache();
  };

  let currentAerialWide = tex.aerialWide;
  const setAerialWide = (next: THREE.Texture) => {
    const prev = currentAerialWide;
    if (prev === next) return;
    currentAerialWide = next;
    uniforms.uAerialWide.value = next;
    if (uniforms.uAerialCity.value === prev) uniforms.uAerialCity.value = next;
    if (uniforms.uWoodland.value === prev) uniforms.uWoodland.value = next;
    if (uniforms.uOuterPhoto.value === prev) uniforms.uOuterPhoto.value = next;
    if (uniforms.uKamoMask.value === prev) uniforms.uKamoMask.value = next;
    if (uniforms.uRegionRoads.value === prev) uniforms.uRegionRoads.value = next;
    for (const p of photos) if (p.map.value === prev) p.map.value = next;
    prev.dispose();
  };
  const setAerialCity = (next: THREE.Texture, nextSheets?: BasinSheet[]) => {
    const prev = uniforms.uAerialCity.value;
    if (prev === next) return;
    if (nextSheets && nextSheets.length === sheets.length) {
      for (let i = 0; i < nextSheets.length; i++) {
        uniforms.uSheetBoxes.value[i].set(...nextSheets[i].box);
        uniforms.uSheetUVs.value[i].set(...nextSheets[i].uv);
      }
    }
    uniforms.uAerialCity.value = next;
    uniforms.uCityOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  const setOuterPhoto = (next: THREE.Texture) => {
    const prev = uniforms.uOuterPhoto.value;
    if (prev === next) return;
    uniforms.uOuterPhoto.value = next;
    uniforms.uOuterOn.value = 1;
    if (prev && prev !== currentAerialWide) prev.dispose();
  };
  const setOuterLayer = (normal: THREE.Texture, photo: THREE.Texture, box: Box, fadeStart = -10) => {
    const prevNormal = uniforms.uOuterNormal.value;
    const prevPhoto = uniforms.uOuterPhoto.value;
    uniforms.uOuterNormal.value = normal;
    uniforms.uOuterPhoto.value = photo;
    uniforms.uOuterBox.value.set(...box);
    uniforms.uOuterOn.value = 1;
    uniforms.uOuterFadeStart.value = fadeStart;
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
    if (worker && typeof (hf as Partial<Heightfield>).snapshot === 'function') {
      postToWorker({ id: ++nextWorkerReqId, kind: 'init', terrain: hf.snapshot(), lite: liteMode });
      scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 24);
    } else {
      shellDirty = true;
    }
    if (prevNormal && prevNormal !== tex.normalFar && prevNormal !== normal) prevNormal.dispose();
    if (prevPhoto && prevPhoto !== currentAerialWide && prevPhoto !== photo) prevPhoto.dispose();
  };
  const setWoodland = (texture: THREE.Texture, box: Box) => {
    const prev = uniforms.uWoodland.value;
    uniforms.uWoodland.value = texture;
    uniforms.uWoodlandBox.value.set(...box);
    uniforms.uWoodlandOn.value = 1;
    enforceShadowLayers();
    const img = texture.image as { data?: Uint8Array; width?: number; height?: number } | undefined;
    if (img?.data && img.width && img.height && img.data.length >= img.width * img.height) {
      const stride = Math.max(1, Math.floor(img.data.length / (img.width * img.height)));
      woodlandSampler = { box, width: img.width, height: img.height, stride, data: img.data };
      if (worker) {
        postToWorker({ id: ++nextWorkerReqId, kind: 'woodland', sampler: woodlandSampler });
        scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 24);
      } else {
        shellDirty = true;
      }
    }
    if (prev && prev !== currentAerialWide && prev !== texture) prev.dispose();
  };
  const invalidateCache = () => {
    uniforms.uTerrainBounds.value.set(...hf.bounds);
    cache.clear();
    if (worker && typeof (hf as Partial<Heightfield>).snapshot === 'function') {
      postToWorker({ id: ++nextWorkerReqId, kind: 'init', terrain: hf.snapshot(), lite: liteMode });
      scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 24);
    } else {
      shellDirty = true;
    }
  };
  const setPhoto = (i: number, photo: THREE.Texture | null, box?: Box, raw = false) => {
    if (!photos[i]) return;
    photos[i].map.value = photo ?? currentAerialWide;
    photos[i].on.value = photo ? 1 : 0;
    photos[i].raw.value = photo && raw ? 1 : 0;
    if (box) photos[i].box.value.set(...box);
  };
  const setRoadLines = (lines: readonly LineFeature[]) => {
    enforceShadowLayers();
    if (disposed) return;
    if (!terraceStarted) {
      roadCells = null;
      pendingRoadLines = lines.filter((f) => f.kind === LINE.road && (f.attr & 15) >= 1);
      shellDirty = true;
      return;
    }
    if (worker) {
      pendingRoadLines = null;
      roadCells = null;
      const packed = packTerraceRoadLines(lines);
      postToWorker(
        { id: ++nextWorkerReqId, kind: 'roads', packed },
        [packed.pts.buffer, packed.offsets.buffer, packed.attrs.buffer],
      );
      scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 24);
    } else {
      const mod = syncTerraceModule ?? tryLoadSyncTerraceModuleNode();
      if (mod) {
        pendingRoadLines = null;
        roadCells = mod.buildRoadCellSet(lines);
        shellDirty = true;
      } else {
        pendingRoadLines = lines.filter((f) => f.kind === LINE.road && (f.attr & 15) >= 1);
        roadCells = null;
        shellDirty = true;
        void loadTerraceFallbackModule()
          .then((loaded) => {
            if (disposed || worker || !terraceStarted) return;
            if (pendingRoadLines !== null) {
              roadCells = loaded.buildRoadCellSet(pendingRoadLines);
              pendingRoadLines = null;
              shellDirty = true;
            }
            if (!highAltitudeHidden && !distantActive) {
              runSyncBuildWith(loaded, latestEyeX, latestEyeZ);
            }
          })
          .catch(() => {});
      }
    }
  };
  const setChannel = (next: KamoChannel, mask: THREE.Texture) => {
    const hadChannel = channel !== undefined;
    channel = next;
    uniforms.uKamoMask.value = mask;
    uniforms.uKamoBox.value.set(...next.box);
    uniforms.uKamoOn.value = 1;
    cache.clear();
    patchBox(next.box, (x, z, currentY) => next.bed(x, z, hadChannel ? hf.height(x, z) : currentY));
    const key = `${activeAnchored ? 'travel:' : ''}${activeCenter.x},${activeCenter.z}`;
    if (cacheLimit > 0) cache.set(key, position.array as Float32Array);
    syncBaseTileMaterials();
    enforceShadowLayers();
    if (worker) {
      postToWorker({ id: ++nextWorkerReqId, kind: 'channel', waterLines: extractChannelWaterLines(next) });
      scheduleDebouncedWorkerBuild(latestEyeX, latestEyeZ, true, 24);
    } else {
      shellDirty = true;
    }
  };
  const getRegionalNormal = () => ({
    normal: currentRegionalNormal,
    box: uniforms.uRegionalBox.value.clone(),
    on: uniforms.uRegionalOn.value,
  });
  const setRegionalNormal = (normal: THREE.Texture | null, box?: Box | THREE.Vector4, on = normal ? 1 : 0) => {
    currentRegionalNormal = normal;
    const prev = uniforms.uLocalNormals.value;
    const next = repackLocalNormalsFromExisting(prev, normal ?? undefined);
    uniforms.uLocalNormals.value = next;
    if (box) {
      if (Array.isArray(box)) uniforms.uRegionalBox.value.set(box[0], box[1], box[2], box[3]);
      else uniforms.uRegionalBox.value.copy(box);
    }
    uniforms.uRegionalOn.value = on;
    if (prev !== next) prev.dispose();
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    teardownWorker(false);
    roadCells = null;
    pendingRoadLines = null;
    woodlandSampler = null;
    cache.clear();
    for (let r = 0; r < ringMeshes.length; r++) {
      ringMeshes[r].geometry.dispose();
    }
    tilesApi.dispose();
    terraceMaterial.dispose();
    opaqueTerrainMaterial.dispose();
    cutoutTerrainMaterial.dispose();
    uniforms.uLocalNormals.value.dispose();
  };

  return {
    mesh,
    shadowMesh,
    terraceGroup,
    startTerraceWorker,
    updateVoxelCamera,
    position,
    setDistant,
    setQualityTier,
    setMobileSafeMode,
    setReflectionMode,
    setCoarseMode: tilesApi.setCoarseMode,
    setInnerOccludeRadius: tilesApi.setInnerOccludeRadius,
    uniforms,
    opaqueTerrainMaterial,
    cutoutTerrainMaterial,
    recenter,
    recenterAsync,
    prefetchAsync,
    cancelRecenter,
    prepare,
    setCacheLimit,
    setPhoto,
    setAerialWide,
    setAerialCity,
    setOuterPhoto,
    setOuterLayer,
    setWoodland,
    invalidateCache,
    setChannel,
    setRoadLines,
    getRegionalNormal,
    setRegionalNormal,
    dispose,
  };
}
