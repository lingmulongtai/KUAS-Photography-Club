import * as THREE from 'three';
import {
  effectiveHorizonFar,
  nationwideBudgetForTier,
  type NationwideQualityBudget,
} from './adaptive-quality.ts';
import {
  AIRPORT_RUNWAYS,
  isKansaiAirport,
  metricScaleAtLat,
  type AirportId,
} from './airports-data.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, ORIGIN, toLocal, type Box } from './geo.ts';
import { releaseGeometryOnUpload } from './geometry-memory.ts';
import {
  approxSxForLat,
  isTileInJapan,
  sampleTileHeight,
  selectQuadtreeTiles,
  type NationwideDemZoom,
  type QuadtreeTileDescriptor,
  type TileLocalBounds,
} from './nationwide-dem-math.ts';
import type { NationwideTileReply, NationwideWorkerRequest } from './nationwide-dem.worker.ts';
import { SHADOW_LAYER } from './shadow.ts';

export type SceneEnv = Env;

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface NationwideGroundOptions {
  kansaiBox?: Box;
  boundaryTex?: THREE.DataTexture | null;
  boundaryBox?: Box;
  aniso?: number;
}

export interface NationwideGroundController {
  group: THREE.Group;
  update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
  ): void;
  preloadArea(
    wx: number,
    wz: number,
    radiusM?: number,
    timeoutMs?: number,
    budget?: NationwideQualityBudget,
    fwdX?: number,
    fwdZ?: number,
  ): Promise<void>;
  groundAt(wx: number, wz: number): number | null;
  sampleWater(wx: number, wz: number): number;
  setKansaiMask(active: boolean, boundaryTex?: THREE.DataTexture | null, boundaryBox?: Box): void;
  setReflectPass(active: boolean): void;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void;
  trimCaches(): void;
  getStats(): { residentTiles: number; pendingTiles: number };
  dispose(): void;
}

// Precompute Mt. Fuji and 8 major nationwide metropolitan night-light hubs in Kyoto-local metres.
const FUJI_LOCAL = toLocal(35.3606, 138.7274);
const METRO_CENTERS = [
  { pos: toLocal(35.6812, 139.7671), r: 26000, w: 1.35 }, // Tokyo
  { pos: toLocal(35.4437, 139.6380), r: 15000, w: 1.05 }, // Yokohama
  { pos: toLocal(35.1709, 136.8815), r: 16000, w: 1.05 }, // Nagoya
  { pos: toLocal(43.0618, 141.3545), r: 13000, w: 0.95 }, // Sapporo
  { pos: toLocal(38.2682, 140.8694), r: 10500, w: 0.85 }, // Sendai
  { pos: toLocal(34.3853, 132.4553), r: 10000, w: 0.85 }, // Hiroshima
  { pos: toLocal(33.5902, 130.4017), r: 13000, w: 0.95 }, // Fukuoka
  { pos: toLocal(26.2124, 127.6792), r: 8500, w: 0.80 },  // Naha
] as const;

const METRO_GLOW_GLSL = METRO_CENTERS.map(({ pos, r, w }, idx) => {
  const invR2 = (1 / (r * r)).toExponential(6);
  return `  { vec2 d${idx} = geoXZ - vec2(${pos.x.toFixed(1)}, ${pos.z.toFixed(1)}); glow = max(glow, exp(-dot(d${idx}, d${idx}) * ${invR2}) * ${w.toFixed(2)}); }`;
}).join('\n');

interface AirportExclusionObb {
  cx: number;
  cz: number;
  sx: number;
  sy: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  halfAlong: number;
  halfAcross: number;
}

interface AirportExclusionCluster {
  airportId: AirportId;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  obbs: AirportExclusionObb[];
}

// Build oriented runway + terminal apron exclusion boxes for all 8 non-Kansai nationwide airports
// (HND, NRT, CTS, SDJ, NGO, HIJ, FUK, OKA) so procedural night streetlights never appear on airfields.
const NATIONWIDE_AIRPORT_EXCLUSIONS: readonly AirportExclusionCluster[] = (() => {
  const byAirport = new Map<AirportId, AirportExclusionCluster>();
  const addObb = (airportId: AirportId, obb: AirportExclusionObb) => {
    const extX = (Math.abs(obb.ux) * (obb.halfAlong + 80) + Math.abs(obb.rx) * (obb.halfAcross + 80)) / obb.sx;
    const extZ = (Math.abs(obb.uz) * (obb.halfAlong + 80) + Math.abs(obb.rz) * (obb.halfAcross + 80)) / obb.sy;
    let cluster = byAirport.get(airportId);
    if (!cluster) {
      cluster = {
        airportId,
        minX: obb.cx - extX,
        maxX: obb.cx + extX,
        minZ: obb.cz - extZ,
        maxZ: obb.cz + extZ,
        obbs: [],
      };
      byAirport.set(airportId, cluster);
    } else {
      if (obb.cx - extX < cluster.minX) cluster.minX = obb.cx - extX;
      if (obb.cx + extX > cluster.maxX) cluster.maxX = obb.cx + extX;
      if (obb.cz - extZ < cluster.minZ) cluster.minZ = obb.cz - extZ;
      if (obb.cz + extZ > cluster.maxZ) cluster.maxZ = obb.cz + extZ;
    }
    cluster.obbs.push(obb);
  };

  let hndAxis: { ux: number; uz: number; rx: number; rz: number } | null = null;
  let nrtAxis: { ux: number; uz: number; rx: number; rz: number } | null = null;

  for (const r of AIRPORT_RUNWAYS) {
    if (isKansaiAirport(r.airportId)) continue;
    const p0 = toLocal(r.start[0], r.start[1]);
    const p1 = toLocal(r.end[0], r.end[1]);
    const cx = (p0.x + p1.x) * 0.5;
    const cz = (p0.z + p1.z) * 0.5;
    const midLat = (r.start[0] + r.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    const dxM = (p1.x - p0.x) * sx;
    const dzM = (p1.z - p0.z) * sy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const ux = dxM / lenM;
    const uz = dzM / lenM;
    const rx = -uz;
    const rz = ux;
    const halfAlong = lenM * 0.5 + (r.airportId === 'fukuoka' ? 240 : 320);
    const halfAcross =
      r.airportId === 'centrair'
        ? 540
        : r.airportId === 'newChitose'
          ? 460
          : r.airportId === 'naha'
            ? 440
            : 380;
    addObb(r.airportId, { cx, cz, sx, sy, ux, uz, rx, rz, halfAlong, halfAcross });
    if (r.id === 'hnd-34L') hndAxis = { ux, uz, rx, rz };
    if (r.id === 'nrt-34L') nrtAxis = { ux, uz, rx, rz };
  }

  // Cover central passenger/cargo aprons between parallel runways at Haneda & Narita.
  if (hndAxis) {
    const c = toLocal(35.5494, 139.7798);
    const { sx, sy } = metricScaleAtLat(35.5494);
    addObb('haneda', { cx: c.x, cz: c.z, sx, sy, ...hndAxis, halfAlong: 1450, halfAcross: 850 });
  }
  if (nrtAxis) {
    const c = toLocal(35.7647, 140.3863);
    const { sx, sy } = metricScaleAtLat(35.7647);
    addObb('narita', { cx: c.x, cz: c.z, sx, sy, ...nrtAxis, halfAlong: 1550, halfAcross: 760 });
  }

  return Array.from(byAirport.values());
})();

/** Pure CPU check matching the GLSL 8-airport airfield night-light exclusion mask. */
export function isInNationwideAirportExclusion(wx: number, wz: number): boolean {
  for (let i = 0; i < NATIONWIDE_AIRPORT_EXCLUSIONS.length; i++) {
    const c = NATIONWIDE_AIRPORT_EXCLUSIONS[i];
    if (wx < c.minX || wx > c.maxX || wz < c.minZ || wz > c.maxZ) continue;
    for (let j = 0; j < c.obbs.length; j++) {
      const o = c.obbs[j];
      const mx = (wx - o.cx) * o.sx;
      const mz = (wz - o.cz) * o.sy;
      if (Math.abs(mx * o.ux + mz * o.uz) <= o.halfAlong && Math.abs(mx * o.rx + mz * o.rz) <= o.halfAcross) {
        return true;
      }
    }
  }
  return false;
}

const AIRPORT_MASK_GLSL = NATIONWIDE_AIRPORT_EXCLUSIONS.map((c) => {
  const obbChecks = c.obbs
    .map(
      (o) =>
        `    { vec2 dm = (geoXZ - vec2(${o.cx.toFixed(1)}, ${o.cz.toFixed(1)})) * vec2(${o.sx.toFixed(5)}, ${o.sy.toFixed(5)}); float d = max(abs(dot(dm, vec2(${o.ux.toFixed(5)}, ${o.uz.toFixed(5)}))) - ${o.halfAlong.toFixed(1)}, abs(dot(dm, vec2(${o.rx.toFixed(5)}, ${o.rz.toFixed(5)}))) - ${o.halfAcross.toFixed(1)}); ex = max(ex, 1.0 - smoothstep(-20.0, 60.0, d)); }`,
    )
    .join('\n');
  return `  if (geoXZ.x >= ${c.minX.toFixed(1)} && geoXZ.x <= ${c.maxX.toFixed(1)} && geoXZ.y >= ${c.minZ.toFixed(1)} && geoXZ.y <= ${c.maxZ.toFixed(1)}) {\n${obbChecks}\n  }`;
}).join('\n');

const VERTEX_SHADER = /* glsl */ `
  uniform vec2 uTileCenter;
  uniform vec2 uTileGridPhase;
  varying vec2 vUv;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vGeoXZ;
  varying vec2 vGridXZ;
  varying float vElev;

  void main() {
    vUv = uv;
    vNormal = normal;
    vElev = position.y;
    vGeoXZ = position.xz + uTileCenter;
    vGridXZ = position.xz + uTileGridPhase;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uBasePhoto;
  uniform float uHasPhoto;
  uniform sampler2D uWaterMask;
  uniform float uChildMask;
  uniform sampler2D uBoundaryTex;
  uniform float uHasBoundaryTex;
  uniform float uKansaiMaskActive;
  uniform vec4 uKansaiBox;
  uniform vec4 uBoundaryBox;
  uniform float uNationwideFar;
  uniform sampler2D uPlanarTex;
  uniform float uWaterSunVis;
  uniform float uPlanarMix;
  uniform float uPlanarPlaneY;
  uniform float uPlanarTol;
  uniform vec2 uWaterSunOrigin;
  uniform mat4 uPlanarVP;

  varying vec2 vUv;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vGeoXZ;
  varying vec2 vGridXZ;
  varying float vElev;

  ${ENV_GLSL}
  ${SHADOW_GLSL}

  // Exact periodic 2D hash / value noise / rotated analytical derivative noise so every procedural
  // detail on mod(vGridXZ, 2048.0) is C1-continuous across tile borders and 16,384 m origin rebases.
  vec2 hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
  }

  float vnoiseP(vec2 p, float period) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(mod(i, period));
    float b = hash12(mod(i + vec2(1.0, 0.0), period));
    float c = hash12(mod(i + vec2(0.0, 1.0), period));
    float d = hash12(mod(i + vec2(1.0, 1.0), period));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  vec3 vnoiseDRotP(vec2 p, mat2 unrot, float period) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 du = 6.0 * f * (1.0 - f);
    float a = hash12(mod(unrot * i, period));
    float b = hash12(mod(unrot * (i + vec2(1.0, 0.0)), period));
    float c = hash12(mod(unrot * (i + vec2(0.0, 1.0)), period));
    float d = hash12(mod(unrot * (i + vec2(1.0, 1.0)), period));
    float k1 = b - a, k2 = c - a, k3 = a - b - c + d;
    return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y, du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
  }

  float voronoiEdgeP(vec2 p, float period) {
    vec2 n = floor(p);
    vec2 f = fract(p);
    float d1 = 8.0;
    float d2 = 8.0;
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 g = vec2(float(i), float(j));
        vec2 cell = mod(n + g, period);
        vec2 o = 0.14 + 0.72 * hash22(cell);
        vec2 r = g + o - f;
        float d = dot(r, r);
        if (d < d1) {
          d2 = d1;
          d1 = d;
        } else if (d < d2) {
          d2 = d;
        }
      }
    }
    return sqrt(d2) - sqrt(d1);
  }

  vec3 fadeHorizon(vec3 color, vec3 world) {
    vec3 delta = world - cameraPosition;
    float radialDist = length(delta);
    float fade = smoothstep(uNationwideFar * 0.84, uNationwideFar, radialDist);
    return fade > 0.0 ? mix(color, skyBackground(delta / max(radialDist, 1e-4)), fade) : color;
  }

  // Rebase-invariant 4-octave rotated wave gradient (broad1 + broad2 + med + fine) exact-periodic over 2,048 m.
  vec2 seaWaveGrad(vec2 q, vec2 drift, float fine, float med, float broad) {
    const mat2 R1 = mat2(0.8, 0.6, -0.6, 0.8);
    const mat2 R1T5 = mat2(4.0, -3.0, 3.0, 4.0);
    const mat2 R2 = mat2(5.0 / 13.0, 12.0 / 13.0, -12.0 / 13.0, 5.0 / 13.0);
    const mat2 R2T13 = mat2(5.0, -12.0, 12.0, 5.0);
    const mat2 R3 = mat2(-8.0 / 17.0, 15.0 / 17.0, -15.0 / 17.0, -8.0 / 17.0);
    const mat2 R3T17 = mat2(-8.0, -15.0, 15.0, -8.0);
    vec2 warp = vec2(
      vnoiseP(q * (45.0 / 2048.0) + drift * 0.22, 45.0),
      vnoiseP(q * (45.0 / 2048.0) - drift * 0.19 + 13.7, 45.0)
    ) - 0.5;
    vec2 q0 = q + warp * 7.5;
    vec2 g = vec2(0.0);
    if (broad > 0.001) {
      g += (vnoiseDRotP(R1 * (q0 * (80.0 / 2048.0)) + drift * 0.35, R1T5, 400.0).yz * R1) * ((80.0 / 2048.0) * 1.2 * broad);
      g += (vnoiseDRotP(R2 * (q0 * (169.0 / 2048.0)) - drift * 0.46 + 9.4, R2T13, 2197.0).yz * R2) * ((169.0 / 2048.0) * 0.65 * broad);
    }
    if (med > 0.001) {
      g += (vnoiseDRotP(R3 * (q0 * (391.0 / 2048.0)) + drift * 0.78 + 24.1, R3T17, 6647.0).yz * R3) * ((391.0 / 2048.0) * 0.38 * med);
    }
    if (fine > 0.001) {
      g += (vnoiseDRotP(R1 * (q * (1180.0 / 2048.0)) - drift * 1.35 + 47.1, R1T5, 5900.0).yz * R1) * ((1180.0 / 2048.0) * 0.22 * fine);
    }
    return g;
  }

  vec3 renderSea(vec3 wp, vec2 geoXZ, vec2 q, float fp, float isInland, float waterAlpha, float lat) {
    float broad = 1.0 - smoothstep(2.0, 16.0, fp);
    float med = 1.0 - smoothstep(0.4, 4.5, fp);
    float fine = 1.0 - smoothstep(0.08, 0.95, fp);
    vec2 drift = vec2(uTime * 0.38, uTime * 0.26) * mix(1.0, 0.62, isInland);
    float gustN = vnoiseP(q * (3.0 / 2048.0) + vec2(uTime * 0.014, -uTime * 0.01), 3.0);
    float gust = mix(0.58 + 0.68 * gustN, 0.48 + 0.42 * gustN, isInland);
    vec2 slope = seaWaveGrad(q, drift, fine, med, broad) * mix(0.11, 0.062, isInland) * gust;
    vec3 n = normalize(vec3(slope.x, 1.0, slope.y));
    vec3 view = normalize(wp - cameraPosition);
    vec3 r = reflect(view, n);
    r.y = clamp(abs(r.y) + mix(0.02, 0.014, isInland), 0.012, 1.0);
    vec3 rn = normalize(r);
    float facing = clamp(dot(-view, n), 0.0, 1.0);
    float fres = 0.045 + 0.88 * pow(1.0 - facing, 4.5);
    vec3 sky = skyColor(rn);
    if (rn.y > 0.04) {
      vec2 cloudUv = geoXZ * 0.000035 + rn.xz / max(rn.y + 0.18, 0.22) * 0.75 + vec2(uTime * 0.0014, 0.0);
      float cMask = smoothstep(0.46, 0.78, fbm(cloudUv * 2.1)) * smoothstep(0.04, 0.28, rn.y) * (1.0 - smoothstep(0.55, 0.95, rn.y));
      vec3 cCol = mix(uCloudLight * 0.88 + uHorizon * 0.25, uHorizon * 0.45, uCity);
      sky = mix(sky, cCol, cMask * 0.4);
    }
    float csh = cloudShadow(wp);
    float localOcc = 1.0 - smoothstep(4500.0, 14000.0, length(wp.xz - uWaterSunOrigin));
    float sunVis = mix(1.0, clamp(uWaterSunVis, 0.0, 1.0), localOcc);
    float directVis = csh * sunVis;
    float sunSpark = directVis * (1.0 + 0.32 * smoothstep(0.64, 0.96, directVis) * uSunbreak);
    float az = atan(rn.x, rn.z);
    float ridge = 0.04 + 0.035 * vnoise(vec2(az * 3.2 + geoXZ.x * 0.00003, geoXZ.y * 0.00003 + 3.7));
    float sill = 1.0 - smoothstep(ridge * 0.6, ridge * 1.15 + 0.015, rn.y);
    vec3 shoreCol = vec3(0.09, 0.10, 0.11) * (skyLight(vec3(0.0, 0.7, 0.7)) + uSunLight * max(uSunDir.y, 0.0) * 0.5 * directVis);
    if (uCity > 0.01) {
      float glow = exp(-rn.y * 16.0) * (0.45 + 0.55 * vnoise(vec2(az * 12.0 + geoXZ.x * 0.0003, geoXZ.y * 0.0003)));
      shoreCol += vec3(1.0, 0.64, 0.32) * glow * uCity * 0.24;
    }
    vec3 envRefl = mix(sky, shoreCol, sill * mix(0.48, 0.58, isInland));
    float planarBlend = 0.0;
    if (uReflectPass < 0.5 && uPlanarMix > 0.001) {
      vec4 reflClip = uPlanarVP * vec4(wp.x, uPlanarPlaneY, wp.z, 1.0);
      if (reflClip.w > 0.01) {
        vec2 baseUv = (reflClip.xy / max(reflClip.w, 0.0001)) * 0.5 + 0.5;
        vec2 pUv = clamp(baseUv + slope * mix(0.22, 0.14, isInland), vec2(0.004), vec2(0.996));
        vec3 refl = textureLod(uPlanarTex, pUv, 0.0).rgb;
        bool ok = refl.r < 1e20 && refl.g < 1e20 && refl.b < 1e20 && refl.r > -1e20 && refl.g > -1e20 && refl.b > -1e20;
        if (ok && !any(isnan(refl))) {
          refl = clamp(refl, 0.0, 2000.0);
          vec2 edge = min(baseUv, 1.0 - baseUv);
          float edgeFade = smoothstep(0.0, 0.06, min(edge.x, edge.y));
          float planeFade = 1.0 - smoothstep(uPlanarTol * 0.3, uPlanarTol, abs(wp.y - uPlanarPlaneY));
          float distFade = 1.0 - smoothstep(6000.0, 18000.0, length(wp - cameraPosition));
          planarBlend = clamp(uPlanarMix * edgeFade * planeFade * distFade, 0.0, 0.96);
          envRefl = mix(envRefl, refl, planarBlend);
        }
      }
    }
    vec3 ambient = skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * (directVis + 0.16 * sunSpark);
    float seaUnresolved = clamp((1.0 - fine) * 0.24 + (1.0 - med) * 0.36 + (1.0 - broad) * 0.40, 0.0, 1.0);
    // Latitude-driven shallow coral/turquoise ocean palette (Okinawa 26N -> deep Pacific/Japan Sea >=32N)
    // differentiated from deep alpine inland lakes (Kawaguchiko, Toya, Towada).
    float tropical = (1.0 - smoothstep(26.0, 32.0, lat)) * (1.0 - isInland);
    float shallowProx = (1.0 - smoothstep(0.38, 0.985, waterAlpha)) * (1.0 - isInland);
    float reefPatch = vnoiseP(q * (5.0 / 2048.0) + 4.1, 5.0) * 0.58 + vnoiseP(q * (14.0 / 2048.0) + 9.2, 14.0) * 0.42;
    float shallowMix = clamp(shallowProx + tropical * smoothstep(0.56, 0.90, reefPatch) * 0.28, 0.0, 1.0);
    vec3 northOcean = mix(vec3(0.008, 0.035, 0.056), vec3(0.013, 0.047, 0.056), shallowProx * 0.45);
    vec3 tropOcean = mix(vec3(0.010, 0.056, 0.095), vec3(0.030, 0.155, 0.162), shallowMix);
    vec3 oceanBase = mix(northOcean, tropOcean, tropical);
    vec3 lakeBase = vec3(0.008, 0.036, 0.058);
    vec3 waterBase = mix(oceanBase, lakeBase, isInland);
    float seaFres = fres * mix(1.0, 0.87, seaUnresolved) * mix(1.0, 0.74, tropical * shallowMix);
    vec3 col = mix(waterBase * ambient, envRefl, seaFres);
    if (uAurora > 0.001) {
      col += auroraReflectionGlow(rn, uTime) * fres * (1.0 - planarBlend) * (1.0 - sill * 0.55);
    }
    float sunDot = max(dot(rn, uSunDir), 0.0);
    float moonDot = max(dot(rn, uMoonDir), 0.0);
    float seaTight = mix(mix(170.0, 210.0, isInland), 56.0, seaUnresolved);
    float seaBroad = mix(mix(24.0, 28.0, isInland), 16.0, seaUnresolved);
    float seaTightGain = mix(1.0, 0.42, seaUnresolved);
    float seaBroadGain = mix(1.0, 1.2, seaUnresolved);
    col += uSunLight * sunSpark * (pow(sunDot, seaTight) * (1.15 * seaTightGain) + pow(sunDot, seaBroad) * (0.095 * seaBroadGain));
    col += uMoonLight * (pow(moonDot, seaTight) * (2.8 * seaTightGain) + pow(moonDot, seaBroad) * (0.28 * seaBroadGain));
    return fadeHorizon(applyHaze(col, vec3(0.0), wp), wp);
  }

  float nationwideMetroGlow(vec2 geoXZ) {
    float glow = 0.0;
${METRO_GLOW_GLSL}
    return glow;
  }

  float nationwideAirportExclusion(vec2 geoXZ) {
    float ex = 0.0;
${AIRPORT_MASK_GLSL}
    return 1.0 - ex;
  }

  void main() {
    // Evaluate derivatives, shadows, and textures in uniform control flow before any discard/return.
    vec3 n = normalize(vNormal);
    float sh = sunShadow(vWorld, n);
    float groundFp = max(length(dFdx(vWorld.xz)), length(dFdy(vWorld.xz)));
    float fwy = fwidth(vElev);
    vec4 photoSample = texture2D(uBasePhoto, vUv);
    float wm = texture2D(uWaterMask, vUv).r;

    vec2 bUv = (vGeoXZ - uBoundaryBox.xy) / max(uBoundaryBox.zw - uBoundaryBox.xy, vec2(1.0));
    float inBBox = step(0.0, bUv.x) * step(bUv.x, 1.0) * step(0.0, bUv.y) * step(bUv.y, 1.0);
    float bMask = texture2D(uBoundaryTex, clamp(bUv, 0.0, 1.0)).r;

    if (uChildMask > 0.5) {
      vec2 cq = clamp(floor(vUv * 4.0), vec2(0.0), vec2(3.0));
      float bitIdx = cq.y * 4.0 + cq.x;
      float pow2 = floor(exp2(bitIdx) + 0.5);
      float bitVal = mod(floor((uChildMask + 0.5) / pow2), 2.0);
      if (bitVal > 0.5) discard;
    }

    if (uKansaiMaskActive > 0.5) {
      bool inKansaiBox = vGeoXZ.x >= uKansaiBox.x && vGeoXZ.y >= uKansaiBox.y
        && vGeoXZ.x <= uKansaiBox.z && vGeoXZ.y <= uKansaiBox.w;
      if (uHasBoundaryTex > 0.5) {
        if ((inBBox > 0.5 && bMask > 0.5) || (inKansaiBox && inBBox < 0.5)) discard;
      } else if (inKansaiBox) {
        discard;
      }
    }

    // Rebase-invariant continuous phase coordinate in [0, 2048) and pixel latitude.
    vec2 q = mod(vGridXZ, 2048.0);
    float lat = ${ORIGIN.lat.toFixed(6)} - vGeoXZ.y * ${(1 / M_PER_DEG_LAT).toFixed(10)};

    // Anti-aliased ocean (wm ~ 1.0, low elevation) & inland lake (wm ~ 0.5, elevated) water mask.
    float isInland = smoothstep(1.5, 3.2, vElev);
    float seaAlpha = smoothstep(0.35, 0.65, wm);
    float lakeAlpha = smoothstep(0.18, 0.42, wm);
    float waterAlpha = mix(seaAlpha, lakeAlpha, isInland);

    // Planar reflection pass: discard water fragments so terrain/Mt. Fuji above the lake renders cleanly.
    if (uReflectPass > 0.5 && waterAlpha > 0.5) discard;

    if (waterAlpha >= 0.995) {
      gl_FragColor = vec4(renderSea(vWorld, vGeoXZ, q, groundFp, isInland, waterAlpha, lat), 1.0);
      return;
    }

    // Base orthophoto blended with natural elevation fallback if imagery is absent.
    vec3 fallbackRgb = mix(
      vec3(0.11, 0.17, 0.09),
      vec3(0.24, 0.22, 0.20),
      smoothstep(700.0, 2400.0, vElev)
    );
    vec3 rawPhoto = mix(fallbackRgb, photoSample.rgb, uHasPhoto);
    // De-mud GSI seamlessphoto tiles: subtract baked aerial shadow veil, lift foliage/tile chroma
    // selectively, and soften bright neutral urban roofs without crushing color clarity.
    float photoLuma = dot(rawPhoto, vec3(0.2126, 0.7152, 0.0722));
    float photoNeutral = 1.0 - smoothstep(0.04, 0.19, max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b)));
    vec3 cleanPhoto = max(rawPhoto - vec3(0.006, 0.007, 0.009) * smoothstep(0.02, 0.18, photoLuma), vec3(0.0));
    float cleanLuma = dot(cleanPhoto, vec3(0.2126, 0.7152, 0.0722));
    cleanPhoto = max(mix(vec3(cleanLuma), cleanPhoto, mix(1.18, 1.03, photoNeutral)), vec3(0.0));
    float photoShoulder = 1.0 - 0.22 * photoNeutral * smoothstep(0.22, 0.74, photoLuma);
    vec3 albedo = cleanPhoto * (0.78 * photoShoulder);

    // Strictly detect genuine green foliage/forests (g > max(r, b)) so roads, concrete, beaches, and rivers keep natural color.
    float green = smoothstep(0.014, 0.055, rawPhoto.g - max(rawPhoto.r, rawPhoto.b * 0.96));
    float metro = 0.0;
    if (uSpring > 0.001 || uCity > 0.01) {
      metro = nationwideMetroGlow(vGeoXZ);
    }

    // Conifer vs broadleaf stand separation (evgF style, seamless over 2,048 m).
    if (green > 0.005 && (uSpring > 0.001 || uSummer > 0.001 || uAutumn > 0.001)) {
      float grove = smoothstep(0.30, 0.70, vnoiseP(q * (9.0 / 2048.0), 9.0) * 0.72 + vnoiseP(q * (27.0 / 2048.0) + 4.3, 27.0) * 0.28);
      float evgF = clamp(grove * 0.48 + smoothstep(180.0, 580.0, vElev) * 0.34 + (1.0 - smoothstep(-0.32, 0.18, n.z)) * 0.16, 0.06, 0.94);

      if (uSpring > 0.001) {
        // Fresh spring new-growth greens on deciduous broadleaf + subtle cherry-blossom pink accents in parks/riverside lowlands.
        vec3 springTint = mix(vec3(1.13, 1.18, 0.79), vec3(0.96, 1.03, 0.94), evgF);
        albedo = mix(albedo, albedo * springTint, green * uSpring * 0.48);
        float sakuraElev = 1.0 - smoothstep(880.0, 1400.0, vElev);
        float sakuraLat = smoothstep(26.5, 31.0, lat);
        float lowlandPark = smoothstep(0.84, 0.96, n.y) * (0.45 + 0.55 * clamp(metro * 1.4, 0.0, 1.0));
        float sakuraCluster = smoothstep(0.58, 0.84, vnoiseP(q * (14.0 / 2048.0) + 19.3, 14.0))
                            * smoothstep(0.34, 0.76, vnoiseP(q * (48.0 / 2048.0) + 5.7, 48.0));
        float sakuraAmt = green * (1.0 - evgF * 0.82) * sakuraElev * sakuraLat * lowlandPark * sakuraCluster * uSpring;
        if (sakuraAmt > 0.005) {
          albedo = mix(albedo, vec3(0.68, 0.50, 0.56) * (0.88 + 0.22 * photoLuma), clamp(sakuraAmt * 0.62, 0.0, 0.46));
        }
      }
      if (uSummer > 0.001) {
        vec3 summerTint = mix(vec3(0.84, 1.16, 0.80), vec3(0.80, 1.05, 0.84), evgF);
        albedo = mix(albedo, albedo * summerTint, green * uSummer * 0.48);
      }
      if (uAutumn > 0.001) {
        // Conifer vs broadleaf separation with latitude & elevation koyo-zensen (autumn front) modulation.
        float latAutumn = smoothstep(27.5, 33.0, lat);
        float elevAutumn = smoothstep(120.0, 1400.0, vElev) * 0.36;
        float northAutumn = smoothstep(34.0, 43.0, lat) * 0.26;
        float autumnFront = clamp(latAutumn * (0.72 + elevAutumn + northAutumn), 0.0, 1.12);
        float patchTone = vnoiseP(q * (8.0 / 2048.0) + 2.7, 8.0);
        float crimsonBias = clamp(patchTone * 0.65 + smoothstep(350.0, 1500.0, vElev) * 0.35, 0.0, 1.0);
        vec3 decAutumn = mix(vec3(1.48, 1.02, 0.38), vec3(1.54, 0.58, 0.29), crimsonBias);
        vec3 conAutumn = vec3(1.03, 0.98, 0.90);
        vec3 autumnTint = mix(decAutumn, conAutumn, evgF * 0.78);
        albedo = mix(albedo, albedo * autumnTint, green * (1.0 - evgF * 0.62) * uAutumn * autumnFront * 0.62);
      }
    }

    // High-altitude volcanic basalt & Japanese Alps / Daisetsuzan granite rock exposure.
    vec2 fujiDelta = vGeoXZ - vec2(${FUJI_LOCAL.x.toFixed(1)}, ${FUJI_LOCAL.z.toFixed(1)});
    float fujiProx = exp(-dot(fujiDelta, fujiDelta) / (18000.0 * 18000.0));
    float alpineRock = smoothstep(2350.0, 2780.0, vElev);
    if (alpineRock > 0.001) {
      float scoriaVar = 0.84 + 0.32 * vnoiseP(q * (16.0 / 2048.0) + 7.1, 16.0);
      vec3 basaltCol = vec3(0.082, 0.070, 0.066) * scoriaVar;
      vec3 alpsRock = vec3(0.16, 0.155, 0.15) * scoriaVar;
      albedo = mix(albedo, mix(alpsRock, basaltCol, fujiProx), alpineRock * mix(0.45, 0.85, fujiProx));
    }

    // Crisp 2 m elevation terrace contour shading (-6% step bands), anti-aliased by fwidth(vElev).
    float terraceStep = vElev * 0.5;
    float duStep = clamp(fwy * 0.5, 0.012, 0.48);
    float slopeVis = smoothstep(0.004, 0.045, 1.0 - n.y);
    float terraceVis = (1.0 - smoothstep(0.65, 1.85, fwy)) * slopeVis;
    float twoBand = fract(terraceStep * 0.5) * 2.0;
    float shelfParity = smoothstep(0.5 - duStep, 0.5 + duStep, twoBand)
                      * (1.0 - smoothstep(1.5 - duStep, 1.5 + duStep, twoBand));
    float riserCrease = 1.0 - smoothstep(0.15 - duStep, 0.15 + duStep, fract(terraceStep));
    float terraceBand = clamp(max(shelfParity, riserCrease * 0.85), 0.0, 1.0) * terraceVis;
    albedo *= 1.0 - 0.06 * terraceBand;

    // Adaptive power-of-two voxel-mosaic micro-grid (sub-mm precision everywhere via vGridXZ).
    float octTarget = log2(max(groundFp * 5.0, 4.0) / 16.0);
    float octHi = clamp(ceil(octTarget), -2.0, 7.0);
    float octLo = octHi - 1.0;
    float C1 = 16.0 * exp2(octHi);
    float C0 = max(4.0, 16.0 * exp2(octLo));
    float octMix = C1 > C0 + 0.01 ? smoothstep(0.12, 0.88, 1.0 - (octHi - octTarget)) : 0.0;

    vec2 g0 = fract(vGridXZ / C0);
    vec2 e0 = min(g0, 1.0 - g0);
    float fw0 = groundFp / C0;
    vec2 l0 = 1.0 - smoothstep(vec2(0.036) - fw0, vec2(0.036) + fw0, e0);
    float grid0 = max(l0.x, l0.y) * (1.0 - octMix) * (1.0 - smoothstep(0.18, 0.34, fw0));

    vec2 g1 = fract(vGridXZ / C1);
    vec2 e1 = min(g1, 1.0 - g1);
    float fw1 = groundFp / C1;
    vec2 l1 = 1.0 - smoothstep(vec2(0.036) - fw1, vec2(0.036) + fw1, e1);
    float grid1 = max(l1.x, l1.y) * octMix * (1.0 - smoothstep(0.18, 0.34, fw1));
    float voxelGridLine = clamp(grid0 + grid1, 0.0, 1.0) * (1.0 - waterAlpha);

    // Latitude-aware seasonal snow (matching env.ts curve: 0 in Okinawa <=28.5N, 1.0 Kansai, 1.35 Hokkaido >=42N)
    // + smooth continuous season-aware alpine & Mt. Fuji snowline (Japanese Alps & Daisetsuzan included).
    float snowCover = 0.0;
    float latSnowLo = smoothstep(28.5, 34.2, lat);
    float latSnowHi = smoothstep(35.8, 42.0, lat);
    float latSnowScale = latSnowLo + 0.35 * latSnowHi;
    float seasonalSnow = uSnow * latSnowScale;
    if (seasonalSnow > 0.001) {
      float snowAltFloor = mix(90.0, -80.0, latSnowHi);
      float altFactor = 0.28 + 0.72 * smoothstep(snowAltFloor, snowAltFloor + 430.0, vElev);
      float slope = smoothstep(0.38, 0.86, n.y);
      float mottle = vnoiseP(q * (25.0 / 2048.0), 25.0) * 0.62 + vnoiseP(q * (112.0 / 2048.0) + 17.3, 112.0) * 0.38;
      float raw = clamp(seasonalSnow * slope * altFactor, 0.0, 1.0);
      snowCover = smoothstep(0.18, 0.62, raw + (mottle - 0.5) * 0.42) * smoothstep(0.04, 0.18, raw);
    }

    // Continuous alpine snowline (NO hard vElev branch): winter ~1,800 m, spring ~2,150 m, autumn ~2,650 m, summer ~3,200 m.
    float seasonSum = max(uSnow + uSpring + uAutumn + uSummer, 0.001);
    float baseSnowLine = (uSnow * 1800.0 + uSpring * 2150.0 + uAutumn * 2650.0 + uSummer * 3200.0) / seasonSum;
    float latSnowLineShift = -620.0 * smoothstep(36.0, 44.0, lat) + 520.0 * (1.0 - smoothstep(28.0, 34.0, lat));
    float alpinePreMask = smoothstep(950.0, 1300.0, vElev);
    if (alpinePreMask > 0.001) {
      vec2 fujiUnit = fujiDelta / max(length(fujiDelta), 1.0);
      float fujiRadial = vnoise(fujiUnit * 5.2 + vec2(vElev * 0.0018, 2.3)) * 0.65
                       + vnoise(fujiUnit * 11.5 - vec2(1.7, vElev * 0.0028)) * 0.35;
      float alpineRidge = vnoiseP(q * (12.0 / 2048.0) + 3.1, 12.0) * 0.60
                        + vnoiseP(q * (32.0 / 2048.0) + 8.4, 32.0) * 0.40;
      float gullyField = mix(alpineRidge, fujiRadial, fujiProx);
      float gully = (gullyField - 0.5) * 320.0;
      float aspectShift = clamp(n.z, -1.0, 1.0) * 120.0;
      float alpineSnowLine = baseSnowLine + latSnowLineShift + gully + aspectShift;
      float alpineCap = smoothstep(alpineSnowLine - 220.0, alpineSnowLine + 260.0, vElev)
                      * smoothstep(0.28, 0.76, n.y) * alpinePreMask;
      float capStrength = mix(mix(0.80, 0.96, fujiProx), mix(0.22, 0.36, fujiProx), uSummer);
      float summerPatch = mix(1.0, smoothstep(0.32, 0.72, gullyField), uSummer * 0.85);
      snowCover = max(snowCover, alpineCap * capStrength * summerPatch);
    }

    if (snowCover > 0.005) {
      albedo = snowMixAlbedo(albedo, vWorld, snowCover);
    }

    // Compress pale neutral daytime orthophoto roofs/concrete at night so ground reads as crisp dark earth.
    if (uCity > 0.01) {
      float albChroma = max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b));
      float paleGround = (1.0 - smoothstep(0.03, 0.14, albChroma)) * smoothstep(0.10, 0.34, photoLuma);
      albedo *= 1.0 - 0.40 * paleGround * uCity;
    }

    vec3 lit = shade(albedo, n, vWorld, sh);
    lit *= 1.0 - 0.062 * voxelGridLine;
    if (snowCover > 0.005) {
      lit = applySnowShading(lit, n, vWorld, sh, snowCover);
    }

    // Nationwide organic urban & metropolitan night lights:
    // - 8-airport airfield exclusion mask (HND, NRT, CTS, SDJ, NGO, HIJ, FUK, OKA)
    // - High-contrast photo-derived urban edges + crisp jittered 16 m pinpoint streetlamps over dark earth
    // - Organic domain-warped periodic Voronoi boulevards + metro hubs (ZERO straight orthogonal waffle grid!)
    vec3 emit = vec3(0.0);
    if (uCity > 0.01) {
      float airportMask = nationwideAirportExclusion(vGeoXZ);
      if (airportMask > 0.005) {
        float luma = photoLuma;
        float chroma = max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b));
        float neutral = 1.0 - smoothstep(0.03, 0.14, chroma);
        float flatUrban = smoothstep(0.84, 0.965, n.y) * (1.0 - smoothstep(180.0, 520.0, vElev));
        float photoUrban = (1.0 - green) * smoothstep(0.08, 0.28, luma) * (0.28 + 0.72 * neutral);
        float metroFill = (1.0 - green * 0.85) * metro * flatUrban * 0.26;
        float urban = clamp(max(photoUrban * flatUrban, metroFill), 0.0, 1.0) * (1.0 - waterAlpha) * airportMask;
        if (urban > 0.01) {
          float dist = length(vWorld - cameraPosition);
          // Photo-derived local road / urban roofline contrast (explicit LOD avoids non-uniform derivative issues).
          vec3 loPhoto = mix(fallbackRgb, textureLod(uBasePhoto, vUv, 2.5).rgb, uHasPhoto);
          float loLuma = dot(loPhoto, vec3(0.2126, 0.7152, 0.0722));
          float photoContrast = smoothstep(0.032, 0.17, abs(luma - loLuma)) * neutral * (1.0 - green);
          float brightCore = smoothstep(0.22, 0.50, luma) * neutral * (1.0 - green);

          // Crisp jittered 16 m pinpoint streetlamps (16 divides 2048 exactly -> 128 cells, zero 2,048 m seam).
          vec2 lampCell = q / 16.0;
          vec2 lampId = mod(floor(lampCell), 128.0);
          float lampSeed = hash12(lampId);
          vec2 lampJitter = (hash22(lampId + 19.7) - 0.5) * 0.74;
          vec2 lampAt = fract(lampCell) - 0.5 - lampJitter;
          float lampAA = max(groundFp / 16.0, 0.025);
          float lampDot = 1.0 - smoothstep(0.15 - lampAA, 0.15 + lampAA, length(lampAt));
          float lampDensity = mix(0.38, 0.60, clamp(brightCore + metro * 0.35, 0.0, 1.0));
          float lampPeak = min(lampDot * step(lampSeed, lampDensity) / (0.48 * 3.1416 * 0.15 * 0.15), 14.0);
          float lamps = mix(lampPeak, 1.0, smoothstep(0.35, 1.0, lampAA * 2.0));

          // Organic domain-warped periodic Voronoi boulevards (winding urban arteries, zero orthogonal grid).
          vec2 pB = q * (6.0 / 2048.0);
          vec2 warpB = vec2(
            vnoiseP(pB * 2.0 + vec2(1.7, 3.1), 12.0),
            vnoiseP(pB * 2.0 + vec2(8.3, 2.4), 12.0)
          ) - 0.5;
          float edgeDist = voronoiEdgeP(pB + warpB * 0.78, 6.0);
          float districtMask = smoothstep(0.26, 0.72, vnoiseP(q * (4.0 / 2048.0) + 7.3, 4.0));
          float boulevard = exp(-pow(edgeDist / 0.068, 2.0)) * districtMask * (0.42 + 0.58 * photoUrban);
          float hub = smoothstep(0.42, 0.82, vnoiseP(q * (2.0 / 2048.0) + 2.1, 2.0));

          float metroBoost = 1.0 + 0.30 * min(metro, 1.2);
          float coolMix = clamp(step(0.68, lampSeed) * 0.48 + boulevard * 0.24 + brightCore * 0.28 + metro * 0.12, 0.0, 1.0);
          vec3 warmCol = mix(vec3(1.0, 0.58, 0.24), vec3(1.0, 0.84, 0.62), coolMix);
          float gain = mix(0.026, 0.062, smoothstep(500.0, 4200.0, dist));
          float organicStructure = 0.22 * lamps * gain
            + boulevard * 0.022
            + photoContrast * 0.020
            + brightCore * 0.008
            + hub * 0.006
            + metro * 0.005;
          float energy = (1.0 - exp(-organicStructure * urban * metroBoost * 2.4)) / 2.4;
          emit = warmCol * energy * uCity * cityLightShimmer(vWorld);
        }
      }
    }

    vec3 landColor = fadeHorizon(applyHaze(lit, emit, vWorld), vWorld);
    if (waterAlpha > 0.005) {
      vec3 seaColor = renderSea(vWorld, vGeoXZ, q, groundFp, isInland, waterAlpha, lat);
      landColor = mix(landColor, seaColor, waterAlpha);
      // Animated white coastline surf foam along the ocean shore transition band (0.08..0.65).
      float shoreBand = smoothstep(0.08, 0.26, waterAlpha) * (1.0 - smoothstep(0.42, 0.65, waterAlpha));
      float foamFade = (1.0 - smoothstep(3.5, 20.0, groundFp)) * (1.0 - isInland);
      if (shoreBand * foamFade > 0.005) {
        float surfWave = sin(waterAlpha * 18.0 - uTime * 2.1 + vnoiseP(q * (12.0 / 2048.0), 12.0) * 6.2831853);
        float foamN = vnoiseP(q * (64.0 / 2048.0) + vec2(uTime * 0.12, -uTime * 0.09), 64.0) * 0.65
                    + vnoiseP(q * (160.0 / 2048.0) - vec2(uTime * 0.18, uTime * 0.14), 160.0) * 0.35;
        float foamLace = smoothstep(0.32, 0.78, foamN + 0.22 * surfWave);
        float tropical = 1.0 - smoothstep(26.0, 32.0, lat);
        float foamAmt = clamp(shoreBand * foamLace * foamFade * mix(0.62, 0.88, tropical), 0.0, 0.88);
        vec3 foamLit = vec3(0.84, 0.88, 0.91) * (skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * sh);
        vec3 foamColor = fadeHorizon(applyHaze(foamLit, vec3(0.0), vWorld), vWorld);
        landColor = mix(landColor, foamColor, foamAmt);
      }
    }
    gl_FragColor = vec4(landColor, 1.0);
  }
`;

const ZOOM_LEVELS: readonly NationwideDemZoom[] = [14, 12, 10, 8];
const ZOOM_SCALES = [16384, 4096, 1024, 256] as const;
const MAX_MERCATOR_LAT = 85.05112878;
const MAX_CONCURRENT_UPGRADES_5M = 2;
const TELEPORT_SNAP_DIST_M = 30000;

function zoomToIndex(z: NationwideDemZoom): number {
  switch (z) {
    case 14: return 0;
    case 12: return 1;
    case 10: return 2;
    case 8: return 3;
  }
}

function tileNumKey(tx: number, ty: number): number {
  return ty * 65536 + tx;
}

function polygonOffsetForZoom(z: NationwideDemZoom): { factor: number; units: number } {
  switch (z) {
    case 14: return { factor: 0, units: 0 };
    case 12: return { factor: 1, units: 2 };
    case 10: return { factor: 2, units: 4 };
    case 8: return { factor: 3, units: 6 };
  }
}

function ringRadiusForZoom(z: NationwideDemZoom, horizonFarM: number): number {
  switch (z) {
    case 14: return Math.min(horizonFarM, 5000);
    case 12: return Math.min(horizonFarM, 20000);
    case 10: return Math.min(horizonFarM, 75000);
    case 8: return horizonFarM;
  }
}

function desiredWorkerCountForTier(tier: number): number {
  if (tier <= 1) return 1;
  const cores =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : 8;
  return cores <= 4 ? 1 : 2;
}

function yieldPreloadFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function createSolidRedTex(value: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([value]), 1, 1, THREE.RedFormat);
  tex.unpackAlignment = 1;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createSolidRgbaTex(r: number, g: number, b: number, a: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.unpackAlignment = 1;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

interface ResidentTile {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  gridSegments: number;
  cpuHeights: Float32Array;
  waterMask128: Uint8Array;
  isOcean: boolean;
  has5mUpgrade: boolean;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  photoTex: THREE.Texture | null;
  waterTex: THREE.DataTexture | null;
  lastUsedFrame: number;
  lastDistM: number;
  inForwardCone: boolean;
}

interface PendingJob {
  id: number;
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  priority: number;
  preload: boolean;
  workerIdx: number;
  gridSegments: number;
  sxApprox: number;
  upgrade5m: boolean;
  waiters: Array<() => void>;
}

interface PendingUpgradeJob {
  id: number;
  key: string;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  workerIdx: number;
}

interface QueuedUpload {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  priority: number;
  workerIdx: number;
  gridSegments: number;
  sxApprox: number;
  upgrade5m: boolean;
  reply: NationwideTileReply;
  waiters?: Array<() => void>;
}

interface WorkerSlot {
  worker: Worker;
  inFlight: number;
}

export function createNationwideGround(
  env: SceneEnv,
  opts?: NationwideGroundOptions,
): NationwideGroundController {
  const group = new THREE.Group();
  group.name = 'nationwide-ground';

  const aniso = opts?.aniso ?? 4;
  const dummyPhotoTex = createSolidRgbaTex(40, 56, 36, 255);
  const oceanMaskTex = createSolidRedTex(255);
  const landMaskTex = createSolidRedTex(0);
  const dummyBoundaryTex = createSolidRedTex(0);

  const uNationwideFar = { value: effectiveHorizonFar(2, 300) };
  const uReflectPass = env.uReflectPass ?? { value: 0 };
  const uKansaiMaskActive = { value: opts?.kansaiBox ? 1 : 0 };
  const uKansaiBox = {
    value: opts?.kansaiBox
      ? new THREE.Vector4(opts.kansaiBox[0], opts.kansaiBox[1], opts.kansaiBox[2], opts.kansaiBox[3])
      : new THREE.Vector4(0, 0, 0, 0),
  };
  const uBoundaryTex = { value: (opts?.boundaryTex ?? dummyBoundaryTex) as THREE.Texture };
  const uHasBoundaryTex = { value: opts?.boundaryTex ? 1 : 0 };
  const initialBBox = opts?.boundaryBox ?? opts?.kansaiBox;
  const uBoundaryBox = {
    value: initialBBox
      ? new THREE.Vector4(initialBBox[0], initialBBox[1], initialBBox[2], initialBBox[3])
      : new THREE.Vector4(0, 0, 1, 1),
  };

  const resident = new Map<string, ResidentTile>();
  const zoomMaps: [
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
    Map<number, ResidentTile>,
  ] = [new Map(), new Map(), new Map(), new Map()];

  const pendingByKey = new Map<string, PendingJob>();
  const pendingById = new Map<number, PendingJob>();
  const pendingUpgradesByKey = new Map<string, PendingUpgradeJob>();
  const pendingUpgradesById = new Map<number, PendingUpgradeJob>();
  const MAX_NO_5M_DATA_KEYS = 512;
  const no5mDataKeys = new Set<string>();
  const retryAfter = new Map<string, number>();
  const uploadQueue: QueuedUpload[] = [];
  const uploadKeys = new Set<string>();
  const preloadUploadQueue: QueuedUpload[] = [];
  let preloadDraining = false;

  // 2-worker DEM pool (1 worker when tier <= 1 or hardwareConcurrency <= 4, up to 2 on mid/high hardware).
  const workerSlots: Array<WorkerSlot | null> = [];
  let workersUnsupported = false;
  let roundRobinCursor = 0;
  let nextJobId = 0;
  let frameCounter = 0;
  let disposed = false;
  let shaderPrepared = false;
  let lastBudget: NationwideQualityBudget = nationwideBudgetForTier(2);
  let lastOrigin: RenderOriginLike = { ox: 0, oz: 0, sx: 1, sy: 1 };
  let lastCamWx = Number.NaN;
  let lastCamWz = Number.NaN;
  let lastHorizonFarM = uNationwideFar.value;
  let visibilityDirty = false;
  let desiredKeys = new Set<string>();

  function createTileMaterial(
    cx: number,
    cz: number,
    photoTex: THREE.Texture | null,
    boundWaterTex: THREE.Texture,
    polyOffset: { factor: number; units: number },
  ): THREE.ShaderMaterial {
    const gridPhaseX = ((cx % 2048) + 2048) % 2048;
    const gridPhaseZ = ((cz % 2048) + 2048) % 2048;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        ...env,
        uAurora: env.uAurora,
        uTileCenter: { value: new THREE.Vector2(cx, cz) },
        uTileGridPhase: { value: new THREE.Vector2(gridPhaseX, gridPhaseZ) },
        uBasePhoto: { value: photoTex ?? dummyPhotoTex },
        uHasPhoto: { value: photoTex ? 1 : 0 },
        uWaterMask: { value: boundWaterTex },
        uChildMask: { value: 0 },
        uBoundaryTex,
        uHasBoundaryTex,
        uKansaiMaskActive,
        uKansaiBox,
        uBoundaryBox,
        uNationwideFar,
        uReflectPass,
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      polygonOffset: true,
      polygonOffsetFactor: polyOffset.factor,
      polygonOffsetUnits: polyOffset.units,
    });
    material.customProgramCacheKey = () => 'nationwide-ground-v2';
    return material;
  }

  function spawnWorkerSlot(slotIdx: number): WorkerSlot | null {
    if (disposed || workersUnsupported) return null;
    if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
      workersUnsupported = true;
      return null;
    }
    try {
      const w = new Worker(new URL('./nationwide-dem.worker.ts', import.meta.url), { type: 'module' });
      const slot: WorkerSlot = { worker: w, inFlight: 0 };
      w.onmessage = ({ data }: MessageEvent<NationwideTileReply>) => handleWorkerReply(slotIdx, data);
      w.onerror = () => {
        w.terminate();
        if (workerSlots[slotIdx] === slot) {
          workerSlots[slotIdx] = null;
        }
        const now = performance.now();
        for (const job of Array.from(pendingById.values())) {
          if (job.workerIdx !== slotIdx) continue;
          pendingById.delete(job.id);
          pendingByKey.delete(job.key);
          retryAfter.set(job.key, now + 5000);
          for (const waiter of job.waiters) waiter();
        }
        for (const up of Array.from(pendingUpgradesById.values())) {
          if (up.workerIdx !== slotIdx) continue;
          pendingUpgradesById.delete(up.id);
          pendingUpgradesByKey.delete(up.key);
        }
      };
      workerSlots[slotIdx] = slot;
      return slot;
    } catch {
      workersUnsupported = true;
      return null;
    }
  }

  function pickWorkerSlot(tier: number): { idx: number; slot: WorkerSlot } | null {
    if (disposed || workersUnsupported) return null;
    const poolSize = desiredWorkerCountForTier(tier);
    let bestIdx = -1;
    let bestLoad = Infinity;

    for (let offset = 0; offset < poolSize; offset++) {
      const idx = (roundRobinCursor + offset) % poolSize;
      let slot = workerSlots[idx] ?? null;
      if (!slot) {
        slot = spawnWorkerSlot(idx);
        if (!slot) continue;
      }
      if (slot.inFlight < bestLoad) {
        bestLoad = slot.inFlight;
        bestIdx = idx;
      }
    }

    if (bestIdx < 0) return null;
    roundRobinCursor = (bestIdx + 1) % poolSize;
    return { idx: bestIdx, slot: workerSlots[bestIdx]! };
  }

  function buildTileGeometry(reply: NationwideTileReply, bounds: TileLocalBounds): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(reply.positions!, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(reply.normals!, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(reply.uvs!, 2));
    geometry.setIndex(new THREE.BufferAttribute(reply.indices!, 1));

    const halfW = bounds.widthM * 0.5;
    const halfD = bounds.depthM * 0.5;
    const minY = reply.minY ?? -300;
    const maxY = reply.maxY ?? 4000;
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(-halfW, minY, -halfD),
      new THREE.Vector3(halfW, maxY, halfD),
    );
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    releaseGeometryOnUpload(geometry, { skipBounds: true });
    return geometry;
  }

  function createWaterTexture(reply: NationwideTileReply): { waterTex: THREE.DataTexture | null; boundWaterTex: THREE.Texture } {
    if (reply.isOcean) return { waterTex: null, boundWaterTex: oceanMaskTex };
    if (reply.hasWater === false) return { waterTex: null, boundWaterTex: landMaskTex };
    const waterTex = new THREE.DataTexture(reply.waterMask128!, 128, 128, THREE.RedFormat);
    waterTex.unpackAlignment = 1;
    waterTex.flipY = false;
    waterTex.minFilter = THREE.LinearFilter;
    waterTex.magFilter = THREE.LinearFilter;
    waterTex.wrapS = THREE.ClampToEdgeWrapping;
    waterTex.wrapT = THREE.ClampToEdgeWrapping;
    waterTex.generateMipmaps = false;
    waterTex.needsUpdate = true;
    return { waterTex, boundWaterTex: waterTex };
  }

  function cancelUpgradeJob(up: PendingUpgradeJob): void {
    pendingUpgradesById.delete(up.id);
    pendingUpgradesByKey.delete(up.key);
    const slot = workerSlots[up.workerIdx];
    if (slot) {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
      slot.worker.postMessage({ type: 'cancel', id: up.id } satisfies NationwideWorkerRequest);
    }
  }

  function disposeTile(tile: ResidentTile): void {
    const pendingUp = pendingUpgradesByKey.get(tile.key);
    if (pendingUp) cancelUpgradeJob(pendingUp);
    group.remove(tile.mesh);
    tile.mesh.geometry.dispose();
    tile.photoTex?.dispose();
    tile.waterTex?.dispose();
    tile.mesh.material.dispose();
    resident.delete(tile.key);
    zoomMaps[zoomToIndex(tile.z)].delete(tileNumKey(tile.tx, tile.ty));
    visibilityDirty = true;
  }

  function recordNo5mDataKey(key: string): void {
    if (no5mDataKeys.has(key)) return;
    if (no5mDataKeys.size >= MAX_NO_5M_DATA_KEYS) {
      const oldest = no5mDataKeys.values().next().value;
      if (oldest !== undefined) no5mDataKeys.delete(oldest);
    }
    no5mDataKeys.add(key);
  }

  function scheduleUpgrade5m(
    tile: ResidentTile,
    workerIdx: number,
    gridSegments: number,
    sxApprox: number,
  ): void {
    if (
      disposed ||
      tile.z !== 14 ||
      tile.isOcean ||
      tile.has5mUpgrade ||
      no5mDataKeys.has(tile.key) ||
      pendingUpgradesByKey.has(tile.key) ||
      pendingUpgradesByKey.size >= MAX_CONCURRENT_UPGRADES_5M
    ) {
      return;
    }
    const slot = workerSlots[workerIdx];
    if (!slot) return;
    const id = ++nextJobId;
    const up: PendingUpgradeJob = {
      id,
      key: tile.key,
      tx: tile.tx,
      ty: tile.ty,
      bounds: tile.bounds,
      workerIdx,
    };
    pendingUpgradesById.set(id, up);
    pendingUpgradesByKey.set(tile.key, up);
    slot.inFlight++;
    slot.worker.postMessage({
      type: 'upgrade5m',
      id,
      z: 14,
      tx: tile.tx,
      ty: tile.ty,
      gridSegments,
      sxApprox,
      cacheLimit: lastBudget.workerCacheLimit,
    } satisfies NationwideWorkerRequest);
  }

  function applyUpgrade5mInPlace(up: PendingUpgradeJob, reply: NationwideTileReply): void {
    if (
      disposed ||
      !reply.upgraded ||
      !reply.positions ||
      !reply.normals ||
      !reply.uvs ||
      !reply.indices ||
      !reply.cpuHeights ||
      !reply.waterMask128
    ) {
      return;
    }
    const tile = resident.get(up.key);
    if (!tile) return;

    const nextGeo = buildTileGeometry(reply, tile.bounds);
    const prevGeo = tile.mesh.geometry;
    tile.mesh.geometry = nextGeo;
    prevGeo.dispose();

    const prevWaterTex = tile.waterTex;
    const { waterTex, boundWaterTex } = createWaterTexture(reply);
    tile.waterTex = waterTex;
    tile.mesh.material.uniforms.uWaterMask.value = boundWaterTex;
    prevWaterTex?.dispose();

    tile.cpuHeights = reply.cpuHeights;
    tile.waterMask128 = reply.waterMask128;
    tile.gridSegments = reply.gridSegments ?? tile.gridSegments;
    tile.isOcean = Boolean(reply.isOcean);
    tile.has5mUpgrade = true;
    no5mDataKeys.delete(up.key);
  }

  function commitUpload(item: QueuedUpload): void {
    const { reply, key, z, tx, ty, bounds } = item;
    if (
      disposed ||
      !reply.positions ||
      !reply.normals ||
      !reply.uvs ||
      !reply.indices ||
      !reply.cpuHeights ||
      !reply.waterMask128
    ) {
      reply.photoBitmap?.close();
      return;
    }

    const existing = resident.get(key);
    if (existing) disposeTile(existing);

    const geometry = buildTileGeometry(reply, bounds);

    let photoTex: THREE.Texture | null = null;
    if (reply.photoBitmap) {
      const bm = reply.photoBitmap;
      photoTex = new THREE.Texture(bm);
      photoTex.flipY = false;
      photoTex.colorSpace = THREE.SRGBColorSpace;
      photoTex.anisotropy = aniso;
      photoTex.wrapS = THREE.ClampToEdgeWrapping;
      photoTex.wrapT = THREE.ClampToEdgeWrapping;
      photoTex.generateMipmaps = true;
      photoTex.minFilter = THREE.LinearMipmapLinearFilter;
      photoTex.magFilter = THREE.LinearFilter;
      photoTex.needsUpdate = true;
      photoTex.addEventListener('dispose', () => bm.close());
    }

    const isOcean = Boolean(reply.isOcean);
    const { waterTex, boundWaterTex } = createWaterTexture(reply);
    const material = createTileMaterial(bounds.cx, bounds.cz, photoTex, boundWaterTex, polygonOffsetForZoom(z));

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `nationwide-tile-${key}`;
    mesh.layers.enable(SHADOW_LAYER);
    mesh.matrixAutoUpdate = false;
    mesh.position.set(bounds.cx - lastOrigin.ox, 0, bounds.cz - lastOrigin.oz);
    mesh.updateMatrix();
    group.add(mesh);

    const tile: ResidentTile = {
      key,
      z,
      tx,
      ty,
      bounds,
      gridSegments: reply.gridSegments ?? 32,
      cpuHeights: reply.cpuHeights,
      waterMask128: reply.waterMask128,
      isOcean,
      has5mUpgrade: false,
      mesh,
      photoTex,
      waterTex,
      lastUsedFrame: frameCounter,
      lastDistM: 0,
      inForwardCone: true,
    };
    resident.set(key, tile);
    zoomMaps[zoomToIndex(z)].set(tileNumKey(tx, ty), tile);
    visibilityDirty = true;

    // Schedule non-blocking 5 m LiDAR DEM follow-up upgrade for close z14 land tiles.
    if (item.upgrade5m && z === 14 && !isOcean) {
      scheduleUpgrade5m(tile, item.workerIdx, item.gridSegments, item.sxApprox);
    }
  }

  function schedulePreloadDrain(): void {
    if (preloadDraining || disposed) return;
    preloadDraining = true;
    void (async () => {
      try {
        while (!disposed && preloadUploadQueue.length > 0) {
          const chunkBudget = Math.max(2, Math.min(6, lastBudget.maxUploadsPerFrame * 2));
          let committed = 0;
          while (!disposed && preloadUploadQueue.length > 0 && committed < chunkBudget) {
            const next = preloadUploadQueue.shift()!;
            commitUpload(next);
            if (next.waiters) {
              for (let i = 0; i < next.waiters.length; i++) next.waiters[i]();
            }
            committed++;
          }
          if (!disposed && visibilityDirty) updateQuadtreeVisibility();
          if (!disposed && preloadUploadQueue.length > 0) {
            await yieldPreloadFrame();
          }
        }
      } finally {
        preloadDraining = false;
        if (!disposed && preloadUploadQueue.length > 0) schedulePreloadDrain();
      }
    })();
  }

  function handleWorkerReply(slotIdx: number, reply: NationwideTileReply): void {
    const slot = workerSlots[slotIdx];
    if (slot) slot.inFlight = Math.max(0, slot.inFlight - 1);

    if (reply.isUpgrade) {
      const up = pendingUpgradesById.get(reply.id);
      if (!up) return;
      pendingUpgradesById.delete(reply.id);
      pendingUpgradesByKey.delete(up.key);
      if (!disposed && !reply.aborted) {
        if (reply.upgraded) {
          applyUpgrade5mInPlace(up, reply);
        } else if (reply.upgraded === false) {
          recordNo5mDataKey(up.key);
        }
      }
      return;
    }

    const job = pendingById.get(reply.id);
    if (!job) {
      reply.photoBitmap?.close();
      return;
    }
    pendingById.delete(reply.id);
    pendingByKey.delete(job.key);

    if (disposed || reply.aborted) {
      reply.photoBitmap?.close();
      for (const w of job.waiters) w();
      return;
    }
    if (reply.error || !reply.positions) {
      reply.photoBitmap?.close();
      retryAfter.set(job.key, performance.now() + 8000);
      for (const w of job.waiters) w();
      return;
    }

    const item: QueuedUpload = {
      key: job.key,
      z: job.z,
      tx: job.tx,
      ty: job.ty,
      bounds: job.bounds,
      priority: job.priority,
      workerIdx: job.workerIdx,
      gridSegments: job.gridSegments,
      sxApprox: job.sxApprox,
      upgrade5m: job.upgrade5m,
      reply,
    };

    if (job.preload) {
      // Frame-pace preload GPU uploads in small chunks so cached bursts never dump 24 512px textures in 1 frame.
      item.waiters = job.waiters;
      preloadUploadQueue.push(item);
      schedulePreloadDrain();
    } else {
      uploadQueue.push(item);
      uploadKeys.add(job.key);
      for (const w of job.waiters) w();
    }
  }

  function isCoveredByChildren(z: NationwideDemZoom, tx: number, ty: number): boolean {
    if (z === 14) return false;
    const childZ = (z + 2) as NationwideDemZoom;
    const childMap = zoomMaps[zoomToIndex(childZ)];
    if (childMap.size === 0 && childZ === 14) return false;

    const baseX = tx * 4;
    const baseY = ty * 4;
    let inJapanCount = 0;
    for (let dy = 0; dy < 4; dy++) {
      const cy = baseY + dy;
      for (let dx = 0; dx < 4; dx++) {
        const cx = baseX + dx;
        if (!isTileInJapan(childZ, cx, cy)) continue;
        inJapanCount++;
        if (!childMap.has(tileNumKey(cx, cy)) && !isCoveredByChildren(childZ, cx, cy)) {
          return false;
        }
      }
    }
    return inJapanCount > 0;
  }

  function updateQuadtreeVisibility(): void {
    visibilityDirty = false;
    for (const tile of resident.values()) {
      if (tile.z === 14) {
        tile.mesh.material.uniforms.uChildMask.value = 0;
        tile.mesh.visible = true;
        continue;
      }
      const childZ = (tile.z + 2) as NationwideDemZoom;
      const childMap = zoomMaps[zoomToIndex(childZ)];
      const baseX = tile.tx * 4;
      const baseY = tile.ty * 4;
      let mask = 0;
      let inJapanCount = 0;
      let coveredInJapanCount = 0;
      for (let dy = 0; dy < 4; dy++) {
        const cy = baseY + dy;
        for (let dx = 0; dx < 4; dx++) {
          const cx = baseX + dx;
          const covered = childMap.has(tileNumKey(cx, cy)) || isCoveredByChildren(childZ, cx, cy);
          if (covered) {
            mask |= 1 << (dy * 4 + dx);
          }
          if (isTileInJapan(childZ, cx, cy)) {
            inJapanCount++;
            if (covered) coveredInJapanCount++;
          }
        }
      }
      tile.mesh.material.uniforms.uChildMask.value = mask;
      tile.mesh.visible = !(inJapanCount > 0 && coveredInJapanCount === inJapanCount);
    }
  }

  function rebaseAllTiles(ox: number, oz: number): void {
    for (const tile of resident.values()) {
      tile.mesh.position.set(tile.bounds.cx - ox, 0, tile.bounds.cz - oz);
      tile.mesh.updateMatrix();
    }
  }

  function cancelPendingJob(job: PendingJob): void {
    pendingById.delete(job.id);
    pendingByKey.delete(job.key);
    const slot = workerSlots[job.workerIdx];
    if (slot) {
      slot.inFlight = Math.max(0, slot.inFlight - 1);
      slot.worker.postMessage({ type: 'cancel', id: job.id } satisfies NationwideWorkerRequest);
    }
    for (const w of job.waiters) w();
  }

  function dispatchTileFetch(
    desc: QuadtreeTileDescriptor,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    preload: boolean,
  ): PendingJob | null {
    const existing = pendingByKey.get(desc.key);
    if (existing) {
      if (preload) existing.preload = true;
      return existing;
    }

    const picked = pickWorkerSlot(budget.tier);
    if (!picked) return null;

    const id = ++nextJobId;
    const midLat = ORIGIN.lat - desc.bounds.cz / M_PER_DEG_LAT;
    const sxApprox = approxSxForLat(midLat);
    const gridSegments = desc.z === 14 ? budget.closeGridSegments : budget.gridSegments;
    const maxTexturePx = fastFlight ? 256 : budget.maxTexturePx;
    const upgrade5m = desc.z === 14 && !fastFlight && !preload && budget.tier >= 2;

    const job: PendingJob = {
      id,
      key: desc.key,
      z: desc.z,
      tx: desc.tx,
      ty: desc.ty,
      bounds: desc.bounds,
      priority: desc.score,
      preload,
      workerIdx: picked.idx,
      gridSegments,
      sxApprox,
      upgrade5m,
      waiters: [],
    };
    pendingByKey.set(desc.key, job);
    pendingById.set(id, job);
    picked.slot.inFlight++;

    picked.slot.worker.postMessage({
      type: 'tile',
      id,
      z: desc.z,
      tx: desc.tx,
      ty: desc.ty,
      gridSegments,
      maxTexturePx,
      sxApprox,
      upgrade5m,
      cacheLimit: budget.workerCacheLimit,
    } satisfies NationwideWorkerRequest);

    return job;
  }

  function evictStaleTiles(
    camWx: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    horizonFarM: number,
    maxTerrainTiles: number,
  ): void {
    const cap = maxTerrainTiles <= 0 ? 0 : maxTerrainTiles;
    if (cap === 0) {
      for (const tile of Array.from(resident.values())) {
        disposeTile(tile);
      }
      return;
    }

    const fwdLen = Math.hypot(fwdX, fwdZ);
    const hasFwd = fwdLen > 1e-4;
    const nx = hasFwd ? fwdX / fwdLen : 0;
    const nz = hasFwd ? fwdZ / fwdLen : -1;

    // Step 1: Refresh distances/cone status & evict tiles beyond 1.25x hysteresis radius.
    const toEvict: ResidentTile[] = [];
    for (const tile of resident.values()) {
      const b = tile.bounds;
      const dx = Math.max(b.minX - camWx, 0, camWx - b.maxX);
      const dz = Math.max(b.minZ - camWz, 0, camWz - b.maxZ);
      const distM = Math.hypot(dx, dz);
      tile.lastDistM = distM;
      if (distM === 0 || !hasFwd) {
        tile.inForwardCone = true;
      } else {
        const toCx = b.cx - camWx;
        const toCz = b.cz - camWz;
        const cLen = Math.hypot(toCx, toCz);
        tile.inForwardCone = cLen <= 1 || (toCx * nx + toCz * nz) / cLen > 0.1;
      }

      const desired = desiredKeys.has(tile.key);
      if (desired) {
        tile.lastUsedFrame = frameCounter;
      } else {
        const unloadDist = ringRadiusForZoom(tile.z, horizonFarM) * 1.25;
        if (distM > unloadDist) {
          toEvict.push(tile);
        }
      }
    }
    for (let i = 0; i < toEvict.length; i++) {
      disposeTile(toEvict[i]);
    }

    // Step 2: Enforce strict tier cap, evicting non-desired & frustum-outside tiles first, then LRU/furthest.
    if (resident.size > cap) {
      const candidates = Array.from(resident.values());
      candidates.sort((a, b) => {
        // Keep tiles directly under the camera last to be evicted.
        const aUnder = a.lastDistM === 0 ? 1 : 0;
        const bUnder = b.lastDistM === 0 ? 1 : 0;
        if (aUnder !== bUnder) return aUnder - bUnder;

        const aDesired = desiredKeys.has(a.key) ? 1 : 0;
        const bDesired = desiredKeys.has(b.key) ? 1 : 0;
        if (aDesired !== bDesired) return aDesired - bDesired;

        // Evict frustum/forward-cone outside tiles first.
        const aCone = a.inForwardCone ? 1 : 0;
        const bCone = b.inForwardCone ? 1 : 0;
        if (aCone !== bCone) return aCone - bCone;

        // Older LRU frames first, then further distance, then finer zoom before z8 horizon skeleton.
        if (a.lastUsedFrame !== b.lastUsedFrame) return a.lastUsedFrame - b.lastUsedFrame;
        if (a.lastDistM !== b.lastDistM) return b.lastDistM - a.lastDistM;
        return b.z - a.z;
      });

      const excess = resident.size - cap;
      for (let i = 0; i < excess && i < candidates.length; i++) {
        disposeTile(candidates[i]);
      }
    }
  }

  function groundAt(wx: number, wz: number): number | null {
    const lat = ORIGIN.lat - wz / M_PER_DEG_LAT;
    const lon = ORIGIN.lon + wx / M_PER_DEG_LON;
    const clampedLat = lat < -MAX_MERCATOR_LAT ? -MAX_MERCATOR_LAT : lat > MAX_MERCATOR_LAT ? MAX_MERCATOR_LAT : lat;
    const rad = (clampedLat * Math.PI) / 180;
    const fx0 = (lon + 180) / 360;
    const fy0 = (1 - Math.asinh(Math.tan(rad)) / Math.PI) * 0.5;

    for (let zi = 0; zi < 4; zi++) {
      const map = zoomMaps[zi];
      if (map.size === 0) continue;
      const n = ZOOM_SCALES[zi];
      let tx = Math.floor(fx0 * n);
      let ty = Math.floor(fy0 * n);
      if (tx < 0) tx = 0;
      else if (tx >= n) tx = n - 1;
      if (ty < 0) ty = 0;
      else if (ty >= n) ty = n - 1;
      const tile = map.get(tileNumKey(tx, ty));
      if (tile) {
        return sampleTileHeight(tile.cpuHeights, tile.gridSegments, tile.bounds, wx, wz);
      }
    }
    return null;
  }

  function sampleWater(wx: number, wz: number): number {
    const lat = ORIGIN.lat - wz / M_PER_DEG_LAT;
    const lon = ORIGIN.lon + wx / M_PER_DEG_LON;
    const clampedLat = lat < -MAX_MERCATOR_LAT ? -MAX_MERCATOR_LAT : lat > MAX_MERCATOR_LAT ? MAX_MERCATOR_LAT : lat;
    const rad = (clampedLat * Math.PI) / 180;
    const fx0 = (lon + 180) / 360;
    const fy0 = (1 - Math.asinh(Math.tan(rad)) / Math.PI) * 0.5;

    for (let zi = 0; zi < 4; zi++) {
      const map = zoomMaps[zi];
      if (map.size === 0) continue;
      const n = ZOOM_SCALES[zi];
      let tx = Math.floor(fx0 * n);
      let ty = Math.floor(fy0 * n);
      if (tx < 0) tx = 0;
      else if (tx >= n) tx = n - 1;
      if (ty < 0) ty = 0;
      else if (ty >= n) ty = n - 1;
      const tile = map.get(tileNumKey(tx, ty));
      if (!tile) continue;
      if (tile.isOcean) return 1;
      const b = tile.bounds;
      const uNorm = (wx - b.minX) / Math.max(1e-6, b.widthM);
      const vNorm = fy0 * n - ty;
      const ix = Math.max(0, Math.min(127, Math.floor((uNorm < 0 ? 0 : uNorm > 1 ? 1 : uNorm) * 128)));
      const iy = Math.max(0, Math.min(127, Math.floor((vNorm < 0 ? 0 : vNorm > 1 ? 1 : vNorm) * 128)));
      const raw = tile.waterMask128[iy * 128 + ix];
      if (raw >= 192) return 1;
      if (raw < 64) return 0;
      const elev = sampleTileHeight(tile.cpuHeights, tile.gridSegments, b, wx, wz);
      return elev > 1.8 ? 0.5 : raw >= 128 ? 1 : 0;
    }
    return 0;
  }

  function update(
    camWx: number,
    camY: number,
    camWz: number,
    fwdX: number,
    fwdZ: number,
    origin: RenderOriginLike,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
  ): void {
    if (disposed) return;
    frameCounter++;
    lastBudget = budget;

    const originMoved = origin.ox !== lastOrigin.ox || origin.oz !== lastOrigin.oz;
    lastOrigin = { ox: origin.ox, oz: origin.oz, sx: origin.sx, sy: origin.sy };
    if (originMoved) {
      rebaseAllTiles(origin.ox, origin.oz);
    }

    const jumpedFar =
      !Number.isFinite(lastCamWx) ||
      Math.hypot(camWx - lastCamWx, camWz - lastCamWz) > TELEPORT_SNAP_DIST_M;
    lastCamWx = camWx;
    lastCamWz = camWz;

    const groundH = groundAt(camWx, camWz) ?? 0;
    const aglM = Math.max(0, camY - groundH);
    const targetFar = effectiveHorizonFar(budget.tier, aglM);
    uNationwideFar.value = jumpedFar
      ? targetFar
      : THREE.MathUtils.lerp(uNationwideFar.value, targetFar, 0.18);
    lastHorizonFarM = Math.max(uNationwideFar.value, targetFar);

    const desired = selectQuadtreeTiles(camWx, camWz, camY, fwdX, fwdZ, lastHorizonFarM, budget.maxTerrainTiles);
    desiredKeys = new Set<string>();
    for (let i = 0; i < desired.length; i++) {
      desiredKeys.add(desired[i].key);
    }

    // Cancel stale non-preload pending worker requests that fell outside the desired set.
    for (const job of Array.from(pendingByKey.values())) {
      if (!job.preload && !desiredKeys.has(job.key)) {
        cancelPendingJob(job);
      }
    }

    // When draining back inside Kansai (`maxTerrainTiles <= 0`), clear queued uploads and pending upgrades cleanly.
    if (budget.maxTerrainTiles <= 0) {
      for (let i = 0; i < uploadQueue.length; i++) {
        uploadQueue[i].reply.photoBitmap?.close();
      }
      uploadQueue.length = 0;
      uploadKeys.clear();
      for (let i = 0; i < preloadUploadQueue.length; i++) {
        const item = preloadUploadQueue[i];
        item.reply.photoBitmap?.close();
        if (item.waiters) {
          for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
        }
      }
      preloadUploadQueue.length = 0;
      for (const up of Array.from(pendingUpgradesById.values())) {
        cancelUpgradeJob(up);
      }
    } else if (uploadQueue.length > 0 && budget.maxUploadsPerFrame > 0) {
      // Pump bounded GPU uploads per frame (dropping uploads that are no longer desired).
      uploadQueue.sort((a, b) => a.priority - b.priority);
      let uploaded = 0;
      const maxUploads = budget.maxUploadsPerFrame;
      while (uploadQueue.length > 0 && uploaded < maxUploads) {
        const next = uploadQueue.shift()!;
        uploadKeys.delete(next.key);
        if (!desiredKeys.has(next.key)) {
          next.reply.photoBitmap?.close();
          continue;
        }
        commitUpload(next);
        uploaded++;
      }
    }

    // Evict distant / excess tiles according to strict tier budget & 1.25x hysteresis.
    evictStaleTiles(camWx, camWz, fwdX, fwdZ, lastHorizonFarM, budget.maxTerrainTiles);

    if (visibilityDirty) {
      updateQuadtreeVisibility();
    }

    // Dispatch new tile fetches up to concurrency budget.
    const maxConcurrent = fastFlight ? budget.maxConcurrentFlight : budget.maxConcurrentIdle;
    const nowMs = performance.now();
    for (let i = 0; i < desired.length && pendingByKey.size < maxConcurrent; i++) {
      const desc = desired[i];
      if (resident.has(desc.key) || pendingByKey.has(desc.key) || uploadKeys.has(desc.key)) continue;
      const retryAt = retryAfter.get(desc.key);
      if (retryAt !== undefined && nowMs < retryAt) continue;
      dispatchTileFetch(desc, budget, fastFlight, false);
    }

    //Opportunistically schedule background 5 m LiDAR upgrades for resident z14 land tiles (e.g. after preloadArea).
    if (!fastFlight && budget.tier >= 2 && pendingUpgradesByKey.size < MAX_CONCURRENT_UPGRADES_5M) {
      for (const tile of zoomMaps[0].values()) {
        if (pendingUpgradesByKey.size >= MAX_CONCURRENT_UPGRADES_5M) break;
        if (tile.isOcean || tile.has5mUpgrade || no5mDataKeys.has(tile.key) || pendingUpgradesByKey.has(tile.key)) continue;
        if (!desiredKeys.has(tile.key)) continue;
        const picked = pickWorkerSlot(budget.tier);
        if (!picked) break;
        const midLat = ORIGIN.lat - tile.bounds.cz / M_PER_DEG_LAT;
        scheduleUpgrade5m(tile, picked.idx, budget.closeGridSegments, approxSxForLat(midLat));
      }
    }
  }

  async function preloadArea(
    wx: number,
    wz: number,
    radiusM = 12000,
    timeoutMs = 6000,
    budget?: NationwideQualityBudget,
    fwdX?: number,
    fwdZ?: number,
  ): Promise<void> {
    if (disposed) return;
    const activeBudget = budget ?? lastBudget;
    lastBudget = activeBudget;
    if (activeBudget.maxTerrainTiles <= 0) return;

    if (!workerSlots[0] && !spawnWorkerSlot(0)) return;

    const safeRadius = Math.max(2000, Number.isFinite(radiusM) ? radiusM : 12000);
    const safeTimeout = Math.max(200, Number.isFinite(timeoutMs) ? timeoutMs : 6000);
    const dirX = typeof fwdX === 'number' && Number.isFinite(fwdX) ? fwdX : 0;
    const dirZ = typeof fwdZ === 'number' && Number.isFinite(fwdZ) ? fwdZ : -1;

    const desired = selectQuadtreeTiles(
      wx,
      wz,
      500,
      dirX,
      dirZ,
      Math.max(safeRadius, 24000),
      Math.min(activeBudget.maxTerrainTiles, 24),
    );

    const covering = desired.filter((d) => d.distM <= safeRadius || d.distM === 0);
    if (covering.length === 0) return;

    const waits: Promise<void>[] = [];
    const trackedJobs: PendingJob[] = [];
    for (let i = 0; i < covering.length; i++) {
      const desc = covering[i];
      if (resident.has(desc.key)) continue;
      const job = dispatchTileFetch(desc, activeBudget, false, true);
      if (!job) continue;
      trackedJobs.push(job);
      waits.push(
        new Promise<void>((resolve) => {
          job.waiters.push(resolve);
        }),
      );
    }

    if (waits.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(waits),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, safeTimeout);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      for (let i = 0; i < trackedJobs.length; i++) {
        trackedJobs[i].preload = false;
      }
      if (!disposed && visibilityDirty) updateQuadtreeVisibility();
    }
  }

  function setKansaiMask(
    active: boolean,
    boundaryTex?: THREE.DataTexture | null,
    boundaryBox?: Box,
  ): void {
    uKansaiMaskActive.value = active ? 1 : 0;
    if (boundaryTex !== undefined) {
      uBoundaryTex.value = boundaryTex ?? dummyBoundaryTex;
      uHasBoundaryTex.value = boundaryTex ? 1 : 0;
    }
    if (boundaryBox !== undefined) {
      uBoundaryBox.value.set(boundaryBox[0], boundaryBox[1], boundaryBox[2], boundaryBox[3]);
    }
  }

  function setReflectPass(active: boolean): void {
    uReflectPass.value = active ? 1 : 0;
  }

  function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    if (disposed || shaderPrepared || !renderer) return;
    if (renderer.getContext?.()?.isContextLost?.()) return;
    shaderPrepared = true;

    const proxyGeo = new THREE.BufferGeometry();
    proxyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
    proxyGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    proxyGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
    proxyGeo.setIndex([0, 1, 2]);
    const proxyMat = createTileMaterial(0, 0, dummyPhotoTex, landMaskTex, { factor: 0, units: 0 });
    const proxyMesh = new THREE.Mesh(proxyGeo, proxyMat);
    proxyMesh.frustumCulled = false;
    const scratchScene = new THREE.Scene();
    scratchScene.add(proxyMesh);

    let rt: THREE.WebGLRenderTarget | null = null;
    try {
      if (typeof renderer.render === 'function' && typeof renderer.setRenderTarget === 'function') {
        rt = new THREE.WebGLRenderTarget(1, 1, {
          type: THREE.HalfFloatType,
          minFilter: THREE.NearestFilter,
          magFilter: THREE.NearestFilter,
          generateMipmaps: false,
          depthBuffer: true,
          stencilBuffer: false,
        });
        const prevTarget = renderer.getRenderTarget?.() ?? null;
        const prevAutoClear = renderer.autoClear;
        try {
          renderer.autoClear = false;
          renderer.setRenderTarget(rt);
          renderer.render(scratchScene, camera);
        } finally {
          renderer.setRenderTarget(prevTarget);
          renderer.autoClear = prevAutoClear;
        }
      } else if (typeof renderer.compile === 'function') {
        renderer.compile(scratchScene, camera);
      }
    } finally {
      rt?.dispose();
      proxyGeo.dispose();
      proxyMat.dispose();
    }
  }

  function trimCaches(): void {
    if (disposed) return;
    retryAfter.clear();
    no5mDataKeys.clear();
    for (const up of Array.from(pendingUpgradesById.values())) {
      cancelUpgradeJob(up);
    }
    for (let i = uploadQueue.length - 1; i >= 0; i--) {
      const item = uploadQueue[i];
      if (!desiredKeys.has(item.key)) {
        item.reply.photoBitmap?.close();
        uploadKeys.delete(item.key);
        uploadQueue.splice(i, 1);
      }
    }
    for (let i = 0; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot) {
        slot.worker.postMessage({ type: 'trim', maxEntries: 0 } satisfies NationwideWorkerRequest);
      }
    }
  }

  function getStats(): { residentTiles: number; pendingTiles: number } {
    return {
      residentTiles: resident.size,
      pendingTiles: pendingByKey.size + uploadQueue.length + preloadUploadQueue.length,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const job of Array.from(pendingById.values())) {
      cancelPendingJob(job);
    }
    pendingById.clear();
    pendingByKey.clear();
    for (const up of Array.from(pendingUpgradesById.values())) {
      cancelUpgradeJob(up);
    }
    pendingUpgradesById.clear();
    pendingUpgradesByKey.clear();
    for (let i = 0; i < workerSlots.length; i++) {
      const slot = workerSlots[i];
      if (slot) {
        slot.worker.terminate();
        workerSlots[i] = null;
      }
    }
    workerSlots.length = 0;
    for (let i = 0; i < uploadQueue.length; i++) {
      uploadQueue[i].reply.photoBitmap?.close();
    }
    uploadQueue.length = 0;
    uploadKeys.clear();
    for (let i = 0; i < preloadUploadQueue.length; i++) {
      const item = preloadUploadQueue[i];
      item.reply.photoBitmap?.close();
      if (item.waiters) {
        for (let w = 0; w < item.waiters.length; w++) item.waiters[w]();
      }
    }
    preloadUploadQueue.length = 0;
    for (const tile of Array.from(resident.values())) {
      disposeTile(tile);
    }
    resident.clear();
    no5mDataKeys.clear();
    retryAfter.clear();
    for (let i = 0; i < ZOOM_LEVELS.length; i++) zoomMaps[i].clear();
    dummyPhotoTex.dispose();
    oceanMaskTex.dispose();
    landMaskTex.dispose();
    dummyBoundaryTex.dispose();
  }

  return {
    group,
    update,
    preloadArea,
    groundAt,
    sampleWater,
    setKansaiMask,
    setReflectPass,
    prepareShaders,
    trimCaches,
    getStats,
    dispose,
  };
}
