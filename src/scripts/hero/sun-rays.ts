import * as THREE from 'three';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import { NOISE_GLSL, WEATHER_SCALE, type Env } from './env.ts';

const CLOUD_GRID = 1 / (96 * WEATHER_SCALE);

function hasGuaranteedHalfFloatFbo(renderer: THREE.WebGLRenderer): boolean {
  const caps = (renderer as { capabilities?: { isWebGL2?: boolean } }).capabilities;
  const exts = (renderer as { extensions?: { has?: (name: string) => boolean } }).extensions;
  return Boolean(
    caps?.isWebGL2 &&
    (exts?.has?.('EXT_color_buffer_float') || exts?.has?.('EXT_color_buffer_half_float')),
  );
}

const SUN_RAYS_QUAD_VS = /* glsl */ `
  varying vec2 vUv;
  void main(){
    vUv = uv;
    gl_Position = vec4(position.xy, 0., 1.);
  }
`;

const createFallbackShadowDepth = () => {
  const depth = new THREE.DepthTexture(1, 1);
  depth.compareFunction = THREE.LessEqualCompare;
  depth.minFilter = THREE.LinearFilter;
  depth.magFilter = THREE.LinearFilter;
  const target = new THREE.WebGLRenderTarget(1, 1, {
    format: THREE.RedFormat,
    depthTexture: depth,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  });
  return { depth, target };
};

/**
 * Effective crepuscular-ray cloud presence (0..1) from low-cloud cover, open-sky clear share,
 * cloud style, and sun sine elevation.
 * Clear daytime skies (low cover + high open-sky share + high sun) return 0 so sunny skies
 * never show artificial sun rays; sunset/golden-hour low sun allows subtle rays under light clouds,
 * while broken/cloudy decks yield full crepuscular shafts.
 */
export function sunRayCloudPresence(cover: number, clear: number, sunY: number, style = 0): number {
  const ss = (e0: number, e1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const lowSun = 1 - ss(0.10, 0.28, sunY);
  const skyCloudiness = cover * (1 - clear * 0.72);
  const fairDamp = Math.abs(style - 1) < 0.5 ? 1 - 0.55 * (1 - lowSun) : 1;
  const dayPresence = ss(0.145, 0.30, skyCloudiness) * ss(0.76, 0.56, clear) * fairDamp;
  const sunsetPresence = ss(0.055, 0.19, skyCloudiness);
  return dayPresence + (sunsetPresence - dayPresence) * lowSun;
}

/**
 * Angular response for volumetric sun rays: peaks at oblique viewing angles (~30-75 deg off
 * the sun) where shafts slant visibly across the basin, while dampening direct head-on glare
 * (especially by day) so landscapes toward the sun stay clearly readable.
 */
export function sunRayAngularEnvelope(mu: number, azCos: number, sunY: number, summer = 0) {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const ss = (e0: number, e1: number, x: number) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  const cMu = clamp(mu, -1, 1);
  const cAz = clamp(azCos, -1, 1);
  const lowSun = 1 - ss(0.10, 0.28, sunY);
  const headOn3D = ss(0.74, 0.965, cMu);
  const headOnAz = ss(0.84, 0.99, cAz) * ss(-0.12, 0.40, cMu);
  const headOn = Math.max(headOn3D, headOnAz * mix(0.92, 0.42, lowSun));
  const headOnCalm = mix(1, mix(0.16, 0.46, lowSun), headOn);
  const oblique3D = ss(-0.10, 0.38, cMu) * (1 - ss(0.76, 0.955, cMu));
  const obliqueAz = ss(-0.14, 0.32, cAz) * (1 - ss(0.82, 0.985, cAz));
  const oblique = Math.max(oblique3D, obliqueAz * 0.92);
  const sunward = ss(-0.24, 0.46, cMu);
  const sideFloor = mix(0.08, 0.035, summer) * mix(0.45, 1, sunward) * headOnCalm;
  const g = 0.55;
  const d = Math.max(1 + g * g - 2 * g * cMu, 1e-5);
  const hgVal = (1 - g * g) / (d * Math.sqrt(d));
  const forwardScatter = clamp(hgVal * 0.22, 0, mix(0.45, 0.85, lowSun)) * headOnCalm;
  const phase = sideFloor + (forwardScatter + mix(1.18, 0.82, lowSun) * oblique) * mix(0.65, 1, sunward);
  const maxEnergy = mix(mix(0.62, 0.68, lowSun), mix(0.13, 0.34, lowSun), headOn);
  return { phase, headOn, oblique, maxEnergy };
}

/**
 * 3D volumetric crepuscular sun-ray ("angel's ladder") pass rendered at bounded half-resolution
 * in linear HDR after bloom and before ACES tone mapping. Integrates oblique and forward-scattered
 * sunlight beneath real cloud breaks using live scene depth, synced sky cloud columns and wind,
 * gentle motion softening/dimming during time travel, and shadow-map occlusion around ridges and skyscrapers.
 */
export function createSunRays(env: Env, camera: THREE.Camera, quality = 1) {
  const steps = quality >= 0.95 ? 24 : quality > 0.75 ? 20 : 14;
  let budgetEnabled = true;
  let budgetTarget = 1;
  let budgetFade = 1;
  let lastRenderMs = NaN;
  let maxScale = quality > 0.75 ? 0.5 : 0.4;
  const rayTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  let fallbackShadow: ReturnType<typeof createFallbackShadowDepth> | null = null;
  let fallbackCleared = false;

  const rayUniforms = {
    uSceneDepth: { value: null as THREE.Texture | null },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
    uCameraPos: { value: new THREE.Vector3() },
    uViewFromClip: { value: new THREE.Matrix4() },
    uWorldFromView: { value: new THREE.Matrix4() },
    uSunDir: env.uSunDir,
    uSunLight: env.uSunLight,
    uCloudLight: env.uCloudLight,
    uSummer: env.uSummer,
    uFogBase: env.uFogBase,
    uFogFalloff: env.uFogFalloff,
    uCloudShadowColumns: env.uCloudShadowColumns,
    uCloudShadowAnchor: env.uCloudShadowAnchor,
    uCloudShadowEye: env.uCloudShadowEye,
    uCloudShadowReady: env.uCloudShadowReady,
    uCloudShadowStyle: env.uCloudShadowStyle,
    uCloudShadowCover: env.uCloudShadowCover,
    uCloudShadowClear: env.uCloudShadowClear,
    uCloudShadowBase: env.uCloudShadowBase,
    uCloudShadowTop: env.uCloudShadowTop,
    uCloudShadowOffset: env.uCloudShadowOffset,
    uCloudWind: env.uCloudWind,
    uSunRayBlur: env.uSunRayBlur,
    uSunRayMotion: env.uSunRayMotion,
    uShadowMap: {
      value: (env.uShadowMap.value ?? (fallbackShadow = createFallbackShadowDepth()).depth) as THREE.Texture,
    },
    uShadowMatrix: env.uShadowMatrix,
    uShadowOn: env.uShadowOn,
    uShadowBias: env.uShadowBias,
    uBudgetFade: { value: 1 },
  };

  const rayMaterial = new THREE.ShaderMaterial({
    uniforms: rayUniforms,
    defines: { RAY_STEPS: steps },
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    vertexShader: SUN_RAYS_QUAD_VS,
    fragmentShader: /* glsl */ `
      ${NOISE_GLSL}
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform sampler2D uCloudShadowColumns;
      uniform highp sampler2DShadow uShadowMap;
      uniform vec3 uCameraPos;
      uniform mat4 uViewFromClip;
      uniform mat4 uWorldFromView;
      uniform vec3 uSunDir;
      uniform vec3 uSunLight;
      uniform vec3 uCloudLight;
      uniform float uSummer;
      uniform float uFogBase;
      uniform float uFogFalloff;
      uniform vec2 uCloudShadowAnchor;
      uniform vec2 uCloudShadowEye;
      uniform float uCloudShadowReady;
      uniform float uCloudShadowStyle;
      uniform float uCloudShadowCover;
      uniform float uCloudShadowClear;
      uniform float uCloudShadowBase;
      uniform float uCloudShadowTop;
      uniform vec2 uCloudShadowOffset;
      uniform vec2 uCloudWind;
      uniform vec2 uSunRayBlur;
      uniform float uSunRayMotion;
      uniform mat4 uShadowMatrix;
      uniform float uShadowOn;
      uniform float uShadowBias;
      uniform float uBudgetFade;
      varying vec2 vUv;

      float ign(vec2 p){
        return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
      }

      float hg(float mu, float g){
        float d = max(1. + g * g - 2. * g * mu, 1e-5);
        return (1. - g * g) / (d * sqrt(d));
      }

      float cloudColFallbackOcc(vec2 p){
        float n = vnoise(p * 3.8 + 5.5) * .65 + vnoise(p * 9.5 - 2.2) * .35;
        float th = 1. - uCloudShadowCover * .95 + uCloudShadowClear * .25;
        float c = clamp((n - th) / max(1. - th, .05), 0., 1.);
        return c > 0. ? smoothstep(0., .45, c) * smoothstep(0., .54, .25 + .75 * sqrt(c)) : 0.;
      }

      float outerCloudOcc(vec2 p){
        vec2 local = p * ${CLOUD_GRID.toFixed(7)} - uCloudShadowAnchor;
        float occ = 0.;
        if (uCloudShadowReady > .5 && max(abs(local.x), abs(local.y)) < 510.) {
          vec2 fromEye = abs(local - uCloudShadowEye);
          float farWeight = smoothstep(128., 148., max(fromEye.x, fromEye.y));
          vec2 uvScale = vec2(1. / 2048., 1. / 1024.);
          vec3 col = vec3(0.);
          if (farWeight < 1.) {
            col = textureLod(uCloudShadowColumns, clamp((3. * local + 512.) * uvScale, vec2(.00025, .0005), vec2(.49975, .9995)), 0.).rgb;
          }
          if (farWeight > 0.) {
            vec3 farCol = textureLod(uCloudShadowColumns, clamp((local + vec2(1536., 512.)) * uvScale, vec2(.50025, .0005), vec2(.99975, .9995)), 0.).rgb;
            col = mix(col, farCol, farWeight);
          }
          occ = col.g * smoothstep(0., .54, col.r);
        } else {
          occ = cloudColFallbackOcc(p);
        }
        return occ;
      }

      void main(){
        // Uniform-only early return before any per-pixel divergence keeps ANGLE D3D11's SampleCmp loop warning-free (0 X3595).
        float camVis = 1. - smoothstep(uCloudShadowBase - 60., max(uCloudShadowTop, uCloudShadowBase - 59.), uCameraPos.y);
        vec3 sunDir = normalize(uSunDir);
        float lowSun = 1. - smoothstep(.10, .28, sunDir.y);
        float highSunTaper = mix(1., .58, smoothstep(.22, .72, sunDir.y)) * mix(1., .68, uSummer * smoothstep(.32, .74, sunDir.y));
        float altFade = smoothstep(.015, .11, sunDir.y) * highSunTaper;
        float skyCloudiness = uCloudShadowCover * (1. - uCloudShadowClear * .72);
        float fairDamp = abs(uCloudShadowStyle - 1.) < .5 ? 1. - .55 * (1. - lowSun) : 1.;
        float dayCloudPresent = smoothstep(.145, .30, skyCloudiness) * (1. - smoothstep(.56, .76, uCloudShadowClear)) * fairDamp;
        float sunsetCloudPresent = smoothstep(.055, .19, skyCloudiness);
        float cloudPresent = mix(dayCloudPresent, sunsetCloudPresent, lowSun);
        if (camVis <= .001 || altFade <= 1e-6 || cloudPresent <= 1e-6 || uBudgetFade <= 1e-4) {
          gl_FragColor = vec4(0.);
          return;
        }

        float rawDepth = textureLod(uSceneDepth, clamp(vUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.).r;
        vec4 vp = uViewFromClip * vec4(vUv * 2. - 1., rawDepth * 2. - 1., 1.);
        float sceneDist = rawDepth >= .99999 ? 1e9 : length(vp.xyz) / max(abs(vp.w), 1e-6);

        vec4 clipFar = vec4(vUv * 2. - 1., 1., 1.);
        vec4 viewFar = uViewFromClip * clipFar;
        vec3 viewDir = normalize(viewFar.xyz / max(abs(viewFar.w), 1e-6));
        vec3 rd = normalize((uWorldFromView * vec4(viewDir, 0.)).xyz);

        float slab = max(uCloudShadowTop - uCloudShadowBase, 100.);
        float yCloud = uCloudShadowBase + min(slab * .22, 360.);
        float yCeil = uCloudShadowBase + min(slab * .28, 340.);
        float tCeil = rd.y > 1e-5 ? max(0., (yCeil - uCameraPos.y) / rd.y) : 22000.;
        float tStart = 55.;
        float tEnd = min(sceneDist, min(tCeil, 22000.));
        float y0 = uCameraPos.y + rd.y * tStart;
        float y1 = uCameraPos.y + rd.y * tEnd;
        float rayInSlab = step(0., max(y0, y1)) * step(min(y0, y1), uCloudShadowTop);

        float linDepth = clamp(min(sceneDist, 40000.) / 40000., 0., 1.);
        float validRay = rayInSlab * smoothstep(tStart + 5., tStart + 65., tEnd);
        float span = max(tEnd - tStart, 1.);

        float mu = clamp(dot(rd, sunDir), -1., 1.);
        float sunHorizLen = length(sunDir.xz);
        float rdHorizLen = length(rd.xz);
        float azCos = (sunHorizLen > 1e-4 && rdHorizLen > 1e-4)
          ? clamp(dot(rd.xz, sunDir.xz) / (sunHorizLen * rdHorizLen), -1., 1.)
          : mu;
        // Peak shafts when viewing obliquely across the sun's rays (~30-75 deg off the sun),
        // while dampening direct sun-facing glare so landscapes remain legible (softer limit at sunset).
        float headOn3D = smoothstep(.74, .965, mu);
        float headOnAz = smoothstep(.84, .99, azCos) * smoothstep(-.12, .40, mu);
        float headOn = max(headOn3D, headOnAz * mix(.92, .42, lowSun));
        float headOnCalm = mix(1., mix(.16, .46, lowSun), headOn);
        float oblique3D = smoothstep(-.10, .38, mu) * (1. - smoothstep(.76, .955, mu));
        float obliqueAz = smoothstep(-.14, .32, azCos) * (1. - smoothstep(.82, .985, azCos));
        float oblique = max(oblique3D, obliqueAz * .92);
        float sunward = smoothstep(-.24, .46, mu);
        float sideFloor = mix(.08, .035, uSummer) * mix(.45, 1., sunward) * headOnCalm;
        float forwardScatter = clamp(hg(mu, .55) * .22, 0., mix(.45, .85, lowSun)) * headOnCalm;
        float phase = sideFloor + (forwardScatter + mix(1.18, .82, lowSun) * oblique) * mix(.65, 1., sunward);
        float rayWeight = phase * altFade * cloudPresent * camVis * validRay;
        vec3 rayTint = mix(vec3(1.06, .95, .78), vec3(1.02, .99, .94), smoothstep(.12, .55, sunDir.y));
        vec3 sunSrc = min(uSunLight, vec3(2.45));
        vec3 sunCol = (sunSrc * .72 + min(uCloudLight, vec3(1.0)) * .16) * rayTint;

        float sunSin = max(sunDir.y, .065);
        float blurLen = length(uSunRayBlur);
        vec2 crossSun = normalize(vec2(-sunDir.z, sunDir.x) + vec2(1e-5, 0.));
        vec2 blurDir = blurLen > 1e-5 ? uSunRayBlur / blurLen : crossSun;
        float jitter = ign(gl_FragCoord.xy);
        float spokeCloudGate = mix(smoothstep(.26, .46, skyCloudiness), smoothstep(.10, .26, skyCloudiness), lowSun);
        float sunFocus = oblique * headOnCalm * spokeCloudGate;
        float motion = clamp(uSunRayMotion, 0., 1.);
        float blurDamp = smoothstep(.005, .026, blurLen);
        float motionSoft = clamp(max(blurDamp, motion * .75), 0., 1.);
        float softBlur = blurLen * 2.5 * motionSoft;
        float falloff = max(uFogFalloff, .00025);
        float sunSpokesScale = sunFocus * mix(.06, .14, lowSun) * mix(1., .65, uSummer);
        float basinBase = mix(.22, .09, uSummer);
        float invSteps = 1. / float(RAY_STEPS);

        float scatter = 0.;
        float camTrans = 1.;
        for (int i = 0; i < RAY_STEPS; i++) {
          float u = (float(i) + jitter) * invSteps;
          float t = tStart + span * (.32 * u + .68 * u * u);
          float dt = span * (.32 + 1.36 * u) * invSteps;
          vec3 pos = uCameraPos + rd * t;
          if (pos.y > uCloudShadowBase) {
            float selfOcc = outerCloudOcc(pos.xz * ${WEATHER_SCALE} - uCloudWind + uCloudShadowOffset);
            camTrans *= 1. - .62 * selfOcc;
          }

          float dy = max(yCloud - pos.y, 0.);
          vec2 hit = pos.xz + sunDir.xz * (dy / sunSin);
          vec2 pBase = hit * ${WEATHER_SCALE} - uCloudWind + uCloudShadowOffset;
          float penumbra = clamp(dy * .06, 35., 120.) * ${WEATHER_SCALE};

          float occ;
          if (softBlur <= .0015) {
            vec2 off = blurDir * penumbra;
            occ = .70 * outerCloudOcc(pBase) + .15 * (outerCloudOcc(pBase + off) + outerCloudOcc(pBase - off));
          } else {
            vec2 spanVec = blurDir * (penumbra + softBlur);
            occ = .4 * outerCloudOcc(pBase) + .3 * (outerCloudOcc(pBase + spanVec) + outerCloudOcc(pBase - spanVec));
          }
          float lit = 1. - smoothstep(.04, .46, occ);

          float ang = float(i) * 2.3999632;
          vec2 rot = vec2(cos(ang), sin(ang));
          float nearOcc = max(
            max(outerCloudOcc(pBase + crossSun * .072), outerCloudOcc(pBase - crossSun * .072)),
            max(outerCloudOcc(pBase + rot * .15), outerCloudOcc(pBase - rot * .15))
          );
          float framedGap = smoothstep(.055, .34, nearOcc) * lit;
          float sCoord = dot(pBase, crossSun);
          float aCoord = dot(pBase, sunDir.xz);
          float microBeam = vnoise(vec2(sCoord * 26., aCoord * 7.) + 2.7) * .62
                          + vnoise(vec2(sCoord * 58., aCoord * 15.) - 6.1) * .38;
          float mb = smoothstep(.24, .82, microBeam);
          float stripes = mb > 1e-4 ? pow(mb, 1.65) : 0.;
          float stripesDamped = mix(stripes, .50, motionSoft);
          float sunSpokes = sunSpokesScale * stripesDamped * lit;
          float rayClear = framedGap * mix(.015, 2.22, stripesDamped) + sunSpokes;

          float groundVis = 1.;
          if (uShadowOn > .5) {
            vec4 sc = uShadowMatrix * vec4(pos, 1.);
            vec3 sp = sc.xyz / max(abs(sc.w), 1e-6) * .5 + .5;
            float inBox = step(.002, sp.x) * step(sp.x, .998) * step(.002, sp.y) * step(sp.y, .998) * step(0., sp.z) * step(sp.z, .999);
            float smp = textureLod(uShadowMap, vec3(clamp(sp.xy, vec2(.002), vec2(.998)), clamp(sp.z - uShadowBias * 2., 0., 1.)), 0.);
            groundVis = mix(1., smp, inBox);
          }

          float aboveFloor = max(pos.y - uFogBase, 0.);
          float subCloud = mix(.60, 1., smoothstep(uCloudShadowBase - 950., uCloudShadowBase + 60., pos.y))
                         * exp(-max(pos.y - uCloudShadowBase, 0.) * .0035);
          float basin = basinBase * exp(-aboveFloor * falloff * .85);
          float nearFade = smoothstep(55., 460., t);
          float stepWeight = (subCloud + basin) * nearFade * exp(-t * .000056) * (dt / 11000.);
          scatter += rayClear * groundVis * clamp(camTrans, 0., 1.) * stepWeight;
        }

        float beam = scatter * rayWeight;
        float motionFade = mix(1., .45, motion);
        float maxEnergy = mix(mix(.62, .68, lowSun), mix(.13, .34, lowSun), headOn);
        float energy = ((beam * 2.85) / (1. + beam * (2.85 / maxEnergy))) * motionFade * uBudgetFade;
        vec3 rgb = sunCol * energy;
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        if (!ok || any(isnan(rgb))) rgb = vec3(0.);
        gl_FragColor = vec4(clamp(rgb, 0., 16.), linDepth);
      }
    `,
  });

  const rayScene = new THREE.Scene();
  const rayCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const rayMesh = new THREE.Mesh(quadGeo, rayMaterial);
  rayMesh.frustumCulled = false;
  rayScene.add(rayMesh);

  const compositeUniforms = {
    uRays: { value: rayTarget.texture as THREE.Texture },
    uSceneDepth: { value: null as THREE.Texture | null },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
    uViewFromClip: { value: new THREE.Matrix4() },
    uRayRes: { value: new THREE.Vector2(1, 1) },
  };

  const compositeMaterial = new THREE.ShaderMaterial({
    uniforms: compositeUniforms,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    vertexShader: SUN_RAYS_QUAD_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D uRays;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform mat4 uViewFromClip;
      uniform vec2 uRayRes;
      varying vec2 vUv;

      float linearDepthAt(vec2 uv){
        float raw = textureLod(uSceneDepth, clamp(uv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.).r;
        if (raw >= .99999) return 1.;
        vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
        float dist = length(vp.xyz) / max(abs(vp.w), 1e-6);
        return clamp(dist / 40000., 0., 1.);
      }

      float bsplineWeight(float d){
        float ad = abs(d);
        return ad < .5 ? .75 - ad * ad : ad < 1.5 ? .5 * (1.5 - ad) * (1.5 - ad) : 0.;
      }

      void main(){
        float centerDepth = linearDepthAt(vUv);
        vec2 coord = vUv * uRayRes;
        ivec2 kBase = ivec2(floor(coord));
        vec2 s = fract(coord) - .5;
        ivec2 maxIdx = max(ivec2(uRayRes) - 1, ivec2(0));

        vec3 sumRgb = vec3(0.);
        float sumW = 0.;
        for (int j = -1; j <= 1; j++) {
          float wy = bsplineWeight(float(j) - s.y);
          for (int i = -1; i <= 1; i++) {
            float wx = bsplineWeight(float(i) - s.x);
            ivec2 tc = clamp(kBase + ivec2(i, j), ivec2(0), maxIdx);
            vec4 tap = texelFetch(uRays, tc, 0);
            float w = wx * wy * exp(-abs(tap.a - centerDepth) * 80.);
            sumRgb += tap.rgb * w;
            sumW += w;
          }
        }
        vec3 rgb = sumW > 1e-4 ? sumRgb / sumW : texelFetch(uRays, clamp(kBase, ivec2(0), maxIdx), 0).rgb;
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        if (!ok || any(isnan(rgb))) rgb = vec3(0.);
        gl_FragColor = vec4(clamp(rgb, 0., 16.), 0.);
      }
    `,
  });

  const compositeScene = new THREE.Scene();
  const compositeMesh = new THREE.Mesh(quadGeo, compositeMaterial);
  compositeMesh.frustumCulled = false;
  compositeScene.add(compositeMesh);

  let depthTexture: THREE.Texture | null = null;
  let fullWidth = 1;
  let fullHeight = 1;
  let failed = false;
  let verified = false;
  let fboVerified = false;
  let verifiedW = 0;
  let verifiedH = 0;
  let fusedComposite = false;
  let active = false;
  const clearColor = new THREE.Color();
  const fusedOutput = {
    rayTex: rayTarget.texture as THREE.Texture,
    rayRes: compositeUniforms.uRayRes.value,
    active: false,
    near: 20,
    far: 280000,
    viewFromClip: compositeUniforms.uViewFromClip.value,
  };

  const setFusedComposite = (value: boolean) => {
    fusedComposite = Boolean(value);
  };

  const getFusedOutput = () => {
    const cam = camera as THREE.PerspectiveCamera;
    fusedOutput.rayTex = rayTarget.texture;
    fusedOutput.active = active;
    fusedOutput.near = Number.isFinite(cam.near) ? cam.near : 20;
    fusedOutput.far = Number.isFinite(cam.far) ? cam.far : 280000;
    return fusedOutput;
  };

  const shouldDraw = () =>
    (budgetEnabled || budgetFade > 0.001) &&
    !failed &&
    Boolean(depthTexture) &&
    env.uCloudShadowOn.value >= 0.5 &&
    env.uSunDir.value.y > 0.012 &&
    env.uCloudShadowCover.value > 0.04 &&
    sunRayCloudPresence(
      env.uCloudShadowCover.value,
      env.uCloudShadowClear.value,
      env.uSunDir.value.y,
      env.uCloudShadowStyle.value,
    ) > 0.001;

  class SunRaysPass extends Pass {
    constructor() {
      super();
      this.needsSwap = false;
    }

    setDepthTexture(texture: THREE.Texture | null) {
      depthTexture = texture;
      rayUniforms.uSceneDepth.value = texture;
      compositeUniforms.uSceneDepth.value = texture;
    }

    setFusedComposite(value: boolean) {
      setFusedComposite(value);
    }

    getFusedOutput() {
      return getFusedOutput();
    }

    override setSize(width: number, height: number) {
      fullWidth = Math.max(1, Math.round(width));
      fullHeight = Math.max(1, Math.round(height));
    }

    override render(
      renderer: THREE.WebGLRenderer,
      _writeBuffer: THREE.WebGLRenderTarget,
      readBuffer: THREE.WebGLRenderTarget,
    ) {
      active = false;
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const rawDt = Number.isFinite(lastRenderMs) ? (nowMs - lastRenderMs) / 1000 : NaN;
      lastRenderMs = nowMs;
      if (budgetFade !== budgetTarget) {
        const dt = !Number.isFinite(rawDt) || rawDt > 0.25
          ? 0.016
          : Math.max(0, Math.min(0.1, rawDt));
        const step = dt * 0.9;
        if (budgetFade < budgetTarget) budgetFade = Math.min(budgetTarget, budgetFade + step);
        else {
          budgetFade = Math.max(budgetTarget, budgetFade - step);
          if (budgetTarget === 0 && budgetFade <= 0.001) budgetFade = 0;
        }
        rayUniforms.uBudgetFade.value = budgetFade;
      }
      if (!shouldDraw()) return;
      camera.updateMatrixWorld();

      if (!env.uShadowMap.value) {
        if (!fallbackShadow) fallbackShadow = createFallbackShadowDepth();
        rayUniforms.uShadowMap.value = fallbackShadow.depth;
      } else {
        rayUniforms.uShadowMap.value = env.uShadowMap.value;
      }

      const w = Math.max(1, fullWidth > 1 ? fullWidth : (readBuffer?.width || fullWidth));
      const h = Math.max(1, fullHeight > 1 ? fullHeight : (readBuffer?.height || fullHeight));
      const scale = Math.min(maxScale, Math.sqrt(650_000 / (w * h)));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      if (rayTarget.width !== tw || rayTarget.height !== th) rayTarget.setSize(tw, th);

      rayUniforms.uSceneDepth.value = depthTexture;
      rayUniforms.uCameraPos.value.copy(camera.position);
      rayUniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
      rayUniforms.uWorldFromView.value.copy(camera.matrixWorld);
      compositeUniforms.uSceneDepth.value = depthTexture;
      compositeUniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
      compositeUniforms.uRayRes.value.set(tw, th);

      const previousTarget = renderer.getRenderTarget();
      const previousAutoClear = renderer.autoClear;
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      const previousShaderError = renderer.debug.onShaderError;
      const diagnostics = renderer.debug.checkShaderErrors;
      let shaderFailed = false;
      if (!verified) {
        if (diagnostics !== false) renderer.debug.checkShaderErrors = true;
        renderer.debug.onShaderError = (...args) => {
          shaderFailed = true;
          if (previousShaderError) previousShaderError(...args);
          else console.warn('Sun rays shader unavailable');
        };
      }

      try {
        const gl = renderer.getContext();
        if (fallbackShadow && rayUniforms.uShadowMap.value === fallbackShadow.depth && !fallbackCleared) {
          renderer.setRenderTarget(fallbackShadow.target);
          renderer.clear(false, true, false);
          fallbackCleared = true;
        }
        renderer.setRenderTarget(rayTarget);
        const grew = tw > verifiedW || th > verifiedH;
        if (
          !hasGuaranteedHalfFloatFbo(renderer) &&
          (!fboVerified || grew) &&
          gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
        ) {
          throw new Error('Sun rays framebuffer is incomplete');
        }
        fboVerified = true;
        if (tw > verifiedW) verifiedW = tw;
        if (th > verifiedH) verifiedH = th;

        renderer.autoClear = false;
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);
        renderer.render(rayScene, rayCamera);
        if (shaderFailed) {
          failed = true;
          active = false;
          return;
        }

        if (fusedComposite) {
          verified = true;
          active = true;
        } else {
          renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
          renderer.render(compositeScene, rayCamera);
          if (shaderFailed) {
            failed = true;
            active = false;
          } else {
            verified = true;
            active = true;
          }
        }
      } catch (error) {
        failed = true;
        active = false;
        console.warn('Volumetric sun rays unavailable', error);
      } finally {
        renderer.debug.checkShaderErrors = diagnostics;
        renderer.debug.onShaderError = previousShaderError;
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = previousAutoClear;
        renderer.setClearColor(clearColor, clearAlpha);
      }
    }

    override dispose() {
      rayTarget.dispose();
      fallbackShadow?.target.dispose();
      quadGeo.dispose();
      rayMaterial.dispose();
      compositeMaterial.dispose();
    }
  }

  const pass = new SunRaysPass();
  return {
    pass,
    rayMesh,
    compositeMesh,
    setFusedComposite,
    getFusedOutput,
    setDepthTexture(texture: THREE.Texture | null) {
      depthTexture = texture;
      rayUniforms.uSceneDepth.value = texture;
      compositeUniforms.uSceneDepth.value = texture;
    },
    setDepthJitterUv(offset: THREE.Vector2) {
      rayUniforms.uDepthJitterUv.value = offset;
      compositeUniforms.uDepthJitterUv.value = offset;
    },
    setBudget(enabled: boolean, nextScale?: number, immediate = false) {
      budgetEnabled = enabled;
      budgetTarget = enabled ? 1 : 0;
      if (immediate) {
        budgetFade = budgetTarget;
        rayUniforms.uBudgetFade.value = budgetFade;
        if (budgetTarget === 0) active = false;
      }
      if (typeof nextScale === 'number' && Number.isFinite(nextScale) && nextScale > 0) {
        maxScale = Math.max(0.25, Math.min(0.75, nextScale));
      }
    },
    restored() {
      failed = false;
      verified = false;
      fboVerified = false;
      verifiedW = 0;
      verifiedH = 0;
      fallbackCleared = false;
      lastRenderMs = NaN;
      active = false;
    },
    getRenderTargetBytes(): number {
      let bytes = 0;
      if (rayTarget.width > 1 || rayTarget.height > 1) {
        bytes += rayTarget.width * rayTarget.height * 8;
      }
      if (fallbackShadow) bytes += 5;
      return bytes;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      const out: THREE.Texture[] = [rayTarget.texture];
      if (fallbackShadow) out.push(fallbackShadow.depth, fallbackShadow.target.texture);
      return out;
    },
    dispose() {
      pass.dispose();
    },
  };
}
