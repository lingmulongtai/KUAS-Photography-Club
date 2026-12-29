import * as THREE from 'three';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export interface ValleyMistInput {
  /** Sun elevation angle in degrees. */
  sunAltDeg: number;
  /** Local Japan time in minutes past midnight (0..1440). */
  minutesJst: number;
  /** Active ground rain-wetness (0..1). */
  wetness: number;
  /** Active raindrop intensity (0..1). */
  rainIntensity: number;
  /** Scene atmospheric fog density (1/m; clear ~3.5e-5..4.5e-5, fog ~9e-5..1.4e-4). */
  fogDensity: number;
  /** Seasonal weights (0..1). */
  autumn: number;
  spring: number;
  snow: number;
  /** True while inside the Kansai/Kyoto local coordinate system. */
  inKansai: boolean;
  /** Camera world X/Z in Kyoto-local metres. */
  camWx: number;
  camWz: number;
  /** Terrain elevation (m ASL) directly beneath the camera (or active focus). */
  groundUnderCamY: number;
  /** True when user explicitly selected a dedicated fog preset. */
  explicitFog: boolean;
  /** True when Tier 2+ 3D volumetric mist is actively compositing so analytical mist avoids double-layering. */
  volumetricMistActive?: boolean;
}

export interface ValleyMistParams {
  /** Analytical mist optical density at valley floor (1/m; exact 0 triggers GPU early-out). */
  density: number;
  /** Local basin/valley floor elevation (m ASL) where mist pools most densely. */
  baseY: number;
  /** Vertical e-folding scale height of the mist blanket (m). */
  scaleH: number;
  /** Open-sea low-elevation mist suppression factor (0..1). */
  seaSuppress: number;
  /** Warm sunrise/sunset forward-scatter tint blend (0..1). */
  warmGlow: number;
}

const MIST_SNAP_EPS = 0.00004;

// Canonical Kansai basin centers in Kyoto-local metres (matching views.ts / regional-ground.ts)
const KAMEOKA_CENTER_X = -17200;
const KAMEOKA_CENTER_Z = -3200;
const BIWA_EAST_START_X = 8200;
const BIWA_EAST_FULL_X = 14800;

/**
 * Pure CPU solver for analytical basin/valley morning & evening mist ("朝霧・雲海").
 * - Clear midday stays exact 0 (zero GPU cost via uniform early-out).
 * - Kyoto Basin (~38 m), Kameoka Basin / Tamba Mist (~102 m), and Lake Biwa (~86 m) blend
 *   spatially without hard seams so flying over Mt. Atago or Mt. Hiei shifts smoothly.
 * - Nationwide valleys adapt smoothly to inland elevation while keeping open coastal sea crisp.
 */
export function computeValleyMistParams(input: ValleyMistInput, out?: ValleyMistParams): ValleyMistParams {
  const sunAltDeg = Number.isFinite(input.sunAltDeg) ? input.sunAltDeg : 30;
  const minutesJst = Number.isFinite(input.minutesJst) ? ((input.minutesJst % 1440) + 1440) % 1440 : 720;
  const wetness = Number.isFinite(input.wetness) ? clamp01(input.wetness) : 0;
  const rainIntensity = Number.isFinite(input.rainIntensity) ? clamp01(input.rainIntensity) : 0;
  const fogDensity = Number.isFinite(input.fogDensity) ? Math.max(0, input.fogDensity) : 4.2e-5;
  const autumn = Number.isFinite(input.autumn) ? clamp01(input.autumn) : 0;
  const spring = Number.isFinite(input.spring) ? clamp01(input.spring) : 0;
  const snow = Number.isFinite(input.snow) ? clamp01(input.snow) : 0;
  const camWx = Number.isFinite(input.camWx) ? input.camWx : 0;
  const camWz = Number.isFinite(input.camWz) ? input.camWz : 0;
  const groundY = Number.isFinite(input.groundUnderCamY) ? Math.max(0, input.groundUnderCamY) : 42;

  let baseY = 38;
  let scaleH = 44;
  let basinBoost = 1.0;

  if (input.inKansai) {
    // Smooth spatial blending between Kyoto Basin (~38 m), Kameoka / Tamba Basin (~102 m, famous for 丹波霧),
    // Lake Biwa basin (~86 m), and Osaka Bay coastal lowlands (~14 m).
    const dk = Math.hypot(camWx - KAMEOKA_CENTER_X, camWz - KAMEOKA_CENTER_Z);
    const kameokaW = 1 - smoothstep01(4800, 12800, dk);
    const biwaW = smoothstep01(BIWA_EAST_START_X, BIWA_EAST_FULL_X, camWx) * (1 - smoothstep01(10000, 22000, camWz));
    const osakaBayW = smoothstep01(-12000, -24000, camWx) * smoothstep01(18000, 32000, camWz);

    baseY = 38;
    scaleH = 44;
    basinBoost = 1.0;

    if (kameokaW > 0) {
      baseY += (102 - baseY) * kameokaW;
      scaleH += (50 - scaleH) * kameokaW;
      basinBoost += (1.52 - basinBoost) * kameokaW;
    }
    if (biwaW > 0) {
      baseY += (86 - baseY) * biwaW;
      scaleH += (42 - scaleH) * biwaW;
      basinBoost += (1.14 - basinBoost) * biwaW;
    }
    if (osakaBayW > 0) {
      baseY += (14 - baseY) * osakaBayW;
      scaleH += (38 - scaleH) * osakaBayW;
      basinBoost += (0.55 - basinBoost) * osakaBayW;
    }
  } else {
    // Nationwide inland valley basins (Fuji Five Lakes / Hakone / Nikko / Furano / Shinshu):
    // anchor valley floor slightly below surrounding elevated ridges while keeping coastal bays clean.
    const inlandW = smoothstep01(18, 130, groundY);
    baseY = clamp(groundY * 0.72, 16, 1150);
    scaleH = 44 + 20 * inlandW;
    basinBoost = 0.62 + 0.58 * inlandW;
  }

  const isMorning = minutesJst < 720;
  // Morning mist (朝霧・雲海): builds from pre-dawn (-6°) through golden sunrise (+6°), clears by +17°.
  const morningCurve = isMorning
    ? smoothstep01(-7, -1, sunAltDeg) * (1 - smoothstep01(6.5, 17, sunAltDeg))
    : 0;
  // Evening mist (夕霧): softer twilight veil in valleys from +11° down to -5°.
  const eveningCurve = !isMorning
    ? smoothstep01(-6, 0, sunAltDeg) * (1 - smoothstep01(4, 12, sunAltDeg))
    : 0;

  const seasonMult = Math.max(0.65, 1 + 0.34 * autumn + 0.16 * spring - 0.14 * snow);
  const morningDensity = 0.00148 * morningCurve * seasonMult * basinBoost;
  const eveningDensity = 0.00072 * eveningCurve * (1 + 0.2 * autumn) * basinBoost;

  // Post-rain & active-rain evaporation steam hovering over valleys & hills (雨上がりの山霧).
  const rainSteam =
    0.00115 *
    smoothstep01(0.22, 0.85, wetness) *
    (0.72 + 0.28 * (1 - rainIntensity)) *
    basinBoost;

  // Explicit fog preset or dense natural fog lifts basin mist even through midday.
  const fogBoost =
    smoothstep01(5.6e-5, 1.3e-4, fogDensity) *
    (input.explicitFog ? 0.0025 : 0.0017) *
    Math.max(0.85, basinBoost);

  let density = Math.min(0.0034, Math.max(morningDensity, eveningDensity, rainSteam) + fogBoost * 0.65);
  if (input.volumetricMistActive) density *= 0.5;
  if (density < MIST_SNAP_EPS) density = 0;

  // Suppress sea-of-clouds over open salt water during clear dawn/dusk, while letting explicit fog read over bays.
  const seaSuppress = clamp(
    1.0 - 0.82 * clamp01(fogBoost / 0.002) - 0.32 * smoothstep01(0.28, 0.88, rainIntensity),
    0.14,
    1.0,
  );

  // Golden sunrise/sunset warmth peaks around low positive sun altitude (-3°..+12°).
  const warmGlow =
    smoothstep01(-4, 1.5, sunAltDeg) *
    (1 - smoothstep01(9, 20, sunAltDeg)) *
    (1 - 0.55 * rainIntensity);

  if (out) {
    out.density = density;
    out.baseY = baseY;
    out.scaleH = scaleH;
    out.seaSuppress = seaSuppress;
    out.warmGlow = warmGlow;
    return out;
  }
  return { density, baseY, scaleH, seaSuppress, warmGlow };
}

/**
 * Compute linear HDR valley mist base color synchronized to the active Kyoto sky & light look.
 * Stays warm peach-ivory at dawn, silver-mist under rain/overcast, and deep blue-slate at night.
 */
export function computeValleyMistColor(
  horizon: THREE.Color,
  glow: THREE.Color,
  sunLight: THREE.Color,
  city: number,
  warmGlow: number,
  out: THREE.Color,
): THREE.Color {
  const night = clamp01(Number.isFinite(city) ? city : 0);
  const warm = clamp01(Number.isFinite(warmGlow) ? warmGlow : 0);
  const dayGain = 0.86 - 0.42 * night;
  const r = horizon.r * dayGain + glow.r * (0.16 * warm) + sunLight.r * (0.045 * (1 - night));
  const g = horizon.g * dayGain + glow.g * (0.13 * warm) + sunLight.g * (0.042 * (1 - night));
  const b = horizon.b * dayGain + glow.b * (0.09 * warm) + sunLight.b * (0.038 * (1 - night));

  // Softly compress peak radiance below bloom knee (0.86) so sea-of-clouds glows cleanly without whiteout.
  const peak = Math.max(r, g, b, 1e-6);
  const cap = 0.72 + 0.14 * warm * (1 - night);
  const scale = peak > cap ? (cap + 0.14 * (1 - Math.exp(-(peak - cap) * 2.0))) / peak : 1.0;

  // Subtle cool-indigo night floor + faint warm basin bounce so twilight/night valley mist never crushes to pure black.
  const nightLift = night * 0.018;
  out.setRGB(
    Math.max(0, r * scale + nightLift * 0.9),
    Math.max(0, g * scale + nightLift * 1.05),
    Math.max(0, b * scale + nightLift * 1.45),
  );
  return out;
}

/**
 * Analytical height-integrated basin/valley mist (朝霧・雲海) for fragment shaders.
 * Include AFTER `ENV_GLSL`.
 * - Zero raymarch loops (exact closed-form vertical exponential integral, overflow-safe from 0 m to 15 km altitude).
 * - Early-outs at `uValleyMist.x <= 1e-5` (0 ALU overhead during clear midday).
 * - Zero `discard`, zero `dFdx`/`dFdy`, zero `pow()` UB.
 * - Periodic 2048 m billowing noise locked to `uValleyMistOrigin` so nationwide floating-origin rebases never jump.
 */
export const VALLEY_MIST_GLSL = /* glsl */ `
#ifndef KUAS_VALLEY_MIST_GLSL
#define KUAS_VALLEY_MIST_GLSL
uniform vec4 uValleyMist;        // x: density (1/m), y: baseY (m ASL), z: scaleH (m), w: seaSuppress (0..1)
uniform vec3 uValleyMistColor;   // linear HDR mist tint
#ifndef KUAS_VALLEY_MIST_ORIGIN
#define KUAS_VALLEY_MIST_ORIGIN
uniform vec2 uValleyMistOrigin;  // floating-origin mod 2048 m offset
#endif

float valleyMistPeriodicNoise(vec2 p, float period) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 i00 = mod(i, period);
  vec2 i10 = mod(i + vec2(1.0, 0.0), period);
  vec2 i01 = mod(i + vec2(0.0, 1.0), period);
  vec2 i11 = mod(i + vec2(1.0, 1.0), period);
  return mix(
    mix(hash12(i00), hash12(i10), u.x),
    mix(hash12(i01), hash12(i11), u.x),
    u.y
  );
}

float valleyMistBillow(vec2 worldXZ) {
  vec2 drift = vec2(uTime * 2.2, uTime * 1.15);
  vec2 q = mod(worldXZ + drift, 2048.0);
  // Exact integer periods over 2048 m (4 -> 512 m cloud banks, 12 -> 170.7 m wispy tendrils)
  float n1 = valleyMistPeriodicNoise(q * (4.0 / 2048.0), 4.0);
  float n2 = valleyMistPeriodicNoise(q * (12.0 / 2048.0) + vec2(3.7, 7.1), 12.0);
  return 0.72 + 0.56 * (n1 * 0.68 + n2 * 0.32);
}

float valleyMistTau(vec3 wp) {
  if (uValleyMist.x <= 1e-5) return 0.0;
  vec3 d = wp - cameraPosition;
  float dist = length(d);
  float nearFade = smoothstep(32.0, 210.0, dist);
  if (nearFade <= 0.001) return 0.0;

  float H = max(uValleyMist.z, 12.0);
  // During planar reflection passes cameraPosition.y is mirrored below the lake plane;
  // abs(cameraPosition.y - baseY) recovers true altitude above the valley floor without extra uniforms.
  float y0 = uReflectPass > 0.5
    ? max(abs(cameraPosition.y - uValleyMist.y), 18.0)
    : max(cameraPosition.y - uValleyMist.y, -0.35 * H);
  float y1 = max(wp.y - uValleyMist.y, -0.35 * H);
  float yMin = min(y0, y1);
  float yMax = max(y0, y1);
  // Early-out for high mountain peaks & skyward surfaces completely above the mist shelf.
  if (yMin > H * 7.5) return 0.0;

  float delta = (yMax - yMin) / H;
  float seg = delta < 0.02
    ? (1.0 - 0.5 * delta + (delta * delta) * 0.1666667)
    : ((1.0 - exp(-min(delta, 40.0))) / delta);
  float slab = exp(-clamp(yMin / H, -1.2, 40.0)) * seg;

  float seaKeep = 1.0 - uValleyMist.w * (1.0 - smoothstep(1.5, 11.0, wp.y));
  float effDist = min(dist, 22000.0);
  vec2 sampleXZ = mix(cameraPosition.xz, wp.xz, y1 < y0 ? 0.85 : 0.25) + uValleyMistOrigin;
  float billow = valleyMistBillow(sampleXZ);

  float reflScale = uReflectPass > 0.5 ? 0.55 : 1.0;
  float tau = uValleyMist.x * effDist * slab * nearFade * seaKeep * billow * reflScale;
  return min(tau, 2.35);
}

float valleyMistTransmittance(vec3 wp) {
  if (uValleyMist.x <= 1e-5) return 1.0;
  return exp(-valleyMistTau(wp));
}

vec3 valleyMistColorAt(vec3 wp) {
  vec3 d = wp - cameraPosition;
  vec3 dir = d * inversesqrt(max(dot(d, d), 1e-6));
  float cosSun = max(dot(dir, uSunDir), 0.0);
  float fwd = cosSun * cosSun * cosSun;
  float sunVis = smoothstep(-0.04, 0.14, uSunDir.y) * (1.0 - 0.85 * uCity);
  return uValleyMistColor + (uGlow * 0.24 + uSunLight * 0.08) * (fwd * sunVis);
}

vec3 applyValleyMist(vec3 col, vec3 wp) {
  if (uValleyMist.x <= 1e-5) return col;
  float tau = valleyMistTau(wp);
  if (tau <= 1e-4) return col;
  return mix(valleyMistColorAt(wp), col, exp(-tau));
}

vec3 applyValleyMistEmit(vec3 hazedCol, vec3 emit, vec3 wp) {
  if (uValleyMist.x <= 1e-5) return hazedCol;
  float tau = valleyMistTau(wp);
  if (tau <= 1e-4) return hazedCol;
  float tr = exp(-tau);
  // Preserve warm self-emissive town lights & lanterns glowing gently through valley mist.
  return mix(valleyMistColorAt(wp), hazedCol, tr) + emit * ((1.0 - tr) * 0.34);
}
#endif
`;

/**
 * Unified upward-normal rain darkening, moisture saturation & wet sky Fresnel sheen for
 * roofs, walls, bridges, landmarks, and terrain across Kyoto, Kansai, and nationwide.
 * Include AFTER `ENV_GLSL` (and `VALLEY_MIST_GLSL` when both are used).
 * - Zero `discard`, zero `dFdx`/`dFdy`, zero `pow()` UB.
 * - Early-outs at `uWetness <= 0.004` (0 ALU overhead in dry weather!).
 * - Suppresses wetness smoothly under winter snow (`uSnow * uSnowLatScale`) so Okinawa winter
 *   rain stays wet while snow-blanketed northern/Kyoto roofs stay crisp matte snow.
 * - Detects green foliage so trees/hills get rich damp darkening without plastic roof gloss.
 */
export const SURFACE_WEATHER_GLSL = /* glsl */ `
#ifndef KUAS_SURFACE_WEATHER_GLSL
#define KUAS_SURFACE_WEATHER_GLSL
#ifndef KUAS_UNIFORM_WETNESS
#define KUAS_UNIFORM_WETNESS
uniform float uWetness;
uniform float uRainIntensity;
#endif
#ifndef KUAS_VALLEY_MIST_ORIGIN
#define KUAS_VALLEY_MIST_ORIGIN
uniform vec2 uValleyMistOrigin;
#endif

float surfaceWetMottle(vec2 worldXZ) {
  vec2 q = mod(worldXZ, 2048.0);
  vec2 p = q * (128.0 / 2048.0);
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 i00 = mod(i, 128.0);
  vec2 i10 = mod(i + vec2(1.0, 0.0), 128.0);
  vec2 i01 = mod(i + vec2(0.0, 1.0), 128.0);
  vec2 i11 = mod(i + vec2(1.0, 1.0), 128.0);
  return mix(
    mix(hash12(i00), hash12(i10), u.x),
    mix(hash12(i01), hash12(i11), u.x),
    u.y
  );
}

vec3 applySurfaceRainWeather(vec3 lit, vec3 albedo, vec3 n, vec3 wp, float sh, float snowCov) {
  if (uWetness <= 0.004) return lit;
  float upN = smoothstep(0.48, 0.94, n.y);
  float altSnowGate = smoothstep(uSnowAltFloor - 40.0, uSnowAltFloor + 180.0, wp.y);
  float snowSup = 1.0 - clamp(max(snowCov, uSnow * uSnowLatScale * upN * altSnowGate * 0.72), 0.0, 1.0);
  float wet = clamp(uWetness, 0.0, 1.0) * snowSup;
  if (wet <= 0.004) return lit;

  // Rain darkening: upward-facing roofs, stone decks, timber & soil darken strongly (~26-30%);
  // rain-streaked vertical walls darken subtly (~10%).
  float dampDark = 1.0 - wet * mix(0.10, 0.28, upN);
  vec3 res = lit * dampDark;

  // Subtle wet sky Fresnel sheen on dielectric roofs/walls (suppressed on rough green foliage).
  float foliage = smoothstep(0.014, 0.058, albedo.g - max(albedo.r, albedo.b * 0.95));
  float glossMask = wet * (1.0 - 0.84 * foliage) * mix(0.24, 1.0, upN);
  if (glossMask <= 0.005) return res;

  vec3 toCam = cameraPosition - wp;
  float camDist2 = dot(toCam, toCam);
  float farGlossFade = 1.0 - smoothstep(1400.0 * 1400.0, 6400.0 * 6400.0, camDist2);
  vec3 viewDir = toCam * inversesqrt(max(camDist2, 1e-6));
  float ndv = clamp(dot(n, viewDir), 0.0, 1.0);
  float omv = 1.0 - ndv;
  float omv2 = omv * omv;
  float fres = 0.035 + 0.965 * (omv2 * omv2 * omv);

  // Subtle organic rooftop dampness variation (~16 m cells, faded far away)
  float mottle = mix(0.82, 0.62 + 0.72 * surfaceWetMottle(wp.xz + uValleyMistOrigin), farGlossFade);
  vec3 refl = reflect(-viewDir, n);
  float rh = clamp(refl.y, 0.0, 1.0);
  vec3 skyEnv = mix(uHorizon, mix(uMid, uZenith, smoothstep(0.18, 0.72, rh)), smoothstep(0.0, 0.42, rh));
  float skyVis = (0.48 + 0.52 * sh) * mix(1.0, 0.42, uCity);
  vec3 spec = skyEnv * (fres * (0.11 + 0.20 * upN) * glossMask * mottle * skyVis);

  // Guarded sun/moon specular wet roof glint (zero pow() UB, zero normalize(0))
  vec3 hRaw = uSunDir + viewDir;
  float h2 = dot(hRaw, hRaw);
  if (h2 > 1e-6 && uSunDir.y > 0.01 && sh > 0.05) {
    float ndh = max(dot(n, hRaw * inversesqrt(h2)), 0.0);
    float ndh2 = ndh * ndh;
    float ndh4 = ndh2 * ndh2;
    float ndh16 = (ndh4 * ndh4) * (ndh4 * ndh4);
    spec += uSunLight * (ndh16 * 0.22 * sh * glossMask * mottle * upN);
  }
  if (uCity > 0.05 && uMoonDir.y > 0.02) {
    vec3 hmRaw = uMoonDir + viewDir;
    float hm2 = dot(hmRaw, hmRaw);
    if (hm2 > 1e-6) {
      float mndh = max(dot(n, hmRaw * inversesqrt(hm2)), 0.0);
      float m2 = mndh * mndh;
      float m4 = m2 * m2;
      float m16 = (m4 * m4) * (m4 * m4);
      spec += uMoonLight * (m16 * 0.35 * glossMask * mottle * upN);
    }
  }

  // Keep wet roof specular under bloom whiteout threshold
  float spPeak = max(max(spec.r, spec.g), spec.b);
  if (spPeak > 0.48) spec *= 0.48 / spPeak;
  return res + spec;
}
#endif
`;
