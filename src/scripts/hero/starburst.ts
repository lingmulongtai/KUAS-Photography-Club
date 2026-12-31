import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import type { Env } from './env.ts';

/**
 * Axis orientations (degrees) for photographic aperture-blade starbursts (光芒).
 * Tilted slightly off screen cardinal axes so rays read like an organic DSLR f/11-f/16 lens
 * rather than a rigid UI grid.
 */
export const STARBURST_AXES_8: readonly { angleDeg: number; weight: number }[] = [
  { angleDeg: 16, weight: 1.0 },
  { angleDeg: 106, weight: 1.0 },
  { angleDeg: 61, weight: 0.78 },
  { angleDeg: 151, weight: 0.78 },
];

export const STARBURST_AXES_6: readonly { angleDeg: number; weight: number }[] = [
  { angleDeg: 18, weight: 1.0 },
  { angleDeg: 78, weight: 0.92 },
  { angleDeg: 138, weight: 0.92 },
];

/** Quality tier parameters for half-res Kawase night-light streaks & full-res analytical sunstar. */
export function starburstTierConfig(tier: number) {
  if (tier <= 0) return { axes: STARBURST_AXES_6, passes: 3, maxWidth: 540, scale: 0.44 };
  if (tier === 1) return { axes: STARBURST_AXES_6, passes: 3, maxWidth: 680, scale: 0.50 };
  if (tier === 2) return { axes: STARBURST_AXES_8, passes: 3, maxWidth: 840, scale: 0.56 };
  if (tier === 3) return { axes: STARBURST_AXES_8, passes: 3, maxWidth: 960, scale: 0.62 };
  return { axes: STARBURST_AXES_8, passes: 3, maxWidth: 1120, scale: 0.68 };
}

/** Project sun direction into screen UV `[0..1]` (allows slight off-screen margin for incoming rays). */
export function projectSunScreenUv(
  camera: THREE.Camera,
  sunDir: THREE.Vector3,
  outUv: THREE.Vector2,
): { inFront: boolean; edgeFade: number; rotOffset: number } {
  const cam = camera as THREE.PerspectiveCamera;
  const worldX = cam.position.x + sunDir.x * 20000;
  const worldY = cam.position.y + sunDir.y * 20000;
  const worldZ = cam.position.z + sunDir.z * 20000;

  const m = cam.matrixWorldInverse.elements;
  const vx = m[0] * worldX + m[4] * worldY + m[8] * worldZ + m[12];
  const vy = m[1] * worldX + m[5] * worldY + m[9] * worldZ + m[13];
  const vz = m[2] * worldX + m[6] * worldY + m[10] * worldZ + m[14];

  const p = cam.projectionMatrix.elements;
  const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12];
  const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13];
  const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15];

  if (cw <= 1e-4) {
    outUv.set(-2, -2);
    return { inFront: false, edgeFade: 0, rotOffset: 0 };
  }

  const u = 0.5 + 0.5 * (cx / cw);
  const v = 0.5 + 0.5 * (cy / cw);
  outUv.set(u, v);

  // Smooth fade past viewport edge so rays glide naturally in/out as camera pans near the sun.
  const outside = Math.max(0, -u, u - 1, -v, v - 1);
  const edgeFade = outside >= 0.30 ? 0 : 1 - Math.min(1, outside / 0.30);
  const smoothEdge = edgeFade * edgeFade * (3 - 2 * edgeFade);
  // Subtle physical rotation tied to camera yaw so aperture diffraction blades feel optically real.
  const rotOffset = Math.atan2(cam.matrixWorld.elements[8], cam.matrixWorld.elements[10]) * 0.14;
  return { inFront: smoothEdge > 0.001, edgeFade: smoothEdge, rotOffset };
}

const FULLSCREEN_VS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

function createHalfFloatTarget(w = 1, h = 1) {
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.generateMipmaps = false;
  return rt;
}

const FALLBACK_DEPTH_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

const FALLBACK_ZERO_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

/**
 * Photographic optical starburst (光芒) post-processing system:
 *
 * 1. `extractPass` runs BEFORE `UnrealBloomPass` on the sharp pre-bloom linear HDR scene:
 *    - Samples a 1×1 live sun visibility & color probe (`uSunVisTex`) checking `uSceneDepth`
 *      and actual unoccluded HDR sun disc radiance (so clouds, ridges & buildings block it accurately).
 *    - Extracts concentrated pinpoint HDR highlights (streetlamps, bridge lanterns, car headlights,
 *      Kyoto Tower beacons, bright night windows, and strong sun glints) using a local contrast gate,
 *      then runs Kawase multi-pass separable directional streaks along 4 axes (8 rays; 6 rays low-tier).
 *
 * 2. `compositePass` runs AFTER `UnrealBloomPass` and BEFORE ACES `OutputPass`:
 *    - Additively composites the razor-sharp Kawase city starbursts + a full-resolution analytical
 *      f/16 optical sunstar with subtle lens diffraction chromatic dispersion onto linear HDR.
 */
export function createStarburst(env: Env, camera: THREE.Camera, quality = 1) {
  let config = starburstTierConfig(quality > 0.75 ? 3 : 1);
  let targetW = 1;
  let targetH = 1;
  let screenW = 1;
  let screenH = 1;
  let srcWidth = 1;
  let srcHeight = 1;
  let depthTexture: THREE.DepthTexture | null = null;
  let srcSceneTex: THREE.Texture | null = null;
  let srcOverlayTex: THREE.Texture | null = null;
  let srcVolAtmoTex: THREE.Texture | null = null;
  let srcVolAtmoMode = 0;
  let fusedComposite = false;
  let enabled = true;
  let apertureScale = 1.0;

  let extractTarget: THREE.WebGLRenderTarget | null = null;
  let histA: THREE.WebGLRenderTarget | null = null;
  let histB: THREE.WebGLRenderTarget | null = null;
  let histRead: THREE.WebGLRenderTarget | null = null;
  let histWrite: THREE.WebGLRenderTarget | null = null;
  let historyValid = false;
  let accumClearedForDay = false;
  let lastDayOnly = false;
  let lastSunActive = 0;
  const prevViewProj = new THREE.Matrix4();
  const curViewProj = new THREE.Matrix4();
  const curInvViewProj = new THREE.Matrix4();
  const prevCamPos = new THREE.Vector3();
  const moonDirView = new THREE.Vector3(0, -1, 0);
  let lastRenderMs = 0;
  let dayIdleSec = 0;
  let dayIdleLastMs = 0;
  let cityTargetsAllocated = false;

  let pingTarget: THREE.WebGLRenderTarget | null = null;
  let pongTarget: THREE.WebGLRenderTarget | null = null;
  // Tiny 1x1 stub kept for initial daytime clear transition; half-res targets allocate lazily only when needed.
  let accumTarget: THREE.WebGLRenderTarget | null = createHalfFloatTarget(1, 1);
  let accumTargetBound = false;
  let sunVisTarget: THREE.WebGLRenderTarget | null = null;
  const DAYTIME_RELEASE_SEC = 5.0;

  const sunUv = new THREE.Vector2(-2, -2);
  let depthJitterUv = new THREE.Vector2(0, 0);

  // 1×1 sun visibility & true-color probe reading pre-bloom HDR + scene depth
  const sunProbeMat = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      tOverlay: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      uHasOverlay: { value: 0 },
      tVolAtmo: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      uHasVolAtmo: { value: 0 },
      uVolAtmoMode: { value: 0 },
      uSceneDepth: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uDepthJitterUv: { value: depthJitterUv },
      uUseDepth: { value: false },
      uSunUv: { value: sunUv },
      uSunLight: env.uSunLight,
      uSunDir: env.uSunDir,
      uTexel: { value: new THREE.Vector2(1, 1) },
      uSunActive: { value: 0 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tScene;
      uniform sampler2D tOverlay;
      uniform float uHasOverlay;
      uniform sampler2D tVolAtmo;
      uniform float uHasVolAtmo;
      uniform float uVolAtmoMode;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform bool uUseDepth;
      uniform vec2 uSunUv;
      uniform vec3 uSunLight;
      uniform vec3 uSunDir;
      uniform vec2 uTexel;
      uniform float uSunActive;
      varying vec2 vUv;

      vec3 sampleProbeHDR(vec2 uv, out bool ok) {
        vec3 c = textureLod(tScene, uv, 0.0).rgb;
        ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && !any(isnan(c));
        if (!ok) return vec3(0.0);
        c = clamp(c, 0.0, 64.0);
        if (uHasVolAtmo > 0.5) {
          vec4 va = textureLod(tVolAtmo, uv, 0.0);
          bool vaOk = va.r < 1e20 && va.g < 1e20 && va.b < 1e20 && va.a < 1e20
                   && va.r >= 0.0 && va.g >= 0.0 && va.b >= 0.0 && va.a >= 0.0
                   && !any(isnan(va));
          if (vaOk) {
            vec3 vaRgb = clamp(va.rgb, 0.0, 64.0);
            if (uVolAtmoMode > 0.5) {
              c = clamp(c + vaRgb, 0.0, 64.0);
            } else {
              float vaA = clamp(va.a, 0.0, 1.0);
              c = clamp(vaRgb + c * (1.0 - vaA), 0.0, 64.0);
            }
          }
        }
        if (uHasOverlay > 0.5) {
          vec4 ov = textureLod(tOverlay, uv, 0.0);
          bool ovOk = ov.r < 1e20 && ov.g < 1e20 && ov.b < 1e20 && ov.a < 1e20
                   && ov.r >= 0.0 && ov.g >= 0.0 && ov.b >= 0.0 && ov.a >= 0.0
                   && !any(isnan(ov));
          if (ovOk) {
            float ovA = clamp(ov.a, 0.0, 1.0);
            c = clamp(clamp(ov.rgb, 0.0, 64.0) + c * (1.0 - ovA), 0.0, 64.0);
          }
        }
        return c;
      }

      void main() {
        if (uSunActive <= 0.001 || uSunDir.y <= -0.025) {
          gl_FragColor = vec4(0.0);
          return;
        }
        // Sample a compact 9-tap disc around projected sun UV on the sharp pre-bloom HDR buffer.
        // Thick clouds attenuate HDR below ~1.6; mountains/buildings fail depth >= 0.99992.
        float rPx = 5.0;
        vec2 offsets[9];
        offsets[0] = vec2( 0.0,  0.0);
        offsets[1] = vec2( 1.0,  0.0);
        offsets[2] = vec2(-1.0,  0.0);
        offsets[3] = vec2( 0.0,  1.0);
        offsets[4] = vec2( 0.0, -1.0);
        offsets[5] = vec2( 0.707,  0.707);
        offsets[6] = vec2(-0.707,  0.707);
        offsets[7] = vec2( 0.707, -0.707);
        offsets[8] = vec2(-0.707, -0.707);

        // Reference sky luminance slightly outside the sun disc so uniform bright haze never false-triggers.
        vec2 refUv0 = clamp(uSunUv + vec2(28.0, 14.0) * uTexel, vec2(0.002), vec2(0.998));
        vec2 refUv1 = clamp(uSunUv + vec2(-28.0, 14.0) * uTexel, vec2(0.002), vec2(0.998));
        bool refOk0;
        bool refOk1;
        vec3 refC = 0.5 * (sampleProbeHDR(refUv0, refOk0) + sampleProbeHDR(refUv1, refOk1));
        refC = clamp(refC, 0.0, 12.0);
        float refPeak = max(refC.r, max(refC.g, refC.b));

        float visSum = 0.0;
        vec3 colSum = vec3(0.0);
        float colW = 0.0;
        float altSmooth = smoothstep(-0.018, 0.045, uSunDir.y);

        for (int i = 0; i < 9; i++) {
          vec2 suv = uSunUv + offsets[i] * rPx * uTexel;
          if (suv.x < 0.001 || suv.x > 0.999 || suv.y < 0.001 || suv.y > 0.999) continue;
          float depthOk = 1.0;
          if (uUseDepth) {
            float d = textureLod(uSceneDepth, clamp(suv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
            // Match sun-rays.ts / clouds-v2-shader.ts: only true sky (depthWrite=false -> 1.0) passes;
            // distant mountain ridges at 50-80 km sit around 0.99995..0.99997 and must occlude the sun.
            depthOk = step(0.99999, d);
          }
          if (depthOk < 0.5) continue;
          bool ok;
          vec3 c = sampleProbeHDR(suv, ok);
          if (!ok) continue;
          // Use peak channel so deep red-orange low sunset suns (high R, lower luma) still trigger boldly.
          float peak = max(c.r, max(c.g, c.b));
          float minPeak = max(1.15, refPeak * 1.18 + 0.42);
          float w = smoothstep(minPeak, minPeak + 2.0, peak);
          float tapW = (i == 0) ? 1.8 : 1.0;
          visSum += w * tapW;
          if (w > 0.01) {
            colSum += normalize(max(c, vec3(0.05))) * w * tapW;
            colW += w * tapW;
          }
        }

        // Normalize so even a half-peeking ridge/cloud sun disc triggers a bold diamond starburst!
        float vis = clamp(visSum / 4.2, 0.0, 1.0) * altSmooth * uSunActive;
        vec3 sunHue = colW > 0.001
          ? normalize(colSum / colW)
          : normalize(max(uSunLight, vec3(1.0, 0.85, 0.65)));
        gl_FragColor = vec4(sunHue, vis);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  sunProbeMat.customProgramCacheKey = () => 'starburst-sun-probe';

  // Half-res pinpoint HDR bright-pass with separate sky (stars/meteors) & ground (city/streetlamps) gates:
  // - Sky (`depth >= 0.99999`): exact `uMoonDirView` disc mask, generous star/meteor threshold (0.48),
  //   and orthogonal-min gate that passes both pinpoint stars and 1D shooting-star streaks at any angle.
  // - Ground (`depth < 0.99999`): 2nd-brightest cardinal gate + threshold (0.98) + distance fade
  //   isolating curated streetlamps, voxel lanterns, bridges, and Kyoto Tower while rejecting broad windows.
  const extractMat = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      tOverlay: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      uHasOverlay: { value: 0 },
      tVolAtmo: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      uHasVolAtmo: { value: 0 },
      uVolAtmoMode: { value: 0 },
      uSceneDepth: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uDepthJitterUv: { value: depthJitterUv },
      uUseDepth: { value: false },
      uViewFromClip: { value: new THREE.Matrix4() },
      uMoonDirView: { value: moonDirView },
      uTexel: { value: new THREE.Vector2(1, 1) },
      uSpan: { value: 2.0 },
      uCity: env.uCity,
      uSunDir: env.uSunDir,
      uSunUv: { value: sunUv },
      uSunActive: { value: 0 },
      uAspect: { value: 1.6 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tScene;
      uniform sampler2D tOverlay;
      uniform float uHasOverlay;
      uniform sampler2D tVolAtmo;
      uniform float uHasVolAtmo;
      uniform float uVolAtmoMode;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform bool uUseDepth;
      uniform mat4 uViewFromClip;
      uniform vec3 uMoonDirView;
      uniform vec2 uTexel;
      uniform float uSpan;
      uniform float uCity;
      uniform vec3 uSunDir;
      uniform vec2 uSunUv;
      uniform float uSunActive;
      uniform float uAspect;
      varying vec2 vUv;

      vec3 safeSample(vec2 uv, bool allowAurora) {
        vec2 cuv = clamp(uv, vec2(0.0005), vec2(0.9995));
        vec3 raw = textureLod(tScene, cuv, 0.0).rgb;
        bool ok = raw.r < 1e20 && raw.g < 1e20 && raw.b < 1e20 && raw.r >= 0.0 && raw.g >= 0.0 && raw.b >= 0.0 && !any(isnan(raw));
        vec3 c = ok ? min(raw, vec3(32.0)) : vec3(0.0);
        if (uHasVolAtmo > 0.5) {
          vec4 va = textureLod(tVolAtmo, cuv, 0.0);
          bool vaOk = va.r < 1e20 && va.g < 1e20 && va.b < 1e20 && va.a < 1e20
                   && va.r >= 0.0 && va.g >= 0.0 && va.b >= 0.0 && va.a >= 0.0
                   && !any(isnan(va));
          if (vaOk) {
            vec3 vaRgb = min(va.rgb, vec3(32.0));
            if (uVolAtmoMode > 0.5) {
              if (allowAurora) c = min(c + vaRgb, vec3(32.0));
            } else {
              float vaA = clamp(va.a, 0.0, 1.0);
              // Valley fog droplets diffuse point-source coherence into soft bloom rather than crisp diffraction spikes.
              float mistClear = 1.0 - smoothstep(0.06, 0.34, vaA);
              c = min(c * (1.0 - vaA) * mistClear, vec3(32.0));
            }
          }
        }
        if (uHasOverlay > 0.5) {
          vec4 ov = textureLod(tOverlay, cuv, 0.0);
          bool ovOk = ov.r < 1e20 && ov.g < 1e20 && ov.b < 1e20 && ov.a < 1e20
                   && ov.r >= 0.0 && ov.g >= 0.0 && ov.b >= 0.0 && ov.a >= 0.0
                   && !any(isnan(ov));
          if (ovOk) {
            float ovA = clamp(ov.a, 0.0, 1.0);
            c = min(min(ov.rgb, vec3(32.0)) + c * (1.0 - ovA), vec3(32.0));
          }
        }
        return c;
      }

      float luma(vec3 c) {
        return dot(c, vec3(0.2126, 0.7152, 0.0722));
      }

      float sampleMetric(vec3 c) {
        return mix(luma(c), max(c.r, max(c.g, c.b)), 0.35);
      }

      void main() {
        // Mask out the solar disc itself when the analytical full-res sunstar is active
        // so Kawase streaks never create ghost double-rays behind the crisp f/16 sunstar.
        if (uSunActive > 0.05) {
          vec2 sd = (vUv - uSunUv) * vec2(uAspect, 1.0);
          if (dot(sd, sd) < 0.0016) {
            gl_FragColor = vec4(0.0);
            return;
          }
        }

        float depth = uUseDepth ? textureLod(uSceneDepth, clamp(vUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r : 0.5;
        bool isSky = uUseDepth && depth >= 0.99999;

        // Exact angular Moon-disc rejection on sky pixels (~1.5 deg cone > Moon 0.66 deg radius)
        // so the Moon never gets a fake cross while stars and shooting stars stay unattenuated.
        if (isSky) {
          vec4 vp = uViewFromClip * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
          vec3 viewDir = normalize(vp.xyz / max(abs(vp.w), 1e-6));
          if (dot(viewDir, uMoonDirView) > 0.99966) {
            gl_FragColor = vec4(0.0);
            return;
          }
        }

        // Full-footprint pinpoint-preserving 5-tap sample: eliminates sub-pixel gaps between
        // half-res texels so 1-2px stars, meteors, and streetlamps stay steady without beat flicker.
        vec2 o = uTexel * clamp(uSpan * 0.36, 0.40, 1.05);
        vec3 cCenter = safeSample(vUv, isSky);
        vec3 c0 = safeSample(vUv + vec2(-o.x, -o.y), isSky);
        vec3 c1 = safeSample(vUv + vec2( o.x, -o.y), isSky);
        vec3 c2 = safeSample(vUv + vec2(-o.x,  o.y), isSky);
        vec3 c3 = safeSample(vUv + vec2( o.x,  o.y), isSky);
        vec3 cAvg = 0.25 * (c0 + c1 + c2 + c3);
        vec3 cMax = max(cCenter, max(max(c0, c1), max(c2, c3)));

        vec3 peakCol = isSky
          ? (0.35 * cCenter + 0.50 * cMax + 0.15 * cAvg)
          : (0.45 * cCenter + 0.35 * cMax + 0.20 * cAvg);
        float metric = sampleMetric(peakCol);

        float night = smoothstep(0.08, 0.55, uCity);
        // Sky (stars & shooting stars): 0.26 night threshold captures both 1st/2nd-mag stars and meteors cleanly.
        // Ground (city lights & streetlamps): 0.98 stays above ordinary building windows (<= 0.94 HDR)
        // while cleanly capturing curated road streetlamps, voxel lanterns, bridges, and Kyoto Tower.
        float thresh = isSky ? mix(3.40, 0.26, night) : mix(3.40, 0.98, night);
        float excess = max(0.0, metric - thresh);
        if (excess <= 1e-4) {
          gl_FragColor = vec4(0.0);
          return;
        }

        vec2 r1 = uTexel * 4.5;
        float n0 = sampleMetric(safeSample(vUv + vec2( r1.x,  0.0), isSky));
        float n1 = sampleMetric(safeSample(vUv + vec2(-r1.x,  0.0), isSky));
        float n2 = sampleMetric(safeSample(vUv + vec2( 0.0,  r1.y), isSky));
        float n3 = sampleMetric(safeSample(vUv + vec2( 0.0, -r1.y), isSky));
        float lo01 = min(n0, n1), hi01 = max(n0, n1);
        float lo23 = min(n2, n3), hi23 = max(n2, n3);
        float secondMax = max(min(hi01, hi23), max(lo01, lo23));

        vec2 r2 = uTexel * 9.5;
        float outerLum = 0.25 * (
          sampleMetric(safeSample(vUv + vec2( r2.x,  r2.y * 0.5), isSky)) +
          sampleMetric(safeSample(vUv + vec2(-r2.x,  r2.y * 0.5), isSky)) +
          sampleMetric(safeSample(vUv + vec2( r2.x, -r2.y * 0.5), isSky)) +
          sampleMetric(safeSample(vUv + vec2(-r2.x, -r2.y * 0.5), isSky))
        );

        float gate;
        float distFade = 1.0;
        if (isSky) {
          // Orthogonal-min check: at least one axis perpendicular to a star or 1D shooting-star streak
          // is dark night sky, while broad 2D clouds / bright twilight gradients stay bright on both axes.
          float orthoMin = min(hi01, hi23);
          float skyContrast = max(0.0, metric - orthoMin * 1.15 - 0.07);
          float skyField = max(0.0, metric - outerLum * 1.18 - 0.05);
          // Stars only emerge after civil twilight ends (uSunDir.y < -0.04); keep sunset clouds & tree gaps burst-free.
          float starSkyMask = 1.0 - smoothstep(-0.10, -0.04, uSunDir.y);
          gate = smoothstep(0.05, 0.30, skyContrast) * smoothstep(0.05, 0.32, skyField) * starSkyMask;
          distFade = 1.0;
        } else {
          // Exact 2nd-brightest of 4 cardinal neighbors rejects wide windows & dense horizon glow
          // while passing isolated streetlamps, lanterns, and landmark beacons.
          float pointContrast = max(0.0, metric - secondMax * mix(1.06, 1.18, night) - 0.11);
          float fieldContrast = max(0.0, metric - outerLum * mix(1.04, 1.24, night) - 0.08);
          float pinpointGate = smoothstep(0.06, 0.38, pointContrast) * smoothstep(0.06, 0.40, fieldContrast);
          float hotIso = smoothstep(0.06, 0.34, metric - secondMax * 1.16 - 0.10);
          float hotCore = smoothstep(1.9, 3.4, metric) * hotIso * smoothstep(0.06, 0.34, metric - outerLum * 1.16);
          gate = max(pinpointGate, hotCore);
          if (uUseDepth) {
            vec4 viewPos = uViewFromClip * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
            float eyeDist = length(viewPos.xyz) / max(abs(viewPos.w), 1e-6);
            distFade = (1.0 - smoothstep(2600.0, 6200.0, eyeDist)) * mix(0.68, 1.0, smoothstep(10.0, 40.0, eyeDist));
          }
        }

        float soft = excess / (excess + mix(1.4, isSky ? 0.55 : 0.38, night));
        float gain = isSky ? mix(0.45, 1.50, night) : mix(0.42, 1.52, night);
        vec3 normHue = peakCol / max(metric, 1e-4);
        float energy = min(excess, 4.5) * soft * gate * distFade * gain;
        gl_FragColor = vec4(normHue * energy, isSky ? 1.0 : 0.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  extractMat.customProgramCacheKey = () => 'starburst-extract';

  // Camera-reprojected temporal persistence pass with 3-band alpha encoding:
  // - Ground (0.00..0.55): smooth ~0.80s build-up so stationary streetlamps/beacons reach full streak ramp (0.55)
  //   while fast-moving car headlights stay below 0.15 and produce zero flicker.
  // - Fast sky meteor (0.60..0.68): instant full streak ramp on arrival + immediate zero-ghost cutoff behind head.
  // - Steady sky star (0.85..1.00): smooth EMA scintillation damping + anti-flicker bridge across brief twinkle dips.
  const persistMat = new THREE.ShaderMaterial({
    uniforms: {
      tCur: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      tPrevHist: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uSceneDepth: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uDepthJitterUv: { value: depthJitterUv },
      uUseDepth: { value: false },
      uHistoryValid: { value: false },
      uPrevViewProj: { value: new THREE.Matrix4() },
      uInvViewProj: { value: new THREE.Matrix4() },
      uHistTexel: { value: new THREE.Vector2(1, 1) },
      uDt: { value: 0.016 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tCur;
      uniform sampler2D tPrevHist;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform bool uUseDepth;
      uniform bool uHistoryValid;
      uniform mat4 uPrevViewProj;
      uniform mat4 uInvViewProj;
      uniform vec2 uHistTexel;
      uniform float uDt;
      varying vec2 vUv;

      float luma(vec3 c) {
        return dot(c, vec3(0.2126, 0.7152, 0.0722));
      }

      vec3 safeCur(vec2 uv) {
        vec3 c = textureLod(tCur, clamp(uv, vec2(0.0005), vec2(0.9995)), 0.0).rgb;
        bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r >= 0.0 && c.g >= 0.0 && c.b >= 0.0 && !any(isnan(c));
        return ok ? min(c, vec3(12.0)) : vec3(0.0);
      }

      vec4 safePrev(vec2 uv) {
        vec4 s = textureLod(tPrevHist, clamp(uv, vec2(0.0005), vec2(0.9995)), 0.0);
        bool ok = s.r < 1e20 && s.g < 1e20 && s.b < 1e20 && s.a < 1e20
               && s.r >= 0.0 && s.g >= 0.0 && s.b >= 0.0 && s.a >= 0.0
               && !any(isnan(s));
        return ok ? vec4(min(s.rgb, vec3(12.0)), clamp(s.a, 0.0, 1.0)) : vec4(0.0);
      }

      void main() {
        vec3 curRgb = safeCur(vUv);
        float curLuma = luma(curRgb);
        float depth = uUseDepth ? textureLod(uSceneDepth, clamp(vUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r : 0.9999;
        bool isSky = uUseDepth && depth >= 0.99999;

        vec3 prevRgb = vec3(0.0);
        float prevP = 0.0;

        if (uHistoryValid) {
          float safeDepth = min(depth, 0.999999);
          vec4 ndc = vec4(vUv * 2.0 - 1.0, safeDepth * 2.0 - 1.0, 1.0);
          vec4 prevClip = uPrevViewProj * (uInvViewProj * ndc);
          vec2 prevUv = prevClip.w > 1e-5 ? (prevClip.xy / prevClip.w) * 0.5 + 0.5 : vec2(-2.0);

          if (prevUv.x >= 0.002 && prevUv.x <= 0.998 && prevUv.y >= 0.002 && prevUv.y <= 0.998) {
            vec4 prev = safePrev(prevUv);
            prevRgb = prev.rgb;
            prevP = prev.a;

            // Tiny 1-texel cross check when lit so sub-pixel camera jitter never drops stationary stars/lamps,
            // slightly damped on ground so moving cars cannot surf their own history across adjacent texels.
            if (curLuma > 0.002) {
              vec4 nE = safePrev(prevUv + vec2( uHistTexel.x, 0.0));
              vec4 nW = safePrev(prevUv + vec2(-uHistTexel.x, 0.0));
              vec4 nN = safePrev(prevUv + vec2(0.0,  uHistTexel.y));
              vec4 nS = safePrev(prevUv + vec2(0.0, -uHistTexel.y));
              vec4 bestN = nE;
              if (nW.a > bestN.a) bestN = nW;
              if (nN.a > bestN.a) bestN = nN;
              if (nS.a > bestN.a) bestN = nS;
              float crossScale = isSky ? 0.88 : 0.80;
              float crossP = bestN.a * crossScale;
              if (crossP > prevP) {
                prevP = crossP;
                prevRgb = bestN.rgb;
              }
            }
          }
        }

        float p;
        vec3 smoothRgb;
        if (isSky) {
          if (curLuma > 0.002) {
            float prevLuma = luma(prevRgb);
            // Brand-new sky pixel (shooting-star head) starts at p = 0.60 (instant full starburst!);
            // stationary stars that stay at the reprojected pixel climb smoothly toward p = 1.0 over ~0.35s.
            bool meteorBurst = prevP < 0.56 || curLuma > prevLuma * 1.45 + 0.08;
            if (meteorBurst) {
              p = 0.60;
              smoothRgb = curRgb;
            } else {
              p = min(1.0, max(prevP, 0.60) + uDt / 0.85);
              smoothRgb = mix(prevRgb, curRgb, 1.0 - exp(-uDt * 4.5));
            }
          } else {
            // Only steady stationary stars (prevP >= 0.72) bridge brief 1-2 frame twinkle dips;
            // fast-moving shooting stars (prevP ~ 0.60) cut off immediately so zero ghost beads trail behind them!
            float isSteadyStar = smoothstep(0.68, 0.86, prevP);
            smoothRgb = prevRgb * exp(-uDt * 9.0) * isSteadyStar;
            p = luma(smoothRgb) > 0.002 ? max(0.72, prevP - uDt * 0.25) : 0.0;
          }
        } else {
          if (curLuma > 0.003) {
            p = min(0.55, prevP + uDt * (0.55 / 0.80));
            smoothRgb = prevP > 0.04 ? mix(prevRgb, curRgb, 1.0 - exp(-uDt * 4.2)) : curRgb;
          } else {
            p = max(0.0, prevP - uDt * (0.55 / 0.20));
            smoothRgb = prevRgb * exp(-uDt * 14.0);
          }
        }

        gl_FragColor = vec4(clamp(smoothRgb, 0.0, 12.0), clamp(p, 0.0, 1.0));
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  persistMat.customProgramCacheKey = () => 'starburst-persist';

  // Exact base-3 max-convolution Kawase directional streak filter (strides [1, 3, 9], weights b^s and b^(2s)).
  // Pass 0 gates input energy by smoothstep(0.15, 0.55, input.a) so moving car headlights produce zero flicker
  // while steady ground lamps (0.55), shooting stars (0.60), and steady stars (0.85..1.0) shine at full strength.
  const streakMat = new THREE.ShaderMaterial({
    uniforms: {
      tInput: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uDirStep: { value: new THREE.Vector2(0, 0) },
      uW1: { value: 0.85 },
      uW2: { value: 0.7225 },
      uPassIndex: { value: 0 },
      uApplyRamp: { value: 0 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tInput;
      uniform vec2 uDirStep;
      uniform float uW1;
      uniform float uW2;
      uniform float uPassIndex;
      uniform float uApplyRamp;
      varying vec2 vUv;

      vec3 sampleStreak(vec2 uv) {
        vec4 s = textureLod(tInput, uv, 0.0);
        float ramp = uApplyRamp > 0.5 ? smoothstep(0.15, 0.55, clamp(s.a, 0.0, 1.0)) : 1.0;
        return s.rgb * ramp;
      }

      void main() {
        vec3 c0 = sampleStreak(vUv);
        vec2 uvP1 = clamp(vUv + uDirStep, vec2(0.0005), vec2(0.9995));
        vec2 uvM1 = clamp(vUv - uDirStep, vec2(0.0005), vec2(0.9995));
        vec2 uvP2 = clamp(vUv + uDirStep * 2.0, vec2(0.0005), vec2(0.9995));
        vec2 uvM2 = clamp(vUv - uDirStep * 2.0, vec2(0.0005), vec2(0.9995));

        vec3 cP1 = sampleStreak(uvP1);
        vec3 cM1 = sampleStreak(uvM1);
        vec3 cP2 = sampleStreak(uvP2);
        vec3 cM2 = sampleStreak(uvM2);

        // Subtle photographic diffraction dispersion along outer streak passes
        vec3 tint1 = mix(vec3(1.0), vec3(1.04, 0.99, 0.94), smoothstep(0.5, 2.0, uPassIndex));
        vec3 tint2 = mix(vec3(1.0), vec3(1.08, 0.96, 0.90), smoothstep(0.5, 2.0, uPassIndex));

        vec3 outC = max(
          c0,
          max(
            max(cP1, cM1) * (uW1 * tint1),
            max(cP2, cM2) * (uW2 * tint2)
          )
        );
        bool ok = outC.r < 1e20 && outC.g < 1e20 && outC.b < 1e20 && !any(isnan(outC));
        gl_FragColor = vec4(ok ? clamp(outC, 0.0, 12.0) : vec3(0.0), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });
  streakMat.customProgramCacheKey = () => 'starburst-streak';

  // Additive accumulation helper for merging each streak axis into accumTarget
  const accumMat = new THREE.ShaderMaterial({
    uniforms: {
      tAxis: { value: FALLBACK_DEPTH_TEX as THREE.Texture },
      uAxisWeight: { value: 1.0 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tAxis;
      uniform float uAxisWeight;
      varying vec2 vUv;
      void main() {
        vec3 c = textureLod(tAxis, vUv, 0.0).rgb * uAxisWeight;
        bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && !any(isnan(c));
        gl_FragColor = vec4(ok ? clamp(c, 0.0, 24.0) : vec3(0.0), 1.0);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
  });
  accumMat.customProgramCacheKey = () => 'starburst-accum';

  // Final full-resolution additive composite: Kawase city starbursts + razor-sharp analytical f/16 Sunstar
  const compositeMat = new THREE.ShaderMaterial({
    uniforms: {
      tStarburst: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      tSunVis: { value: FALLBACK_ZERO_TEX as THREE.Texture },
      uSunUv: { value: sunUv },
      uSunDir: env.uSunDir,
      uSunLight: env.uSunLight,
      uCity: env.uCity,
      uAspect: { value: 1.6 },
      uSunRot: { value: 0.28 },
      uSunActive: { value: 0 },
      uSunIntensity: { value: 1.0 },
      uCityGain: { value: 1.0 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tStarburst;
      uniform sampler2D tSunVis;
      uniform vec2 uSunUv;
      uniform vec3 uSunDir;
      uniform vec3 uSunLight;
      uniform float uCity;
      uniform float uAspect;
      uniform float uSunRot;
      uniform float uSunActive;
      uniform float uSunIntensity;
      uniform float uCityGain;
      varying vec2 vUv;

      void main() {
        // 1. Kawase multi-axis city & specular starbursts (streetlamps, lanterns, Kyoto Tower, stars)
        vec3 cityStar = textureLod(tStarburst, vUv, 0.0).rgb;
        bool okCity = cityStar.r < 1e20 && cityStar.g < 1e20 && cityStar.b < 1e20 && !any(isnan(cityStar));
        vec3 rawCity = okCity ? clamp(cityStar, 0.0, 12.0) : vec3(0.0);
        float cityPeak = max(rawCity.r, max(rawCity.g, rawCity.b));
        // Subtle hue-preserving sharpening curve trims bilinear upsample skirts so rays stay needle-thin on low tiers
        float sharpGain = cityPeak > 1e-4 ? pow(cityPeak / (cityPeak + 0.10), 0.22) : 0.0;
        vec3 scaledCity = rawCity * sharpGain * uCityGain;
        // Gentle highlight shoulder preserves vivid color saturation and prevents overlapping lamps from turning white
        vec3 outRgb = scaledCity / (1.0 + scaledCity * 0.28);

        // 2. Full-resolution wide-aperture cinema solar veiling glare + aperture-linked f/16 Sunstar
        if (uSunActive > 0.001 && uSunDir.y > -0.02) {
          vec4 probe = textureLod(tSunVis, vec2(0.5), 0.0);
          float vis = clamp(probe.a, 0.0, 1.0);
          if (vis > 0.004) {
            vec2 d = (vUv - uSunUv) * vec2(uAspect, 1.0);
            float r = length(d);
            if (r < 0.92) {
              float ang = (r > 1e-5 ? atan(d.y, d.x) : 0.0) - uSunRot;
              float golden = 1.0 - smoothstep(0.06, 0.34, uSunDir.y);
              float outerFade = 1.0 - smoothstep(0.68, 0.92, r);

              // Crisp golden solar orb + molten amber edge-wrap bloom + tightened lens veiling glare (0 extra samplers)
              float coreGlow = exp(-r * 28.0) * mix(0.42, 0.72, golden);
              float edgeHalo = exp(-r * 7.8) * mix(0.18, 0.42, golden);
              float veilGlare = exp(-r * 3.8) * mix(0.035, 0.11, golden) * outerFade;

              // Restrained 8-point aperture diffraction spikes: whisper-subtle at default open aperture,
              // expanding smoothly to crisp f/16 sunstars when stopped down in Pro Viewfinder
              float spikeGain = mix(0.08, 1.0, smoothstep(1.12, 2.25, uSunIntensity));
              float c4 = abs(cos(ang * 4.0));
              float c4Sub = abs(cos((ang + 0.39269908) * 4.0));
              float sharpMain = mix(42.0, 290.0, smoothstep(0.0, 0.20, r));
              float sharpSub = mix(52.0, 320.0, smoothstep(0.0, 0.15, r));
              float mainRay = c4 > 1e-4 ? pow(max(c4, 1e-4), sharpMain) : 0.0;
              float subRay = c4Sub > 1e-4 ? pow(max(c4Sub, 1e-4), sharpSub) : 0.0;

              float lenMain = mix(0.18, 0.52, spikeGain);
              float lenSub = mix(0.10, 0.28, spikeGain);
              float fallMain = (1.0 - smoothstep(0.0, lenMain, r)) / (1.0 + r * 16.0 + r * r * 54.0);
              float fallSub = (1.0 - smoothstep(0.0, lenSub, r)) / (1.0 + r * 20.0 + r * r * 72.0);

              // Subtle optical chromatic dispersion along primary diffraction rays (authentic lens prism!)
              float prismWave = sin(r * 46.0 - 1.2);
              vec3 prismTint = vec3(
                1.0 + 0.24 * prismWave * smoothstep(0.03, 0.16, r),
                1.0 + 0.06 * sin(r * 46.0 + 0.8) * smoothstep(0.03, 0.16, r),
                1.0 - 0.20 * prismWave * smoothstep(0.03, 0.16, r)
              );

              float rayEnergy = (mainRay * fallMain * 2.25 + subRay * fallSub * 0.75) * spikeGain;

              vec3 baseHue = mix(
                max(probe.rgb, vec3(0.85, 0.80, 0.72)),
                vec3(1.0, 0.78, 0.44),
                golden * 0.62
              );
              vec3 coreCol = mix(baseHue, vec3(1.0, 0.95, 0.84), 0.52);
              vec3 veilCol = mix(baseHue, vec3(1.0, 0.66, 0.28), golden * 0.65);
              float glareScale = clamp(0.78 + 0.22 * uSunIntensity, 0.85, 1.22);
              vec3 opticalGlare = (coreCol * coreGlow + veilCol * (edgeHalo + veilGlare))
                * (vis * mix(0.95, 1.24, golden) * glareScale);
              vec3 sunSpikes = baseHue * (rayEnergy * prismTint) * (vis * mix(1.02, 1.32, golden) * uSunIntensity);
              outRgb += clamp(opticalGlare + sunSpikes, 0.0, 14.0);
            }
          }
        }

        gl_FragColor = vec4(clamp(outRgb, 0.0, 16.0), 1.0);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
  });
  compositeMat.customProgramCacheKey = () => 'starburst-composite';

  const probeQuad = new FullScreenQuad(sunProbeMat);
  const extractQuad = new FullScreenQuad(extractMat);
  const persistQuad = new FullScreenQuad(persistMat);
  const streakQuad = new FullScreenQuad(streakMat);
  const accumQuad = new FullScreenQuad(accumMat);
  const compositeQuad = new FullScreenQuad(compositeMat);

  const releaseCityTargets = () => {
    extractTarget?.dispose();
    extractTarget = null;
    histA?.dispose();
    histA = null;
    histB?.dispose();
    histB = null;
    histRead = null;
    histWrite = null;
    pingTarget?.dispose();
    pingTarget = null;
    pongTarget?.dispose();
    pongTarget = null;
    accumTarget?.dispose();
    accumTarget = null;
    accumTargetBound = false;
    cityTargetsAllocated = false;
    targetW = 0;
    targetH = 0;
    historyValid = false;
    dayIdleSec = 0;
    dayIdleLastMs = 0;
    persistMat.uniforms.tCur.value = FALLBACK_ZERO_TEX;
    persistMat.uniforms.tPrevHist.value = FALLBACK_ZERO_TEX;
    streakMat.uniforms.tInput.value = FALLBACK_ZERO_TEX;
    accumMat.uniforms.tAxis.value = FALLBACK_ZERO_TEX;
    compositeMat.uniforms.tStarburst.value = FALLBACK_ZERO_TEX;
  };

  const releaseAllTargets = () => {
    releaseCityTargets();
    sunVisTarget?.dispose();
    sunVisTarget = null;
    compositeMat.uniforms.tSunVis.value = FALLBACK_ZERO_TEX;
  };

  const ensureSunVisTarget = () => {
    if (!sunVisTarget) {
      sunVisTarget = createHalfFloatTarget(1, 1);
      compositeMat.uniforms.tSunVis.value = sunVisTarget.texture;
    }
    return sunVisTarget;
  };

  const ensureSizes = (w: number, h: number) => {
    screenW = Math.max(1, w);
    screenH = Math.max(1, h);
    const maxDim = Math.max(screenW, screenH);
    const targetLong = Math.min(config.maxWidth, Math.max(64, Math.round(maxDim * config.scale)));
    const ratio = targetLong / maxDim;
    const rw = Math.max(64, Math.round(screenW * ratio));
    const rh = Math.max(64, Math.round(screenH * ratio));
    if (!cityTargetsAllocated || !extractTarget || !histA || !histB || !pingTarget || !pongTarget || !accumTarget) {
      targetW = rw;
      targetH = rh;
      extractTarget?.dispose();
      histA?.dispose();
      histB?.dispose();
      pingTarget?.dispose();
      pongTarget?.dispose();
      accumTarget?.dispose();
      extractTarget = createHalfFloatTarget(targetW, targetH);
      histA = createHalfFloatTarget(targetW, targetH);
      histB = createHalfFloatTarget(targetW, targetH);
      histRead = histA;
      histWrite = histB;
      pingTarget = createHalfFloatTarget(targetW, targetH);
      pongTarget = createHalfFloatTarget(targetW, targetH);
      accumTarget = createHalfFloatTarget(targetW, targetH);
      accumTargetBound = true;
      cityTargetsAllocated = true;
      compositeMat.uniforms.tStarburst.value = accumTarget.texture;
      historyValid = false;
      accumClearedForDay = false;
    } else if (rw !== targetW || rh !== targetH) {
      targetW = rw;
      targetH = rh;
      extractTarget.setSize(targetW, targetH);
      histA.setSize(targetW, targetH);
      histB.setSize(targetW, targetH);
      pingTarget.setSize(targetW, targetH);
      pongTarget.setSize(targetW, targetH);
      accumTarget.setSize(targetW, targetH);
      historyValid = false;
      accumClearedForDay = false;
    }
  };

  const clearCol = new THREE.Color();

  class StarburstExtractPass extends Pass {
    constructor() {
      super();
      this.needsSwap = false;
    }
    override setSize(width: number, height: number) {
      srcWidth = Math.max(1, Math.round(width));
      srcHeight = Math.max(1, Math.round(height));
    }
    override render(
      renderer: THREE.WebGLRenderer,
      _writeBuffer: THREE.WebGLRenderTarget,
      readBuffer: THREE.WebGLRenderTarget,
      deltaTime?: number,
    ) {
      if (!enabled) {
        if (cityTargetsAllocated || accumTarget || sunVisTarget) releaseAllTargets();
        compositeMat.uniforms.uCityGain.value = 0;
        compositeMat.uniforms.uSunActive.value = 0;
        lastSunActive = 0;
        return;
      }
      const inW = readBuffer && readBuffer.width > 1 ? readBuffer.width : (srcWidth > 1 ? srcWidth : (readBuffer?.width || 1));
      const inH = readBuffer && readBuffer.height > 1 ? readBuffer.height : (srcHeight > 1 ? srcHeight : (readBuffer?.height || 1));
      screenW = Math.max(1, inW);
      screenH = Math.max(1, inH);

      const activeSceneTex = srcSceneTex ?? readBuffer.texture;
      const hasOverlay = Boolean(srcSceneTex && srcOverlayTex);
      const hasVolAtmo = Boolean(srcSceneTex && srcVolAtmoTex);
      const activeOverlayTex = hasOverlay ? srcOverlayTex! : FALLBACK_ZERO_TEX;
      const activeVolAtmoTex = hasVolAtmo ? srcVolAtmoTex! : FALLBACK_ZERO_TEX;

      const dayOnly = env.uCity.value <= 0.01 && env.uStars.value <= 0.01;
      const proj = projectSunScreenUv(camera, env.uSunDir.value, sunUv);
      const sunActive = proj.inFront && env.uSunDir.value.y > -0.02 ? proj.edgeFade : 0;
      lastDayOnly = dayOnly;
      lastSunActive = sunActive;

      const aspect = screenW / Math.max(1, screenH);
      compositeMat.uniforms.uAspect.value = aspect;
      // Align analytical sunstar axis (16 deg = 0.27925 rad) & rotation with Kawase axes
      compositeMat.uniforms.uSunRot.value = 0.2792527 + proj.rotOffset * 0.5;
      compositeMat.uniforms.uSunActive.value = sunActive;

      if (dayOnly) {
        historyValid = false;
        lastRenderMs = 0;
        compositeMat.uniforms.uCityGain.value = 0;

        // Release all 6 half-res RGBA16F city starburst RTs after >5 s of bright daytime inactivity
        // (and never allocate half-res RTs during pure daytime).
        if (cityTargetsAllocated) {
          const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const stepSec =
            typeof deltaTime === 'number' && Number.isFinite(deltaTime) && deltaTime > 0
              ? deltaTime
              : dayIdleLastMs > 0
                ? Math.max(0, (nowMs - dayIdleLastMs) * 0.001)
                : 0;
          dayIdleLastMs = nowMs;
          dayIdleSec += stepSec;
          if (dayIdleSec >= DAYTIME_RELEASE_SEC) {
            releaseCityTargets();
            accumClearedForDay = true;
          }
        }

        // Pure daytime fast-path: skip extract, persistence, and all 12-16 Kawase streak/accum passes.
        // Only clear accumTarget once on transition into daytime, and run the 1x1 sun probe when facing the sun.
        if (accumClearedForDay && sunActive <= 0.001) return;

        const prevTarget = renderer.getRenderTarget();
        const prevAutoClear = renderer.autoClear;
        renderer.getClearColor(clearCol);
        const prevAlpha = renderer.getClearAlpha();
        try {
          renderer.autoClear = false;
          if (!accumClearedForDay) {
            if (accumTarget) {
              renderer.setRenderTarget(accumTarget);
              renderer.setClearColor(0, 0);
              renderer.clear(true, false, false);
              accumTargetBound = true;
              compositeMat.uniforms.tStarburst.value = accumTarget.texture;
            }
            accumClearedForDay = true;
          }
          if (sunActive > 0.001) {
            const svTarget = ensureSunVisTarget();
            sunProbeMat.uniforms.tScene.value = activeSceneTex;
            sunProbeMat.uniforms.tOverlay.value = activeOverlayTex;
            sunProbeMat.uniforms.uHasOverlay.value = hasOverlay ? 1.0 : 0.0;
            sunProbeMat.uniforms.tVolAtmo.value = activeVolAtmoTex;
            sunProbeMat.uniforms.uHasVolAtmo.value = hasVolAtmo ? 1.0 : 0.0;
            sunProbeMat.uniforms.uVolAtmoMode.value = srcVolAtmoMode;
            sunProbeMat.uniforms.uSceneDepth.value = depthTexture ?? FALLBACK_DEPTH_TEX;
            sunProbeMat.uniforms.uUseDepth.value = Boolean(depthTexture);
            sunProbeMat.uniforms.uTexel.value.set(1 / screenW, 1 / screenH);
            sunProbeMat.uniforms.uSunActive.value = sunActive;
            renderer.setRenderTarget(svTarget);
            renderer.setClearColor(0, 0);
            renderer.clear(true, false, false);
            probeQuad.render(renderer);
          }
        } finally {
          renderer.autoClear = prevAutoClear;
          renderer.setRenderTarget(prevTarget);
          renderer.setClearColor(clearCol, prevAlpha);
        }
        return;
      }

      dayIdleSec = 0;
      dayIdleLastMs = 0;
      ensureSizes(inW, inH);
      accumClearedForDay = false;

      const prevTarget = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      renderer.getClearColor(clearCol);
      const prevAlpha = renderer.getClearAlpha();

      try {
        renderer.autoClear = false;

        // 1. 1×1 Sun visibility probe on sharp pre-bloom HDR (only when sun is in front and above horizon)
        if (sunActive > 0.001) {
          const svTarget = ensureSunVisTarget();
          sunProbeMat.uniforms.tScene.value = activeSceneTex;
          sunProbeMat.uniforms.tOverlay.value = activeOverlayTex;
          sunProbeMat.uniforms.uHasOverlay.value = hasOverlay ? 1.0 : 0.0;
          sunProbeMat.uniforms.tVolAtmo.value = activeVolAtmoTex;
          sunProbeMat.uniforms.uHasVolAtmo.value = hasVolAtmo ? 1.0 : 0.0;
          sunProbeMat.uniforms.uVolAtmoMode.value = srcVolAtmoMode;
          sunProbeMat.uniforms.uSceneDepth.value = depthTexture ?? FALLBACK_DEPTH_TEX;
          sunProbeMat.uniforms.uUseDepth.value = Boolean(depthTexture);
          sunProbeMat.uniforms.uTexel.value.set(1 / screenW, 1 / screenH);
          sunProbeMat.uniforms.uSunActive.value = sunActive;
          renderer.setRenderTarget(svTarget);
          renderer.setClearColor(0, 0);
          renderer.clear(true, false, false);
          probeQuad.render(renderer);
        }

        // 2. Half-res pinpoint HDR extract with separate sky (stars/meteors) & ground (city) gates
        moonDirView.copy(env.uMoonDir.value).transformDirection(camera.matrixWorldInverse).normalize();
        extractMat.uniforms.tScene.value = activeSceneTex;
        extractMat.uniforms.tOverlay.value = activeOverlayTex;
        extractMat.uniforms.uHasOverlay.value = hasOverlay ? 1.0 : 0.0;
        extractMat.uniforms.tVolAtmo.value = activeVolAtmoTex;
        extractMat.uniforms.uHasVolAtmo.value = hasVolAtmo ? 1.0 : 0.0;
        extractMat.uniforms.uVolAtmoMode.value = srcVolAtmoMode;
        extractMat.uniforms.uSceneDepth.value = depthTexture ?? FALLBACK_DEPTH_TEX;
        extractMat.uniforms.uUseDepth.value = Boolean(depthTexture);
        extractMat.uniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
        extractMat.uniforms.uTexel.value.set(1 / screenW, 1 / screenH);
        extractMat.uniforms.uSpan.value = screenW / Math.max(1, targetW);
        extractMat.uniforms.uSunActive.value = sunActive;
        extractMat.uniforms.uAspect.value = aspect;
        renderer.setRenderTarget(extractTarget!);
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);
        extractQuad.render(renderer);

        // 2.5. Camera-reprojected temporal persistence (~0.85s attack, ~0.20s release)
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const rawDt =
          typeof deltaTime === 'number' && Number.isFinite(deltaTime) && deltaTime > 0
            ? deltaTime
            : lastRenderMs > 0
              ? (nowMs - lastRenderMs) * 0.001
              : 0.016;
        lastRenderMs = nowMs;
        const dt = rawDt > 0 && Number.isFinite(rawDt) ? Math.min(0.1, Math.max(0.001, rawDt)) : 0.016;

        curViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        curInvViewProj.copy(curViewProj).invert();
        if (historyValid && camera.position.distanceToSquared(prevCamPos) > 150 * 150) {
          historyValid = false;
        }

        persistMat.uniforms.tCur.value = extractTarget!.texture;
        persistMat.uniforms.tPrevHist.value = histRead!.texture;
        persistMat.uniforms.uSceneDepth.value = depthTexture ?? FALLBACK_DEPTH_TEX;
        persistMat.uniforms.uUseDepth.value = Boolean(depthTexture);
        persistMat.uniforms.uHistoryValid.value = historyValid;
        persistMat.uniforms.uPrevViewProj.value.copy(prevViewProj);
        persistMat.uniforms.uInvViewProj.value.copy(curInvViewProj);
        persistMat.uniforms.uHistTexel.value.set(1 / targetW, 1 / targetH);
        persistMat.uniforms.uDt.value = dt;
        renderer.setRenderTarget(histWrite!);
        persistQuad.render(renderer);

        // 3. Clear accumulation target, then run Kawase separable streaks along each aperture axis
        renderer.setRenderTarget(accumTarget!);
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);

        const invW = 1 / targetW;
        const invH = 1 / targetH;
        const aspectRatio = targetW / Math.max(1, targetH);
        const passes = config.passes;
        // Exact base-3 strides [1, 3, 9]; dynamic decay keeps ray length a consistent ~3.8%-5.2% of viewport short edge
        const strides = [1.0, 3.0, 9.0];
        const targetMinDim = Math.min(targetW, targetH);
        const desiredLenTexels = THREE.MathUtils.clamp(targetMinDim * 0.068, 10.0, 25.0);
        const baseDecay = THREE.MathUtils.clamp(Math.pow(0.06, 1.0 / desiredLenTexels), 0.76, 0.89);

        for (let a = 0; a < config.axes.length; a++) {
          const axis = config.axes[a];
          const rad = (axis.angleDeg * Math.PI) / 180 + proj.rotOffset * 0.5;
          // Aspect-aware unit direction in UV space so rays are symmetrically equal in screen pixels
          const dx = Math.cos(rad) * invW;
          const dy = Math.sin(rad) * invH * (aspect / aspectRatio);

          let src: THREE.WebGLRenderTarget = histWrite!;
          let dst: THREE.WebGLRenderTarget = pingTarget!;

          for (let p = 0; p < passes; p++) {
            const stride = strides[p] ?? 9.0;
            streakMat.uniforms.tInput.value = src.texture;
            streakMat.uniforms.uDirStep.value.set(dx * stride, dy * stride);
            streakMat.uniforms.uW1.value = Math.pow(baseDecay, stride);
            streakMat.uniforms.uW2.value = Math.pow(baseDecay, stride * 2);
            streakMat.uniforms.uPassIndex.value = p;
            streakMat.uniforms.uApplyRamp.value = p === 0 ? 1.0 : 0.0;
            renderer.setRenderTarget(dst);
            streakQuad.render(renderer);
            src = dst;
            dst = dst === pingTarget ? pongTarget! : pingTarget!;
          }

          accumMat.uniforms.tAxis.value = src.texture;
          accumMat.uniforms.uAxisWeight.value = axis.weight;
          renderer.setRenderTarget(accumTarget!);
          accumQuad.render(renderer);
        }

        // Advance temporal history ping-pong for next frame
        const prevRead = histRead;
        histRead = histWrite;
        histWrite = prevRead;
        prevViewProj.copy(curViewProj);
        prevCamPos.copy(camera.position);
        historyValid = true;

        // Crisp photographic night starbursts on steady point lights, subtle specular glint by day
        const nightFactor = THREE.MathUtils.smoothstep(env.uCity.value, 0.06, 0.55);
        compositeMat.uniforms.uCityGain.value = THREE.MathUtils.lerp(0.22, 1.25, nightFactor) * apertureScale;
        compositeMat.uniforms.uSunIntensity.value = apertureScale;
      } finally {
        renderer.autoClear = prevAutoClear;
        renderer.setRenderTarget(prevTarget);
        renderer.setClearColor(clearCol, prevAlpha);
      }
    }
  }

  class StarburstCompositePass extends Pass {
    constructor() {
      super();
      this.needsSwap = false;
    }
    override render(
      renderer: THREE.WebGLRenderer,
      _writeBuffer: THREE.WebGLRenderTarget,
      readBuffer: THREE.WebGLRenderTarget,
    ) {
      if (!enabled || fusedComposite) return;
      if (lastDayOnly && lastSunActive <= 0.001) return;
      const prevAuto = renderer.autoClear;
      renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
      renderer.autoClear = false;
      try {
        compositeQuad.render(renderer);
      } finally {
        renderer.autoClear = prevAuto;
      }
    }
  }

  const extractPass = new StarburstExtractPass();
  const compositePass = new StarburstCompositePass();

  const meshOf = (q: FullScreenQuad) => (q as unknown as { _mesh: THREE.Mesh })._mesh;
  const fusedOutputs = {
    active: false,
    cityTex: FALLBACK_ZERO_TEX as THREE.Texture,
    cityGain: 0,
    cityScale: 1,
    streakWeight: 1,
    sunVisTex: FALLBACK_ZERO_TEX as THREE.Texture,
    sunActive: 0,
    sunUv,
    sunRot: 0.28,
    sunDirY: 0,
    sunColor: env.uSunLight.value,
    sunRadius: 0.78,
    sunIntensity: 1,
    aspect: 1.6,
  };

  const sunProbeMesh = meshOf(probeQuad);
  const dayWarmupMeshes: readonly THREE.Mesh[] = Object.freeze([sunProbeMesh]);
  const nightWarmupMeshes: readonly THREE.Mesh[] = Object.freeze([
    meshOf(extractQuad),
    meshOf(persistQuad),
    meshOf(streakQuad),
    meshOf(accumQuad),
  ]);
  const allWarmupMeshes = [
    sunProbeMesh,
    ...nightWarmupMeshes,
    meshOf(compositeQuad),
  ];
  const fusedWarmupMeshes = allWarmupMeshes.slice(0, 5);

  return {
    extractPass,
    compositePass,
    get warmupMeshes() {
      return fusedComposite ? fusedWarmupMeshes : allWarmupMeshes;
    },
    dayWarmupMeshes,
    nightWarmupMeshes,
    setSceneSources(
      sceneTex: THREE.Texture | null,
      overlayTex: THREE.Texture | null,
      volAtmoTex?: THREE.Texture | null,
      volAtmoMode = 0,
    ) {
      srcSceneTex = sceneTex;
      srcOverlayTex = overlayTex;
      srcVolAtmoTex = volAtmoTex ?? null;
      srcVolAtmoMode = volAtmoMode;
    },
    setFusedComposite(value: boolean) {
      fusedComposite = Boolean(value);
    },
    getFusedOutputs() {
      const active = enabled && !(lastDayOnly && lastSunActive <= 0.001);
      fusedOutputs.active = active;
      fusedOutputs.cityTex = accumTarget ? accumTarget.texture : FALLBACK_ZERO_TEX;
      fusedOutputs.cityGain = active ? compositeMat.uniforms.uCityGain.value : 0;
      fusedOutputs.cityScale = 1;
      fusedOutputs.streakWeight = 1;
      fusedOutputs.sunVisTex = sunVisTarget ? sunVisTarget.texture : FALLBACK_ZERO_TEX;
      fusedOutputs.sunActive = active ? compositeMat.uniforms.uSunActive.value : 0;
      fusedOutputs.sunRot = compositeMat.uniforms.uSunRot.value;
      fusedOutputs.sunDirY = env.uSunDir.value.y;
      fusedOutputs.sunColor = env.uSunLight.value;
      fusedOutputs.sunRadius = 0.78;
      fusedOutputs.sunIntensity = apertureScale;
      fusedOutputs.aspect = compositeMat.uniforms.uAspect.value;
      return fusedOutputs;
    },
    setApertureScale(scale: number) {
      apertureScale = Number.isFinite(scale) ? THREE.MathUtils.clamp(scale, 0.35, 2.2) : 1.0;
      compositeMat.uniforms.uSunIntensity.value = apertureScale;
      if (enabled && !lastDayOnly) {
        const nightFactor = THREE.MathUtils.smoothstep(env.uCity.value, 0.06, 0.55);
        compositeMat.uniforms.uCityGain.value = THREE.MathUtils.lerp(0.22, 1.25, nightFactor) * apertureScale;
      }
    },
    setDepthTexture(depth: THREE.DepthTexture | null) {
      depthTexture = depth;
    },
    setDepthJitterUv(offset: THREE.Vector2) {
      depthJitterUv = offset;
      sunProbeMat.uniforms.uDepthJitterUv.value = offset;
      extractMat.uniforms.uDepthJitterUv.value = offset;
      persistMat.uniforms.uDepthJitterUv.value = offset;
    },
    setQualityTier(tier: number) {
      config = starburstTierConfig(tier);
      if (!enabled) {
        releaseAllTargets();
        return;
      }
      if (cityTargetsAllocated && screenW > 1 && screenH > 1) {
        ensureSizes(screenW, screenH);
      }
    },
    setEnabled(value: boolean) {
      if (enabled !== value) {
        enabled = value;
        historyValid = false;
        accumClearedForDay = false;
        lastDayOnly = false;
        lastSunActive = 0;
        lastRenderMs = 0;
        if (!value) {
          releaseAllTargets();
          compositeMat.uniforms.uCityGain.value = 0;
          compositeMat.uniforms.uSunActive.value = 0;
        }
      }
    },
    releaseTargets() {
      releaseAllTargets();
    },
    getRenderTargetBytes(): number {
      let bytes = 0;
      if (extractTarget) bytes += extractTarget.width * extractTarget.height * 8;
      if (histA) bytes += histA.width * histA.height * 8;
      if (histB) bytes += histB.width * histB.height * 8;
      if (pingTarget) bytes += pingTarget.width * pingTarget.height * 8;
      if (pongTarget) bytes += pongTarget.width * pongTarget.height * 8;
      if (accumTarget && accumTargetBound) bytes += accumTarget.width * accumTarget.height * 8;
      if (sunVisTarget) bytes += sunVisTarget.width * sunVisTarget.height * 8;
      return bytes;
    },
    restored() {
      releaseAllTargets();
      accumClearedForDay = false;
      lastRenderMs = 0;
    },
    dispose() {
      releaseAllTargets();
      probeQuad.dispose();
      extractQuad.dispose();
      persistQuad.dispose();
      streakQuad.dispose();
      accumQuad.dispose();
      compositeQuad.dispose();
      sunProbeMat.dispose();
      extractMat.dispose();
      persistMat.dispose();
      streakMat.dispose();
      accumMat.dispose();
      compositeMat.dispose();
    },
  };
}
