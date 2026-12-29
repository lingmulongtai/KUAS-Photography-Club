import * as THREE from 'three';
import { ENV_GLSL } from './env.ts';
import { CLOUD_DEPTH_GLSL, HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from './high-clouds.ts';
import { hasGuaranteedHalfFloatFbo, WEATHER_SCALE } from './cloud-columns.ts';
import {
  applySubpixelProjectionOffset,
  assessCloudMotionFrame,
  cloudSubpixelStep,
  computeCloudTargetSizes,
  type CloudSubsample,
} from './cloud-flight.ts';

export const cloudVolumeScale = (quality: number) => (quality > .75 ? .625 : .5);

export interface CloudTemporalInput {
  subsample: CloudSubsample;
  stormFlash?: number;
}

const RECON_QUAD_VS = /* glsl */ `
  void main(){
    gl_Position = vec4(position.xy, 0., 1.);
  }
`;

function createCloudTarget(filter: THREE.MagnificationTextureFilter, w = 1, h = 1) {
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  rt.texture.generateMipmaps = false;
  return rt;
}

/**
 * Render offscreen volumetric clouds with:
 * - Bounded 5-tap directional shutter blur during active time-lapse scrubbing;
 * - 2x2 Bayer (1/4) or 2x1 (1/2) sub-pixel interleaved raymarching + 3D world/wind temporal
 *   reprojection with depth-aware 3x3 variance neighbourhood clamping during bird flight & camera motion;
 * - Depth-aware bilateral upsampling at output resolution (preventing dark/bright halos around
 *   buildings and mountain ridges) while keeping analytical high clouds sharp at full resolution.
 */
export function createCloudBlur(
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
  clouds: THREE.Mesh,
  quality = 1,
) {
  const original = clouds.material as THREE.ShaderMaterial;
  const isV2 = Boolean(original.defines?.CLOUDS_V2);
  let marchTarget: THREE.WebGLRenderTarget | null = null;
  const historyTargets: [THREE.WebGLRenderTarget | null, THREE.WebGLRenderTarget | null] = [null, null];

  const isolated = new THREE.Scene();
  const proxy = new THREE.Mesh(clouds.geometry, original);
  proxy.frustumCulled = false;
  // Match main scene light counts so Three's program cache reuses the precompiled CLOUDS program.
  isolated.add(proxy, new THREE.DirectionalLight(0), new THREE.HemisphereLight(0, 0));
  const marchCamera = new THREE.PerspectiveCamera();
  marchCamera.matrixAutoUpdate = false;

  const fallbackDepth = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  fallbackDepth.needsUpdate = true;
  const fallbackColor = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  fallbackColor.needsUpdate = true;

  const reconUniforms = {
    uMarchTex: { value: fallbackColor as THREE.Texture },
    uHistoryTex: { value: fallbackColor as THREE.Texture },
    uSceneDepth: { value: ((original.uniforms.uSceneDepth?.value as THREE.Texture | null) ?? fallbackDepth) as THREE.Texture | null },
    uDepthJitterUv: { value: (original.uniforms.uDepthJitterUv?.value as THREE.Vector2 | undefined) ?? new THREE.Vector2(0, 0) },
    uUseDepth: { value: false },
    uViewFromClip: { value: new THREE.Matrix4() },
    uViewToWorld: { value: new THREE.Matrix3() },
    uPrevViewProj: { value: new THREE.Matrix4() },
    uCameraPos: { value: new THREE.Vector3() },
    uWindDeltaWorld: { value: new THREE.Vector3() },
    uReconRes: { value: new THREE.Vector2(1, 1) },
    uMarchRes: { value: new THREE.Vector2(1, 1) },
    uStride: { value: new THREE.Vector2(1, 1) },
    uSubOffset: { value: new THREE.Vector2(0, 0) },
    uBase: { value: 850 },
    uTop: { value: 2600 },
    uHistoryValid: { value: false },
    uTurnFactor: { value: 0 },
  };

  const reconMaterial = new THREE.ShaderMaterial({
    uniforms: reconUniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    vertexShader: RECON_QUAD_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMarchTex;
      uniform sampler2D uHistoryTex;
      uniform sampler2D uSceneDepth;
      uniform vec2 uDepthJitterUv;
      uniform bool uUseDepth;
      uniform mat4 uViewFromClip;
      uniform mat3 uViewToWorld;
      uniform mat4 uPrevViewProj;
      uniform vec3 uCameraPos;
      uniform vec3 uWindDeltaWorld;
      uniform vec2 uReconRes;
      uniform vec2 uMarchRes;
      uniform vec2 uStride;
      uniform vec2 uSubOffset;
      uniform float uBase;
      uniform float uTop;
      uniform bool uHistoryValid;
      uniform float uTurnFactor;

      const float CLOUD_FAR = 44000.;

      vec4 sanitizeCloud(vec4 v){
        bool ok = v.r < 1e20 && v.g < 1e20 && v.b < 1e20 && v.r > -1e20 && v.g > -1e20 && v.b > -1e20 && v.a >= -.001 && v.a <= 1.001;
        if (!ok || any(isnan(v.rgb)) || isnan(v.a)) return vec4(0.);
        return vec4(clamp(v.rgb, 0., 2000.), clamp(v.a, 0., 1.));
      }

      float linearDistFromRaw(vec2 cuv, float raw){
        if (raw >= .99999) return 1e9;
        vec4 vp = uViewFromClip * vec4(cuv * 2. - 1., raw * 2. - 1., 1.);
        return length(vp.xyz) / max(abs(vp.w), 1e-6);
      }

      float slabEntryDist(vec3 ro, vec3 rd, float baseY, float topY){
        if (abs(rd.y) > 1e-7) {
          float bHit = (baseY - ro.y) / rd.y;
          float tHit = (topY - ro.y) / rd.y;
          if (max(bHit, tHit) <= 0.) return 1e9;
          return max(0., min(bHit, tHit));
        }
        return (ro.y >= baseY && ro.y <= topY) ? 0. : 1e9;
      }

      /**
       * 5-tap Jimenez Catmull-Rom bicubic lookup so reprojected sub-pixels retain crisp edges
       * across frames instead of softening relative to the freshly marched sub-pixel.
       */
      vec4 sampleHistoryCatmullRom(sampler2D tex, vec2 uv, vec2 texSize){
        vec2 samplePos = uv * texSize;
        vec2 texPos1 = floor(samplePos - .5) + .5;
        vec2 f = samplePos - texPos1;
        vec2 w0 = f * (-.5 + f * (1. - .5 * f));
        vec2 w1 = 1. + f * f * (-2.5 + 1.5 * f);
        vec2 w2 = f * (.5 + f * (2. - 1.5 * f));
        vec2 w3 = f * f * (-.5 + .5 * f);

        vec2 w12 = w1 + w2;
        vec2 offset12 = w2 / max(w12, vec2(1e-5));

        vec2 invSize = 1. / max(texSize, vec2(1.));
        vec2 minUv = .5 * invSize;
        vec2 maxUv = 1. - minUv;
        vec2 texPos0 = clamp((texPos1 - 1.) * invSize, minUv, maxUv);
        vec2 texPos3 = clamp((texPos1 + 2.) * invSize, minUv, maxUv);
        vec2 texPos12 = clamp((texPos1 + offset12) * invSize, minUv, maxUv);

        float k0 = w12.x * w0.y;
        float k1 = w0.x * w12.y;
        float k2 = w12.x * w12.y;
        float k3 = w3.x * w12.y;
        float k4 = w12.x * w3.y;
        vec4 s0 = sanitizeCloud(textureLod(tex, vec2(texPos12.x, texPos0.y), 0.));
        vec4 s1 = sanitizeCloud(textureLod(tex, vec2(texPos0.x, texPos12.y), 0.));
        vec4 s2 = sanitizeCloud(textureLod(tex, vec2(texPos12.x, texPos12.y), 0.));
        vec4 s3 = sanitizeCloud(textureLod(tex, vec2(texPos3.x, texPos12.y), 0.));
        vec4 s4 = sanitizeCloud(textureLod(tex, vec2(texPos12.x, texPos3.y), 0.));
        vec4 res = s0 * k0 + s1 * k1 + s2 * k2 + s3 * k3 + s4 * k4;
        float totalW = k0 + k1 + k2 + k3 + k4;
        vec4 outC = res / max(totalW, 1e-5);
        // Clamp negative Catmull-Rom sidelobes to the 5-tap envelope so bright white ringing halos
        // never form around small dark foreground silhouettes against clouds.
        vec4 envMin = min(s2, min(min(s0, s1), min(s3, s4)));
        vec4 envMax = max(s2, max(max(s0, s1), max(s3, s4)));
        return sanitizeCloud(clamp(outC, envMin, envMax));
      }

      void main(){
        ivec2 rp = ivec2(floor(gl_FragCoord.xy));
        ivec2 stride = ivec2(max(uStride, vec2(1.)));
        ivec2 subOff = ivec2(uSubOffset + .5);
        ivec2 marchSize = ivec2(max(uMarchRes, vec2(1.)));
        ivec2 marchBase = clamp(rp / stride, ivec2(0), marchSize - 1);
        ivec2 sub = rp - marchBase * stride;
        bool isCurrentSample = (sub.x == subOff.x && sub.y == subOff.y);

        vec2 reconPos = vec2(rp) + .5;
        vec2 safeReconRes = max(uReconRes, vec2(1.));
        vec2 uv = reconPos / safeReconRes;
        vec2 cuv = clamp(uv, vec2(.0001), vec2(.9999));
        vec4 viewRay = uViewFromClip * vec4(uv * 2. - 1., -1., 1.);
        vec3 rd = normalize(uViewToWorld * (viewRay.xyz / max(abs(viewRay.w), 1e-6)));

        float rawRecon = uUseDepth ? textureLod(uSceneDepth, clamp(cuv + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r : 1.;
        float dRecon = uUseDepth ? linearDistFromRaw(cuv, rawRecon) : 1e9;
        float t0 = slabEntryDist(uCameraPos, rd, uBase, uTop);
        // Opaque buildings/terrain completely in front of the cloud slab (or downward rays missing the slab)
        // never carry low-cloud volume; early-out with 1 depth tap instead of 24 texture fetches.
        if (t0 >= CLOUD_FAR || (uUseDepth && dRecon <= t0)) {
          gl_FragColor = vec4(0.);
          return;
        }
        float zRecon = min(dRecon, CLOUD_FAR);
        bool reconIsSky = rawRecon >= .99999;

        vec2 safeMarchRes = max(uMarchRes, vec2(1.));
        vec4 cCenter = sanitizeCloud(textureLod(uMarchTex, (vec2(marchBase) + .5) / safeMarchRes, 0.));
        if (stride.x == 1 && stride.y == 1 && !uHistoryValid) {
          gl_FragColor = cCenter;
          return;
        }

        // Depth-aware 3x3 neighbourhood gather over freshly marched texels so sky pixels never pull
        // zero-cloud foreground occluders (buildings, spires, aircraft, birds) into their variance box.
        // Check actual per-tap depth (skipping matrix reconstruction on open-sky taps) instead of a
        // 4-diagonal-corner shortcut that can miss small centered silhouettes.
        vec4 spatialSum = vec4(0.);
        float spatialW = 0.;
        vec4 m1 = vec4(0.);
        vec4 m2 = vec4(0.);
        float momentW = 0.;
        vec4 boxMin = vec4(1e9);
        vec4 boxMax = vec4(-1e9);
        bool hasNearOccluder = false;

        for (int dy = -1; dy <= 1; ++dy) {
          for (int dx = -1; dx <= 1; ++dx) {
            ivec2 mp = clamp(marchBase + ivec2(dx, dy), ivec2(0), marchSize - 1);
            vec4 s = sanitizeCloud(textureLod(uMarchTex, (vec2(mp) + .5) / safeMarchRes, 0.));
            vec2 mReconPos = vec2(mp * stride + subOff) + .5;
            float wd = 1.;
            if (uUseDepth) {
              vec2 mUv = clamp(mReconPos / safeReconRes, vec2(.0001), vec2(.9999));
              float rawM = textureLod(uSceneDepth, clamp(mUv + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r;
              if (!(reconIsSky && rawM >= .99999)) {
                float zMarch = min(linearDistFromRaw(mUv, rawM), CLOUD_FAR);
                float relDiff = abs(zRecon - zMarch) / max(max(zRecon, zMarch), 60.);
                wd = exp(-relDiff * relDiff * 36.);
                if (wd < .85) hasNearOccluder = true;
              }
            }
            vec2 diffPx = mReconPos - reconPos;
            float ws = exp(-dot(diffPx, diffPx) * .42);
            float w = ws * wd;
            spatialSum += s * w;
            spatialW += w;
            if (wd > .15) {
              m1 += s * wd;
              m2 += (s * s) * wd;
              momentW += wd;
              boxMin = min(boxMin, s);
              boxMax = max(boxMax, s);
            }
          }
        }

        // Empty-sky patch: clamped history cannot exceed boxMax (~0), so skip history fetches entirely.
        if (momentW > 1e-4 && boxMax.a <= .0005) {
          gl_FragColor = vec4(0.);
          return;
        }

        vec4 spatialEst = spatialW > 1e-4 ? spatialSum / spatialW : cCenter;
        if (momentW <= 1e-4) {
          boxMin = cCenter;
          boxMax = cCenter;
          m1 = cCenter;
          m2 = cCenter * cCenter;
          momentW = 1.;
        }

        if (!uHistoryValid) {
          gl_FragColor = sanitizeCloud(isCurrentSample ? cCenter : spatialEst);
          return;
        }

        float tRep = CLOUD_FAR;
        if (uCameraPos.y < uBase) {
          if (rd.y > 1e-4) {
            float tEnter = (uBase - uCameraPos.y) / rd.y;
            float tExit = (uTop - uCameraPos.y) / rd.y;
            tRep = clamp(mix(tEnter, tExit, .22), 180., CLOUD_FAR);
          }
        } else if (uCameraPos.y > uTop) {
          if (rd.y < -1e-4) {
            float tEnter = (uTop - uCameraPos.y) / rd.y;
            float tExit = (uBase - uCameraPos.y) / rd.y;
            tRep = clamp(mix(tEnter, tExit, .22), 180., CLOUD_FAR);
          }
        } else {
          float tExit = abs(rd.y) > 1e-4
            ? max((uTop - uCameraPos.y) / rd.y, (uBase - uCameraPos.y) / rd.y)
            : 1200.;
          tRep = clamp(min(420., tExit * .35), 140., CLOUD_FAR);
        }
        if (uUseDepth && dRecon < tRep) {
          tRep = max(80., dRecon * .5);
        }

        vec3 worldPrev = uCameraPos + rd * tRep - uWindDeltaWorld;
        vec4 prevClip = uPrevViewProj * vec4(worldPrev, 1.);
        bool inFront = prevClip.w > 1e-4;
        vec2 prevUv = inFront ? (.5 + .5 * (prevClip.xy / prevClip.w)) : vec2(-1.);
        vec2 halfTexel = .5 / safeReconRes;
        float borderDist = min(
          min(prevUv.x - halfTexel.x, 1. - halfTexel.x - prevUv.x),
          min(prevUv.y - halfTexel.y, 1. - halfTexel.y - prevUv.y)
        );
        float edgeFade = inFront && borderDist > 0. ? smoothstep(0., .022, borderDist) : 0.;

        vec4 result;
        if (edgeFade <= 1e-4) {
          result = isCurrentSample ? cCenter : spatialEst;
        } else {
          vec4 boxSpan = boxMax - boxMin;
          bool hasEdgeContrast = !hasNearOccluder && (boxSpan.a > .05 || dot(boxSpan.rgb, vec3(1.)) > .12);
          vec4 hist = hasEdgeContrast
            ? sampleHistoryCatmullRom(uHistoryTex, prevUv, safeReconRes)
            : sanitizeCloud(textureLod(uHistoryTex, prevUv, 0.));
          vec4 mean = m1 / momentW;
          vec4 stddev = sqrt(max(m2 / momentW - mean * mean, vec4(0.)));
          float gamma = mix(1.35, .78, uTurnFactor);
          vec4 clampMin = max(vec4(0.), max(boxMin, mean - gamma * stddev));
          vec4 clampMax = min(vec4(2000., 2000., 2000., 1.), min(boxMax, mean + gamma * stddev));
          vec4 clamped = clamp(hist, clampMin, clampMax);
          if (hist.a > 1e-4 && clamped.a < hist.a) {
            clamped.rgb = min(clamped.rgb, hist.rgb * (clamped.a / hist.a));
          }
          if (isCurrentSample) {
            // Match temporal variance across all 4 sub-pixels inside coherent cloud surfaces
            // (eliminating 2x2 screen-door contrast), while snapping fast on disocclusions/edges.
            float diff = length(hist.rgb - clamped.rgb) + abs(hist.a - clamped.a) * 1.5;
            float disoccl = clamp(diff / max(.08, length(stddev.rgb) * 2. + .06), 0., 1.);
            float freshW = mix(mix(.32, .65, uTurnFactor), .94, disoccl);
            result = mix(cCenter, mix(clamped, cCenter, freshW), edgeFade);
          } else {
            result = mix(spatialEst, clamped, edgeFade);
          }
        }
        gl_FragColor = sanitizeCloud(result);
      }
    `,
  });

  const reconQuadGeo = new THREE.PlaneGeometry(2, 2);
  const reconQuadMesh = new THREE.Mesh(reconQuadGeo, reconMaterial);
  reconQuadMesh.frustumCulled = false;
  const reconScene = new THREE.Scene();
  reconScene.add(reconQuadMesh);
  const reconOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const uniforms = {
    uSceneDepth: { value: null as THREE.Texture | null },
    uViewFromClip: { value: new THREE.Matrix4() },
    uDepthRes: { value: new THREE.Vector2(1, 1) },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
    uUseDepth: { value: false },
    uBase: { value: 850 },
    uTop: { value: 2600 },
    ...original.uniforms,
    uCloud: { value: fallbackColor as THREE.Texture },
    uCloudRes: { value: new THREE.Vector2(1, 1) },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uStep: { value: new THREE.Vector2() },
    uFullResHigh: { value: false },
  };
  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: original.vertexShader,
    fragmentShader: /* glsl */ `
      uniform sampler2D uCloud;
      uniform vec2 uCloudRes;
      uniform vec2 uResolution;
      uniform vec2 uStep;
      uniform float uBase;
      uniform float uTop;
      uniform vec2 uDepthJitterUv;
      ${ENV_GLSL}
      ${CLOUD_DEPTH_GLSL}
      const float K = ${WEATHER_SCALE};
      ${isV2 ? HIGH_CLOUD_V2_GLSL : HIGH_CLOUD_GLSL}
      uniform bool uFullResHigh;
      varying vec3 vWorld;

      float linearDepthFromRaw(vec2 uv, float raw){
        if (raw >= .99999) return 1e9;
        vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
        return length(vp.xyz) / max(abs(vp.w), 1e-6);
      }

      vec4 bilateralCloudLookup(vec2 uv, float sceneDist, float rawCenter){
        if (!uUseDepth) return texture2D(uCloud, uv);
        vec2 safeCloudRes = max(uCloudRes, vec2(1.));
        vec2 tc = uv * safeCloudRes - .5;
        ivec2 b0 = ivec2(floor(tc));
        vec2 f = clamp(tc - vec2(b0), 0., 1.);
        ivec2 maxCoord = ivec2(safeCloudRes) - 1;
        ivec2 p00 = clamp(b0, ivec2(0), maxCoord);
        ivec2 p10 = clamp(b0 + ivec2(1, 0), ivec2(0), maxCoord);
        ivec2 p01 = clamp(b0 + ivec2(0, 1), ivec2(0), maxCoord);
        ivec2 p11 = clamp(b0 + ivec2(1, 1), ivec2(0), maxCoord);

        vec2 uv00 = (vec2(p00) + .5) / safeCloudRes;
        vec2 uv10 = (vec2(p10) + .5) / safeCloudRes;
        vec2 uv01 = (vec2(p01) + .5) / safeCloudRes;
        vec2 uv11 = (vec2(p11) + .5) / safeCloudRes;

        float r00 = textureLod(uSceneDepth, clamp(uv00 + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r;
        float r10 = textureLod(uSceneDepth, clamp(uv10 + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r;
        float r01 = textureLod(uSceneDepth, clamp(uv01 + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r;
        float r11 = textureLod(uSceneDepth, clamp(uv11 + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r;

        float minR = min(rawCenter, min(min(r00, r10), min(r01, r11)));
        float maxR = max(rawCenter, max(max(r00, r10), max(r01, r11)));
        // Open-sky and smooth-depth regions use hardware bilinear filtering directly;
        // full linear-depth bilateral weighting activates only along silhouette discontinuities.
        if (minR >= .99999 || (maxR - minR) < 1.5e-4) {
          return textureLod(uCloud, uv, 0.);
        }

        const float CLOUD_FAR = 44000.;
        float zFull = min(sceneDist, CLOUD_FAR);
        float z00 = min(linearDepthFromRaw(uv00, r00), CLOUD_FAR);
        float z10 = min(linearDepthFromRaw(uv10, r10), CLOUD_FAR);
        float z01 = min(linearDepthFromRaw(uv01, r01), CLOUD_FAR);
        float z11 = min(linearDepthFromRaw(uv11, r11), CLOUD_FAR);

        float d00 = abs(zFull - z00) / max(max(zFull, z00), 60.);
        float d10 = abs(zFull - z10) / max(max(zFull, z10), 60.);
        float d01 = abs(zFull - z01) / max(max(zFull, z01), 60.);
        float d11 = abs(zFull - z11) / max(max(zFull, z11), 60.);

        float w00 = (1. - f.x) * (1. - f.y) * exp(-d00 * d00 * 48.);
        float w10 = f.x * (1. - f.y) * exp(-d10 * d10 * 48.);
        float w01 = (1. - f.x) * f.y * exp(-d01 * d01 * 48.);
        float w11 = f.x * f.y * exp(-d11 * d11 * 48.);
        float wSum = w00 + w10 + w01 + w11;

        vec4 c00 = texelFetch(uCloud, p00, 0);
        vec4 c10 = texelFetch(uCloud, p10, 0);
        vec4 c01 = texelFetch(uCloud, p01, 0);
        vec4 c11 = texelFetch(uCloud, p11, 0);

        if (wSum > 1e-4) {
          return (c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11) / wSum;
        }
        // Thin 1-pixel foreground feature surrounded by sky texels: attenuate by foreground proximity.
        float minNeighborZ = min(min(z00, z10), min(z01, z11));
        float atten = zFull < minNeighborZ ? clamp(zFull / max(minNeighborZ, 1.), 0., 1.) : 1.;
        return textureLod(uCloud, uv, 0.) * atten;
      }

      void main(){
        vec2 uv = gl_FragCoord.xy / uResolution;
        vec3 rd = normalize(vWorld - cameraPosition);
        vec2 depthUv = clamp(gl_FragCoord.xy / max(uDepthRes, vec2(1.)), vec2(.0001), vec2(.9999));
        float rawDepth = uUseDepth ? textureLod(uSceneDepth, clamp(depthUv + uDepthJitterUv, vec2(.0001), vec2(.9999)), 0.).r : 1.;
        float sceneDist = uUseDepth ? linearDepthFromRaw(depthUv, rawDepth) : 1e9;
        float t0 = cloudSlabEntry(cameraPosition, rd, uBase, uTop);
        float slabVis = uUseDepth ? smoothstep(t0, t0 + 40., sceneDist) : 1.;
        vec4 c;
        if (uFullResHigh || dot(uStep, uStep) < 1e-12) {
          float vis = uFullResHigh ? slabVis : (sceneDist >= 1e8 ? 1. : slabVis);
          c = vis > 1e-4 ? bilateralCloudLookup(uv, sceneDist, rawDepth) * vis : vec4(0.);
          if (uFullResHigh) {
            vec4 high = highClouds(cameraPosition, rd, sceneDist);
            ${isV2 ? 'c = compositeHighClouds(c, high, cameraPosition.y, rd.y);' : 'c += (1. - clamp(c.a, 0., 1.)) * high;'}
          }
        } else {
          float vis = sceneDist >= 1e8 ? 1. : slabVis;
          c = vis > 1e-4
            ? (texture2D(uCloud, uv) * .375
              + (texture2D(uCloud, uv + uStep) + texture2D(uCloud, uv - uStep)) * .25
              + (texture2D(uCloud, uv + 2. * uStep) + texture2D(uCloud, uv - 2. * uStep)) * .0625) * vis
            : vec4(0.);
        }
        vec3 rgb = c.a > .0005 ? c.rgb / c.a : vec3(0.);
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20 && c.a >= 0. && c.a <= 1.001;
        gl_FragColor = ok && !any(isnan(rgb)) && !isnan(c.a) ? vec4(clamp(rgb, 0., 2000.), clamp(c.a, 0., 1.)) : vec4(0.);
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.BackSide,
  });

  const clearColor = new THREE.Color();
  const localWind = new THREE.Vector3();
  const viewRotation = new THREE.Matrix3();
  const savedDepthRes = new THREE.Vector2();
  const curViewProj = new THREE.Matrix4();
  const prevViewProj = new THREE.Matrix4();
  const prevCamPos = new THREE.Vector3();
  const prevCamQuat = new THREE.Quaternion();
  const prevSunDir = new THREE.Vector3();
  const curSunDir = new THREE.Vector3();
  const prevWind = new THREE.Vector2();
  let prevFov = NaN;
  let prevStyle = NaN;
  let prevStormFlash = 0;
  let historyValid = false;
  let historyReadIdx: 0 | 1 = 0;
  let frameIndex = 0;

  let failed = false, verified = false, fboVerified = false, verifiedW = 0, verifiedH = 0;
  let allowSubsample = true;
  let runtimeScale = cloudVolumeScale(quality);
  let runtimeMaxPixels = 1_000_000;
  let lastRenderMs = 0;

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  function resetHistoryState() {
    historyValid = false;
    frameIndex = 0;
    prevFov = NaN;
    prevStyle = NaN;
  }

  function releaseTargets() {
    resetHistoryState();
    lastRenderMs = 0;
    marchTarget?.dispose();
    marchTarget = null;
    historyTargets[0]?.dispose();
    historyTargets[0] = null;
    historyTargets[1]?.dispose();
    historyTargets[1] = null;
    reconUniforms.uMarchTex.value = fallbackColor;
    reconUniforms.uHistoryTex.value = fallbackColor;
    uniforms.uCloud.value = fallbackColor;
  }

  function invalidate() {
    resetHistoryState();
    // Auto-release the 3-RT pool when cloudHistory has been driving steady clouds for > 1 s
    // so cloudBlur and cloudHistory never hold both RGBA16F pools simultaneously.
    if (
      lastRenderMs > 0 &&
      (marchTarget || historyTargets[0] || historyTargets[1]) &&
      nowMs() - lastRenderMs > 1000
    ) {
      releaseTargets();
    }
  }

  function ensureFboVerified(gl: WebGLRenderingContext | WebGL2RenderingContext, tw: number, th: number) {
    if (hasGuaranteedHalfFloatFbo(renderer)) {
      fboVerified = true;
      if (tw > verifiedW) verifiedW = tw;
      if (th > verifiedH) verifiedH = th;
      return;
    }
    const grew = tw > verifiedW || th > verifiedH;
    if ((!fboVerified || grew) && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Cloud framebuffer is incomplete');
    }
    fboVerified = true;
    if (tw > verifiedW) verifiedW = tw;
    if (th > verifiedH) verifiedH = th;
  }

  return {
    compositeMesh: new THREE.Mesh(clouds.geometry, material),
    reconMesh: reconQuadMesh,
    get allowSubsample() {
      return allowSubsample;
    },
    setAllowSubsample(allow: boolean) {
      allowSubsample = Boolean(allow);
    },
    setDepthJitterUv(offset: THREE.Vector2) {
      reconUniforms.uDepthJitterUv.value = offset;
      uniforms.uDepthJitterUv.value = offset;
    },
    invalidate,
    releaseTargets,
    getRenderTargetBytes(): number {
      let bytes = 0;
      if (marchTarget) bytes += marchTarget.width * marchTarget.height * 8;
      if (historyTargets[0]) bytes += historyTargets[0].width * historyTargets[0].height * 8;
      if (historyTargets[1]) bytes += historyTargets[1].width * historyTargets[1].height * 8;
      return bytes;
    },
    restored() {
      failed = verified = fboVerified = false;
      verifiedW = verifiedH = 0;
      releaseTargets();
    },
    setBudget(scale: number, maxPixels = 1_000_000) {
      if (Number.isFinite(scale) && scale > 0) runtimeScale = Math.max(0.3, Math.min(1.0, scale));
      if (Number.isFinite(maxPixels) && maxPixels > 0) runtimeMaxPixels = Math.max(65_536, Math.round(maxPixels));
    },
    render(
      blur: readonly [number, number],
      width: number,
      height: number,
      dpr: number,
      draw: () => void,
      temporal?: CloudTemporalInput,
    ) {
      const strength = Math.hypot(...blur);
      if (failed || !Number.isFinite(strength)) { draw(); return; }
      camera.updateMatrixWorld();
      viewRotation.setFromMatrix4(camera.matrixWorldInverse);
      localWind.set(blur[0], 0, blur[1]).applyMatrix3(viewRotation);
      const screenLength = Math.hypot(localWind.x, localWind.y);
      // A wind parallel to the view has no single screen-space blur direction.
      const lateral = strength > 0 ? Math.min(1, screenLength / strength * 2) : 0;
      const moving = strength >= .0015 && lateral >= .05;
      const w = Math.max(1, Math.round(width * dpr)), h = Math.max(1, Math.round(height * dpr));

      const perspCam = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
        ? (camera as THREE.PerspectiveCamera)
        : null;
      const requestedSubsample: CloudSubsample =
        !moving && allowSubsample && temporal && perspCam && temporal.subsample > 1
          ? temporal.subsample
          : 1;
      const useTemporalGrid = Boolean(!moving && temporal && perspCam);

      const scale = moving
        ? Math.min(Math.max(.75, runtimeScale), Math.sqrt(runtimeMaxPixels / (w * h)))
        : Math.min(runtimeScale, Math.sqrt(runtimeMaxPixels / (w * h)));

      const stepInfo = cloudSubpixelStep(requestedSubsample, frameIndex);
      let reconW: number, reconH: number, marchW: number, marchH: number;
      if (useTemporalGrid) {
        ({ reconW, reconH, marchW, marchH } = computeCloudTargetSizes(
          w,
          h,
          runtimeScale,
          runtimeMaxPixels,
          stepInfo.strideX,
          stepInfo.strideY,
        ));
      } else {
        reconW = marchW = Math.max(1, Math.round(w * scale));
        reconH = marchH = Math.max(1, Math.round(h * scale));
      }

      if (moving) resetHistoryState();
      lastRenderMs = nowMs();

      const writeIdx: 0 | 1 = historyReadIdx === 0 ? 1 : 0;
      let outTarget = historyTargets[writeIdx];
      if (useTemporalGrid) {
        if (!historyTargets[0]) {
          historyTargets[0] = createCloudTarget(THREE.LinearFilter, reconW, reconH);
          historyValid = false;
        } else if (historyTargets[0].width !== reconW || historyTargets[0].height !== reconH) {
          historyTargets[0].setSize(reconW, reconH);
          historyValid = false;
        }
        if (!historyTargets[1]) {
          historyTargets[1] = createCloudTarget(THREE.LinearFilter, reconW, reconH);
          historyValid = false;
        } else if (historyTargets[1].width !== reconW || historyTargets[1].height !== reconH) {
          historyTargets[1].setSize(reconW, reconH);
          historyValid = false;
        }
        outTarget = historyTargets[writeIdx]!;
      } else {
        if (!outTarget) {
          outTarget = createCloudTarget(THREE.LinearFilter, reconW, reconH);
          historyTargets[writeIdx] = outTarget;
        } else if (outTarget.width !== reconW || outTarget.height !== reconH) {
          outTarget.setSize(reconW, reconH);
        }
      }
      if (requestedSubsample > 1) {
        if (!marchTarget) {
          marchTarget = createCloudTarget(THREE.NearestFilter, marchW, marchH);
        } else if (marchTarget.width !== marchW || marchTarget.height !== marchH) {
          marchTarget.setSize(marchW, marchH);
        }
      }

      proxy.position.copy(clouds.position);
      proxy.quaternion.copy(clouds.quaternion);
      proxy.scale.copy(clouds.scale);

      const previousTarget = renderer.getRenderTarget();
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      const prevAutoClear = renderer.autoClear;
      const depthRes = original.uniforms.uDepthRes?.value as THREE.Vector2 | undefined;
      if (depthRes) savedDepthRes.copy(depthRes);
      const subScaleU = original.uniforms.uSubpixelScale?.value as THREE.Vector2 | undefined;
      const subOffsetU = original.uniforms.uSubpixelOffset?.value as THREE.Vector2 | undefined;
      const tempJitterU = original.uniforms.uTemporalJitter as { value: number } | undefined;

      try {
        const gl = renderer.getContext();
        const baseVal = Number(original.uniforms.uBase?.value ?? 850);
        const topVal = Number(original.uniforms.uTop?.value ?? 2600);
        const styleVal = Number(original.uniforms.uStyle?.value ?? 0);
        const windVec = original.uniforms.uWind?.value as THREE.Vector2 | undefined;
        const sunVec = original.uniforms.uSunDir?.value as THREE.Vector3 | undefined;
        const curWindX = windVec ? windVec.x : 0;
        const curWindY = windVec ? windVec.y : 0;
        if (sunVec) curSunDir.copy(sunVec);
        else curSunDir.set(0, 1, 0);
        const stormFlash = temporal?.stormFlash ?? Number(original.uniforms.uStormFlash?.value ?? 0);

        let turnFactor = 0;
        if (useTemporalGrid && perspCam) {
          if (historyValid) {
            const turnRad = prevCamQuat.angleTo(perspCam.quaternion);
            const moveDistM = prevCamPos.distanceTo(perspCam.position);
            const fovDeltaDeg = Number.isFinite(prevFov) ? Math.abs(perspCam.fov - prevFov) : 0;
            const slabProximityM = perspCam.position.y < baseVal
              ? baseVal - perspCam.position.y
              : perspCam.position.y > topVal
                ? perspCam.position.y - topVal
                : 140;
            const sunDelta = prevSunDir.distanceTo(curSunDir);
            const styleDelta = Number.isFinite(prevStyle) ? Math.abs(styleVal - prevStyle) : 0;
            const stormFlashDelta = Math.abs(stormFlash - prevStormFlash);
            const assessment = assessCloudMotionFrame({
              turnRad,
              moveDistM,
              fovDeltaDeg,
              slabProximityM,
              sunDelta,
              stormFlashDelta,
              styleDelta,
            });
            if (assessment.cut) historyValid = false;
            turnFactor = assessment.turnFactor;
          }
          curViewProj.multiplyMatrices(perspCam.projectionMatrix, perspCam.matrixWorldInverse);
        }

        if (requestedSubsample > 1 && perspCam) {
          // Pass 1: quarter-grid or half-grid sub-pixel volumetric raymarch with zero quad discard.
          marchCamera.matrixWorld.copy(perspCam.matrixWorld);
          marchCamera.matrixWorldInverse.copy(perspCam.matrixWorldInverse);
          applySubpixelProjectionOffset(
            perspCam.projectionMatrix,
            marchCamera.projectionMatrix,
            marchW,
            marchH,
            stepInfo.strideX,
            stepInfo.strideY,
            stepInfo.offsetX,
            stepInfo.offsetY,
          );
          marchCamera.projectionMatrixInverse.copy(marchCamera.projectionMatrix).invert();

          subScaleU?.set(stepInfo.strideX, stepInfo.strideY);
          subOffsetU?.set(stepInfo.offsetX, stepInfo.offsetY);
          if (tempJitterU) tempJitterU.value = stepInfo.cycleJitter;
          original.uniforms.uVolumeOnly.value = true;
          depthRes?.set(reconW, reconH);

          renderer.setRenderTarget(marchTarget);
          ensureFboVerified(gl, reconW, reconH);
          renderer.setClearColor(0, 0);
          renderer.clear(true, false, false);
          renderer.render(isolated, marchCamera);

          // Pass 2: 3D world + wind temporal reprojection with depth-aware 3x3 variance clamping.
          reconUniforms.uMarchTex.value = marchTarget!.texture;
          reconUniforms.uHistoryTex.value = historyTargets[historyReadIdx]!.texture;
          reconUniforms.uSceneDepth.value = (original.uniforms.uSceneDepth?.value as THREE.Texture | null) ?? fallbackDepth;
          reconUniforms.uUseDepth.value = Boolean(original.uniforms.uUseDepth?.value);
          reconUniforms.uViewFromClip.value.copy(perspCam.projectionMatrixInverse);
          reconUniforms.uViewToWorld.value.setFromMatrix4(perspCam.matrixWorld);
          reconUniforms.uPrevViewProj.value.copy(prevViewProj);
          reconUniforms.uCameraPos.value.copy(perspCam.position);
          if (historyValid) {
            reconUniforms.uWindDeltaWorld.value.set(
              (curWindX - prevWind.x) / WEATHER_SCALE,
              0,
              (curWindY - prevWind.y) / WEATHER_SCALE,
            );
          } else {
            reconUniforms.uWindDeltaWorld.value.set(0, 0, 0);
          }
          reconUniforms.uReconRes.value.set(reconW, reconH);
          reconUniforms.uMarchRes.value.set(marchW, marchH);
          reconUniforms.uStride.value.set(stepInfo.strideX, stepInfo.strideY);
          reconUniforms.uSubOffset.value.set(stepInfo.offsetX, stepInfo.offsetY);
          reconUniforms.uBase.value = baseVal;
          reconUniforms.uTop.value = topVal;
          reconUniforms.uHistoryValid.value = historyValid;
          reconUniforms.uTurnFactor.value = turnFactor;

          renderer.setRenderTarget(outTarget);
          ensureFboVerified(gl, reconW, reconH);
          renderer.autoClear = false;
          renderer.render(reconScene, reconOrtho);

          prevViewProj.copy(curViewProj);
          prevCamPos.copy(perspCam.position);
          prevCamQuat.copy(perspCam.quaternion);
          prevSunDir.copy(curSunDir);
          prevWind.set(curWindX, curWindY);
          prevFov = perspCam.fov;
          prevStyle = styleVal;
          prevStormFlash = stormFlash;
          historyReadIdx = writeIdx;
          historyValid = true;
          frameIndex = (frameIndex + 1) & 0x3fffffff;
        } else {
          // Full-grid 1-pass render (time-lapse directional blur, strong GPU at 1x, or non-temporal caller).
          subScaleU?.set(1, 1);
          subOffsetU?.set(0, 0);
          if (tempJitterU) tempJitterU.value = 0;
          renderer.setRenderTarget(outTarget);
          ensureFboVerified(gl, reconW, reconH);
          renderer.setClearColor(0, 0);
          renderer.clear(true, false, false);
          original.uniforms.uVolumeOnly.value = !moving;
          depthRes?.set(reconW, reconH);
          renderer.render(isolated, camera);

          if (useTemporalGrid && perspCam) {
            prevViewProj.copy(curViewProj);
            prevCamPos.copy(perspCam.position);
            prevCamQuat.copy(perspCam.quaternion);
            prevSunDir.copy(curSunDir);
            prevWind.set(curWindX, curWindY);
            prevFov = perspCam.fov;
            prevStyle = styleVal;
            prevStormFlash = stormFlash;
            historyReadIdx = writeIdx;
            historyValid = true;
            frameIndex = (frameIndex + 1) & 0x3fffffff;
          }
        }

        const pixels = moving ? Math.min(1, (strength - .0015) / .0285) * lateral * 4 * dpr / screenLength : 0;
        uniforms.uCloud.value = outTarget.texture;
        uniforms.uCloudRes.value.set(reconW, reconH);
        uniforms.uBase.value = baseVal;
        uniforms.uTop.value = topVal;
        uniforms.uFullResHigh.value = !moving;
        uniforms.uResolution.value.set(w, h);
        uniforms.uStep.value.set(localWind.x * pixels / w, localWind.y * pixels / h);
      } catch (error) {
        failed = true;
        invalidate();
        console.warn('Cloud motion blur unavailable', error);
      } finally {
        subScaleU?.set(1, 1);
        subOffsetU?.set(0, 0);
        if (tempJitterU) tempJitterU.value = 0;
        original.uniforms.uVolumeOnly.value = false;
        if (depthRes) depthRes.copy(savedDepthRes);
        renderer.autoClear = prevAutoClear;
        renderer.setRenderTarget(previousTarget);
        renderer.setClearColor(clearColor, clearAlpha);
      }
      if (failed) { draw(); return; }
      clouds.material = material;
      const previousShaderError = renderer.debug.onShaderError;
      const diagnostics = renderer.debug.checkShaderErrors;
      if (!verified && diagnostics !== false) renderer.debug.checkShaderErrors = true;
      let shaderFailed = false;
      if (!verified) renderer.debug.onShaderError = (...args) => {
        shaderFailed = true;
        if (previousShaderError) previousShaderError(...args);
        else console.warn('Cloud motion blur shader unavailable');
      };
      try { draw(); }
      catch (error) { if (!shaderFailed) throw error; }
      finally {
        renderer.debug.checkShaderErrors = diagnostics;
        renderer.debug.onShaderError = previousShaderError;
        clouds.material = original;
      }
      if (shaderFailed) { failed = true; invalidate(); draw(); } else verified = true;
    },
    dispose() {
      releaseTargets();
      fallbackColor.dispose();
      fallbackDepth.dispose();
      reconQuadGeo.dispose();
      reconMaterial.dispose();
      material.dispose();
    },
  };
}
