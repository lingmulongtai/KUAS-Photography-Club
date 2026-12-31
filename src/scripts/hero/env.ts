import * as THREE from 'three';
import { createWaterWakeUniforms } from './water-wake.ts';

/** Weather-map units per metre: one unit is about 9 km. Shared between volumetric clouds and ground shadows. */
export const WEATHER_SCALE = 0.00011;
const CLOUD_GRID = 1 / (96 * WEATHER_SCALE);

/** 1x1 zero column map bound before clouds.prepareField() runs so uCloudShadowColumns is always complete. */
export const EMPTY_CLOUD_COLUMNS = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

/** 1x1 zero RGBA texture bound before planar water reflections render. */
export const EMPTY_PLANAR_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

/** 1x1 zero R8 texture bound before city building heightfield is baked so uCityHeight is always complete. */
export const EMPTY_CITY_HEIGHT = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
})();

/** 1x1 neutral sRGB texture bound before procedural Japanese shopfront atlas initializes so uSignTex is always complete. */
export const EMPTY_SIGN_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([215, 208, 196, 255]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
})();

/**
 * Uniforms shared by every material in the hero scene.
 * Materials reference these same objects, so updating a value here updates the whole scene.
 */
export function createEnv() {
  return {
    uTime: { value: 0 },
    uSpring:{value:0},uSummer:{value:0},uAutumn:{value:0},uSnow:{value:0},
    /** Latitude-aware winter snow scaling (1.0 Kyoto/Kansai, 0.0 Okinawa <=28.5N, 1.35 Hokkaido >=42N). */
    uSnowLatScale: { value: 1.0 },
    /** Altitude floor (m ASL) where winter snow accumulation begins (90 m Kyoto, -80 m Hokkaido >=42N). */
    uSnowAltFloor: { value: 90.0 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
    uZenith: { value: new THREE.Color() },
    uMid: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    /** glow color × amount */
    uGlow: { value: new THREE.Color() },
    /** direct sunlight color × intensity (0 below the horizon) */
    uSunLight: { value: new THREE.Color() },
    /** moonlight color × intensity */
    uMoonLight: { value: new THREE.Color() },
    uCloudLight: { value: new THREE.Color() },
    uStars: { value: 0 },
    /** street lights, 0..1 */
    uCity: { value: 0 },
    /** share of windows lit */
    uLit: { value: 0.3 },
    /** hour of the shown day in Japan, 0..24 (opening hours of offices, museums and halls) */
    uClock: { value: 21 },
    /** pink band opposite the sun at twilight */
    uVenus: { value: 0 },
    /** haze: density at the basin floor (1/m) and how fast it thins with height (1/m) */
    uFogDensity: { value: 4.5e-5 },
    uFogFalloff: { value: 1 / 420 },
    uFogBase: { value: 40 },
    /** sun shadow map (see shadow.ts): a depth texture sampled with hardware comparison */
    uShadowMap: { value: null as THREE.Texture | null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowOn: { value: 0 },
    uShadowTexel: { value: new THREE.Vector2(1 / 4096, 1 / 4096) },
    /** size of one shadow texel in metres, for the normal offset */
    uShadowWorld: { value: 4 },
    uShadowBias: { value: 0.0002 },
    /** campus highlight, 0..1, and where the campus is */
    uHighlight: { value: 0 },
    uCampus: { value: new THREE.Vector2() },
    /** 1 while the detailed campus model stands in for the plain blocks */
    uCampusDetail: { value: 0 },
    /** building footprints for ambient occlusion (see building-occlusion.ts) */
    uBuilt: { value: null as THREE.Texture | null },
    uBuiltBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uBuiltOn: { value: 0 },
    /** metres per texel of uBuilt */
    uBuiltTexel: { value: 8 },
    uRegionBuiltBox: { value: new THREE.Vector4() },
    uRegionBuiltTexel: { value: 0 },
    /** Baked mipmapped R8 city building heightfield (0..uCityHeightMaxH m) for urban-canyon AO & shadow sweep. */
    uCityHeight: { value: EMPTY_CITY_HEIGHT as THREE.Texture },
    uCityHeightBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uCityHeightOn: { value: 0 },
    uCityHeightMaxH: { value: 180 },
    /** Procedural 512x512 Japanese 1F shopfront & signage atlas (see facade-signage.ts). */
    uSignTex: { value: EMPTY_SIGN_TEX as THREE.Texture },
    uSignTexOn: { value: 0 },
    /** Volumetric cloud shadow projection across terrain, buildings, trees and water. */
    uCloudShadowColumns: { value: EMPTY_CLOUD_COLUMNS as THREE.Texture },
    uCloudShadowAnchor: { value: new THREE.Vector2() },
    uCloudShadowEye: { value: new THREE.Vector2() },
    uCloudShadowReady: { value: 0 },
    uCloudShadowOn: { value: 0 },
    uCloudShadowStyle: { value: 0 },
    uCloudShadowCover: { value: 0.4 },
    uCloudShadowClear: { value: 0.6 },
    uCloudShadowBase: { value: 1400 },
    uCloudShadowTop: { value: 2400 },
    uCloudShadowAlto: { value: 0 },
    uCloudShadowOffset: { value: new THREE.Vector2() },
    uCloudShadowWind: { value: new THREE.Vector2() },
    uCloudShadowSun: { value: new THREE.Vector3(0, 1, 0) },
    uCloudShadowBlur: { value: new THREE.Vector2() },
    /** Live sky cloud wind (shared directly with clouds.uniforms.uWind so sun rays track visible clouds). */
    uCloudWind: { value: new THREE.Vector2() },
    /** Sky cloud motion blur vector from createCloudMotion() (weather-map units). */
    uSunRayBlur: { value: new THREE.Vector2() },
    /** 0..1 time-travel intensity used to gently soften and dim sun rays while time moves. */
    uSunRayMotion: { value: 0 },
    uSunbreak: { value: 0 },
    /** Hokkaido winter low-latitude aurora intensity, 0..1. */
    uAurora: { value: 0 },
    /** Ground rain-wetness (0..1, fast wet-up, slow post-rain dry-out) for glossy road & puddle reflections. */
    uWetness: { value: 0 },
    /** Active raindrop intensity (0..1) driving close-range concentric puddle ripples & distant virga shafts. */
    uRainIntensity: { value: 0 },
    /** Anti-solar post-rain / sunshower double-rainbow optical intensity (0..1). */
    uRainbow: { value: 0 },
    /** Active high-altitude cirrus coverage (0..1, synced from clouds.weather.cirrus) for 22-deg ice halo & sundogs. */
    uCirrus: { value: 0 },
    /** Analytical basin/valley morning & evening mist (x: density 1/m, y: baseY m ASL, z: scaleH m, w: seaSuppress). */
    uValleyMist: { value: new THREE.Vector4(0, 38, 44, 1) },
    /** Linear HDR tint for analytical basin/valley mist. */
    uValleyMistColor: { value: new THREE.Color(0.55, 0.58, 0.64) },
    /** Floating-origin mod 2048 m offset so periodic valley-mist billows stay world-locked nationwide. */
    uValleyMistOrigin: { value: new THREE.Vector2(0, 0) },
    /** 1 during planar water reflection pass, 0 otherwise. */
    uReflectPass: { value: 0 },
    uWaterSunVis: { value: 1 },
    uWaterSunOrigin: { value: new THREE.Vector2() },
    uPlanarTex: { value: EMPTY_PLANAR_TEX as THREE.Texture },
    uPlanarMix: { value: 0 },
    uPlanarPlaneY: { value: 0 },
    uPlanarTol: { value: 4.5 },
    uPlanarVP: { value: new THREE.Matrix4() },
    /** Spherical horizon fade radius shared by regional-ground and water sea shaders. */
    uGroundFar: { value: 92000 },
    /** Live ICAO PAPI reference eye (player airliner world position) and active toggle (0 = static scenic 2R/2W, 1 = live glide-slope PAPI). */
    uPapiEye: { value: new THREE.Vector3() },
    uPapiActive: { value: 0 },
    ...createWaterWakeUniforms(),
  };
}

export type Env = ReturnType<typeof createEnv>;

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Compute latitude-aware winter snow parameters across Japan:
 * - Okinawa (`<= 28.5°N`): `{ latScale: 0, altFloor: 90 }` (no snow on roofs, roads, landmarks, or runways)
 * - Kansai / Kyoto (`34.2°N..35.8°N`, including `35°N`): `{ latScale: 1, altFloor: 90 }` (100% Kyoto-identical)
 * - Hokkaido (`>= 42°N`): `{ latScale: 1.35, altFloor: -80 }` (full lowland accumulation at Sapporo's 26 m ASL)
 */
export function computeSnowLatitudeParams(latDeg: number): { latScale: number; altFloor: number } {
  if (!Number.isFinite(latDeg)) return { latScale: 1, altFloor: 90 };
  if (latDeg <= 28.5) return { latScale: 0, altFloor: 90 };
  if (latDeg >= 42.0) return { latScale: 1.35, altFloor: -80 };
  if (latDeg >= 34.2 && latDeg <= 35.8) return { latScale: 1, altFloor: 90 };
  if (latDeg < 34.2) {
    return { latScale: smoothstep01(28.5, 34.2, latDeg), altFloor: 90 };
  }
  const northT = smoothstep01(35.8, 42.0, latDeg);
  return {
    latScale: 1 + 0.35 * northT,
    altFloor: 90 - 170 * northT,
  };
}

/** Hash, value noise and fbm. */
export const NOISE_GLSL = /* glsl */ `
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash13(vec3 p3){ p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }

float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
vec3 vnoiseD(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  vec2 du = 6. * f * (1. - f);
  float a = hash12(i), b = hash12(i + vec2(1., 0.)), c = hash12(i + vec2(0., 1.)), d = hash12(i + vec2(1., 1.));
  float k1 = b - a, k2 = c - a, k3 = a - b - c + d;
  return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y, du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
}
float fbm(vec2 p){
  float a = .5, s = 0.;
  mat2 r = mat2(.8, -.6, .6, .8);
  for (int i = 0; i < 5; i++){ s += a * vnoise(p); p = r * p * 2.03 + 11.7; a *= .5; }
  return s;
}
`;

/** GLSL declarations for the shared uniforms plus sky, haze, shadow and lighting helpers. */
export const ENV_GLSL = /* glsl */ `
uniform float uTime;
uniform float uSpring;
uniform float uSummer;
uniform float uAutumn;
uniform float uSnow;
uniform float uSnowLatScale;
uniform float uSnowAltFloor;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uZenith;
uniform vec3 uMid;
uniform vec3 uHorizon;
uniform vec3 uGlow;
uniform vec3 uSunLight;
uniform vec3 uMoonLight;
uniform vec3 uCloudLight;
uniform float uStars;
uniform float uCity;
uniform float uLit;
uniform float uClock;
uniform float uVenus;
uniform float uFogDensity;
uniform float uFogFalloff;
uniform float uFogBase;
uniform float uHighlight;
uniform vec2 uCampus;
uniform float uCampusDetail;
uniform float uSunbreak;
uniform float uAurora;
uniform float uReflectPass;

#include <packing>
${NOISE_GLSL}

/* Henyey-Greenstein Mie aerosol phase function (clean-room physical formulation). */
float miePhase(float cosA, float g){
  float g2 = g * g;
  float d = max(1. + g2 - 2. * g * cosA, 1e-3);
  return (1. - g2) / (4. * 3.14159265 * d * sqrt(d));
}

/* Analytic sky radiance (linear) for a view direction. Shared by the dome, haze and water. */
vec3 skyColor(vec3 dir){
  float h = max(dir.y, 0.);
  float tLow = smoothstep(0., .12, h);
  tLow = tLow * tLow * (3. - 2. * tLow);
  float tMid = smoothstep(.07, .34, h);
  float tTop = smoothstep(.24, .78, h);
  vec3 c = mix(uHorizon, mix(uHorizon, uMid, .52), tLow);
  c = mix(c, uMid, tMid);
  c = mix(c, uZenith, tTop);

  // Chappuis ozone (~25 km) absorption sharpens sapphire-indigo zenith and apricot horizon at twilight
  float twi = smoothstep(-.16, -.01, uSunDir.y) * (1. - smoothstep(.05, .24, uSunDir.y));
  vec3 ozoneExt = exp(-vec3(.30, .40, .04) * (twi * (.55 + .45 * smoothstep(.04, .45, h))));
  c *= mix(vec3(1.), ozoneExt, twi * .52);

  float viewAir = 1. / (h + .055 * exp(-h * 6.5));
  float sunH = max(uSunDir.y, 0.);
  float sunAir = 1. / (sunH + .065 * exp(-sunH * 5.8));
  vec3 sunExt = exp(-vec3(.16, .38, .82) * min(sunAir * .13, 2.2));
  float cosA = clamp(dot(dir, uSunDir), -1., 1.);
  float dayVis = smoothstep(-.12, .05, uSunDir.y);

  vec2 sh = normalize(uSunDir.xz + 1e-5);
  vec2 dh = normalize(dir.xz + 1e-5);
  float toward = clamp(dot(dh, sh) * .5 + .5, 0., 1.);
  float band = exp(-h * 11.);
  float rayPhase = .88 + .12 * (.75 * (1. + cosA * cosA));
  c *= (.78 + .22 * toward) * mix(1., rayPhase, dayVis);
  c += uGlow * band * pow(toward, 4.) * .42;

  // Belt of Venus over Earth's shadow, opposite the sun at twilight
  // (pow() of a negative number is undefined in GLSL and turns into NaN on many GPUs: square by hand)
  float anti = (1. - toward) * (1. - toward);
  float belt = (h - .13) / .07;
  c += vec3(.55, .22, .3) * uVenus * anti * exp(-belt * belt) * .12;
  c *= 1. - .3 * uVenus * anti * (1. - smoothstep(0., .09, h));

  float mieWide = miePhase(cosA, .46) * (1. - exp(-viewAir * .22));
  float mieTight = miePhase(cosA, .84);
  c += uGlow * sunExt * (mieWide * .36 + mieTight * .09) * dayVis;
  c += uGlow * (pow(max(cosA, 0.), 12.) * .12 + pow(max(cosA, 0.), 300.) * .38);

  // the glow of the city lights on the haze above the basin at night
  c += vec3(.016, .009, .004) * uCity * exp(-h * 14.);
  return c;
}

/* Fast analytical Hokkaido winter northern aurora glow for planar water reflection passes (-z = true north). */
vec3 auroraReflectionGlow(vec3 dir, float t){
  if (uAurora <= .001 || dir.y <= .012 || dir.z >= .25) return vec3(0.);
  float north = -dir.z / max(length(dir.xz), 1e-4);
  float azEnv = smoothstep(-.24, .35, north);
  float elevEnv = smoothstep(.012, .12, dir.y) * (1. - smoothstep(.52, .86, dir.y));
  float az = dir.x / max(-dir.z + .35, .25);
  float wave1 = sin(az * 3.4 + t * .22 + sin(az * 1.9 - t * .14) * 1.15);
  float wave2 = sin(az * 6.8 - t * .31 + cos(az * 4.1 + t * .19) * .85);
  float fold = .55 + .45 * (wave1 * .62 + wave2 * .38);
  float ribbonCenter = .15 + .075 * wave1 + .035 * wave2;
  float dy1 = (dir.y - ribbonCenter) / .16;
  float dy2 = (dir.y - (ribbonCenter + .13)) / .20;
  float band = exp(-dy1 * dy1) * .68 + exp(-dy2 * dy2) * .42;
  float rays = .68 + .32 * (.5 + .5 * sin(az * 16.5 + wave1 * 2.4 + t * .45))
             * (.55 + .45 * sin(az * 29. - t * .62 + wave2 * 1.8));
  float redMix = smoothstep(.13, .36, dir.y - .03 * wave1);
  float lowEdge = smoothstep(.03, .14, dir.y) * (1. - smoothstep(.18, .34, dir.y));
  vec3 green557 = vec3(.04, .96, .48);
  vec3 red630 = vec3(.98, .10, .34);
  vec3 col = mix(green557, red630, redMix) + green557 * (.16 * lowEdge);
  // Subtle dark-water photographic reflection (0.10x) so Hakodate Bay shimmers organically without neon blowout.
  return col * (band * fold * rays * azEnv * elevEnv * uAurora * .10);
}

/* Background behind the last surveyed ridge, also visible when looking down from altitude. */
vec3 skyBackground(vec3 dir){
  return mix(skyColor(dir), uHorizon * .35, smoothstep(0., .08, -dir.y));
}

/* Colour of the aerosol haze seen in a direction: cleaner midday blue, golden-amber forward Mie at dawn/dusk. */
vec3 hazeColor(vec3 dir){
  vec3 d = normalize(vec3(dir.x, max(dir.y, 0.) * .5 + .02, dir.z));
  // haze lit by the sky; at night it stays darker than the sky behind it so buildings keep their silhouettes
  vec3 c = skyColor(d) * mix(.92, .52, uCity);
  float cosA = clamp(dot(normalize(dir), uSunDir), -1., 1.);
  float dayVis = smoothstep(-.08, .05, uSunDir.y);
  float golden = smoothstep(-.06, .04, uSunDir.y) * (1. - smoothstep(.14, .44, uSunDir.y));
  float mieBroad = miePhase(cosA, .66);
  float mieCore = miePhase(cosA, .84);
  vec3 mieTint = mix(vec3(.96, .98, 1.04), vec3(1.14, .92, .68), golden);
  float mieGain = mix(.055, .145, golden) * dayVis;
  float forwardSheen = pow(max(cosA, 0.), 8.);
  c += (uSunLight * mieTint * (mieBroad * mieGain + mieCore * (.016 * dayVis))
     + uGlow * (forwardSheen * mix(.045, .12, golden) * dayVis)) * (1. - .85 * uCity);
  return c;
}

/* Integrated optical depths for Layer 1 (low-altitude aerosol mist) and Layer 2 (8 km Rayleigh mountain depth). */
vec2 hazeOpticalDepths(vec3 wp){
  vec3 d = wp - cameraPosition;
  float dist = length(d);
  float h0 = cameraPosition.y - uFogBase;
  float kA = uFogFalloff * d.y;
  float shapeA = abs(kA) > 1e-4 ? (1. - exp(-kA)) / kA : 1.;
  float clearSky = 1. - smoothstep(4.6e-5, 6.8e-5, uFogDensity);
  float middayClear = 1. - .24 * smoothstep(.24, .58, uSunDir.y) * clearSky;
  // Optical near-field clarity: keep 0-6 km coastal/city vistas crisp while preserving deep 15-80 km aerial perspective
  float nearCrisp = mix(mix(.36, 1., smoothstep(1800., 11500., dist)), 1., 1. - clearSky);
  float winterDry = 1. - .26 * uSnow * clearSky;
  float tauA = uFogDensity * middayClear * nearCrisp * winterDry * exp(-uFogFalloff * h0) * dist * shapeA;

  float rFalloff = 1. / 8000.;
  float kR = rFalloff * d.y;
  float shapeR = abs(kR) > 1e-4 ? (1. - exp(-kR)) / kR : 1.;
  float rayStart = smoothstep(4200., 18500., dist);
  float tauR = 2.6e-5 * exp(-rFalloff * max(cameraPosition.y, 0.)) * dist * shapeR * rayStart * mix(1., .2, uCity);
  return vec2(tauA, tauR);
}

/* Transmittance through two-layer height-dependent haze and Rayleigh air between the camera and a point. */
float hazeTransmittance(vec3 wp){
  float dist = length(wp - cameraPosition);
  vec2 taus = hazeOpticalDepths(wp);
  float tauA = taus.x;
  float tauR = taus.y;
  // Leave nearby streets clear; very distant, less detailed mountains fade into the sky.
  return exp(-(tauA + tauR)) * (1. - smoothstep(20000., 60000., dist) * .18);
}

/* Slow atmospheric scintillation: nearby lights stay quiet, distant neighbourhoods breathe.
 * Use only on static city emission, never car lights. uTime freezes with reduced motion. */
float cityLightShimmer(vec3 wp){
  float distant=smoothstep(900.,6000.,length(wp-cameraPosition));
  float wave=.65*sin(uTime*.55+wp.x*.013+wp.z*.009)
            +.35*sin(uTime*.91-wp.x*.017+wp.z*.011);
  return 1.+(.012+.09*distant)*wave;
}

const vec3 WARM_WINDOW = vec3(1., .58, .26);
vec3 cityWindowRadiance(float coolMix, bool wooden){
  return mix(WARM_WINDOW, vec3(.95, .85, .7), coolMix) * (wooden ? .75 : 1.05) * uCity;
}

/* lit: reflected light, emit: self-lit (windows, lamps). Two-layer aerial perspective:
 * Layer 1 low-altitude aerosol mist, Layer 2 long-range 8 km scale-height Rayleigh mountain depth. */
vec3 applyHaze(vec3 lit, vec3 emit, vec3 wp){
  vec3 d = wp - cameraPosition;
  float dist = length(d);
  vec3 dir = d / max(dist, 1e-4);
  vec2 taus = hazeOpticalDepths(wp);
  float tauA = taus.x;
  float tauR = taus.y;
  float trA = exp(-tauA);
  vec3 col = mix(hazeColor(dir), lit, trA);
  float farFade = 1. - smoothstep(20000., 60000., dist) * .18;
  vec3 trR_rgb = exp(-tauR * vec3(.80, .97, 1.22)) * farFade;
  float cosA = clamp(dot(dir, uSunDir), -1., 1.);
  float golden = smoothstep(-.06, .04, uSunDir.y) * (1. - smoothstep(.14, .44, uSunDir.y));
  vec2 sh = normalize(uSunDir.xz + 1e-5);
  vec2 dh = normalize(dir.xz + 1e-5);
  float toward = clamp(dot(dh, sh) * .5 + .5, 0., 1.);
  vec3 rayCool = mix(mix(uZenith, uMid, .58), uHorizon, .14);
  vec3 rayWarm = mix(uMid, uHorizon, .52) + uGlow * (.18 * golden * toward * toward);
  vec3 rayleighCol = mix(rayCool, rayWarm, clamp(toward * (.24 + .52 * golden), 0., 1.)) * mix(.95, .44, uCity);
  rayleighCol += uSunLight * (.042 * (1. + cosA * cosA) * .5) * (1. - .82 * uCity);
  col = mix(rayleighCol, col, trR_rgb);
  float trR = exp(-tauR) * farFade;
  return col + emit * mix(trA * trR, 1., .38);
}

/* Directional azimuthal sky dome irradiance reaching a surface facing n. */
vec3 skyLight(vec3 n){
  float dayAmt = smoothstep(-.08, .12, uSunDir.y);
  float sunAz = clamp(dot(n.xz, uSunDir.xz) * .5 + .5, 0., 1.) * dayAmt;
  vec3 up = mix(uZenith, uMid, .32) * .68 + uHorizon * .10;
  vec3 coolSide = uMid * .34 + uZenith * .14 + uHorizon * .18;
  vec3 warmSide = uHorizon * .38 + uMid * .18 + uGlow * (.06 * dayAmt);
  vec3 side = mix(coolSide, warmSide, sunAz);
  vec3 c = mix(side, up, clamp(n.y, 0., 1.));
  // Lift reflected night light without increasing window/lamp emission or the exposure.
  return c * (.6 + .4 * n.y) * (1. + .18 * uCity) + vec3(.012, .007, .004) * uCity * (1. - n.y);
}

/* Grazing sky-dome Fresnel sheen for roofs, masonry, roads and concrete; suppresses gloss on rough green foliage. */
vec3 skyFresnelIBL(vec3 albedo, vec3 n, vec3 wp, float sh){
  float nightAtten = 1. - .82 * uCity;
  if (nightAtten <= .001) return vec3(0.);
  vec3 dCam = cameraPosition - wp;
  vec3 viewDir = dCam * inversesqrt(max(dot(dCam, dCam), 1e-6));
  float ndv = clamp(dot(n, viewDir), 0., 1.);
  float omv = 1. - ndv;
  float omv2 = omv * omv;
  float fres = omv2 * omv2 * omv;
  float foliageRough = smoothstep(.012, .055, albedo.g - max(albedo.r, albedo.b * .95));
  float dielec = (1. - .88 * foliageRough) * smoothstep(-.18, .22, n.y);
  vec3 refl = reflect(-viewDir, n);
  float rh = clamp(refl.y, 0., 1.);
  vec3 skySample = mix(uHorizon, mix(uMid, uZenith, smoothstep(.20, .75, rh)), smoothstep(0., .38, rh));
  float skyVis = .55 + .45 * sh;
  return skySample * ((.022 + .145 * fres) * dielec * skyVis * nightAtten);
}

/* Diffuse lighting from sun (with shadows), moon, sky dome and ground/opposing-facade bounce.
 * Sunbreaks inside partial cloud cover receive warmer, richer direct sunlight, sunlit-pool bounce,
 * and a subtle solar sheen so lit patches glow naturally beside cool cloud shade. */
vec3 shade(vec3 albedo, vec3 n, vec3 wp, float sh){
  float sun = max(dot(n, uSunDir), 0.) * sh;
  float moon = max(dot(n, uMoonDir), 0.);
  float sunUp = max(uSunDir.y, 0.);
  float downHem = .5 - .5 * n.y;
  float backBounce = max(-dot(n, uSunDir), 0.) * (1. - abs(n.y));
  vec3 bounce = uSunLight * sunUp * vec3(1.08, .90, .68) * (.115 * downHem + .065 * backBounce) * mix(.55, 1., sh) + uHorizon * (.045 * downHem);
  vec3 sunIrrad = uSunLight * sun;
  vec3 poolBounce = vec3(0.);
  vec3 sunSheen = vec3(0.);
  if (sh > .62 && uSunbreak > .005) {
    float sunPatch = smoothstep(.62, .96, sh) * uSunbreak;
    sunIrrad = uSunLight * mix(vec3(1.), vec3(1.13, 1.04, .91), sunPatch) * (sun * (1. + .36 * sunPatch));
    poolBounce = uSunLight * max(uSunDir.y, 0.) * (.105 * sunPatch) * (.42 + .58 * max(n.y, 0.));
    vec3 halfV = normalize(uSunDir + normalize(cameraPosition - wp));
    float sheen = pow(max(dot(n, halfV), 0.), 12.) * max(dot(n, uSunDir), 0.);
    sunSheen = uSunLight * vec3(1.08, 1.01, .90) * sheen * (.065 * sunPatch) * mix(.4, 1., clamp(dot(albedo, vec3(.333)) * 2.2, 0., 1.));
  }
  return albedo * (sunIrrad + uMoonLight * moon + skyLight(n) + bounce + poolBounce) + sunSheen + skyFresnelIBL(albedo, n, wp, sh);
}

/* De-mud aerial orthophoto albedo: remove shadow haze veil, gently restore chroma, and lift highlight shoulder. */
vec3 surveyedGroundAlbedo(vec3 photo){
  float luma=dot(photo,vec3(.2126,.7152,.0722));
  vec3 clean=max(photo-vec3(.006,.007,.009)*smoothstep(.02,.18,luma),vec3(0.));
  float neutral=1.-smoothstep(.04,.19,max(clean.r,max(clean.g,clean.b))-min(clean.r,min(clean.g,clean.b)));
  float cleanLuma=dot(clean,vec3(.2126,.7152,.0722));
  clean=max(mix(vec3(cleanLuma),clean,mix(1.18,1.03,neutral)),vec3(0.));
  float shoulder=1.-.24*neutral*smoothstep(.22,.74,luma);
  if (uAutumn <= .001 && uSummer <= .001) return clean * (.76 * shoulder);
  float green=smoothstep(.006,.035,clean.g-min(clean.r,clean.b));
  vec3 tint=mix(vec3(1.),vec3(1.65,.72,.38),green*uAutumn*.6)*mix(vec3(1.),vec3(.82,1.18,.78),green*uSummer*.72);
  return clean*.76*shoulder*tint;
}
float snowCoverFrom(vec3 n, vec3 wp, float curvature, float mottle){
  float effSnow = uSnow * uSnowLatScale;
  if (effSnow <= .001) return 0.;
  float slope = smoothstep(.38, .86, n.y);
  float alt = .28 + .72 * smoothstep(uSnowAltFloor, uSnowAltFloor + 430., wp.y);
  float curvBias = clamp(curvature * .42, -.28, .32);
  float raw = clamp(effSnow * slope * alt + curvBias * effSnow * slope, 0., 1.);
  return smoothstep(.18, .62, raw + (mottle - .5) * .42) * smoothstep(.04, .18, raw);
}
float snowCoverAt(vec3 n, vec3 wp, float curvature){
  if (uSnow <= .001 || uSnowLatScale <= .001) return 0.;
  float mottle = vnoise(wp.xz * .018) * .62 + vnoise(wp.xz * .095 + 17.3) * .38;
  return snowCoverFrom(n, wp, curvature, mottle);
}
vec3 snowMixAlbedo(vec3 albedo, vec3 wp, float cover){
  vec3 snowTone = vec3(.78, .82, .86) * (.93 + .09 * vnoise(wp.xz * .14 + 5.1));
  return mix(albedo, snowTone, cover);
}
vec3 seasonalSurfaceCurved(vec3 albedo, vec3 n, vec3 wp, float curvature){
  if (uSnow <= .001 || uSnowLatScale <= .001) return albedo;
  return snowMixAlbedo(albedo, wp, snowCoverAt(n, wp, curvature));
}
vec3 seasonalSurface(vec3 albedo,vec3 n,vec3 wp){
  if (uSnow <= .001) return albedo;
  if (uSnowLatScale <= .001) return albedo;
  float mottle = vnoise(wp.xz * .018) * .62 + vnoise(wp.xz * .095 + 17.3) * .38;
  return snowMixAlbedo(albedo, wp, snowCoverFrom(n, wp, 0., mottle));
}
vec3 applySnowShading(vec3 lit, vec3 n, vec3 wp, float sh, float cover){
  if (uSnow <= .001 || uSnowLatScale <= .001 || cover <= .01) return lit;
  float dayAmt = smoothstep(.02, .22, uSunDir.y);
  float inShade = (1. - smoothstep(.1, .75, sh * max(dot(n, uSunDir), 0.) * 2.2)) * dayAmt;
  lit *= mix(vec3(1.), vec3(.78, .89, 1.14), inShade * cover * .72);
  vec3 dCam = cameraPosition - wp;
  vec3 viewDir = dCam / max(length(dCam), 1e-4);
  float ndv = clamp(dot(n, viewDir), 0., 1.);
  float graz = pow(1. - ndv, 3.2);
  vec3 halfRaw = uSunDir + viewDir;
  vec3 halfV = halfRaw / max(length(halfRaw), 1e-4);
  float ndh = max(dot(n, halfV), 0.);
  float sparkle = smoothstep(.55, .92, vnoise(wp.xz * .85 + viewDir.xz * 2.5));
  float sheen = pow(ndh, 28.) * .22 + pow(ndh, 140.) * .45 * sparkle;
  lit += (uSunLight * sheen * smoothstep(.2, .85, sh) + mix(uZenith, uMid, .5) * (.16 * graz * dayAmt)) * cover;
  return lit;
}
`;

/**
 * Volumetric cloud shadows projected along uSunDir, for fragment shaders only (include after ENV_GLSL).
 * Uses only explicit textureLod(…, 0.) and hash noise, so callers can invoke it in any control flow.
 */
export const CLOUD_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uCloudShadowColumns;
uniform vec2 uCloudShadowAnchor;
uniform vec2 uCloudShadowEye;
uniform float uCloudShadowReady;
uniform float uCloudShadowOn;
uniform float uCloudShadowStyle;
uniform float uCloudShadowCover;
uniform float uCloudShadowClear;
uniform float uCloudShadowBase;
uniform float uCloudShadowTop;
uniform float uCloudShadowAlto;
uniform vec2 uCloudShadowOffset;
uniform vec2 uCloudShadowWind;
uniform vec3 uCloudShadowSun;
uniform vec2 uCloudShadowBlur;

vec3 cloudShadowColumnFallback(vec2 p){
  float n = vnoise(p * 3.8 + 5.5) * .65 + vnoise(p * 9.5 - 2.2) * .35;
  float th = 1. - uCloudShadowCover * .95 + uCloudShadowClear * .25;
  float c = clamp((n - th) / max(1. - th, .05), 0., 1.);
  return c > 0.
    ? vec3(.25 + .75 * sqrt(c), smoothstep(0., .45, c), abs(uCloudShadowStyle - 4.) < .5 ? smoothstep(0., .5, c) : 0.)
    : vec3(0.);
}

vec3 cloudShadowColumn(vec2 p){
  vec2 local = p * ${CLOUD_GRID.toFixed(7)} - uCloudShadowAnchor;
  float r = max(abs(local.x), abs(local.y));
  float edge = uCloudShadowReady > .5 ? smoothstep(464., 510., r) : 1.;
  vec3 baked = vec3(0.);
  if (edge < 1.) {
    vec2 fromEye = abs(local - uCloudShadowEye);
    float farWeight = smoothstep(128., 148., max(fromEye.x, fromEye.y));
    vec2 uvScale = vec2(1. / 2048., 1. / 1024.);
    vec3 nearCol = vec3(0.);
    if (farWeight < 1.) {
      nearCol = textureLod(uCloudShadowColumns, clamp((3. * local + 512.) * uvScale, vec2(.00025, .0005), vec2(.49975, .9995)), 0.).rgb;
    }
    if (farWeight <= 0.) {
      baked = nearCol;
    } else {
      vec2 outer = local + vec2(1536., 512.);
      baked = mix(nearCol, textureLod(uCloudShadowColumns, clamp(outer * uvScale, vec2(.50025, .0005), vec2(.99975, .9995)), 0.).rgb, farWeight);
    }
  }
  if (edge <= 0.) return baked;
  return mix(baked, cloudShadowColumnFallback(p), edge);
}

float cloudColOcc(vec2 p, bool upper){
  vec3 col = cloudShadowColumn(p);
  if (!upper) return col.g * smoothstep(0., .58, col.r);
  float turret = smoothstep(.42, .76, col.r) * col.g;
  return max(turret, col.b * .58);
}

float sampleSoftCloudOcc(vec2 pCenter, float penumbra, vec2 blurVec, bool upper){
  float blurLen = length(blurVec);
  vec2 dir = blurLen > 1e-5 ? blurVec / blurLen : vec2(1., 0.);
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 along = dir * (penumbra + blurLen);
  vec2 across = perp * penumbra;
  float occ;
  if (blurLen <= .0025) {
    vec2 d0 = (along + across) * .7;
    vec2 d1 = (along - across) * .7;
    occ = .28 * cloudColOcc(pCenter, upper)
        + .18 * (cloudColOcc(pCenter + d0, upper) + cloudColOcc(pCenter - d0, upper)
               + cloudColOcc(pCenter + d1, upper) + cloudColOcc(pCenter - d1, upper));
  } else {
    occ = .09 * cloudColOcc(pCenter - along - across * .35, upper)
        + .14 * cloudColOcc(pCenter - along * .64 + across * .45, upper)
        + .18 * cloudColOcc(pCenter - along * .30 - across * .25, upper)
        + .18 * cloudColOcc(pCenter, upper)
        + .18 * cloudColOcc(pCenter + along * .30 + across * .25, upper)
        + .14 * cloudColOcc(pCenter + along * .64 - across * .45, upper)
        + .09 * cloudColOcc(pCenter + along + across * .35, upper);
  }
  return smoothstep(.05, .78, occ);
}

/* 1 = full direct sunlight, < 1 = softly feathered attenuation under drifting clouds along the sun ray. */
float cloudShadow(vec3 wp){
  if (uCloudShadowOn < .5 || uSunDir.y <= .01 || uCloudShadowCover <= .005) return 1.;
  float sunSin = max(uCloudShadowSun.y, .065);
  float horizonFade = smoothstep(.015, .11, min(uSunDir.y, uCloudShadowSun.y));
  float distFade = 1. - .38 * smoothstep(42000., 68000., length(wp - cameraPosition));
  float blurLen = length(uCloudShadowBlur);
  float occ = 0.;
  if (wp.y < uCloudShadowTop) {
    float slab = max(uCloudShadowTop - uCloudShadowBase, 100.);
    float yBase = uCloudShadowBase + min(slab * .24, 420.);
    vec2 hitBase = wp.xz + uCloudShadowSun.xz * (max(yBase - wp.y, 0.) / sunSin);
    float penumbra = clamp((yBase - wp.y) * .42, 470., 1000.) * ${WEATHER_SCALE};
    vec2 pBase = hitBase * ${WEATHER_SCALE} - uCloudShadowWind + uCloudShadowOffset;
    float belowTop = smoothstep(uCloudShadowTop, uCloudShadowBase, wp.y);
    occ = sampleSoftCloudOcc(pBase, penumbra, uCloudShadowBlur, false) * belowTop;
    bool tower = abs(uCloudShadowStyle - 3.) < .5 || abs(uCloudShadowStyle - 4.) < .5;
    if (tower) {
      float yUpper = uCloudShadowBase + slab * .62;
      vec2 hitUpper = wp.xz + uCloudShadowSun.xz * (max(yUpper - wp.y, 0.) / sunSin);
      vec2 pUpper = hitUpper * ${WEATHER_SCALE} - uCloudShadowWind + uCloudShadowOffset;
      float belowUpper = smoothstep(uCloudShadowTop, uCloudShadowBase + slab * .45, wp.y);
      float upperOcc = sampleSoftCloudOcc(pUpper, penumbra * 1.35, uCloudShadowBlur * .65, true) * belowUpper;
      occ = 1. - (1. - occ) * (1. - upperOcc * .65);
    }
  }
  float altoDim = 0.;
  if (uCloudShadowAlto > .01 && wp.y < 4600.) {
    vec2 hitAlto = wp.xz + uCloudShadowSun.xz * (max(4600. - wp.y, 0.) / sunSin);
    vec2 pAlto = hitAlto * ${(WEATHER_SCALE * 0.6).toFixed(7)} - uCloudShadowWind * 1.6 + uCloudShadowOffset * 1.7;
    vec2 sAlto = mat2(.8, -.6, .6, .8) * pAlto;
    float field = smoothstep(.38, .78, vnoise(pAlto * 1.7 + 4.));
    altoDim = field * (.65 + .35 * vnoise(sAlto * 12.)) * uCloudShadowAlto * .22;
  }
  bool fair = abs(uCloudShadowStyle - 1.) < .5;
  bool heavy = abs(uCloudShadowStyle - 3.) < .5 || abs(uCloudShadowStyle - 4.) < .5 || abs(uCloudShadowStyle - 5.) < .5;
  // Crisp sunlit-vs-cloud-shadow urban contrast (strictly gated by uCloudShadowCover; clear skies stay 1.0)
  float maxDim = (fair ? .52 : heavy ? .68 : .58) * (1. - .18 * smoothstep(.015, .16, blurLen));
  float dim = (1. - (1. - occ * maxDim) * (1. - altoDim)) * horizonFade * distFade;
  return clamp(1. - dim, .26, 1.);
}

/* Real-time sky + live volumetric-cloud-deck reflection (synced 1:1 to uCloudShadowColumns). */
vec3 reflectSkyAndClouds(vec3 r, vec3 wp, float rough){
  vec3 sky = skyColor(r);
  float dayVis = smoothstep(-.06, .18, uSunDir.y);
  // Keep reflected daytime sky vivid azure-cobalt rather than washed neutral grey on calm water & clearcoat
  float skyLuma = dot(sky, vec3(.2126, .7152, .0722));
  sky = max(mix(vec3(skyLuma), sky, 1. + .22 * dayVis * (1. - uCity)), vec3(0.));
  if (r.y <= .005 || (uCloudShadowCover <= .02 && uCloudShadowAlto <= .03)) return sky;
  float yCloud = mix(uCloudShadowBase, uCloudShadowTop, .38);
  float dy = max(yCloud - wp.y, 120.);
  float tCloud = min(dy / max(r.y, .028), 82000.);
  vec2 hitXZ = wp.xz + r.xz * tCloud;
  vec2 pCloud = hitXZ * ${WEATHER_SCALE} - uCloudShadowWind + uCloudShadowOffset;
  vec3 col = cloudShadowColumn(pCloud);
  // Multi-octave cumulus billow sculpting: preserves crisp bright white cloud puffs vs open azure sky gaps on glossy water
  float detailKeep = 1. - smoothstep(.18, .92, rough) * .62;
  float billow = mix(.5, vnoise(pCloud * 11. + 3.1) * .54 + vnoise(pCloud * 27. - 7.4) * .30 + vnoise(pCloud * 62. + 1.9) * .16, detailKeep);
  float rawCov = col.g * smoothstep(.02, .44, col.r);
  float cCov = clamp(smoothstep(.08, .76, rawCov * (.64 + .62 * billow)), 0., 1.);
  float altoCov = 0.;
  if (uCloudShadowAlto > .03) {
    vec2 pAlto = (wp.xz + r.xz * min(max(4600. - wp.y, 400.) / max(r.y, .042), 95000.)) * ${(WEATHER_SCALE * 0.6).toFixed(7)} - uCloudShadowWind * 1.6 + uCloudShadowOffset * 1.7;
    float aField = smoothstep(.36, .78, vnoise(pAlto * 2.1 + 4.2));
    altoCov = aField * (.58 + .42 * vnoise(pAlto * 10.5 - 2.3)) * uCloudShadowAlto * .48;
  }
  float cloudAmt = clamp(max(cCov, altoCov), 0., 1.);
  if (cloudAmt <= .004) return sky;
  // Single sunward self-shadow probe for lustrous silvery-white sunlit cloud crests vs cool sky-blue undersides
  vec2 sunStep = uCloudShadowSun.xz * (.020 / max(uCloudShadowSun.y, .22));
  vec3 colSun = cloudShadowColumn(pCloud + clamp(sunStep, vec2(-.048), vec2(.048)));
  float sunOcc = clamp(colSun.g * smoothstep(.04, .56, colSun.r), 0., 1.);
  float silverLining = pow(max(dot(r, uSunDir), 0.), 5.) * (1. - cCov * .45) * dayVis;
  float litFactor = clamp((1. - sunOcc * .62) * (.44 + .60 * billow) + silverLining * .56, 0., 1.40);
  vec3 cloudCrest = mix(uHorizon * 1.02, uCloudLight * 1.48, .68 + .32 * dayVis);
  vec3 cloudBelly = mix(uHorizon, mix(uMid, uZenith, .38), .50) * mix(.56, .84, dayVis) * vec3(.84, .92, 1.07);
  vec3 cloudCol = mix(cloudBelly, cloudCrest, smoothstep(.14, .86, litFactor));
  cloudCol += uCloudLight * (silverLining * .42);
  vec3 nightCloud = mix(uHorizon * .42, uZenith * .65, .35) + uMoonLight * (.18 * (1. - sunOcc * .5));
  cloudCol = mix(cloudCol, nightCloud, smoothstep(.10, .82, uCity));
  float elevMask = smoothstep(.002, .038, r.y);
  float farHaze = smoothstep(32000., 88000., tCloud) * .28;
  cloudCol = mix(cloudCol, mix(uHorizon, sky, .38), farHaze);
  float mixAmt = cloudAmt * elevMask * mix(.98, .80, smoothstep(.15, .95, rough));
  return mix(sky, cloudCol, clamp(mixAmt, 0., .98));
}
`;

/**
 * Sun shadows, for fragment shaders only. Include after ENV_GLSL.
 * sunShadow() takes screen-space derivatives, so call it from uniform control flow
 * (not inside an if that depends on the fragment).
 */
export const SHADOW_GLSL = /* glsl */ `
${CLOUD_SHADOW_GLSL}
uniform highp sampler2DShadow uShadowMap;
uniform mat4 uShadowMatrix;
uniform float uShadowOn;
uniform vec2 uShadowTexel;
uniform float uShadowWorld;
uniform float uShadowBias;

/*
 * 1 = in sunlight, 0 = in shadow. Nine hardware-filtered depth comparisons spread over the
 * patch of shadow map this pixel covers: up close that is a soft 3x3 filter, far away it
 * averages the many shadow texels inside one pixel instead of picking one at random, which
 * is what made distant rooftops sparkle whenever the camera moved.
 */
float sunShadow(vec3 wp, vec3 n){
  vec3 dx = dFdx(wp);
  vec3 dy = dFdy(wp);
  if (uShadowOn < .5) return 1.;
  vec4 sc = uShadowMatrix * vec4(wp + n * uShadowWorld * 1.5, 1.);
  vec3 p = sc.xyz / sc.w * .5 + .5;
  float s = 1.;
  if (p.x > 0. && p.x < 1. && p.y > 0. && p.y < 1. && p.z < 1.) {
    // the pixel's footprint on the shadow map (the sun's camera is orthographic), at least a texel
    vec2 ax = (uShadowMatrix * vec4(dx, 0.)).xy * .5;
    vec2 ay = (uShadowMatrix * vec4(dy, 0.)).xy * .5;
    float t = uShadowTexel.x;
    float lx = length(ax), ly = length(ay);
    ax *= clamp(lx, t, t * 12.) / max(lx, 1e-7);
    ay *= clamp(ly, t, t * 12.) / max(ly, 1e-7);
    float z = p.z - uShadowBias;
    // Explicit taps avoid ANGLE's divergent-loop gradient path for shadow samplers.
    // Sample center + 4 corners first so full umbra and full sunlight skip the 4 cross taps
    // (and full umbra skips the single cloudShadow() call below). Keep negative dot(n, uSunDir)
    // intact because trees.ts uses sh for backlit leaf translucency.
    ax *= .45; ay *= .45;
    float s5 = textureLod(uShadowMap, vec3(p.xy, z), 0.)
      + textureLod(uShadowMap, vec3(p.xy - ax - ay, z), 0.)
      + textureLod(uShadowMap, vec3(p.xy - ax + ay, z), 0.)
      + textureLod(uShadowMap, vec3(p.xy + ax - ay, z), 0.)
      + textureLod(uShadowMap, vec3(p.xy + ax + ay, z), 0.);
    if (s5 <= .0005) return 0.;
    if (s5 < 4.9995) {
      float s4 = textureLod(uShadowMap, vec3(p.xy - ax, z), 0.)
        + textureLod(uShadowMap, vec3(p.xy + ax, z), 0.)
        + textureLod(uShadowMap, vec3(p.xy - ay, z), 0.)
        + textureLod(uShadowMap, vec3(p.xy + ay, z), 0.);
      s = (s5 + s4) / 9.;
    }
  }
  return s * cloudShadow(wp);
}
`;
