import * as THREE from 'three';
import { ENV_GLSL, type Env as SceneEnv } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { toLocal, type Box } from './geo.ts';
import type { SkylineCbd } from './nationwide-city-math.ts';
import { releaseAttributeOnUpload } from './geometry-memory.ts';

/**
 * Single-draw-call Distant Horizon City Band (1.0–21.0 km) for nationwide metropolitan areas.
 *
 * Fills the mid-to-far urban horizon around Japan's 59 skyline CBDs (Tokyo Bay / Odaiba /
 * Shinagawa / Marunouchi / Shibuya / Yokohama / Nagoya / Sapporo / Fukuoka / etc.) with
 * lightweight voxel-styled city massing blocks:
 * - World-grid anchored (165 m deterministic cells on Tier 2+, 210 m on Tier 1) so distant buildings never teleport.
 * - Strictly excludes water bodies (5-point water check), Kansai box, airports, and landmarks.
 * - Sinks smoothly underground wherever detailed z16 MVT tiles are resident (via a 4 KB 64×64
 *   linear-filtered coverage DataTexture) so there is ZERO z-fighting and ZERO pop-in.
 * - Seated cleanly on the flat nationwide DEM plane with smooth atmospheric horizon fade.
 * - Pure opaque Early-Z shader (ZERO fragment `discard;`, ZERO shadow-pass overhead, 1 draw call).
 */

export const HORIZON_CITY_CELL_M = 165;
export const HORIZON_CITY_MAX_RADIUS_M = 21_000;
export const HORIZON_CITY_COV_SIZE = 64;
export const HORIZON_CITY_COV_HALF_SPAN_M = 21_500;

export function horizonCityMaxInstancesForTier(tier: number): number {
  if (tier <= 0) return 0;
  if (tier === 1) return 960;
  if (tier === 2) return 2400;
  if (tier === 3) return 4200;
  return 5400;
}

export interface HorizonCityBuildOptions {
  tier: number;
  kansaiBox: Box;
  sampleWater?: (wx: number, wz: number) => number;
  isExcluded?: (wx: number, wz: number) => boolean;
  maxRadiusM?: number;
}

export interface HorizonCityInstances {
  count: number;
  /** Local offset relative to `(anchorWx, 0, anchorWz)`: `[lx, baseY, lz]` per instance. */
  pos: Float32Array;
  /** `[width, height, depth]` in metres per instance. */
  size: Float32Array;
  /** `[yawRad, ridgeHeightM, styleSeed, urbanWeight]` per instance. */
  meta: Float32Array;
  /** Linear RGB base facade albedo per instance. */
  color: Float32Array;
}

interface ProjectedCbd {
  wx: number;
  wz: number;
  outerR: number;
  invOuterR: number;
  maxReachSq: number;
  midH: number;
  coreH: number;
  groundY: number;
  weight: number;
}

function pointInBox(x: number, z: number, box: Box): boolean {
  return x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3];
}

function cellHash(gx: number, gz: number, salt: number): number {
  let n = Math.imul(gx, 374761393) ^ Math.imul(gz, 668265263) ^ Math.imul(salt, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// Curated linear RGB architectural massing palette matching nationwide-city & MagicaVoxel tones
const HORIZON_PALETTE: readonly [number, number, number][] = [
  [0.34, 0.37, 0.41], // steel-glass blue-grey
  [0.44, 0.42, 0.38], // warm limestone / concrete
  [0.24, 0.28, 0.34], // deep curtain-wall slate
  [0.48, 0.46, 0.43], // bright ivory ceramic
  [0.39, 0.34, 0.29], // warm sandstone / brown tile
  [0.29, 0.32, 0.35], // urban mid-grey office
  [0.42, 0.30, 0.24], // terracotta / brick commercial
  [0.36, 0.40, 0.44], // cool ice-glass tower
];

/**
 * Pure deterministic builder for distant horizon city blocks around `(anchorWx, anchorWz)`.
 */
export function buildHorizonCityInstances(
  cbds: readonly SkylineCbd[],
  anchorWx: number,
  anchorWz: number,
  groundAt: (wx: number, wz: number) => number,
  opts: HorizonCityBuildOptions,
): HorizonCityInstances {
  const maxInstances = horizonCityMaxInstancesForTier(opts.tier);
  if (maxInstances <= 0 || cbds.length === 0) {
    return {
      count: 0,
      pos: new Float32Array(0),
      size: new Float32Array(0),
      meta: new Float32Array(0),
      color: new Float32Array(0),
    };
  }

  const tierDefaultRadius =
    opts.tier <= 1 ? 13_500 : opts.tier === 2 ? 17_500 : HORIZON_CITY_MAX_RADIUS_M;
  const maxRadius = Math.max(2500, opts.maxRadiusM ?? tierDefaultRadius);
  const cellM = opts.tier <= 1 ? 210 : HORIZON_CITY_CELL_M;

  const nearCbds: ProjectedCbd[] = [];
  let cbdMinX = Infinity;
  let cbdMaxX = -Infinity;
  let cbdMinZ = Infinity;
  let cbdMaxZ = -Infinity;
  for (let i = 0; i < cbds.length; i++) {
    const c = cbds[i];
    const lp = toLocal(c.lat, c.lon);
    if (pointInBox(lp.x, lp.z, opts.kansaiBox)) continue;
    const outerR = Math.max(2100, c.radiusM * 3.15);
    const maxReach = outerR * 2.45;
    const searchLimit = maxRadius + maxReach;
    const dx = lp.x - anchorWx;
    const dz = lp.z - anchorWz;
    if (dx * dx + dz * dz > searchLimit * searchLimit) continue;
    const g = groundAt(lp.x, lp.z);
    if (lp.x - maxReach < cbdMinX) cbdMinX = lp.x - maxReach;
    if (lp.x + maxReach > cbdMaxX) cbdMaxX = lp.x + maxReach;
    if (lp.z - maxReach < cbdMinZ) cbdMinZ = lp.z - maxReach;
    if (lp.z + maxReach > cbdMaxZ) cbdMaxZ = lp.z + maxReach;
    nearCbds.push({
      wx: lp.x,
      wz: lp.z,
      outerR,
      invOuterR: 1 / outerR,
      maxReachSq: maxReach * maxReach,
      midH: c.midH,
      coreH: c.coreH,
      groundY: Number.isFinite(g) ? Math.max(0, g) : 0,
      weight: clamp(c.midH / 42, 0.58, 1.18),
    });
  }

  if (nearCbds.length === 0) {
    return {
      count: 0,
      pos: new Float32Array(0),
      size: new Float32Array(0),
      meta: new Float32Array(0),
      color: new Float32Array(0),
    };
  }

  const minGx = Math.floor((Math.max(anchorWx - maxRadius, cbdMinX)) / cellM);
  const maxGx = Math.ceil((Math.min(anchorWx + maxRadius, cbdMaxX)) / cellM);
  const minGz = Math.floor((Math.max(anchorWz - maxRadius, cbdMinZ)) / cellM);
  const maxGz = Math.ceil((Math.min(anchorWz + maxRadius, cbdMaxZ)) / cellM);
  const maxRSq = maxRadius * maxRadius;
  const sampleWater = opts.sampleWater;
  const isExcluded = opts.isExcluded;

  interface Candidate {
    wx: number;
    wz: number;
    baseY: number;
    w: number;
    h: number;
    d: number;
    yaw: number;
    ridge: number;
    seed: number;
    urban: number;
    score: number;
    palIdx: number;
    tone: number;
  }

  const cands: Candidate[] = [];

  for (let gz = minGz; gz <= maxGz; gz++) {
    for (let gx = minGx; gx <= maxGx; gx++) {
      const h0 = cellHash(gx, gz, 11);
      const h1 = cellHash(gx, gz, 29);
      const wx = (gx + 0.18 + h0 * 0.64) * cellM;
      const wz = (gz + 0.18 + h1 * 0.64) * cellM;

      const adx = wx - anchorWx;
      const adz = wz - anchorWz;
      const aDistSq = adx * adx + adz * adz;
      if (aDistSq > maxRSq) continue;
      if (wx < cbdMinX || wx > cbdMaxX || wz < cbdMinZ || wz > cbdMaxZ) continue;
      if (pointInBox(wx, wz, opts.kansaiBox)) continue;

      // Accumulate CBD urban envelope & find dominant CBD parameters (fast dNorm^1.5 without Math.pow)
      let urban = 0;
      let domMidH = 26;
      let domGroundY = 0;
      let bestU = 0;
      for (let i = 0; i < nearCbds.length; i++) {
        const c = nearCbds[i];
        const cdx = wx - c.wx;
        const cdz = wz - c.wz;
        const dSq = cdx * cdx + cdz * cdz;
        if (dSq > c.maxReachSq) continue;
        const dNorm = Math.sqrt(dSq) * c.invOuterR;
        const u = Math.exp(-dNorm * Math.sqrt(dNorm) * 1.12) * c.weight;
        if (u > bestU) {
          bestU = u;
          domMidH = c.midH;
          domGroundY = c.groundY;
        }
        urban = Math.min(1.15, urban + u * 0.84);
      }
      if (urban < 0.12) continue;

      // Stochastic suburban edge feathering so city outskirts break up naturally (zero hard circular boundary)
      const h2 = cellHash(gx, gz, 53);
      const keepProb = clamp((urban - 0.11) * 1.75, 0.18, 0.96);
      if (h2 > keepProb) continue;

      // Check exclusion & center elevation/water first before 4-point perimeter checks to cut main-thread work
      if (isExcluded && isExcluded(wx, wz)) continue;
      if (sampleWater && sampleWater(wx, wz) >= 0.15) continue;

      const gy = groundAt(wx, wz);
      if (!Number.isFinite(gy) || gy < 1.8) continue;
      // Reject steep forested hillsides high above the metro basin floor before perimeter probes
      if (gy - domGroundY > 115) continue;

      // Strict 4-point perimeter water & shoreline elevation rejection so NO distant block ever spawns over water
      if (sampleWater) {
        if (
          sampleWater(wx + 36, wz) >= 0.20 ||
          sampleWater(wx - 36, wz) >= 0.20 ||
          sampleWater(wx, wz + 36) >= 0.20 ||
          sampleWater(wx, wz - 36) >= 0.20
        ) {
          continue;
        }
      }
      const gE = groundAt(wx + 36, wz);
      const gW = groundAt(wx - 36, wz);
      const gN = groundAt(wx, wz - 36);
      const gS = groundAt(wx, wz + 36);
      if (
        !Number.isFinite(gE) || gE < 1.0 ||
        !Number.isFinite(gW) || gW < 1.0 ||
        !Number.isFinite(gN) || gN < 1.0 ||
        !Number.isFinite(gS) || gS < 1.0
      ) {
        continue;
      }

      const h3 = cellHash(gx, gz, 97);
      const h4 = cellHash(gx, gz, 131);
      const h5 = cellHash(gx, gz, 173);

      const coreMix = clamp((urban - 0.25) / 0.72, 0, 1);
      // Representative city-block cluster footprint (reads solidly at 2–10 km without needing 50k tiny cubes)
      const w = 22 + h3 * 24 + coreMix * 12;
      const d = 18 + h4 * 22 + coreMix * 10;
      const hScale = 0.42 + Math.pow(h5, 1.45) * 1.18;
      const h = clamp(9 + coreMix * domMidH * 1.38 * hScale + h3 * 9, 9, Math.min(98, domMidH * 1.85));
      const ridge = coreMix < 0.42 && h < 22 ? 1.8 + h4 * 3.0 : 0;

      // Subtle urban street-grid orientation by quadrant + slight block variation
      const yaw = (Math.floor(h0 * 4) * 0.26 + (h1 - 0.5) * 0.35);
      const distNorm = Math.sqrt(aDistSq) / maxRadius;
      const score = urban * 1.35 + (h / 90) * 0.45 - distNorm * 0.38;

      cands.push({
        wx,
        wz,
        baseY: gy,
        w,
        h,
        d,
        yaw,
        ridge,
        seed: h2,
        urban: clamp(urban, 0, 1),
        score,
        palIdx: Math.floor(h4 * HORIZON_PALETTE.length) % HORIZON_PALETTE.length,
        tone: 0.86 + h3 * 0.26,
      });
    }
  }

  if (cands.length > maxInstances) {
    cands.sort((a, b) => b.score - a.score);
    cands.length = maxInstances;
  }

  const count = cands.length;
  const pos = new Float32Array(count * 3);
  const size = new Float32Array(count * 3);
  const meta = new Float32Array(count * 4);
  const color = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const c = cands[i];
    const o3 = i * 3;
    const o4 = i * 4;
    pos[o3] = c.wx - anchorWx;
    pos[o3 + 1] = c.baseY;
    pos[o3 + 2] = c.wz - anchorWz;
    size[o3] = c.w;
    size[o3 + 1] = c.h;
    size[o3 + 2] = c.d;
    meta[o4] = c.yaw;
    meta[o4 + 1] = c.ridge;
    meta[o4 + 2] = c.seed;
    meta[o4 + 3] = c.urban;
    const rgb = HORIZON_PALETTE[c.palIdx];
    color[o3] = rgb[0] * c.tone;
    color[o3 + 1] = rgb[1] * c.tone;
    color[o3 + 2] = rgb[2] * c.tone;
  }

  return { count, pos, size, meta, color };
}

/**
 * Create the 64×64 single-channel coverage DataTexture (4 KB) used to smoothly sink horizon blocks
 * underground wherever detailed z16 MVT tiles are resident.
 */
export function createHorizonCoverageTexture(): THREE.DataTexture {
  const data = new Uint8Array(HORIZON_CITY_COV_SIZE * HORIZON_CITY_COV_SIZE);
  const tex = new THREE.DataTexture(data, HORIZON_CITY_COV_SIZE, HORIZON_CITY_COV_SIZE, THREE.RedFormat);
  tex.unpackAlignment = 1;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export interface CoveredTileCenter {
  centerWx: number;
  centerWz: number;
}

/**
 * Paint resident z16 tile footprints into the 64×64 horizon coverage texture (4 KB total).
 * Called only when z16 tiles mount/evict or the horizon anchor moves — zero per-frame work.
 */
export function updateHorizonCoverageTexture(
  tex: THREE.DataTexture,
  anchorWx: number,
  anchorWz: number,
  residentTiles: Iterable<CoveredTileCenter>,
  halfSpanM = HORIZON_CITY_COV_HALF_SPAN_M,
): void {
  const data = tex.image.data as Uint8Array;
  data.fill(0);
  if (!Number.isFinite(anchorWx) || !Number.isFinite(anchorWz)) {
    tex.needsUpdate = true;
    return;
  }
  const N = HORIZON_CITY_COV_SIZE;
  const spanM = halfSpanM * 2;
  const minX = anchorWx - halfSpanM;
  const minZ = anchorWz - halfSpanM;
  const invSpan = N / spanM;
  // Pad z16 tile (~500 m) and offset by +/- 0.5 texel center so bilinear sampling stays 1.0 across all 4 tile corners
  const padM = 520;

  for (const t of residentTiles) {
    const x0 = Math.max(0, Math.floor((t.centerWx - padM - minX) * invSpan - 0.5));
    const x1 = Math.min(N - 1, Math.ceil((t.centerWx + padM - minX) * invSpan - 0.5));
    const z0 = Math.max(0, Math.floor((t.centerWz - padM - minZ) * invSpan - 0.5));
    const z1 = Math.min(N - 1, Math.ceil((t.centerWz + padM - minZ) * invSpan - 0.5));
    for (let iz = z0; iz <= z1; iz++) {
      const row = iz * N;
      for (let ix = x0; ix <= x1; ix++) {
        data[row + ix] = 255;
      }
    }
  }
  tex.needsUpdate = true;
}

/** Build a fresh unit box with base at y=0 so each rebuild disposes cleanly. */
function createHorizonUnitBox(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  // Shift y from [-0.5, 0.5] to [0, 1] so base sits directly on ground
  g.translate(0, 0.5, 0);
  g.deleteAttribute('uv');
  return g;
}

export interface HorizonCityUniforms {
  uCovTex: { value: THREE.DataTexture };
  uCovBounds: { value: THREE.Vector4 };
}

export function createHorizonCityMaterial(
  env: SceneEnv,
  covUniforms: HorizonCityUniforms,
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uCovTex: covUniforms.uCovTex,
      uCovBounds: covUniforms.uCovBounds,
    },
    vertexShader: /* glsl */ `
      uniform sampler2D uCovTex;
      uniform vec4 uCovBounds; // xy = minXZ (relative to skylineGroup), zw = invSpanXZ
      attribute vec3 iPos;     // local offset relative to anchor: lx, baseY, lz
      attribute vec3 iSize;    // w, h, d
      attribute vec4 iMeta;    // yawRad, ridgeH, seed, urban
      attribute vec3 iColor;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;      // x: alongM, y: heightAboveBase, z: totalH, w: seed
      varying vec2 vRoofUv;    // unit-box xz in [-0.5, +0.5] for crisp rooftop parapet & penthouse contrast

      void main() {
        // Sample z16 resident coverage mask in vertex stage (zero fragment discard -> Early-Z intact!)
        vec2 covUv = (iPos.xz - uCovBounds.xy) * uCovBounds.zw;
        float cov = 0.0;
        if (covUv.x >= 0.0 && covUv.x <= 1.0 && covUv.y >= 0.0 && covUv.y <= 1.0) {
          cov = textureLod(uCovTex, covUv, 0.0).r;
        }
        float sink = smoothstep(0.10, 0.70, cov);
        if (sink > 0.985) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }

        float c = cos(iMeta.x), s = sin(iMeta.x);
        mat2 R = mat2(c, s, -s, c);

        // Anchor subterranean skirt (-4 m) so blocks sit cleanly on sloped distant DEM
        float yPreSink = position.y < 0.01 ? -4.0 : (position.y * iSize.y);
        // Smooth underground sink-out as detailed z16 MVT tiles load in (keep vMeta.y pre-sink so floor bands don't slide)
        float yLocal = yPreSink - (iSize.y + 6.0) * sink;

        vec2 xz = R * (position.xz * iSize.xz);
        vec3 localPos = vec3(iPos.x + xz.x, iPos.y + yLocal, iPos.z + xz.y);
        vec4 wp = modelMatrix * vec4(localPos, 1.0);

        vec2 wn = R * normal.xz;
        vWorld = wp.xyz;
        vNormal = normalize(vec3(wn.x, normal.y, wn.y));
        vColor = iColor;
        float along = abs(normal.x) > 0.5 ? position.z * iSize.z : position.x * iSize.x;
        vMeta = vec4(along, max(0.0, yPreSink), iSize.y, iMeta.z);
        vRoofUv = position.xz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${VALLEY_MIST_GLSL}
      ${SURFACE_WEATHER_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying vec4 vMeta;
      varying vec2 vRoofUv;

      void main() {
        vec3 n = normalize(vNormal);
        vec2 fw = max(fwidth(vMeta.xy), vec2(0.02));
        float fwRoof = max(length(dFdx(vRoofUv)), length(dFdy(vRoofUv)));
        float isRoof = step(0.5, n.y);
        float H = max(vMeta.z, 6.0);
        float vy = vMeta.y;
        float seed = vMeta.w;
        float hNorm = clamp(vy / H, 0.0, 1.0);

        vec3 albedo = vColor * mix(0.86, 1.08, hNorm);
        float glassMask = 0.0;
        vec3 emit = vec3(0.0);

        if (isRoof > 0.5) {
          // Nyquist-filtered rooftop parapet coping rim & mechanical penthouse contrast (zero high-alt orbit shimmer)
          float roofDetail = 1.0 - smoothstep(0.14, 0.42, fwRoof);
          vec2 roofAbs = abs(vRoofUv);
          float parapet = smoothstep(0.36, 0.48, max(roofAbs.x, roofAbs.y));
          float pent = step(0.42, seed) * (1.0 - smoothstep(0.16, 0.23, max(abs(vRoofUv.x - 0.07), abs(vRoofUv.y + 0.06))));
          float roofTone = mix(0.76, 1.06, parapet) * mix(1.0, 0.80, pent * 0.65);
          albedo *= mix(0.86, roofTone, roofDetail);
        } else {
          // Nyquist-filtered architectural floor-ribbon & glass bands (zero orbit moire at 1.5–21 km)
          float floorH = H > 34.0 ? 3.6 : 3.2;
          float cyclesY = vy / floorH;
          float fpY = fw.y / floorH;
          float floorWave = cos(6.2831853 * cyclesY) * exp(-2.2 * fpY * fpY);
          float band = clamp(0.46 - 0.30 * floorWave, 0.08, 0.84);
          bool isGlassTower = seed < 0.45 && H > 26.0;
          albedo *= 1.0 - (isGlassTower ? 0.44 : 0.28) * band;
          glassMask = band * (isGlassTower ? 0.95 : 0.35);

          // Subtle, fine-grained metropolitan night windows harmonized with hero skyline towers (no bright boxy glare)
          if (uCity > 0.03) {
            float nightOn = smoothstep(0.06, 0.35, uCity);
            float awake = step(0.24, fract(seed * 7.31));
            float winBand = clamp(0.42 - 0.32 * floorWave, 0.06, 0.78);
            float clusterX = floor(vMeta.x / 3.8);
            float clusterY = floor(vy / floorH);
            float hRoom = hash12(vec2(clusterX, clusterY) + seed * 37.1);
            float rate = mix(0.16, 0.36, clamp(uLit, 0.0, 1.0)) * awake * (H > 32.0 ? 1.08 : 0.78);
            float litRoom = step(hRoom, rate);
            float coolMix = step(0.46, fract(hRoom * 17.3)) * (H > 30.0 ? 0.65 : 0.22);
            vec3 glowCol = mix(vec3(1.0, 0.56, 0.22), vec3(0.92, 0.89, 0.82), coolMix);
            float camD = length(vWorld - cameraPosition);
            float distFade = mix(0.28, 0.12, smoothstep(2200.0, 19500.0, camD));
            emit = glowCol * (litRoom * winBand * distFade * nightOn * cityLightShimmer(vWorld));
          }
        }

        // Option-B directional face shading matching MagicaVoxel city readability
        vec3 lit = shade(albedo, n, vWorld, 1.0);
        vec3 an = abs(n);
        float faceK = isRoof > 0.5 ? 1.0 : (an.x >= an.z ? 0.86 : 0.74);
        lit *= mix(1.0, faceK, 0.44);
        lit += albedo * vec3(0.015, 0.020, 0.032) * uCity * faceK;

        if (uWetness > 0.004) {
          lit = applySurfaceRainWeather(lit, albedo, n, vWorld, 1.0, 0.0);
        }

        vec3 toWorld = vWorld - cameraPosition;
        float rad = length(toWorld);
        vec3 viewW = toWorld / max(rad, 1e-4);

        if (glassMask > 0.01) {
          float ndotv = clamp(dot(-viewW, n), 0.0, 1.0);
          float omv = 1.0 - ndotv;
          float fres = 0.10 + 0.58 * omv * omv * omv;
          vec3 reflDir = reflect(viewW, n);
          reflDir.y = clamp(reflDir.y + 0.06, 0.01, 1.0);
          vec3 rNorm = normalize(reflDir);
          vec3 skyRefl = skyColor(rNorm);
          float dayKeep = 1.0 - uCity;
          float sunGlint = pow(max(dot(rNorm, uSunDir), 0.0), 48.0) * 0.55 * dayKeep;
          lit += (skyRefl * fres * mix(0.16, 0.46, dayKeep) + uSunLight * sunGlint) * glassMask;
        }

        vec3 finalCol = applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld);
        float farFade = smoothstep(16200.0, 20800.0, rad);
        if (farFade > 0.001) {
          finalCol = mix(finalCol, skyBackground(viewW), farFade);
        }
        gl_FragColor = vec4(finalCol, 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'nationwide-horizon-city-v2';
  return mat;
}

/**
 * Create an instanced Three.js mesh from `HorizonCityInstances` with automatic CPU buffer release on upload.
 */
export function buildHorizonCityMesh(
  instances: HorizonCityInstances,
  material: THREE.ShaderMaterial,
): THREE.Mesh | null {
  if (instances.count <= 0) return null;
  const unit = createHorizonUnitBox();
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(unit.getIndex());
  geo.setAttribute('position', unit.getAttribute('position'));
  geo.setAttribute('normal', unit.getAttribute('normal'));

  const iPos = new THREE.InstancedBufferAttribute(instances.pos, 3);
  const iSize = new THREE.InstancedBufferAttribute(instances.size, 3);
  const iMeta = new THREE.InstancedBufferAttribute(instances.meta, 4);
  const iColor = new THREE.InstancedBufferAttribute(instances.color, 3);
  releaseAttributeOnUpload(iPos);
  releaseAttributeOnUpload(iSize);
  releaseAttributeOnUpload(iMeta);
  releaseAttributeOnUpload(iColor);

  geo.setAttribute('iPos', iPos);
  geo.setAttribute('iSize', iSize);
  geo.setAttribute('iMeta', iMeta);
  geo.setAttribute('iColor', iColor);
  geo.instanceCount = instances.count;

  const r = HORIZON_CITY_MAX_RADIUS_M + 200;
  geo.boundingBox = new THREE.Box3(new THREE.Vector3(-r, -60, -r), new THREE.Vector3(r, 400, r));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 60, 0), r * 1.42);

  const mesh = new THREE.Mesh(geo, material);
  mesh.name = 'nationwide-horizon-city';
  return mesh;
}
