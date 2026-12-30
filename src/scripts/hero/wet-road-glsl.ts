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
  transitioning: boolean;
}

export function createWetnessState(): WetnessState {
  return { wetness: 0, rainIntensity: 0, rainbow: 0, transitioning: false };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep01(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

const SNAP_EPS = 0.0025;

/**
 * Advance physical ground wetness (`uWetness`), live rain intensity (`uRainIntensity`),
 * and anti-solar post-rain / sunshower double-rainbow intensity (`uRainbow`).
 *
 * - Wetting ramps quickly (~5.5 s) while drying decays slowly (~24 s), leaving authentic
 *   glossy wet streets & a lingering post-rain double rainbow when sun emerges after rain.
 * - Heavy fog/mist gently dampens pavement (`~0.22`).
 * - Rainbows require direct sunlight (`sunDim` > ~0.35 and broken low-cloud cover < ~0.55)
 *   so solid overcast `rain` / `storm` presets stay rainbow-free while sunshowers & post-rain
 *   clearing bloom naturally.
 * - Converges cleanly to exact target within `SNAP_EPS` so `transitioning` is dt-independent
 *   and never oscillates 60 Hz <-> 15 Hz idle pacing.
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
  sunDim = 1,
): WetnessState {
  const rain = Number.isFinite(rainIntensity) ? clamp01(rainIntensity) : 0;
  const fog = Number.isFinite(fogDensity) ? Math.max(0, fogDensity) : 0;
  const sunY = Number.isFinite(sunDirY) ? sunDirY : 0;
  const cover = Number.isFinite(cloudCover) ? clamp01(cloudCover) : 0;
  const storm = Number.isFinite(stormIntensity) ? clamp01(stormIntensity) : 0;
  const safeSunDim = Number.isFinite(sunDim) ? clamp01(sunDim) : 1;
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
  if (Math.abs(wetTarget - state.wetness) <= SNAP_EPS) state.wetness = wetTarget;
  if (Math.abs(rain - state.rainIntensity) <= SNAP_EPS) state.rainIntensity = rain;

  // Physical rainbow window: sun between ~1.2 deg and ~42 deg elevation, with direct sun breaking through clouds
  const sunWindow = smoothstep01(0.02, 0.10, sunY) * (1 - smoothstep01(0.56, 0.70, sunY));
  const sunVisibility = smoothstep01(0.35, 0.72, safeSunDim) * (1 - smoothstep01(0.46, 0.57, cover));
  // Light sunshower (broken clouds + light/moderate rain, never heavy overcast rain or storm)
  const sunshower =
    smoothstep01(0.06, 0.24, rain) *
    (1 - smoothstep01(0.42, 0.62, rain)) *
    (1 - smoothstep01(0.30, 0.75, storm)) *
    sunVisibility;
  // Post-rain clearing: wet streets while rain eases and sun breaks out
  const postRain =
    smoothstep01(0.14, 0.55, state.wetness) *
    (1 - smoothstep01(0.02, 0.20, rain)) *
    sunVisibility;
  const bowTarget = clamp01(Math.max(sunshower * 0.88, postRain * 0.95) * sunWindow);

  if (snap) {
    state.rainbow = bowTarget;
  } else if (safeDt > 0) {
    const kBow = 1 - Math.exp(-safeDt / (bowTarget >= state.rainbow ? 3.0 : 6.0));
    state.rainbow = clamp01(state.rainbow + (bowTarget - state.rainbow) * kBow);
  }
  if (Math.abs(bowTarget - state.rainbow) <= SNAP_EPS) state.rainbow = bowTarget;

  state.transitioning =
    !snap &&
    (state.wetness !== wetTarget || state.rainIntensity !== rain || state.rainbow !== bowTarget);

  return state;
}

/**
 * Shared GLSL helper for rain-wet reflective asphalt, organic puddles, animated raindrop ripples,
 * and nocturnal wet-road streetlamp reflections.
 * Include AFTER `ENV_GLSL`. Uses zero `dFdx`/`dFdy`, zero `discard`, and zero `pow(negative)`.
 * All noise/ripple frequencies divide 2048.0 cleanly with periodic wrap so floating-origin
 * nationwide tiles (`mod(vGridXZ, 2048.0)`) exhibit zero rebase pop or latitude drift.
 * Early-outs immediately at `uWetness <= 0.004` (0 ALU overhead on dry days!).
 */
export const WET_ROAD_GLSL = /* glsl */ `
#ifndef KUAS_UNIFORM_WETNESS
#define KUAS_UNIFORM_WETNESS
uniform float uWetness;
uniform float uRainIntensity;
#endif

/** Tileable periodic value noise wrapping seamlessly every period grid cells. */
float wetPeriodicNoise(vec2 p, float period) {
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

/**
 * Compute analytical raindrop ripple normal perturbation (dx, dz) inside puddles close to camera.
 * Evaluates 2 staggered periodic drop grids (2.0 m & 4.0 m — exact divisors of 2048 m).
 * Max center offset (0.12) + max ring radius (0.34) = 0.46 < 0.50 guarantees zero square-cell clipping.
 */
vec2 rainRippleGrad(vec2 xz, float fp, float rainAmt) {
  float rippleFade = (1.0 - smoothstep(0.14, 0.72, fp)) * smoothstep(0.03, 0.25, rainAmt);
  if (rippleFade <= 0.005) return vec2(0.0);

  vec2 grad = vec2(0.0);
  // Layer 1: 2.0 m drop cells (period 1024 across 2048 m)
  vec2 p1 = xz * 0.5;
  vec2 c1 = mod(floor(p1), 1024.0);
  vec2 f1 = fract(p1) - 0.5;
  float h1 = hash12(c1 + vec2(3.7, 11.3));
  vec2 off1 = (vec2(h1, fract(h1 * 7.13)) - 0.5) * 0.24;
  vec2 d1 = f1 - off1;
  float r1 = length(d1);
  float age1 = fract(uTime * 1.15 + h1 * 4.7);
  float ringR1 = age1 * 0.34;
  float dr1 = r1 - ringR1;
  float edge1 = 1.0 - smoothstep(0.40, 0.49, max(abs(f1.x), abs(f1.y)));
  float env1 = exp(-dr1 * dr1 * 260.0) * (1.0 - age1) * smoothstep(0.02, 0.10, age1) * edge1;
  float wave1 = cos(dr1 * 48.0) * env1;
  grad += (d1 / max(r1, 0.015)) * wave1 * 0.22;

  // Layer 2: 4.0 m offset drop cells (period 512 across 2048 m)
  vec2 p2 = xz * 0.25 + vec2(17.1, 9.4);
  vec2 c2 = mod(floor(p2), 512.0);
  vec2 f2 = fract(p2) - 0.5;
  float h2 = hash12(c2 + vec2(19.3, 5.1));
  vec2 off2 = (vec2(h2, fract(h2 * 5.71)) - 0.5) * 0.24;
  vec2 d2 = f2 - off2;
  float r2 = length(d2);
  float age2 = fract(uTime * 0.90 + h2 * 6.3 + 0.5);
  float ringR2 = age2 * 0.34;
  float dr2 = r2 - ringR2;
  float edge2 = 1.0 - smoothstep(0.40, 0.49, max(abs(f2.x), abs(f2.y)));
  float env2 = exp(-dr2 * dr2 * 220.0) * (1.0 - age2) * smoothstep(0.02, 0.12, age2) * edge2;
  float wave2 = cos(dr2 * 42.0) * env2;
  grad += (d2 / max(r2, 0.015)) * wave2 * 0.18;

  return grad * rippleFade;
}

/**
 * Evaluate rain-wet darkened asphalt albedo + energy-conserving puddle Fresnel sky reflection +
 * direct sun sheen + nocturnal wet-road streetlamp streaks.
 * - roadMask: 0..1 coverage on paved roads/sidewalks (0 on grass/roofs).
 * - curbBias: 0..1 extra puddle pooling near road gutters/curbs.
 * - nightGlow: local nocturnal light radiance (already scaled by uCity) reflected onto wet lanes.
 */
vec3 applyWetRoadShading(
  vec3 litCol,
  vec3 n,
  vec3 wp,
  vec2 worldXZ,
  float sh,
  float fp,
  float roadMask,
  float curbBias,
  vec3 nightGlow
) {
  // Respect latitude-aware snow accumulation so Okinawa winter rain stays wet while snowy Kyoto/Hokkaido stay snow-capped
  float snowSuppress = 1.0 - smoothstep(0.18, 0.72, uSnow * uSnowLatScale);
  float wet = clamp(uWetness, 0.0, 1.0) * clamp(roadMask, 0.0, 1.0) * snowSuppress;
  if (wet <= 0.004) return litCol;

  // Smooth distance damping keeps distant cityscapes natural without sub-pixel noise sparkles
  float detailFade = 1.0 - smoothstep(1.2, 10.0, fp);
  float distFade = 1.0 - smoothstep(1200.0, 4600.0, length(wp - cameraPosition));
  if (distFade <= 0.004) return litCol;

  // Organic multi-scale periodic puddle patches (periods 128 & 384 divide 2048 m cleanly)
  float pN0 = wetPeriodicNoise(worldXZ * 0.0625 + vec2(4.2, 8.7), 128.0);
  float pN1 = wetPeriodicNoise(worldXZ * 0.1875 - vec2(11.3, 3.1), 384.0);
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

  // Energy-conserving mirror sky dome reflection + analytic vertical urban canyon building silhouette reflection
  // in wet road mirrors & puddles (periodic over 2048 m so nationwide floating-origin tiles never seam).
  vec3 reflDir = reflect(-viewDir, nWet);
  vec3 skyRefl = skyColor(vec3(reflDir.x, max(reflDir.y, 0.02), reflDir.z));
  float canyonGraz = (1.0 - smoothstep(0.04, 0.34, max(reflDir.y, 0.0))) * detailFade;
  if (canyonGraz > 0.01) {
    // Vertical building bay modulation mirrored down wet avenue surfaces (Kyobashi / Shijo after-rain sheen)
    // Period 64.0 divides both bayCoord.x (+256) and bayCoord.y (+-64) per 2048 m floating-origin wrap cleanly.
    vec2 bayCoord = vec2(worldXZ.x * 0.125 + worldXZ.y * 0.125, worldXZ.x * 0.03125 - worldXZ.y * 0.03125);
    float bayVar = wetPeriodicNoise(bayCoord + rip * 4.0, 64.0);
    float bayBand = smoothstep(0.28, 0.78, bayVar);
    vec3 dayFacadeRefl = mix(uHorizon * 0.36 + vec3(0.05, 0.06, 0.08), uHorizon * 0.62 + vec3(0.11, 0.10, 0.09), bayBand);
    vec3 duskTint = mix(dayFacadeRefl, vec3(0.04, 0.05, 0.08), uCity);
    skyRefl = mix(skyRefl, duskTint, canyonGraz * mix(0.26, 0.56, curbBias) * mix(0.45, 0.85, puddle));
  }
  float reflStrength = wet * mix(0.20, 0.80, puddle) * mix(0.58, 1.0, sh) * distFade;
  outCol = mix(outCol, skyRefl * mix(0.92, 1.05, puddle), clamp(fres * reflStrength, 0.0, 0.80));

  // Crisp solar specular glint across wet asphalt & puddles (guarded against antiparallel normalize(0))
  float glossPow = mix(18.0, 96.0, puddle * detailFade);
  if (uSunDir.y > 0.01 && sh > 0.05) {
    vec3 hv = uSunDir + viewDir;
    float hv2 = dot(hv, hv);
    if (hv2 > 1e-6) {
      vec3 hSun = hv * inversesqrt(hv2);
      float ndh = clamp(dot(nWet, hSun), 0.0, 1.0);
      float spec = exp(log(max(ndh, 1e-4)) * glossPow);
      outCol += uSunLight * (spec * sh * wet * mix(0.20, 0.76, puddle) * distFade);
    }
  }
  if (uCity > 0.02 || dot(nightGlow, nightGlow) > 1e-5) {
    // Grazing warm nocturnal light streaks + vertical storefront/signage reflections across wet asphalt & puddles.
    // nightGlow is already in scene linear radiance (uCity-scaled by caller), never double-attenuated.
    float streakGraz = smoothstep(0.02, 0.82, omv);
    float streakMicro = 0.70 + 0.30 * wetPeriodicNoise(worldXZ * 0.5 + rip * 8.0, 1024.0);
    // Elongated storefront window & urban neon color pools along wet curbs (restrained below bloom blowout)
    float shopBand = wetPeriodicNoise(worldXZ * 0.125 + rip * 6.0, 256.0);
    float shopTone = wetPeriodicNoise(worldXZ * 0.0625 + vec2(31.0, 17.0), 128.0);
    vec3 storeColor = mix(
      vec3(1.00, 0.62, 0.24),
      mix(vec3(0.42, 0.76, 0.96), vec3(0.96, 0.44, 0.52), smoothstep(0.55, 0.88, shopTone)),
      smoothstep(0.62, 0.86, shopBand) * 0.42
    );
    float localNight = smoothstep(0.004, 0.055, dot(nightGlow, vec3(0.3333)));
    float storeMask = smoothstep(0.42, 0.82, shopBand) * (0.35 + 0.65 * curbBias) * detailFade * uCity * localNight;
    vec3 cityReflBase = vec3(1.0, 0.66, 0.30) * (0.075 * uCity) + storeColor * (0.14 * storeMask) + nightGlow * 1.48;
    outCol += cityReflBase * (wet * mix(0.32, 1.0, puddle) * (0.28 + 0.72 * streakGraz) * streakMicro * distFade);
  }

  return outCol;
}
`;
