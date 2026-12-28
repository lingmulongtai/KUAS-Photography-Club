/**
 * Zero-draw-call rain-wet reflective asphalt, organic puddles, raindrop ripple normals,
 * and post-rain rainbow/wetness physical state integrator.
 *
 * Kept strictly separate from `ENV_GLSL` so the legacy `clouds.ts` (`v2 = false`)
 * fragment shader stays 100% SHA-256 byte-identical.
 */

export interface WetnessState {
  wetness: number;
  rainIntensity: number;
  rainbow: number;
}

export function createWetnessState(): WetnessState {
  return { wetness: 0, rainIntensity: 0, rainbow: 0 };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep01(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/**
 * Advance physical ground wetness (`uWetness`), live rain intensity (`uRainIntensity`),
 * and anti-solar post-rain / sunshower double-rainbow intensity (`uRainbow`).
 *
 * - Wetting ramps quickly (~5.5 s) while drying decays slowly (~24 s), leaving authentic
 *   glossy wet streets & a lingering post-rain double rainbow when sun emerges after rain.
 * - Heavy fog/mist gently dampens pavement (`~0.18`).
 * - Snaps immediately when `snap === true` (initial preset load or `reducedMotion`).
 */
export function stepWetnessAndRainbow(
  state: WetnessState,
  rainIntensity: number,
  fogDensity: number,
  sunDirY: number,
  cloudCover: number,
  stormIntensity: number,
  dt: number,
  snap = false,
): WetnessState {
  const rain = Number.isFinite(rainIntensity) ? clamp01(rainIntensity) : 0;
  const fog = Number.isFinite(fogDensity) ? Math.max(0, fogDensity) : 0;
  const sunY = Number.isFinite(sunDirY) ? sunDirY : 0;
  const cover = Number.isFinite(cloudCover) ? clamp01(cloudCover) : 0;
  const storm = Number.isFinite(stormIntensity) ? clamp01(stormIntensity) : 0;
  const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.25, dt) : 0;

  const mistDamp = smoothstep01(5.8e-5, 8.2e-5, fog) * 0.22;
  const wetTarget = rain > 0.01 ? clamp01(0.45 + 0.55 * rain) : mistDamp;

  if (snap) {
    state.wetness = wetTarget;
    state.rainIntensity = rain;
  } else if (safeDt > 0) {
    const tau = wetTarget >= state.wetness ? 5.5 : 24.0;
    const k = 1 - Math.exp(-safeDt / tau);
    state.wetness = clamp01(state.wetness + (wetTarget - state.wetness) * k);
    const kRain = 1 - Math.exp(-safeDt / 1.8);
    state.rainIntensity = clamp01(state.rainIntensity + (rain - state.rainIntensity) * kRain);
  }

  // Physical rainbow window: sun between ~1.2 deg and ~42 deg elevation (42 deg primary arc touches horizon at 42 deg sun)
  const sunWindow = smoothstep01(0.02, 0.10, sunY) * (1 - smoothstep01(0.56, 0.70, sunY));
  // Active sunshower (light-to-moderate rain with broken clouds) OR post-rain sun emerging over wet ground
  const sunshower = smoothstep01(0.08, 0.45, rain) * (1 - smoothstep01(0.50, 0.90, storm)) * (1 - smoothstep01(0.62, 0.86, cover));
  const postRain = smoothstep01(0.14, 0.55, state.wetness) * (1 - smoothstep01(0.02, 0.22, rain)) * (1 - smoothstep01(0.58, 0.85, cover));
  const bowTarget = clamp01(Math.max(sunshower * 0.88, postRain * 0.95) * sunWindow);

  if (snap) {
    state.rainbow = bowTarget;
  } else if (safeDt > 0) {
    const kBow = 1 - Math.exp(-safeDt / (bowTarget >= state.rainbow ? 3.0 : 6.0));
    state.rainbow = clamp01(state.rainbow + (bowTarget - state.rainbow) * kBow);
  }

  return state;
}

/**
 * Shared GLSL helper for rain-wet reflective asphalt, organic puddles, animated raindrop ripples,
 * and nocturnal wet-road streetlamp reflections.
 * Include AFTER `ENV_GLSL`. Uses zero `dFdx`/`dFdy`, zero `discard`, and zero `pow(negative)`.
 * Early-outs immediately at `uWetness <= 0.004` (0 ALU overhead on dry days!).
 */
export const WET_ROAD_GLSL = /* glsl */ `
uniform float uWetness;
uniform float uRainIntensity;

/**
 * Compute analytical raindrop ripple normal perturbation (dx, dz) inside puddles close to camera.
 * Evaluates 2 staggered periodic drop grids (2.4 m & 3.6 m) with smooth fade-out before sub-pixel aliasing.
 */
vec2 rainRippleGrad(vec2 xz, float fp, float rainAmt) {
  float rippleFade = (1.0 - smoothstep(0.14, 0.72, fp)) * smoothstep(0.03, 0.25, rainAmt);
  if (rippleFade <= 0.005) return vec2(0.0);

  vec2 grad = vec2(0.0);
  // Layer 1: 2.4 m drop cells
  vec2 p1 = xz * 0.42;
  vec2 c1 = floor(p1);
  vec2 f1 = fract(p1) - 0.5;
  float h1 = hash12(c1 + vec2(3.7, 11.3));
  vec2 off1 = (vec2(h1, fract(h1 * 7.13)) - 0.5) * 0.44;
  vec2 d1 = f1 - off1;
  float r1 = length(d1);
  float age1 = fract(uTime * 1.15 + h1 * 4.7);
  float ringR1 = age1 * 0.44;
  float dr1 = r1 - ringR1;
  float env1 = exp(-dr1 * dr1 * 210.0) * (1.0 - age1) * smoothstep(0.02, 0.10, age1);
  float wave1 = cos(dr1 * 42.0) * env1;
  grad += (d1 / max(r1, 0.015)) * wave1 * 0.22;

  // Layer 2: 3.6 m offset drop cells
  vec2 p2 = xz * 0.28 + vec2(17.1, 9.4);
  vec2 c2 = floor(p2);
  vec2 f2 = fract(p2) - 0.5;
  float h2 = hash12(c2 + vec2(19.3, 5.1));
  vec2 off2 = (vec2(h2, fract(h2 * 5.71)) - 0.5) * 0.46;
  vec2 d2 = f2 - off2;
  float r2 = length(d2);
  float age2 = fract(uTime * 0.92 + h2 * 6.3 + 0.5);
  float ringR2 = age2 * 0.46;
  float dr2 = r2 - ringR2;
  float env2 = exp(-dr2 * dr2 * 180.0) * (1.0 - age2) * smoothstep(0.02, 0.12, age2);
  float wave2 = cos(dr2 * 38.0) * env2;
  grad += (d2 / max(r2, 0.015)) * wave2 * 0.18;

  return grad * rippleFade;
}

/**
 * Evaluate rain-wet darkened asphalt albedo + glossy puddle Fresnel sky reflection +
 * direct sun/moon sheen + vertical night streetlamp streaks.
 * - roadMask: 0..1 coverage on paved roads/sidewalks (0 on grass/roofs).
 * - curbBias: 0..1 extra puddle pooling near road gutters/curbs.
 * - nightGlow: local nocturnal light color (streetlamps / headlights) reflected onto wet lanes.
 */
vec3 applyWetRoadShading(
  vec3 litCol,
  vec3 baseAlbedo,
  vec3 n,
  vec3 wp,
  vec2 worldXZ,
  float sh,
  float fp,
  float roadMask,
  float curbBias,
  vec3 nightGlow
) {
  float wet = clamp(uWetness, 0.0, 1.0) * clamp(roadMask, 0.0, 1.0) * (1.0 - smoothstep(0.18, 0.72, uSnow));
  if (wet <= 0.004) return litCol;

  // Smooth distance damping keeps distant cityscapes natural without sub-pixel noise sparkles
  float detailFade = 1.0 - smoothstep(1.2, 10.0, fp);
  float distFade = 1.0 - smoothstep(1200.0, 4600.0, length(wp - cameraPosition));
  if (distFade <= 0.004) return litCol;

  // Organic multi-scale puddle patches (higher probability along curbs & depressions)
  float pN0 = vnoise(worldXZ * 0.055 + vec2(4.2, 8.7));
  float pN1 = vnoise(worldXZ * 0.16 - vec2(11.3, 3.1));
  float pField = pN0 * 0.68 + pN1 * 0.32 + curbBias * 0.24 + (wet - 0.5) * 0.26;
  float puddle = smoothstep(0.46, 0.70, pField) * wet * mix(0.35, 1.0, detailFade);

  // Darken porous wet asphalt & stone (wetness increases internal absorption before specular Fresnel)
  float darken = wet * mix(0.26, 0.48, puddle);
  vec3 outCol = litCol * (1.0 - darken * distFade);

  // Perturb mirror normal with fine raindrop ripples inside puddles
  vec2 rip = puddle > 0.02 ? rainRippleGrad(worldXZ, fp, uRainIntensity) * puddle : vec2(0.0);
  vec3 nWet = normalize(n + vec3(rip.x, 0.0, rip.y));

  vec3 toCam = cameraPosition - wp;
  vec3 viewDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
  float ndv = clamp(dot(nWet, viewDir), 0.0, 1.0);
  float omv = 1.0 - ndv;
  float omv2 = omv * omv;
  float fres = 0.035 + 0.965 * (omv2 * omv2 * omv);

  // Mirror-like sky dome reflection in puddles & grazing wet sheen across damp lanes
  vec3 reflDir = reflect(-viewDir, nWet);
  vec3 skyRefl = skyColor(vec3(reflDir.x, max(reflDir.y, 0.02), reflDir.z));
  float reflStrength = wet * mix(0.16, 0.68, puddle) * mix(0.58, 1.0, sh) * distFade;
  outCol = mix(outCol, skyRefl * mix(0.90, 1.08, puddle), clamp(fres * reflStrength * 0.85, 0.0, 0.72));
  outCol += skyRefl * (fres * reflStrength * 0.32);

  // Crisp solar specular glint across wet asphalt & puddles
  float glossPow = mix(18.0, 96.0, puddle * detailFade);
  if (uSunDir.y > 0.01 && sh > 0.05) {
    vec3 hSun = normalize(uSunDir + viewDir);
    float ndh = clamp(dot(nWet, hSun), 0.0, 1.0);
    float spec = exp(log(max(ndh, 1e-4)) * glossPow);
    outCol += uSunLight * (spec * sh * wet * mix(0.20, 0.76, puddle) * distFade);
  }
  if (uCity > 0.02) {
    // Grazing warm nocturnal light streaks reflecting across wet asphalt & rain puddles
    float streakGraz = smoothstep(0.02, 0.80, omv);
    float streakMicro = 0.70 + 0.30 * vnoise(vec2(worldXZ.x * 0.45, worldXZ.y * 0.45) + rip * 9.0);
    vec3 cityReflBase = vec3(1.0, 0.66, 0.30) * 0.085 + nightGlow * 1.65;
    outCol += cityReflBase * (wet * mix(0.32, 1.0, puddle) * (0.28 + 0.72 * streakGraz) * streakMicro * uCity * distFade);
  }

  return outCol;
}
`;
