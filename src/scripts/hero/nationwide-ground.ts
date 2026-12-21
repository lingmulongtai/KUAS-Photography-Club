import * as THREE from 'three';
import {
  effectiveHorizonFar,
  nationwideBudgetForTier,
  type NationwideQualityBudget,
} from './adaptive-quality.ts';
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
  preloadArea(wx: number, wz: number, radiusM?: number, timeoutMs?: number): Promise<void>;
  groundAt(wx: number, wz: number): number | null;
  sampleWater(wx: number, wz: number): number;
  setKansaiMask(active: boolean, boundaryTex?: THREE.DataTexture | null, boundaryBox?: Box): void;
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

  vec3 fadeHorizon(vec3 color, vec3 world) {
    vec3 delta = world - cameraPosition;
    float radialDist = length(delta);
    float fade = smoothstep(uNationwideFar * 0.84, uNationwideFar, radialDist);
    return fade > 0.0 ? mix(color, skyBackground(delta / max(radialDist, 1e-4)), fade) : color;
  }

  vec2 seaWaveGrad(vec2 p, vec2 drift, float med, float broad) {
    const mat2 R1 = mat2(0.80, -0.60, 0.60, 0.80);
    const mat2 R2 = mat2(0.54, 0.84, -0.84, 0.54);
    vec2 warp = vec2(vnoise(p * 0.022 + drift * 0.22), vnoise(p * 0.022 - drift * 0.19 + 13.7)) - 0.5;
    vec2 q0 = p + warp * 7.5;
    vec2 g = vec2(0.0);
    if (broad > 0.001) {
      g += (vnoiseD(R1 * (q0 * 0.038) + drift * 0.35).yz * R1) * (0.038 * 1.2 * broad);
      g += (vnoiseD(R2 * (q0 * 0.082) - drift * 0.46 + 9.4).yz * R2) * (0.082 * 0.65 * broad);
    }
    if (med > 0.001) {
      g += (vnoiseD(R1 * (q0 * 0.19) + drift * 0.78 + 24.1).yz * R1) * (0.19 * 0.38 * med);
    }
    return g;
  }

  vec3 renderSea(vec3 wp, float fp) {
    vec2 q = wp.xz;
    float broad = 1.0 - smoothstep(2.0, 16.0, fp);
    float med = 1.0 - smoothstep(0.4, 4.5, fp);
    vec2 drift = vec2(uTime * 0.38, uTime * 0.26);
    float gust = 0.58 + 0.68 * vnoise(q * 0.0012 + vec2(uTime * 0.014, -uTime * 0.01));
    vec2 slope = seaWaveGrad(q, drift, med, broad) * 0.11 * gust;
    vec3 n = normalize(vec3(slope.x, 1.0, slope.y));
    vec3 view = normalize(wp - cameraPosition);
    vec3 r = reflect(view, n);
    r.y = clamp(abs(r.y) + 0.02, 0.015, 1.0);
    vec3 rn = normalize(r);
    float facing = clamp(dot(-view, n), 0.0, 1.0);
    float fres = 0.045 + 0.88 * pow(1.0 - facing, 4.5);
    vec3 sky = skyColor(rn);
    if (rn.y > 0.04) {
      vec2 cloudUv = q * 0.000035 + rn.xz / max(rn.y + 0.18, 0.22) * 0.75 + vec2(uTime * 0.0014, 0.0);
      float cMask = smoothstep(0.46, 0.78, fbm(cloudUv * 2.1)) * smoothstep(0.04, 0.28, rn.y) * (1.0 - smoothstep(0.55, 0.95, rn.y));
      vec3 cCol = mix(uCloudLight * 0.88 + uHorizon * 0.25, uHorizon * 0.45, uCity);
      sky = mix(sky, cCol, cMask * 0.4);
    }
    float csh = cloudShadow(wp);
    float localOcc = 1.0 - smoothstep(4500.0, 14000.0, length(q - uWaterSunOrigin));
    float sunVis = mix(1.0, clamp(uWaterSunVis, 0.0, 1.0), localOcc);
    float directVis = csh * sunVis;
    float sunSpark = directVis * (1.0 + 0.32 * smoothstep(0.64, 0.96, directVis) * uSunbreak);
    float az = atan(rn.x, rn.z);
    float ridge = 0.04 + 0.035 * vnoise(vec2(az * 3.2 + q.x * 0.00003, q.y * 0.00003 + 3.7));
    float sill = 1.0 - smoothstep(ridge * 0.6, ridge * 1.15 + 0.015, rn.y);
    vec3 shoreCol = vec3(0.09, 0.10, 0.11) * (skyLight(vec3(0.0, 0.7, 0.7)) + uSunLight * max(uSunDir.y, 0.0) * 0.5 * directVis);
    if (uCity > 0.01) {
      float glow = exp(-rn.y * 16.0) * (0.45 + 0.55 * vnoise(vec2(az * 12.0 + q.x * 0.0003, q.y * 0.0003)));
      shoreCol += vec3(1.0, 0.64, 0.32) * glow * uCity * 0.24;
    }
    vec3 envRefl = mix(sky, shoreCol, sill * 0.48);
    if (uPlanarMix > 0.001) {
      vec4 reflClip = uPlanarVP * vec4(wp.x, uPlanarPlaneY, wp.z, 1.0);
      if (reflClip.w > 0.01) {
        vec2 baseUv = (reflClip.xy / max(reflClip.w, 0.0001)) * 0.5 + 0.5;
        vec2 pUv = clamp(baseUv + slope * 0.22, vec2(0.004), vec2(0.996));
        vec3 refl = textureLod(uPlanarTex, pUv, 0.0).rgb;
        bool ok = refl.r < 1e20 && refl.g < 1e20 && refl.b < 1e20 && refl.r > -1e20 && refl.g > -1e20 && refl.b > -1e20;
        if (ok && !any(isnan(refl))) {
          refl = clamp(refl, 0.0, 2000.0);
          vec2 edge = min(baseUv, 1.0 - baseUv);
          float edgeFade = smoothstep(0.0, 0.06, min(edge.x, edge.y));
          float planeFade = 1.0 - smoothstep(uPlanarTol * 0.3, uPlanarTol, abs(wp.y - uPlanarPlaneY));
          float distFade = 1.0 - smoothstep(6000.0, 18000.0, length(wp - cameraPosition));
          envRefl = mix(envRefl, refl, clamp(uPlanarMix * edgeFade * planeFade * distFade, 0.0, 0.96));
        }
      }
    }
    vec3 ambient = skyLight(vec3(0.0, 1.0, 0.0)) + uSunLight * max(uSunDir.y, 0.0) * (directVis + 0.16 * sunSpark);
    float seaUnresolved = clamp((1.0 - med) * 0.48 + (1.0 - broad) * 0.52, 0.0, 1.0);
    float seaFres = fres * mix(1.0, 0.88, seaUnresolved);
    vec3 col = mix(vec3(0.009, 0.031, 0.047) * ambient, envRefl, seaFres);
    float sunDot = max(dot(rn, uSunDir), 0.0);
    float moonDot = max(dot(rn, uMoonDir), 0.0);
    float seaTight = mix(170.0, 56.0, seaUnresolved);
    float seaBroad = mix(24.0, 16.0, seaUnresolved);
    float seaTightGain = mix(1.0, 0.42, seaUnresolved);
    float seaBroadGain = mix(1.0, 1.2, seaUnresolved);
    col += uSunLight * sunSpark * (pow(sunDot, seaTight) * (0.55 * seaTightGain) + pow(sunDot, seaBroad) * (0.065 * seaBroadGain));
    col += uMoonLight * (pow(moonDot, seaTight) * (2.8 * seaTightGain) + pow(moonDot, seaBroad) * (0.28 * seaBroadGain));
    return fadeHorizon(applyHaze(col, vec3(0.0), wp), wp);
  }

  float nationwideMetroGlow(vec2 geoXZ) {
    float glow = 0.0;
${METRO_GLOW_GLSL}
    return glow;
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
      vec2 q = clamp(floor(vUv * 4.0), vec2(0.0), vec2(3.0));
      float bitIdx = q.y * 4.0 + q.x;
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

    // Anti-aliased ocean (wm ~ 1.0, low elevation) & inland lake (wm ~ 0.5, elevated) water mask.
    float isInland = smoothstep(1.5, 3.2, vElev);
    float seaAlpha = smoothstep(0.35, 0.65, wm);
    float lakeAlpha = smoothstep(0.18, 0.42, wm);
    float waterAlpha = mix(seaAlpha, lakeAlpha, isInland);

    if (waterAlpha >= 0.995) {
      gl_FragColor = vec4(renderSea(vWorld, groundFp), 1.0);
      return;
    }

    // Base orthophoto blended with natural elevation fallback if imagery is absent.
    vec3 fallbackRgb = mix(
      vec3(0.11, 0.17, 0.09),
      vec3(0.24, 0.22, 0.20),
      smoothstep(700.0, 2400.0, vElev)
    );
    vec3 rawPhoto = mix(fallbackRgb, photoSample.rgb, uHasPhoto);
    // Calibrated single-pass photographic ground albedo (avoid double-tinting warm urban concrete/rivers).
    float photoLuma = dot(rawPhoto, vec3(0.2126, 0.7152, 0.0722));
    float photoNeutral = 1.0 - smoothstep(0.04, 0.19, max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b)));
    float photoShoulder = 1.0 - 0.22 * photoNeutral * smoothstep(0.18, 0.72, photoLuma);
    vec3 albedo = rawPhoto * (0.76 * photoShoulder);

    // Geographic latitude for nationwide seasonal snow/autumn gradients (Okinawa 26N -> Hokkaido 45N).
    float lat = ${ORIGIN.lat.toFixed(6)} - vGeoXZ.y * ${(1 / M_PER_DEG_LAT).toFixed(10)};
    float latAutumnScale = smoothstep(27.5, 33.5, lat);
    float latSnowScale = mix(0.0, 1.35, smoothstep(28.5, 42.5, lat));

    // Strictly detect genuine green foliage/forests (g > max(r, b)) so roads, concrete, beaches, and rivers keep natural color.
    float green = smoothstep(0.014, 0.055, rawPhoto.g - max(rawPhoto.r, rawPhoto.b * 0.96));
    if (uAutumn > 0.001) {
      float patchTone = vnoise(vGridXZ * 0.003 + 2.7);
      vec3 autumnTint = mix(vec3(1.28, 0.80, 0.46), vec3(1.42, 1.02, 0.48), patchTone);
      albedo = mix(albedo, albedo * autumnTint, green * uAutumn * latAutumnScale * 0.48);
    }
    if (uSummer > 0.001) {
      albedo = mix(albedo, albedo * vec3(0.86, 1.14, 0.82), green * uSummer * 0.46);
    }

    // High-altitude volcanic basalt & Mt. Fuji (>2,400 m) iconic snow cap + alpine peaks.
    vec2 fujiDelta = vGeoXZ - vec2(${FUJI_LOCAL.x.toFixed(1)}, ${FUJI_LOCAL.z.toFixed(1)});
    float fujiProx = exp(-dot(fujiDelta, fujiDelta) / (18000.0 * 18000.0));
    float alpineRock = smoothstep(2350.0, 2780.0, vElev);
    if (alpineRock > 0.001) {
      float scoriaVar = 0.84 + 0.32 * vnoise(vGridXZ * 0.008 + 7.1);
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

    // Latitude-aware seasonal snow + Mt. Fuji high-altitude snow cap.
    float snowCover = 0.0;
    float seasonalSnow = uSnow * latSnowScale;
    if (seasonalSnow > 0.001) {
      float snowAltFloor = mix(720.0, 0.0, smoothstep(31.0, 41.0, lat));
      float altFactor = mix(0.22, 1.0, smoothstep(snowAltFloor, snowAltFloor + 480.0, vElev));
      float slope = smoothstep(0.38, 0.86, n.y);
      float mottle = vnoise(vGridXZ * 0.012) * 0.62 + vnoise(vGridXZ * 0.055 + 17.3) * 0.38;
      float raw = clamp(seasonalSnow * slope * altFactor, 0.0, 1.0);
      snowCover = smoothstep(0.18, 0.62, raw + (mottle - 0.5) * 0.42) * smoothstep(0.04, 0.18, raw);
    }
    if (vElev > 2400.0) {
      float azF = atan(fujiDelta.y, fujiDelta.x);
      float gully = (vnoise(vec2(azF * 14.0, vElev * 0.003)) - 0.5) * 260.0;
      float fujiSnowLine = mix(2920.0, 2520.0, uSnow) + uSummer * 520.0 + gully;
      float fujiCap = smoothstep(fujiSnowLine - 180.0, fujiSnowLine + 240.0, vElev) * smoothstep(0.32, 0.78, n.y);
      float capStrength = mix(0.45 * (1.0 - uSummer * 0.65), 1.0 - uSummer * 0.58, fujiProx);
      snowCover = max(snowCover, fujiCap * capStrength);
    }
    if (snowCover > 0.005) {
      albedo = snowMixAlbedo(albedo, vWorld, snowCover);
    }

    vec3 lit = shade(albedo, n, vWorld, sh);
    lit *= 1.0 - 0.062 * voxelGridLine;
    if (snowCover > 0.005) {
      lit = applySnowShading(lit, n, vWorld, sh, snowCover);
    }

    // Nationwide urban & metropolitan night lights (Tokyo/Yokohama/Nagoya/Sapporo/Sendai/Hiroshima/Fukuoka/Naha).
    vec3 emit = vec3(0.0);
    if (uCity > 0.01) {
      float luma = dot(rawPhoto, vec3(0.2126, 0.7152, 0.0722));
      float chroma = max(rawPhoto.r, max(rawPhoto.g, rawPhoto.b)) - min(rawPhoto.r, min(rawPhoto.g, rawPhoto.b));
      float neutral = 1.0 - smoothstep(0.03, 0.15, chroma);
      float flatUrban = smoothstep(0.84, 0.965, n.y) * (1.0 - smoothstep(180.0, 520.0, vElev));
      float metro = nationwideMetroGlow(vGeoXZ);
      float photoUrban = (1.0 - green) * smoothstep(0.05, 0.22, luma) * (0.35 + 0.65 * neutral);
      float urban = clamp(max(photoUrban * flatUrban, metro * flatUrban * 0.55), 0.0, 1.0) * (1.0 - waterAlpha);
      if (urban > 0.01) {
        vec2 p = vGridXZ;
        float dist = length(vWorld - cameraPosition);
        vec2 lampCell = p / 18.0;
        float lampSeed = hash12(floor(lampCell));
        vec2 lampAt = fract(lampCell) - 0.5 - (vec2(lampSeed, fract(lampSeed * 7.13)) - 0.5) * 0.52;
        float lampAA = max(groundFp / 18.0, 0.025);
        float lampDot = 1.0 - smoothstep(0.20 - lampAA, 0.20 + lampAA, length(lampAt));
        float lamps = mix(lampDot * step(lampSeed, 0.66) / (0.66 * 3.1416 * 0.20 * 0.20), 1.0, smoothstep(0.35, 1.0, lampAA * 2.0));
        float arterialX = exp(-pow((abs(fract(p.x / 240.0) - 0.5) * 240.0) / 16.0, 2.0));
        float arterialZ = exp(-pow((abs(fract(p.y / 240.0) - 0.5) * 240.0) / 16.0, 2.0));
        float grid = max(arterialX, arterialZ) * smoothstep(0.24, 0.64, vnoise(p * 0.0014 + 7.3));
        float hub = smoothstep(0.30, 0.74, vnoise(p * 0.00065 + 2.1));
        float metroBoost = 1.0 + 0.55 * metro;
        vec3 warmCol = mix(vec3(1.0, 0.62, 0.26), vec3(1.0, 0.84, 0.60), step(0.68, lampSeed) * 0.55 + grid * 0.35);
        float gain = mix(0.038, 0.095, smoothstep(400.0, 3800.0, dist));
        emit = warmCol * urban * metroBoost * (0.085 * lamps * gain + grid * 0.055 + hub * 0.018 + metro * 0.022) * uCity * cityLightShimmer(vWorld);
      }
    }

    vec3 landColor = fadeHorizon(applyHaze(lit, emit, vWorld), vWorld);
    if (waterAlpha > 0.005) {
      vec3 seaColor = renderSea(vWorld, groundFp);
      landColor = mix(landColor, seaColor, waterAlpha);
    }
    gl_FragColor = vec4(landColor, 1.0);
  }
`;

const ZOOM_LEVELS: readonly NationwideDemZoom[] = [14, 12, 10, 8];
const ZOOM_SCALES = [16384, 4096, 1024, 256] as const;
const MAX_MERCATOR_LAT = 85.05112878;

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
  waiters: Array<() => void>;
}

interface QueuedUpload {
  key: string;
  z: NationwideDemZoom;
  tx: number;
  ty: number;
  bounds: TileLocalBounds;
  priority: number;
  reply: NationwideTileReply;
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
  const retryAfter = new Map<string, number>();
  const uploadQueue: QueuedUpload[] = [];
  const uploadKeys = new Set<string>();

  let worker: Worker | null | undefined;
  let nextJobId = 0;
  let frameCounter = 0;
  let disposed = false;
  let lastBudget: NationwideQualityBudget = nationwideBudgetForTier(2);
  let lastOrigin: RenderOriginLike = { ox: 0, oz: 0, sx: 1, sy: 1 };
  let lastHorizonFarM = uNationwideFar.value;
  let visibilityDirty = false;
  let desiredKeys = new Set<string>();

  function getWorker(): Worker | null {
    if (disposed) return null;
    if (worker !== undefined) return worker;
    if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') {
      worker = null;
      return null;
    }
    try {
      worker = new Worker(new URL('./nationwide-dem.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<NationwideTileReply>) => handleWorkerReply(data);
      worker.onerror = () => {
        worker?.terminate();
        worker = undefined;
        const now = performance.now();
        for (const job of pendingById.values()) {
          retryAfter.set(job.key, now + 5000);
          for (const w of job.waiters) w();
        }
        pendingById.clear();
        pendingByKey.clear();
      };
    } catch {
      worker = null;
    }
    return worker;
  }

  function disposeTile(tile: ResidentTile): void {
    group.remove(tile.mesh);
    tile.mesh.geometry.dispose();
    tile.photoTex?.dispose();
    tile.waterTex?.dispose();
    tile.mesh.material.dispose();
    resident.delete(tile.key);
    zoomMaps[zoomToIndex(tile.z)].delete(tileNumKey(tile.tx, tile.ty));
    visibilityDirty = true;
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

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(reply.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(reply.normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(reply.uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(reply.indices, 1));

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
    let waterTex: THREE.DataTexture | null = null;
    let boundWaterTex: THREE.Texture;
    if (isOcean) {
      boundWaterTex = oceanMaskTex;
    } else if (reply.hasWater === false) {
      boundWaterTex = landMaskTex;
    } else {
      waterTex = new THREE.DataTexture(reply.waterMask128, 128, 128, THREE.RedFormat);
      waterTex.unpackAlignment = 1;
      waterTex.flipY = false;
      waterTex.minFilter = THREE.LinearFilter;
      waterTex.magFilter = THREE.LinearFilter;
      waterTex.wrapS = THREE.ClampToEdgeWrapping;
      waterTex.wrapT = THREE.ClampToEdgeWrapping;
      waterTex.generateMipmaps = false;
      waterTex.needsUpdate = true;
      boundWaterTex = waterTex;
    }

    const gridPhaseX = ((bounds.cx % 2048) + 2048) % 2048;
    const gridPhaseZ = ((bounds.cz % 2048) + 2048) % 2048;
    const polyOffset = polygonOffsetForZoom(z);

    const material = new THREE.ShaderMaterial({
      uniforms: {
        ...env,
        uTileCenter: { value: new THREE.Vector2(bounds.cx, bounds.cz) },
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
      },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      polygonOffset: true,
      polygonOffsetFactor: polyOffset.factor,
      polygonOffsetUnits: polyOffset.units,
    });
    material.customProgramCacheKey = () => 'nationwide-ground-v1';

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `nationwide-tile-${key}`;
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
  }

  function handleWorkerReply(reply: NationwideTileReply): void {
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
      reply,
    };

    if (job.preload) {
      // Commit preload tiles right away so preloadArea() resolves with live meshes & groundAt() ready.
      commitUpload(item);
      if (visibilityDirty) updateQuadtreeVisibility();
    } else {
      uploadQueue.push(item);
      uploadKeys.add(job.key);
    }

    for (const w of job.waiters) w();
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
    if (worker) {
      worker.postMessage({ type: 'cancel', id: job.id } satisfies NationwideWorkerRequest);
    }
    for (const w of job.waiters) w();
  }

  function dispatchTileFetch(
    desc: QuadtreeTileDescriptor,
    budget: NationwideQualityBudget,
    fastFlight: boolean,
    preload: boolean,
  ): PendingJob | null {
    const w = getWorker();
    if (!w) return null;

    const existing = pendingByKey.get(desc.key);
    if (existing) {
      if (preload) existing.preload = true;
      return existing;
    }

    const id = ++nextJobId;
    const midLat = ORIGIN.lat - desc.bounds.cz / M_PER_DEG_LAT;
    const sxApprox = approxSxForLat(midLat);
    const gridSegments = desc.z === 14 ? budget.closeGridSegments : budget.gridSegments;
    const maxTexturePx = fastFlight ? 256 : budget.maxTexturePx;
    const upgrade5m = desc.z === 14 && !fastFlight && budget.tier >= 2;

    const job: PendingJob = {
      id,
      key: desc.key,
      z: desc.z,
      tx: desc.tx,
      ty: desc.ty,
      bounds: desc.bounds,
      priority: desc.score,
      preload,
      waiters: [],
    };
    pendingByKey.set(desc.key, job);
    pendingById.set(id, job);

    w.postMessage({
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
    const cap = Math.max(1, maxTerrainTiles);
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

    const groundH = groundAt(camWx, camWz) ?? 0;
    const aglM = Math.max(0, camY - groundH);
    const targetFar = effectiveHorizonFar(budget.tier, aglM);
    uNationwideFar.value = THREE.MathUtils.lerp(uNationwideFar.value, targetFar, 0.18);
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

    // Pump bounded GPU uploads per frame (dropping uploads that are no longer desired).
    if (uploadQueue.length > 0) {
      uploadQueue.sort((a, b) => a.priority - b.priority);
      let uploaded = 0;
      const maxUploads = Math.max(1, budget.maxUploadsPerFrame);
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
  }

  async function preloadArea(
    wx: number,
    wz: number,
    radiusM = 12000,
    timeoutMs = 6000,
  ): Promise<void> {
    if (disposed) return;
    const w = getWorker();
    if (!w) return;

    const safeRadius = Math.max(2000, Number.isFinite(radiusM) ? radiusM : 12000);
    const safeTimeout = Math.max(200, Number.isFinite(timeoutMs) ? timeoutMs : 6000);
    const desired = selectQuadtreeTiles(
      wx,
      wz,
      500,
      0,
      -1,
      Math.max(safeRadius, 24000),
      Math.min(lastBudget.maxTerrainTiles, 24),
    );

    const covering = desired.filter((d) => d.distM <= safeRadius || d.distM === 0);
    if (covering.length === 0) return;

    const waits: Promise<void>[] = [];
    const trackedJobs: PendingJob[] = [];
    for (let i = 0; i < covering.length; i++) {
      const desc = covering[i];
      if (resident.has(desc.key)) continue;
      const job = dispatchTileFetch(desc, lastBudget, false, true);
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

  function getStats(): { residentTiles: number; pendingTiles: number } {
    return {
      residentTiles: resident.size,
      pendingTiles: pendingByKey.size + uploadQueue.length,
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
    if (worker) {
      worker.terminate();
      worker = null;
    }
    for (let i = 0; i < uploadQueue.length; i++) {
      uploadQueue[i].reply.photoBitmap?.close();
    }
    uploadQueue.length = 0;
    uploadKeys.clear();
    for (const tile of Array.from(resident.values())) {
      disposeTile(tile);
    }
    resident.clear();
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
    getStats,
    dispose,
  };
}
