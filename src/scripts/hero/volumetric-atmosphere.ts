import * as THREE from 'three';
import { toLocal } from './geo.ts';
import { NOISE_GLSL, type Env } from './env.ts';

/**
 * Geographic valley mist & sea-of-clouds zone descriptor (world metres in Kyoto tangent frame).
 */
export interface MistZone {
  readonly id: 'kameoka' | 'sonobe' | 'hozukyo' | 'kamo' | 'kawaguchiko';
  readonly name: string;
  readonly labelJa: string;
  /** World center X in local Kyoto tangent metres (+x east). */
  readonly x: number;
  /** World center Z in local Kyoto tangent metres (+z south). */
  readonly z: number;
  /** Ellipse orientation yaw in degrees. */
  readonly yawDeg: number;
  /** Ellipse orientation yaw in radians. */
  readonly yawRad: number;
  /** Elliptical semi-axis along local X (metres). */
  readonly semiX: number;
  /** Elliptical semi-axis along local Z (metres). */
  readonly semiZ: number;
  /** Lower bound of the mist slab (m ASL). */
  readonly slabMinY: number;
  /** Upper bound of the mist slab (m ASL). */
  readonly slabMaxY: number;
  /** Peak optical extinction coefficient (1/m). */
  readonly density: number;
  /** Maximum composited opacity (0..1). */
  readonly maxOpacity: number;
  /** Maximum camera distance from zone center for activation (metres). */
  readonly radius: number;
  /** True when situated inside the Kyoto/Kansai local coordinate region. */
  readonly inKansai: boolean;
  /** True for river/gorge valleys that also develop subtle mist at dusk. */
  readonly duskRiver: boolean;
}

const DEG2RAD = Math.PI / 180;
const KAWAGUCHIKO_CENTER = toLocal(35.506, 138.755);

export const MIST_ZONES: readonly MistZone[] = Object.freeze([
  Object.freeze({
    id: 'kameoka',
    name: 'Kameoka Basin Sea of Clouds',
    labelJa: '亀岡盆地・丹波霧',
    x: -17100,
    z: -1550,
    yawDeg: -34,
    yawRad: -34 * DEG2RAD,
    semiX: 6600,
    semiZ: 4200,
    slabMinY: 92,
    slabMaxY: 238,
    density: 0.00128,
    maxOpacity: 0.56,
    radius: 34000,
    inKansai: true,
    duskRiver: false,
  }),
  Object.freeze({
    id: 'sonobe',
    name: 'Yagi & Sonobe Valley Sea of Clouds',
    labelJa: '八木・園部盆地・丹波霧',
    x: -23400,
    z: -9100,
    yawDeg: -42,
    yawRad: -42 * DEG2RAD,
    semiX: 5600,
    semiZ: 3200,
    slabMinY: 115,
    slabMaxY: 248,
    density: 0.00118,
    maxOpacity: 0.52,
    radius: 38000,
    inKansai: true,
    duskRiver: false,
  }),
  Object.freeze({
    id: 'hozukyo',
    name: 'Hozukyo Gorge Mist',
    labelJa: '保津峡・朝霧',
    x: -10100,
    z: -1350,
    yawDeg: 14,
    yawRad: 14 * DEG2RAD,
    semiX: 3200,
    semiZ: 950,
    slabMinY: 42,
    slabMaxY: 152,
    density: 0.0011,
    maxOpacity: 0.48,
    radius: 18000,
    inKansai: true,
    duskRiver: true,
  }),
  Object.freeze({
    id: 'kamo',
    name: 'Kamo River Mist',
    labelJa: '鴨川・川霧',
    x: 1050,
    z: -750,
    yawDeg: 0,
    yawRad: 0,
    semiX: 520,
    semiZ: 3400,
    slabMinY: 30,
    slabMaxY: 90,
    density: 0.00085,
    maxOpacity: 0.34,
    radius: 14000,
    inKansai: true,
    duskRiver: true,
  }),
  Object.freeze({
    id: 'kawaguchiko',
    name: 'Mt. Fuji / Lake Kawaguchi Basin',
    labelJa: '河口湖・富士吉田雲海',
    x: KAWAGUCHIKO_CENTER.x,
    z: KAWAGUCHIKO_CENTER.z,
    yawDeg: -18,
    yawRad: -18 * DEG2RAD,
    semiX: 4600,
    semiZ: 2600,
    slabMinY: 790,
    slabMaxY: 880,
    density: 0.00105,
    maxOpacity: 0.44,
    radius: 36000,
    inKansai: false,
    duskRiver: false,
  }),
]);

export interface MistZoneQuery {
  camWorldX: number;
  camWorldZ: number;
  clockHour: number;
  uAutumn: number;
  uSummer: number;
  uSnow: number;
  fogDensity: number;
  inKansai: boolean;
}

export interface ActiveMistZone {
  readonly zone: MistZone;
  readonly weight: number;
  readonly distM: number;
}

export interface VolumetricAtmoBudget {
  volAtmoScale: number;
  volAtmoMaxPixels: number;
  volAtmoMistSteps: number;
  volAtmoAuroraSteps: number;
  volAtmoBlurPasses: 1 | 2;
}

export interface VolumetricAtmoContext {
  camera: THREE.PerspectiveCamera;
  clockHour: number;
  latDeg: number;
  cloudCover: number;
  cloudWindX: number;
  cloudWindZ: number;
  inKansai: boolean;
  originX: number;
  originZ: number;
  scaleX: number;
  scaleZ: number;
  time: number;
  reducedMotion: boolean;
}

export interface VolumetricAtmoPass {
  readonly enabled: boolean;
  readonly mode: 0 | 1; // 0 = valley mist (premul RGBA), 1 = Hokkaido winter aurora (additive sky RGB)
  readonly outputTexture: THREE.Texture | null;
  readonly outputRes: THREE.Vector2;
  readonly active: boolean;
  readonly auroraIntensity: number;
  readonly warmupMeshes: readonly THREE.Mesh[];
  readonly mistWarmupMeshes: readonly THREE.Mesh[];
  readonly auroraWarmupMeshes: readonly THREE.Mesh[];
  setBudget(budget: VolumetricAtmoBudget): void;
  setSize(w: number, h: number): void;
  setSceneDepth(depthTex: THREE.DepthTexture | null): void;
  setDepthJitterUv?(offset: THREE.Vector2): void;
  updateContext(ctx: VolumetricAtmoContext): void;
  render(renderer: THREE.WebGLRenderer): void;
  releaseTargets(): void;
  getRenderTargetBytes(): number;
  restored(): void;
  dispose(): void;
}

const DEFAULT_BUDGET: VolumetricAtmoBudget = {
  volAtmoScale: 0.4,
  volAtmoMaxPixels: 380_000,
  volAtmoMistSteps: 18,
  volAtmoAuroraSteps: 18,
  volAtmoBlurPasses: 2,
};

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Strict geographic and atmospheric gate for Hokkaido winter low-latitude aurora.
 * Returns strictly 0 south of 41.2°N (Kyoto, Osaka, Tokyo, Sendai, Okinawa), outside winter,
 * during daytime/twilight, or under overcast skies.
 */
export function computeAuroraIntensity(
  latDeg: number,
  uSnow: number,
  uStars: number,
  cloudCover: number,
): number {
  if (
    !Number.isFinite(latDeg) ||
    !Number.isFinite(uSnow) ||
    !Number.isFinite(uStars) ||
    !Number.isFinite(cloudCover)
  ) {
    return 0;
  }
  if (latDeg < 41.2 || uSnow <= 0.25 || uStars <= 0.65 || cloudCover >= 0.45) {
    return 0;
  }
  const latGate = smoothstep(41.2, 42.0, latDeg);
  const winterGate = smoothstep(0.25, 0.55, uSnow);
  const nightGate = smoothstep(0.65, 0.92, uStars);
  const clearGate = 1 - smoothstep(0.26, 0.45, cloudCover);
  return latGate * winterGate * nightGate * clearGate;
}

interface MutableMistSlot {
  zone: MistZone;
  weight: number;
  distM: number;
}

function fillMistZoneWeights(
  params: MistZoneQuery,
  slot0: MutableMistSlot,
  slot1: MutableMistSlot,
  slot2: MutableMistSlot,
): 0 | 1 | 2 | 3 {
  const { camWorldX, camWorldZ, clockHour, uAutumn, uSummer, uSnow, fogDensity, inKansai } = params;
  if (
    !Number.isFinite(camWorldX) ||
    !Number.isFinite(camWorldZ) ||
    !Number.isFinite(clockHour) ||
    !Number.isFinite(fogDensity)
  ) {
    return 0;
  }

  const hour = ((clockHour % 24) + 24) % 24;
  const autumn = Number.isFinite(uAutumn) ? Math.max(0, uAutumn) : 0;
  const summer = Number.isFinite(uSummer) ? Math.max(0, uSummer) : 0;
  const snow = Number.isFinite(uSnow) ? Math.max(0, uSnow) : 0;

  const dawn = smoothstep(4.0, 5.0, hour) * (1 - smoothstep(6.75, 8.5, hour));
  const seasonMod = Math.max(0.55, 0.92 + 0.16 * autumn + 0.10 * snow - 0.25 * summer);
  const dawnStrength = dawn * seasonMod;

  const dusk = smoothstep(17.0, 17.8, hour) * (1 - smoothstep(18.8, 20.0, hour)) * 0.32;
  const weatherMist = smoothstep(5.2e-5, 8.0e-5, fogDensity) * 0.62;

  if (dawnStrength <= 0.01 && dusk <= 0.01 && weatherMist <= 0.01) {
    return 0;
  }

  const copySlot = (dst: MutableMistSlot, src: MutableMistSlot) => {
    dst.zone = src.zone;
    dst.weight = src.weight;
    dst.distM = src.distM;
  };
  const setSlot = (dst: MutableMistSlot, zone: MistZone, weight: number, distM: number) => {
    dst.zone = zone;
    dst.weight = weight;
    dst.distM = distM;
  };

  let count: 0 | 1 | 2 | 3 = 0;
  for (let i = 0; i < MIST_ZONES.length; i++) {
    const zone = MIST_ZONES[i];
    if (zone.inKansai !== inKansai) continue;

    const dx = camWorldX - zone.x;
    const dz = camWorldZ - zone.z;
    const distM = Math.hypot(dx, dz);
    if (distM >= zone.radius) continue;

    const timeStrength = zone.duskRiver ? Math.max(dawnStrength, dusk) : dawnStrength;
    const atmoStrength = Math.min(
      1.08,
      Math.max(timeStrength, weatherMist) + Math.min(timeStrength, weatherMist) * 0.22,
    );
    const distFade = 1 - smoothstep(zone.radius * 0.72, zone.radius, distM);
    const weight = atmoStrength * distFade;
    if (weight <= 0.01) continue;

    if (count === 0) {
      setSlot(slot0, zone, weight, distM);
      count = 1;
    } else if (count === 1) {
      if (distM < slot0.distM) {
        copySlot(slot1, slot0);
        setSlot(slot0, zone, weight, distM);
      } else {
        setSlot(slot1, zone, weight, distM);
      }
      count = 2;
    } else if (count === 2) {
      if (distM < slot0.distM) {
        copySlot(slot2, slot1);
        copySlot(slot1, slot0);
        setSlot(slot0, zone, weight, distM);
      } else if (distM < slot1.distM) {
        copySlot(slot2, slot1);
        setSlot(slot1, zone, weight, distM);
      } else {
        setSlot(slot2, zone, weight, distM);
      }
      count = 3;
    } else if (distM < slot0.distM) {
      copySlot(slot2, slot1);
      copySlot(slot1, slot0);
      setSlot(slot0, zone, weight, distM);
    } else if (distM < slot1.distM) {
      copySlot(slot2, slot1);
      setSlot(slot1, zone, weight, distM);
    } else if (distM < slot2.distM) {
      setSlot(slot2, zone, weight, distM);
    }
  }
  return count;
}

const QUERY_SLOT_0: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };
const QUERY_SLOT_1: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };
const QUERY_SLOT_2: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };

/**
 * Evaluate up to 3 nearest active valley mist / sea-of-clouds zones for the camera's world
 * position, time of day, season, and fog density. Returns an empty array when clear midday
 * or midnight conditions warrant zero volumetric mist work.
 */
export function computeMistZoneWeights(params: MistZoneQuery): ActiveMistZone[] {
  const count = fillMistZoneWeights(params, QUERY_SLOT_0, QUERY_SLOT_1, QUERY_SLOT_2);
  if (count === 0) return [];
  if (count === 1) {
    return [{ zone: QUERY_SLOT_0.zone, weight: QUERY_SLOT_0.weight, distM: QUERY_SLOT_0.distM }];
  }
  if (count === 2) {
    return [
      { zone: QUERY_SLOT_0.zone, weight: QUERY_SLOT_0.weight, distM: QUERY_SLOT_0.distM },
      { zone: QUERY_SLOT_1.zone, weight: QUERY_SLOT_1.weight, distM: QUERY_SLOT_1.distM },
    ];
  }
  return [
    { zone: QUERY_SLOT_0.zone, weight: QUERY_SLOT_0.weight, distM: QUERY_SLOT_0.distM },
    { zone: QUERY_SLOT_1.zone, weight: QUERY_SLOT_1.weight, distM: QUERY_SLOT_1.distM },
    { zone: QUERY_SLOT_2.zone, weight: QUERY_SLOT_2.weight, distM: QUERY_SLOT_2.distM },
  ];
}

const QUAD_VS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const MIST_FS = /* glsl */ `
  ${NOISE_GLSL}
  uniform sampler2D uSceneDepth;
  uniform vec2 uDepthJitterUv;
  uniform float uUseDepth;
  uniform mat4 uInvProj;
  uniform mat4 uInvView;
  uniform vec3 uCamPos;
  uniform vec3 uSunDir;
  uniform vec3 uSunLight;
  uniform vec3 uGlow;
  uniform vec3 uHorizon;
  uniform vec3 uMid;
  uniform float uCity;
  uniform float uInKansai;
  uniform vec2 uDrift;
  uniform vec2 uNoiseScale;
  uniform vec2 uNoiseOrigin;
  uniform int uSteps;
  uniform int uZoneCount;
  uniform vec4 uZoneCenterAxes[3];
  uniform vec4 uZoneYawSlab[3];
  uniform vec4 uZoneParams[3];
  uniform vec2 uSlabBounds;
  uniform float uMaxOpacity;
  varying vec2 vUv;

  const int MAX_STEPS = 24;
  const float MIST_FAR = 45000.0;

  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  float hg(float cosA, float g) {
    float g2 = g * g;
    float d = max(1.0 + g2 - 2.0 * g * cosA, 1e-3);
    return (1.0 - g2) / (4.0 * 3.14159265 * d * sqrt(d));
  }

  float fbm2(vec2 p) {
    float n0 = vnoise(p);
    mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
    float n1 = vnoise(rot * p * 2.07 + vec2(11.3, 7.1));
    return n0 * 0.65 + n1 * 0.35;
  }

  float segDist2(vec2 p, vec2 a, vec2 b) {
    vec2 ab = b - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1.0), 0.0, 1.0);
    vec2 d = p - (a + ab * t);
    return dot(d, d);
  }

  // 3D subsurface nocturnal light scattering inside valley sea of clouds:
  // keeps unlit basin clouds deep moody indigo while glowing warm sodium-amber right above
  // Kameoka Campus, Route 9 / Kyoto Jukan, Kameoka town, Chiyokawa, Yagi & distant Sonobe
  // (calibrated below milky washout so real scene streetlamps + bloom bleed stay the star).
  vec3 mistSubsurfaceGlow(vec2 wxz, float h, float billow) {
    float heightScatter = exp(-h * 1.90) * (0.34 + 0.92 * billow);
    if (uInKansai < 0.5) {
      return vec3(0.08, 0.048, 0.018) * heightScatter;
    }
    vec3 glow = vec3(0.014, 0.016, 0.026) * (1.0 - h * 0.70);
    // Tamba basin (Kameoka Campus, Route 9 / Kyoto Jukan, Kameoka Station, Chiyokawa, Yagi, Sonobe)
    if (wxz.x < -10000.0) {
      // KUAS Kameoka Campus (-18758, 1149): localized warm university glow
      vec2 dCamp = wxz - vec2(-18758.0, 1149.0);
      float gCamp = exp(-dot(dCamp, dCamp) / (520.0 * 520.0));

      // Kameoka Station / Downtown (-16039, -1420), Kameoka IC (-17370, 166), Shino (-14042, 388)
      vec2 dKame = wxz - vec2(-16039.0, -1420.0);
      float gKame = exp(-dot(dKame, dKame) / (1450.0 * 1450.0));
      vec2 dKic = wxz - vec2(-17370.0, 166.0);
      float gKic = exp(-dot(dKic, dKic) / (900.0 * 900.0));
      vec2 dShino = wxz - vec2(-14042.0, 388.0);
      float gShino = exp(-dot(dShino, dShino) / (1050.0 * 1050.0));

      // Chiyokawa (-18738, -4493), Yagi (-21383, -7378), and distant Sonobe (-25350, -11050)
      vec2 dChiyo = wxz - vec2(-18738.0, -4493.0);
      float gChiyo = exp(-dot(dChiyo, dChiyo) / (1250.0 * 1250.0));
      vec2 dYagi = wxz - vec2(-21383.0, -7378.0);
      float gYagi = exp(-dot(dYagi, dYagi) / (1750.0 * 1750.0));
      vec2 dSono = wxz - vec2(-25350.0, -11050.0);
      float gSono = exp(-dot(dSono, dSono) / (3000.0 * 3000.0));

      // Route 9 / Kyoto Jukan Expressway + campus access road sodium-orange streetlamp corridors
      float r1 = segDist2(wxz, vec2(-14042.0, 388.0), vec2(-17370.0, 166.0));
      float r2 = segDist2(wxz, vec2(-17370.0, 166.0), vec2(-18738.0, -4493.0));
      float r3 = segDist2(wxz, vec2(-18738.0, -4493.0), vec2(-21383.0, -7378.0));
      float r4 = segDist2(wxz, vec2(-21383.0, -7378.0), vec2(-25350.0, -11050.0));
      float rCamp = segDist2(wxz, vec2(-18758.0, 1149.0), vec2(-17370.0, 166.0));
      float rSta = segDist2(wxz, vec2(-17370.0, 166.0), vec2(-16039.0, -1420.0));
      float dRoad2 = min(min(min(r1, r2), min(r3, r4)), min(rCamp, rSta));
      float gRoad = exp(-dRoad2 / (420.0 * 420.0));

      vec3 sodium = vec3(1.0, 0.44, 0.11);
      vec3 warmTown = vec3(1.0, 0.56, 0.18);
      vec3 campusGold = vec3(1.0, 0.74, 0.36);

      vec3 tambaGlow = campusGold * (gCamp * 0.52)
                     + sodium * (gRoad * 0.34 + gKic * 0.25 + gShino * 0.21)
                     + warmTown * (gKame * 0.39 + gChiyo * 0.29 + gYagi * 0.39 + gSono * 0.55);
      tambaGlow = tambaGlow / (vec3(1.0) + tambaGlow * 1.15);
      glow += tambaGlow * heightScatter;
    } else if (wxz.x > -4500.0) {
      // Subtle Kamo River / Kyoto riverside nocturnal mist underglow
      glow += vec3(0.14, 0.08, 0.03) * heightScatter;
    }
    return glow;
  }

  void evalMistZone(
    vec3 pos,
    vec4 ca,
    vec4 ys,
    vec4 zp,
    float billow,
    float topSurface,
    inout float sigma,
    inout float hSum,
    inout float capSum
  ) {
    float slabSpan = max(ys.w - ys.z, 1.0);
    float hRaw = (pos.y - ys.z) / slabSpan;
    if (hRaw > -0.05 && hRaw < topSurface) {
      vec2 d = pos.xz - ca.xy;
      vec2 local = vec2(d.x * ys.x + d.y * ys.y, -d.x * ys.y + d.y * ys.x);
      vec2 ell = local * ca.zw;
      float r = sqrt(max(dot(ell, ell), 0.0));
      float edge = 1.0 - smoothstep(0.52, 1.0, r + (billow - 0.5) * 0.22);
      float bottomFade = smoothstep(0.0, 0.16, hRaw);
      float topFade = 1.0 - smoothstep(topSurface - 0.28, topSurface, hRaw);
      float hNorm = clamp(hRaw / max(topSurface, 0.2), 0.0, 1.0);
      float hProf = bottomFade * topFade * (0.55 + 0.45 * (1.0 - smoothstep(0.15, 0.85, hNorm)));
      float sZ = zp.x * edge * hProf * (0.40 + 0.88 * billow);
      sigma += sZ;
      hSum += hNorm * sZ;
      capSum += zp.y * sZ;
    }
  }

  void intersectZoneInterval(
    vec3 ro,
    vec3 rd,
    vec2 center,
    float boundR,
    float yLo,
    float yHi,
    float maxDist,
    inout float outMin,
    inout float outMax
  ) {
    float ts0 = 0.0;
    float ts1 = maxDist;
    if (abs(rd.y) > 1e-5) {
      float a0 = (yLo - ro.y) / rd.y;
      float a1 = (yHi - ro.y) / rd.y;
      ts0 = max(0.0, min(a0, a1));
      ts1 = min(maxDist, max(a0, a1));
    } else if (ro.y < yLo || ro.y > yHi) {
      return;
    }
    if (ts1 <= ts0 + 1.0) return;

    vec2 oc = ro.xz - center;
    float qa = dot(rd.xz, rd.xz);
    float tc0 = ts0;
    float tc1 = ts1;
    if (qa > 1e-8) {
      float qb = dot(oc, rd.xz);
      float qc = dot(oc, oc) - boundR * boundR;
      float disc = qb * qb - qa * qc;
      if (disc <= 0.0) return;
      float s = sqrt(disc);
      tc0 = max(ts0, (-qb - s) / qa);
      tc1 = min(ts1, (-qb + s) / qa);
    } else if (dot(oc, oc) >= boundR * boundR) {
      return;
    }
    if (tc1 > tc0 + 1.0) {
      outMin = min(outMin, tc0);
      outMax = max(outMax, tc1);
    }
  }

  void main() {
    if (uZoneCount <= 0 || uMaxOpacity <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 cuv = clamp(vUv, vec2(0.0001), vec2(0.9999));
    float rawDepth = uUseDepth > 0.5 ? textureLod(uSceneDepth, clamp(cuv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r : 1.0;
    float sceneDist = 1e9;
    if (uUseDepth > 0.5 && rawDepth < 0.99999) {
      vec4 vp = uInvProj * vec4(cuv * 2.0 - 1.0, rawDepth * 2.0 - 1.0, 1.0);
      sceneDist = length(vp.xyz) / max(abs(vp.w), 1e-6);
    }

    vec4 viewNear = uInvProj * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
    vec3 viewDir = normalize(viewNear.xyz / max(abs(viewNear.w), 1e-6));
    vec3 rd = normalize((uInvView * vec4(viewDir, 0.0)).xyz);
    vec3 ro = uCamPos;

    // Fast union-slab early-out skips sky/ground rays that never enter any active valley slab.
    if ((rd.y >= 0.0 && ro.y > uSlabBounds.y) || (rd.y <= 0.0 && ro.y < uSlabBounds.x)) {
      gl_FragColor = vec4(0.0);
      return;
    }

    float maxDist = min(MIST_FAR, sceneDist);
    float tStart = MIST_FAR;
    float tEnd = -1.0;
    intersectZoneInterval(
      ro,
      rd,
      uZoneCenterAxes[0].xy,
      uZoneParams[0].w,
      uZoneYawSlab[0].z,
      uZoneYawSlab[0].w,
      maxDist,
      tStart,
      tEnd
    );
    if (uZoneCount > 1) {
      intersectZoneInterval(
        ro,
        rd,
        uZoneCenterAxes[1].xy,
        uZoneParams[1].w,
        uZoneYawSlab[1].z,
        uZoneYawSlab[1].w,
        maxDist,
        tStart,
        tEnd
      );
    }
    if (uZoneCount > 2) {
      intersectZoneInterval(
        ro,
        rd,
        uZoneCenterAxes[2].xy,
        uZoneParams[2].w,
        uZoneYawSlab[2].z,
        uZoneYawSlab[2].w,
        maxDist,
        tStart,
        tEnd
      );
    }
    if (tEnd <= tStart + 1.0) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec3 sunDir = normalize(uSunDir);
    float cosA = clamp(dot(rd, sunDir), -1.0, 1.0);
    float phase = 0.34 + hg(cosA, 0.50) * 2.1;
    float sunVis = smoothstep(-0.08, 0.14, sunDir.y);
    vec3 sunScatter = (uSunLight + uGlow * 0.55) * phase * sunVis * 0.78;
    vec3 troughCol = mix(uHorizon, uMid, 0.52) * mix(0.20, 0.34, sunVis);

    float span = tEnd - tStart;
    float jitter = ign(gl_FragCoord.xy);
    float invSteps = 1.0 / float(max(uSteps, 1));
    vec3 L = vec3(0.0);
    float T = 1.0;
    float tauMist = 0.0;
    float opCapNum = 0.0;

    for (int i = 0; i < MAX_STEPS; i++) {
      if (i >= uSteps) break;
      float u = (float(i) + jitter) * invSteps;
      float t = tStart + span * (0.35 * u + 0.65 * u * u);
      float dt = span * (0.35 + 1.30 * u) * invSteps;
      vec3 pos = ro + rd * t;

      // Domain-warped 2-octave FBM billowing top surface in world-invariant metres (no pop across floating-origin rebases).
      vec2 q = pos.xz * uNoiseScale + uNoiseOrigin - uDrift;
      vec2 warp = vec2(
        fbm2(q * 0.70 + vec2(3.1, 1.7)),
        fbm2(q * 0.70 + vec2(-4.3, 5.9))
      ) - 0.5;
      float billowBase = fbm2(q + warp * 0.95);
      float billowFine = vnoise(q * 2.8 + warp * 1.4);
      float billow = billowBase * 0.72 + billowFine * 0.28;
      float topSurface = 0.46 + 0.54 * billow;

      float sigma = 0.0;
      float hSum = 0.0;
      float capSum = 0.0;
      evalMistZone(pos, uZoneCenterAxes[0], uZoneYawSlab[0], uZoneParams[0], billow, topSurface, sigma, hSum, capSum);
      if (uZoneCount > 1) {
        evalMistZone(pos, uZoneCenterAxes[1], uZoneYawSlab[1], uZoneParams[1], billow, topSurface, sigma, hSum, capSum);
      }
      if (uZoneCount > 2) {
        evalMistZone(pos, uZoneCenterAxes[2], uZoneYawSlab[2], uZoneParams[2], billow, topSurface, sigma, hSum, capSum);
      }

      if (sigma > 1e-6) {
        float h = clamp(hSum / sigma, 0.0, 1.0);
        float depthSoft = sceneDist < 1e8 ? smoothstep(0.0, 75.0, sceneDist - t) : 1.0;
        float nearFade = smoothstep(70.0, 340.0, t);
        float farRelief = 1.0 - 0.26 * smoothstep(7000.0, 16000.0, t);
        float effSigma = sigma * depthSoft * nearFade * farRelief;
        float stepTau = effSigma * dt;
        float stepT = exp(-stepTau);
        tauMist += stepTau;
        opCapNum += (capSum / sigma) * stepTau;

        float crest = pow(smoothstep(0.18, 0.92, h), 1.35) * (0.45 + 0.78 * billow);
        vec3 cityGlow = uCity > 0.01 ? mistSubsurfaceGlow(pos.xz, h, billow) * uCity : vec3(0.0);
        vec3 stepCol = troughCol * (0.62 + 0.38 * h)
                     + sunScatter * (0.16 + 0.92 * crest)
                     + cityGlow;

        L += T * stepCol * (1.0 - stepT);
        T *= stepT;
        if (T < 0.02) break;
      }
    }

    float rawAlpha = clamp(1.0 - T, 0.0, 1.0);
    // Soft asymptotic per-zone cap: preserves linear translucency on thin mist/troughs while
    // strictly honoring each zone's cap (so Kamo/Hozukyo never inherit Kameoka's higher cap)
    // without hard-clipping the valley into a flat opaque blanket.
    float localCap = tauMist > 1e-6 ? clamp(opCapNum / tauMist, 0.0, uMaxOpacity) : 0.0;
    float alpha = localCap > 1e-5 ? localCap * (1.0 - exp(-tauMist / localCap)) : 0.0;
    if (rawAlpha > 1e-5 && alpha < rawAlpha) {
      L *= alpha / rawAlpha;
    }

    bool ok = L.r < 1e20 && L.g < 1e20 && L.b < 1e20
           && L.r > -1e20 && L.g > -1e20 && L.b > -1e20
           && alpha >= 0.0 && alpha <= 1.001
           && !any(isnan(L)) && !isnan(alpha);
    gl_FragColor = ok ? vec4(clamp(L, 0.0, 12.0), clamp(alpha, 0.0, uMaxOpacity)) : vec4(0.0);
  }
`;

const AURORA_FS = /* glsl */ `
  ${NOISE_GLSL}
  uniform sampler2D uSceneDepth;
  uniform vec2 uDepthJitterUv;
  uniform float uUseDepth;
  uniform mat4 uInvProj;
  uniform mat4 uInvView;
  uniform float uIntensity;
  uniform float uAnimTime;
  uniform int uSteps;
  varying vec2 vUv;

  const int MAX_STEPS = 24;
  const float R_E = 63.71;
  const float R0 = 64.71;
  const float R1 = 66.91;

  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  float shellHitDist(float rdy, float radius) {
    float b = R_E * rdy;
    float disc = max(b * b + radius * radius - R_E * R_E, 0.0);
    return -b + sqrt(disc);
  }

  void main() {
    vec2 cuv = clamp(vUv, vec2(0.0001), vec2(0.9999));
    float rawDepth = uUseDepth > 0.5 ? textureLod(uSceneDepth, clamp(cuv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r : 1.0;
    if (rawDepth < 0.99999) {
      gl_FragColor = vec4(0.0);
      return;
    }
    if (uIntensity <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec4 viewNear = uInvProj * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
    vec3 viewDir = normalize(viewNear.xyz / max(abs(viewNear.w), 1e-6));
    vec3 rd = normalize((uInvView * vec4(viewDir, 0.0)).xyz);
    if (rd.y < 0.02 || rd.z > 0.38) {
      gl_FragColor = vec4(0.0);
      return;
    }

    // Northern sky azimuth envelope (-z is true north; covers NNW -> N -> ENE so Mt. Hakodate 47 deg NE frames crisp curtains).
    float northCos = -rd.z / max(length(rd.xz), 1e-4);
    float azEnv = smoothstep(-0.34, 0.28, northCos);
    float horizonFade = smoothstep(0.02, 0.13, rd.y) * (1.0 - smoothstep(0.48, 0.82, rd.y));
    float envMask = azEnv * horizonFade * uIntensity;
    if (envMask <= 1e-4) {
      gl_FragColor = vec4(0.0);
      return;
    }

    float s0 = shellHitDist(rd.y, R0);
    float s1 = shellHitDist(rd.y, R1);
    float span = max(s1 - s0, 1e-4);

    float jitter = ign(gl_FragCoord.xy);
    float invSteps = 1.0 / float(max(uSteps, 1));
    float tSlow = uAnimTime * 0.075;
    float tWave = uAnimTime * 0.24;
    vec3 accum = vec3(0.0);

    for (int i = 0; i < MAX_STEPS; i++) {
      if (i >= uSteps) break;
      float u = (float(i) + jitter) * invSteps;
      float frac = 0.42 * u * u + 0.58 * u;
      float dFrac = (0.84 * u + 0.58) * invSteps;
      float s = s0 + span * frac;

      vec3 p = vec3(0.0, R_E, 0.0) + rd * s;
      float alt = length(p) - R_E;
      float h = clamp((alt - 1.0) / 2.2, 0.0, 1.0);

      // Geomagnetic field-aligned shear along Hokkaido magnetic inclination (~56 deg)
      vec2 fieldPos = p.xz + vec2(0.05, 0.28) * (alt - 1.0);
      vec2 warp = vec2(
        vnoise(fieldPos * 0.24 + vec2(tSlow * 0.65, -tSlow * 0.30)),
        vnoise(fieldPos * 0.24 + vec2(-tSlow * 0.40 + 7.3, tSlow * 0.50 + 2.9))
      ) - 0.5;

      // Two localized northern geomagnetic oval arcs angled slightly along Japan's geomagnetic latitude
      // so crisp curtains arch cleanly across N -> NE skies (framing Mt. Hakodate & Sapporo above the horizon)
      // while leaving deep dark starry sky clear around and between the ribbons.
      vec2 oval = vec2(
        fieldPos.x * 0.91 + fieldPos.y * 0.41,
        -fieldPos.x * 0.41 + fieldPos.y * 0.91
      );
      float curve1 = sin(oval.x * 0.28 + tSlow * 0.85) * 1.95
                   + sin(oval.x * 0.64 - tSlow * 1.15) * 0.68
                   + warp.x * 1.60;
      float dist1 = (oval.y + 11.2) - curve1;
      float curve2 = cos(oval.x * 0.22 - tSlow * 0.62 + 1.2) * 2.45
                   + sin(oval.x * 0.52 + tSlow * 0.90) * 0.75
                   + warp.y * 1.85;
      float dist2 = (oval.y + 16.0) - curve2;

      // Crisp folded curtain walls with soft upper diffusion
      float sharp = mix(2.2, 0.68, smoothstep(0.22, 0.88, h));
      float ribbon1 = exp(-dist1 * dist1 * sharp);
      float ribbon2 = exp(-dist2 * dist2 * (sharp * 0.78)) * 0.74;
      float arcMod = smoothstep(0.18, 0.78, vnoise(vec2(oval.x * 0.24 + tSlow * 0.35, 2.3)));
      float curtain = (ribbon1 + ribbon2) * (0.34 + 0.66 * arcMod);

      // High-contrast vertical organ-pipe rays running along the curtain
      float rayX = oval.x + warp.x * 0.9;
      float r1 = vnoise(vec2(rayX * 2.8 + tWave * 0.45, oval.y * 0.45));
      float r2 = vnoise(vec2(rayX * 6.2 - tWave * 0.75 + 4.7, oval.y * 0.65 + 2.1));
      float rays = 0.20 + 1.32 * pow(smoothstep(0.24, 0.88, r1 * 0.62 + r2 * 0.38), 1.65);

      // Vertically separated authentic Hokkaido low-latitude emission (prevents green+red muddying into gray):
      // crisp 557.7 nm emerald-teal lower fold -> brief violet transition -> towering 630.0 nm crimson-rose pillars.
      float vEnv = smoothstep(0.01, 0.08, h) * (1.0 - smoothstep(0.62, 1.0, h));
      vec3 emerald = vec3(0.03, 0.98, 0.46);
      vec3 violet = vec3(0.58, 0.12, 0.72);
      vec3 crimson = vec3(0.98, 0.08, 0.32);
      vec3 specCol = mix(emerald, violet, smoothstep(0.14, 0.30, h));
      specCol = mix(specCol, crimson, smoothstep(0.28, 0.52, h));
      // Lower emerald rim is extra crisp & luminous; upper crimson rises gently higher
      float altBoost = mix(1.35, 0.88, smoothstep(0.08, 0.48, h));

      float slantDamp = 1.0 / (1.0 + 0.06 * s);
      accum += specCol * (curtain * rays * vEnv * altBoost * slantDamp * dFrac);
    }

    vec3 rgb = accum * (2.35 * envMask);
    bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20
           && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20
           && !any(isnan(rgb));
    gl_FragColor = ok ? vec4(clamp(rgb, 0.0, 1.85), 0.0) : vec4(0.0);
  }
`;

const BLUR_FS = /* glsl */ `
  uniform sampler2D uSrc;
  uniform sampler2D uSceneDepth;
  uniform vec2 uDepthJitterUv;
  uniform float uUseDepth;
  uniform mat4 uInvProj;
  uniform vec2 uTexel;
  uniform vec2 uDir;
  uniform int uMode;
  uniform int uTent;
  varying vec2 vUv;

  float normDepthFromRaw(vec2 cuv, float raw) {
    if (uUseDepth <= 0.5 || raw >= 0.99999) return 1.0;
    vec4 vp = uInvProj * vec4(cuv * 2.0 - 1.0, raw * 2.0 - 1.0, 1.0);
    float dist = length(vp.xyz) / max(abs(vp.w), 1e-6);
    return clamp(dist / 45000.0, 0.0, 1.0);
  }

  float tapDepthWeight(vec2 suv, float d0) {
    if (uUseDepth <= 0.5) return 1.0;
    float rawS = textureLod(uSceneDepth, clamp(suv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
    if (uMode == 1) {
      return rawS >= 0.99999 ? 1.0 : 0.0;
    }
    float dS = normDepthFromRaw(suv, rawS);
    return exp(-abs(dS - d0) * 65.0);
  }

  void main() {
    vec2 cuv = clamp(vUv, vec2(0.0001), vec2(0.9999));
    float raw0 = uUseDepth > 0.5 ? textureLod(uSceneDepth, clamp(cuv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r : 1.0;
    if (uMode == 1 && raw0 < 0.99999) {
      gl_FragColor = vec4(0.0);
      return;
    }

    float d0 = normDepthFromRaw(cuv, raw0);
    vec4 center = textureLod(uSrc, cuv, 0.0);
    vec4 sum = vec4(0.0);
    float sumW = 0.0;

    if (uTent == 1) {
      // 1-pass 4-tap rotated tent filter (Tier 0 fast path).
      vec2 suv0 = clamp(vUv + vec2( 0.85,  0.35) * uTexel, vec2(0.0001), vec2(0.9999));
      vec2 suv1 = clamp(vUv + vec2(-0.35,  0.85) * uTexel, vec2(0.0001), vec2(0.9999));
      vec2 suv2 = clamp(vUv + vec2(-0.85, -0.35) * uTexel, vec2(0.0001), vec2(0.9999));
      vec2 suv3 = clamp(vUv + vec2( 0.35, -0.85) * uTexel, vec2(0.0001), vec2(0.9999));
      float w0 = tapDepthWeight(suv0, d0);
      float w1 = tapDepthWeight(suv1, d0);
      float w2 = tapDepthWeight(suv2, d0);
      float w3 = tapDepthWeight(suv3, d0);
      sum = textureLod(uSrc, suv0, 0.0) * w0
          + textureLod(uSrc, suv1, 0.0) * w1
          + textureLod(uSrc, suv2, 0.0) * w2
          + textureLod(uSrc, suv3, 0.0) * w3;
      sumW = w0 + w1 + w2 + w3;
    } else {
      // 2-pass separable 5-tap depth-aware bilateral blur (Tier 1-4).
      vec2 stepUv = uDir * uTexel * 1.15;
      for (int i = -2; i <= 2; i++) {
        float sw = i == 0 ? 0.375 : (abs(i) == 1 ? 0.25 : 0.0625);
        vec2 suv = clamp(vUv + stepUv * float(i), vec2(0.0001), vec2(0.9999));
        float dw = i == 0 ? 1.0 : tapDepthWeight(suv, d0);
        float w = sw * dw;
        vec4 tap = i == 0 ? center : textureLod(uSrc, suv, 0.0);
        sum += tap * w;
        sumW += w;
      }
    }

    vec4 outC = sumW > 1e-4 ? sum / sumW : center;
    bool ok = outC.r < 1e20 && outC.g < 1e20 && outC.b < 1e20 && outC.a < 1e20
           && outC.r > -1e20 && outC.g > -1e20 && outC.b > -1e20 && outC.a > -1e20
           && !any(isnan(outC));
    float maxRgb = uMode == 1 ? 2.2 : 12.0;
    gl_FragColor = ok ? vec4(clamp(outC.rgb, 0.0, maxRgb), clamp(outC.a, 0.0, 1.0)) : vec4(0.0);
  }
`;

function createAtmoTarget(w: number, h: number): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
}

function hasGuaranteedHalfFloatFbo(renderer: THREE.WebGLRenderer): boolean {
  const caps = (renderer as { capabilities?: { isWebGL2?: boolean } }).capabilities;
  const exts = (renderer as { extensions?: { has?: (name: string) => boolean } }).extensions;
  return Boolean(
    caps?.isWebGL2 &&
    (exts?.has?.('EXT_color_buffer_float') || exts?.has?.('EXT_color_buffer_half_float')),
  );
}

function normalizeBudget(
  incoming: Partial<VolumetricAtmoBudget> | undefined,
  base: VolumetricAtmoBudget,
): VolumetricAtmoBudget {
  const scaleRaw = incoming?.volAtmoScale ?? base.volAtmoScale;
  const maxPxRaw = incoming?.volAtmoMaxPixels ?? base.volAtmoMaxPixels;
  const mistRaw = incoming?.volAtmoMistSteps ?? base.volAtmoMistSteps;
  const auroraRaw = incoming?.volAtmoAuroraSteps ?? base.volAtmoAuroraSteps;
  const blurRaw = incoming?.volAtmoBlurPasses ?? base.volAtmoBlurPasses;

  return {
    volAtmoScale: Number.isFinite(scaleRaw) && scaleRaw > 0 ? Math.max(0.15, Math.min(1.0, scaleRaw)) : 0,
    volAtmoMaxPixels: Number.isFinite(maxPxRaw) && maxPxRaw > 0 ? Math.max(16_384, Math.min(2_000_000, Math.round(maxPxRaw))) : 0,
    volAtmoMistSteps: Number.isFinite(mistRaw) ? Math.max(0, Math.min(24, Math.round(mistRaw))) : 0,
    volAtmoAuroraSteps: Number.isFinite(auroraRaw) ? Math.max(0, Math.min(24, Math.round(auroraRaw))) : 0,
    volAtmoBlurPasses: blurRaw === 1 ? 1 : 2,
  };
}

/**
 * Offscreen 0.4× volumetric atmosphere pass rendering either:
 * - Mode 0: geographic valley mist & sea of clouds (premultiplied linear HDR RGBA), or
 * - Mode 1: Hokkaido winter low-latitude aurora curtains (additive sky-only linear HDR RGB).
 *
 * Render targets are allocated lazily on the first active frame so clear Kyoto midday/night
 * startup incurs 0 B VRAM and 0 FBO binds.
 */
export function createVolumetricAtmosphere(
  env: Env,
  camera: THREE.PerspectiveCamera,
  initialBudget?: Partial<VolumetricAtmoBudget>,
): VolumetricAtmoPass {
  let budget = normalizeBudget(initialBudget, DEFAULT_BUDGET);
  let fullW = 1;
  let fullH = 1;
  let mode: 0 | 1 = 0;
  let active = false;
  let auroraIntensity = 0;
  let activeMistCount: 0 | 1 | 2 | 3 = 0;
  let failed = false;
  let disposed = false;
  let verified = false;
  let fboVerified = false;
  let verifiedW = 0;
  let verifiedH = 0;

  let targetA: THREE.WebGLRenderTarget | null = null;
  let targetB: THREE.WebGLRenderTarget | null = null;
  let lastOutputTarget: THREE.WebGLRenderTarget | null = null;
  let inactiveSinceMs = 0;
  const IDLE_RELEASE_MS = 5000;
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const outputRes = new THREE.Vector2(1, 1);
  const invProj = new THREE.Matrix4().copy(camera.projectionMatrixInverse);
  const invView = new THREE.Matrix4().copy(camera.matrixWorld);
  const clearColor = new THREE.Color();

  const slot0: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };
  const slot1: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };
  const slot2: MutableMistSlot = { zone: MIST_ZONES[0], weight: 0, distM: 0 };

  // Dummy 1x1 textures bound at init so post.preparePasses() warms all 3 programs cleanly before any FBO exists.
  const fallbackDepth = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  fallbackDepth.needsUpdate = true;
  const fallbackColor = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  fallbackColor.needsUpdate = true;

  const defaultDepthJitterUv = new THREE.Vector2(0, 0);

  const mistUniforms = {
    uSceneDepth: { value: fallbackDepth as THREE.Texture },
    uDepthJitterUv: { value: defaultDepthJitterUv },
    uUseDepth: { value: 0 },
    uInvProj: { value: new THREE.Matrix4().copy(invProj) },
    uInvView: { value: new THREE.Matrix4().copy(invView) },
    uCamPos: { value: new THREE.Vector3().copy(camera.position) },
    uSunDir: env.uSunDir,
    uSunLight: env.uSunLight,
    uGlow: env.uGlow,
    uHorizon: env.uHorizon,
    uMid: env.uMid,
    uCity: env.uCity,
    uInKansai: { value: 1 },
    uDrift: { value: new THREE.Vector2(0, 0) },
    uNoiseScale: { value: new THREE.Vector2(0.00075, 0.00075) },
    uNoiseOrigin: { value: new THREE.Vector2(0, 0) },
    uSteps: { value: Math.max(1, budget.volAtmoMistSteps) },
    uZoneCount: { value: 0 },
    uZoneCenterAxes: { value: [new THREE.Vector4(0, 0, 1, 1), new THREE.Vector4(0, 0, 1, 1), new THREE.Vector4(0, 0, 1, 1)] },
    uZoneYawSlab: { value: [new THREE.Vector4(1, 0, 0, 1), new THREE.Vector4(1, 0, 0, 1), new THREE.Vector4(1, 0, 0, 1)] },
    uZoneParams: { value: [new THREE.Vector4(0, 0, 0, 0), new THREE.Vector4(0, 0, 0, 0), new THREE.Vector4(0, 0, 0, 0)] },
    uSlabBounds: { value: new THREE.Vector2(0, 1) },
    uMaxOpacity: { value: 0 },
  };

  const mistMat = new THREE.ShaderMaterial({
    uniforms: mistUniforms,
    vertexShader: QUAD_VS,
    fragmentShader: MIST_FS,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  mistMat.customProgramCacheKey = () => 'vol-atmo-mist';

  const auroraUniforms = {
    uSceneDepth: { value: fallbackDepth as THREE.Texture },
    uDepthJitterUv: { value: defaultDepthJitterUv },
    uUseDepth: { value: 0 },
    uInvProj: { value: new THREE.Matrix4().copy(invProj) },
    uInvView: { value: new THREE.Matrix4().copy(invView) },
    uIntensity: { value: 0 },
    uAnimTime: { value: 0 },
    uSteps: { value: Math.max(1, budget.volAtmoAuroraSteps) },
  };

  const auroraMat = new THREE.ShaderMaterial({
    uniforms: auroraUniforms,
    vertexShader: QUAD_VS,
    fragmentShader: AURORA_FS,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  auroraMat.customProgramCacheKey = () => 'vol-atmo-aurora';

  const blurUniforms = {
    uSrc: { value: fallbackColor as THREE.Texture },
    uSceneDepth: { value: fallbackDepth as THREE.Texture },
    uDepthJitterUv: { value: defaultDepthJitterUv },
    uUseDepth: { value: 0 },
    uInvProj: { value: new THREE.Matrix4().copy(invProj) },
    uTexel: { value: new THREE.Vector2(1, 1) },
    uDir: { value: new THREE.Vector2(1, 0) },
    uMode: { value: 0 },
    uTent: { value: budget.volAtmoBlurPasses === 1 ? 1 : 0 },
  };

  const blurMat = new THREE.ShaderMaterial({
    uniforms: blurUniforms,
    vertexShader: QUAD_VS,
    fragmentShader: BLUR_FS,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  blurMat.customProgramCacheKey = () => 'vol-atmo-blur';

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const mistMesh = new THREE.Mesh(quadGeo, mistMat);
  mistMesh.frustumCulled = false;
  const mistScene = new THREE.Scene();
  mistScene.add(mistMesh);

  const auroraMesh = new THREE.Mesh(quadGeo, auroraMat);
  auroraMesh.frustumCulled = false;
  const auroraScene = new THREE.Scene();
  auroraScene.add(auroraMesh);

  const blurMesh = new THREE.Mesh(quadGeo, blurMat);
  blurMesh.frustumCulled = false;
  const blurScene = new THREE.Scene();
  blurScene.add(blurMesh);

  const warmupMeshes: readonly THREE.Mesh[] = Object.freeze([mistMesh, auroraMesh, blurMesh]);
  const mistWarmupMeshes: readonly THREE.Mesh[] = Object.freeze([mistMesh, blurMesh]);
  const auroraWarmupMeshes: readonly THREE.Mesh[] = Object.freeze([auroraMesh]);

  const isEnabled = (): boolean =>
    !disposed &&
    !failed &&
    budget.volAtmoScale > 0 &&
    budget.volAtmoMaxPixels > 0 &&
    (budget.volAtmoMistSteps > 0 || budget.volAtmoAuroraSteps > 0);

  function recomputeActiveMode() {
    if (!isEnabled()) {
      active = false;
      mode = 0;
      return;
    }
    if (auroraIntensity > 0.01 && budget.volAtmoAuroraSteps > 0) {
      mode = 1;
      active = true;
    } else if (activeMistCount > 0 && budget.volAtmoMistSteps > 0) {
      mode = 0;
      active = true;
    } else {
      mode = 0;
      active = false;
    }
  }

  function releaseTargets() {
    targetA?.dispose();
    targetA = null;
    targetB?.dispose();
    targetB = null;
    lastOutputTarget = null;
    inactiveSinceMs = 0;
    outputRes.set(1, 1);
    blurUniforms.uSrc.value = fallbackColor;
  }

  function checkIdleRelease() {
    if (!targetA && !targetB) {
      inactiveSinceMs = 0;
      return;
    }
    if (!isEnabled()) {
      releaseTargets();
      return;
    }
    const now = nowMs();
    if (inactiveSinceMs === 0) {
      inactiveSinceMs = now;
    } else if (now - inactiveSinceMs >= IDLE_RELEASE_MS) {
      releaseTargets();
    }
  }

  return {
    get enabled() {
      return isEnabled();
    },
    get mode() {
      return mode;
    },
    get outputTexture() {
      return active && lastOutputTarget ? lastOutputTarget.texture : null;
    },
    get outputRes() {
      return outputRes;
    },
    get active() {
      return active;
    },
    get auroraIntensity() {
      return auroraIntensity;
    },
    warmupMeshes,
    mistWarmupMeshes,
    auroraWarmupMeshes,

    releaseTargets,

    getRenderTargetBytes(): number {
      let bytes = 0;
      if (targetA) bytes += targetA.width * targetA.height * 8;
      if (targetB) bytes += targetB.width * targetB.height * 8;
      return bytes;
    },

    setBudget(next: VolumetricAtmoBudget) {
      budget = normalizeBudget(next, budget);
      if (budget.volAtmoMistSteps > 0) mistUniforms.uSteps.value = budget.volAtmoMistSteps;
      if (budget.volAtmoAuroraSteps > 0) auroraUniforms.uSteps.value = budget.volAtmoAuroraSteps;
      blurUniforms.uTent.value = budget.volAtmoBlurPasses === 1 ? 1 : 0;
      recomputeActiveMode();
      if (!isEnabled()) releaseTargets();
    },

    setSize(w: number, h: number) {
      if (Number.isFinite(w) && w > 0) fullW = Math.max(1, Math.round(w));
      if (Number.isFinite(h) && h > 0) fullH = Math.max(1, Math.round(h));
    },

    setSceneDepth(depthTex: THREE.DepthTexture | null) {
      const bound: THREE.Texture = depthTex ?? fallbackDepth;
      const use = depthTex ? 1 : 0;
      mistUniforms.uSceneDepth.value = bound;
      mistUniforms.uUseDepth.value = use;
      auroraUniforms.uSceneDepth.value = bound;
      auroraUniforms.uUseDepth.value = use;
      blurUniforms.uSceneDepth.value = bound;
      blurUniforms.uUseDepth.value = use;
    },

    setDepthJitterUv(offset: THREE.Vector2) {
      mistUniforms.uDepthJitterUv.value = offset;
      auroraUniforms.uDepthJitterUv.value = offset;
      blurUniforms.uDepthJitterUv.value = offset;
    },

    updateContext(ctx: VolumetricAtmoContext) {
      if (disposed) {
        active = false;
        auroraIntensity = 0;
        activeMistCount = 0;
        return;
      }

      auroraIntensity = computeAuroraIntensity(
        ctx.latDeg,
        env.uSnow.value,
        env.uStars.value,
        ctx.cloudCover,
      );

      const sx = Number.isFinite(ctx.scaleX) && ctx.scaleX > 1e-4 ? ctx.scaleX : 1;
      const sz = Number.isFinite(ctx.scaleZ) && ctx.scaleZ > 1e-4 ? ctx.scaleZ : 1;
      const ox = Number.isFinite(ctx.originX) ? ctx.originX : 0;
      const oz = Number.isFinite(ctx.originZ) ? ctx.originZ : 0;
      const camWorldX = ox + ctx.camera.position.x / sx;
      const camWorldZ = oz + ctx.camera.position.z / sz;

      activeMistCount = fillMistZoneWeights(
        {
          camWorldX,
          camWorldZ,
          clockHour: ctx.clockHour,
          uAutumn: env.uAutumn.value,
          uSummer: env.uSummer.value,
          uSnow: env.uSnow.value,
          fogDensity: env.uFogDensity.value,
          inKansai: ctx.inKansai,
        },
        slot0,
        slot1,
        slot2,
      );

      recomputeActiveMode();
      if (!active) {
        checkIdleRelease();
        return;
      }
      inactiveSinceMs = 0;

      ctx.camera.updateMatrixWorld();
      invProj.copy(ctx.camera.projectionMatrixInverse);
      invView.copy(ctx.camera.matrixWorld);
      blurUniforms.uInvProj.value.copy(invProj);
      blurUniforms.uMode.value = mode;

      if (mode === 1) {
        auroraUniforms.uInvProj.value.copy(invProj);
        auroraUniforms.uInvView.value.copy(invView);
        auroraUniforms.uIntensity.value = auroraIntensity;
        auroraUniforms.uSteps.value = Math.max(1, Math.min(24, budget.volAtmoAuroraSteps));
        auroraUniforms.uAnimTime.value = ctx.reducedMotion ? 0 : (Number.isFinite(ctx.time) ? ctx.time : 0);
        return;
      }

      mistUniforms.uInvProj.value.copy(invProj);
      mistUniforms.uInvView.value.copy(invView);
      mistUniforms.uCamPos.value.copy(ctx.camera.position);
      mistUniforms.uSteps.value = Math.max(1, Math.min(24, budget.volAtmoMistSteps));
      mistUniforms.uZoneCount.value = activeMistCount;
      mistUniforms.uInKansai.value = ctx.inKansai ? 1 : 0;

      mistUniforms.uNoiseScale.value.set(0.00075 / sx, 0.00075 / sz);
      mistUniforms.uNoiseOrigin.value.set(ox * 0.00075, oz * 0.00075);

      if (ctx.reducedMotion) {
        mistUniforms.uDrift.value.set(0, 0);
      } else {
        const t = Number.isFinite(ctx.time) ? ctx.time : 0;
        const wx = Number.isFinite(ctx.cloudWindX) ? ctx.cloudWindX : 0;
        const wz = Number.isFinite(ctx.cloudWindZ) ? ctx.cloudWindZ : 0;
        // cloudWindX/Z carry cumulative weather-field wind displacement (clouds.uniforms.uWind);
        // scale into mist FBM UV space so basin fog drifts organically with live wind & time travel.
        mistUniforms.uDrift.value.set(t * 0.003 + wx * 1.4, t * 0.0018 + wz * 1.4);
      }

      let slabMin = Infinity;
      let slabMax = -Infinity;
      let maxOpacity = 0;
      for (let i = 0; i < 3; i++) {
        if (i < activeMistCount) {
          const slot = i === 0 ? slot0 : i === 1 ? slot1 : slot2;
          const zone = slot.zone;
          const weight = slot.weight;
          const cx = (zone.x - ox) * sx;
          const cz = (zone.z - oz) * sz;
          const semiX = Math.max(1, zone.semiX * sx);
          const semiZ = Math.max(1, zone.semiZ * sz);
          const cosY = Math.cos(zone.yawRad);
          const sinY = Math.sin(zone.yawRad);
          const effOpacity = Math.min(0.92, zone.maxOpacity * Math.min(1, weight));
          mistUniforms.uZoneCenterAxes.value[i].set(cx, cz, 1 / semiX, 1 / semiZ);
          mistUniforms.uZoneYawSlab.value[i].set(cosY, sinY, zone.slabMinY, zone.slabMaxY);
          mistUniforms.uZoneParams.value[i].set(
            zone.density * weight,
            effOpacity,
            weight,
            Math.max(semiX, semiZ) * 1.15,
          );
          if (zone.slabMinY < slabMin) slabMin = zone.slabMinY;
          if (zone.slabMaxY > slabMax) slabMax = zone.slabMaxY;
          if (effOpacity > maxOpacity) maxOpacity = effOpacity;
        } else {
          mistUniforms.uZoneCenterAxes.value[i].set(0, 0, 1, 1);
          mistUniforms.uZoneYawSlab.value[i].set(1, 0, 0, 1);
          mistUniforms.uZoneParams.value[i].set(0, 0, 0, 0);
        }
      }
      mistUniforms.uSlabBounds.value.set(slabMin, slabMax);
      mistUniforms.uMaxOpacity.value = maxOpacity;
    },

    render(renderer: THREE.WebGLRenderer) {
      if (!active || failed || disposed) {
        if (!disposed) checkIdleRelease();
        return;
      }
      inactiveSinceMs = 0;

      const w = Math.max(1, fullW);
      const h = Math.max(1, fullH);
      const scale = Math.min(budget.volAtmoScale, Math.sqrt(budget.volAtmoMaxPixels / (w * h)));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));

      // Lazy FBO allocation on first active frame.
      if (!targetA) targetA = createAtmoTarget(tw, th);
      else if (targetA.width !== tw || targetA.height !== th) targetA.setSize(tw, th);
      if (!targetB) targetB = createAtmoTarget(tw, th);
      else if (targetB.width !== tw || targetB.height !== th) targetB.setSize(tw, th);
      outputRes.set(tw, th);

      const previousTarget = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      const debugObj = renderer.debug;
      const prevShaderError = debugObj?.onShaderError;
      const prevDiagnostics = debugObj?.checkShaderErrors;
      let shaderFailed = false;

      if (!verified && debugObj) {
        if (prevDiagnostics !== false) debugObj.checkShaderErrors = true;
        debugObj.onShaderError = (...args) => {
          shaderFailed = true;
          if (prevShaderError) prevShaderError(...args);
          else console.warn('Volumetric atmosphere shader unavailable');
        };
      }

      try {
        const gl = renderer.getContext?.();
        renderer.setRenderTarget(targetA);
        const grew = tw > verifiedW || th > verifiedH;
        if (
          !hasGuaranteedHalfFloatFbo(renderer) &&
          gl &&
          (!fboVerified || grew) &&
          typeof gl.checkFramebufferStatus === 'function' &&
          gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
        ) {
          throw new Error('Volumetric atmosphere framebuffer is incomplete');
        }
        fboVerified = true;
        if (tw > verifiedW) verifiedW = tw;
        if (th > verifiedH) verifiedH = th;

        renderer.autoClear = false;
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);
        renderer.render(mode === 1 ? auroraScene : mistScene, orthoCam);
        if (shaderFailed) {
          failed = true;
          lastOutputTarget = null;
          return;
        }

        blurUniforms.uTexel.value.set(1 / tw, 1 / th);
        blurUniforms.uMode.value = mode;
        if (budget.volAtmoBlurPasses === 1) {
          blurUniforms.uTent.value = 1;
          blurUniforms.uDir.value.set(0, 0);
          blurUniforms.uSrc.value = targetA.texture;
          renderer.setRenderTarget(targetB);
          renderer.render(blurScene, orthoCam);
          lastOutputTarget = targetB;
        } else {
          blurUniforms.uTent.value = 0;
          blurUniforms.uDir.value.set(1, 0);
          blurUniforms.uSrc.value = targetA.texture;
          renderer.setRenderTarget(targetB);
          renderer.render(blurScene, orthoCam);

          blurUniforms.uDir.value.set(0, 1);
          blurUniforms.uSrc.value = targetB.texture;
          renderer.setRenderTarget(targetA);
          renderer.render(blurScene, orthoCam);
          lastOutputTarget = targetA;
        }

        if (shaderFailed) {
          failed = true;
          lastOutputTarget = null;
        } else {
          verified = true;
        }
      } catch (error) {
        failed = true;
        lastOutputTarget = null;
        console.warn('Volumetric atmosphere unavailable', error);
      } finally {
        if (debugObj) {
          debugObj.checkShaderErrors = prevDiagnostics;
          debugObj.onShaderError = prevShaderError;
        }
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = prevAutoClear;
        renderer.setClearColor(clearColor, clearAlpha);
      }
    },

    restored() {
      releaseTargets();
      failed = false;
      verified = false;
      fboVerified = false;
      verifiedW = 0;
      verifiedH = 0;
      recomputeActiveMode();
    },

    dispose() {
      disposed = true;
      active = false;
      releaseTargets();
      fallbackDepth.dispose();
      fallbackColor.dispose();
      quadGeo.dispose();
      mistMat.dispose();
      auroraMat.dispose();
      blurMat.dispose();
    },
  };
}
