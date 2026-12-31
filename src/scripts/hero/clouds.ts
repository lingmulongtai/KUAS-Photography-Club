import * as THREE from 'three';
import { EMPTY_CLOUD_COLUMNS, ENV_GLSL, type Env } from './env';
import { cloudWeather, lerpCloudWeather, type CloudWeather } from './cloud-weather';
import { CLOUD_COLUMN_LOOKUP, createCloudColumns, WEATHER_SCALE } from './cloud-columns.ts';
import { cloudNoiseTexture, getCachedCloudNoiseTexture, loadCloudNoiseTextureAsync } from './cloud-noise.ts';
import { createCloudNoiseV2, type CloudNoisePath } from './cloud-noise-v2.ts';
import { buildCloudsV2FragmentShader } from './clouds-v2-shader.ts';
import type { Climate } from './seasons';
import { CLOUD_DEPTH_GLSL, HIGH_CLOUD_GLSL } from './high-clouds.ts';

/** Clouds fade out into the haze before this distance. */
const FAR = 44000;

/**
 * Volumetric 3D clouds sculpted with tileable Perlin-Worley + multi-octave Worley FBM noise,
 * jittered adaptive raymarching (free of slice banding), and multi-scattering sun/sky lighting.
 * Above the low convective slab, high altocumulus and feathered cirrus sheets retain twilight glow.
 */
export function buildClouds(
  env: Env,
  seed = Math.floor(Math.random() * 4294967296),
  quality = 1,
  climate: Climate = 'spring',
  v2 = false,
  columnOptions?: { width?: number; height?: number },
) {
  let weather = cloudWeather(seed, climate);
  const syncShadowEnv = (w: CloudWeather) => {
    env.uCloudShadowStyle.value = w.style;
    env.uCloudShadowCover.value = w.cover;
    env.uCloudShadowClear.value = w.clear;
    env.uCloudShadowBase.value = w.base;
    env.uCloudShadowTop.value = w.top;
    env.uCloudShadowAlto.value = w.alto;
    env.uCloudShadowOffset.value.set(...w.offset);
  };
  syncShadowEnv(weather);

  const detail = quality > .75 ? 2 : 1;
  const noiseV2 = v2 ? createCloudNoiseV2() : null;
  let currentTier = detail === 2 ? 3 : 1;
  let activeNoisePath: CloudNoisePath = 'legacy-48-pending';
  let noiseRevision = 0;
  let disposed = false;
  let legacyNoiseRequested = false;
  const baseUniforms = {
    ...env,
    uCloudNoise: { value: (noiseV2 ? noiseV2.placeholder : cloudNoiseTexture()) as THREE.Texture },
    uVolumeOnly: { value: false },
    uMarchSteps: { value: detail === 2 ? 44 : 26 },
    uCover: { value: weather.cover },
    uClear: { value: weather.clear },
    uStyle: { value: weather.style },
    uBase: { value: weather.base },
    uTop: { value: weather.top },
    uCirrus: { value: weather.cirrus },
    uAlto: { value: weather.alto },
    uStormDark: { value: 0 },
    uStormFlash: { value: 0 },
    uOffset: env.uCloudShadowOffset,
    uWind: env.uCloudWind,
    uSceneDepth: { value: null as THREE.Texture | null },
    uViewFromClip: { value: new THREE.Matrix4() },
    uDepthRes: { value: new THREE.Vector2(1, 1) },
    uUseDepth: { value: false },
  };
  const v2Uniforms = noiseV2 ? {
    uCloudShape: { value: noiseV2.placeholder as THREE.Texture },
    uCloudDetail: { value: noiseV2.placeholder as THREE.Texture },
    uUseV2Noise: { value: false },
    uV2SunSteps: { value: currentTier >= 3 ? 5 : 4 },
    uWindDir: { value: new THREE.Vector2(1, 0) },
    uConvectPhase: { value: 0 },
    uAtmoThermo: { value: new THREE.Vector4(0, 1, 0.25, 0.3) },
    uSubpixelScale: { value: new THREE.Vector2(1, 1) },
    uSubpixelOffset: { value: new THREE.Vector2(0, 0) },
    uTemporalJitter: { value: 0 },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
  } : null;
  const syncWindDir = (w: CloudWeather) => {
    if (!v2Uniforms) return;
    const speed = Math.hypot(w.wind[0], w.wind[1]);
    if (Number.isFinite(speed) && speed > 1e-9) {
      v2Uniforms.uWindDir.value.set(w.wind[0] / speed, w.wind[1] / speed);
    } else {
      v2Uniforms.uWindDir.value.set(1, 0);
    }
  };
  syncWindDir(weather);
  const uniforms = v2Uniforms ? { ...baseUniforms, ...v2Uniforms } : baseUniforms;
  const columns = createCloudColumns(uniforms, columnOptions);
  const defines: Record<string, number> = v2 ? { DETAIL: detail, CLOUDS_V2: 1 } : { DETAIL: detail };
  const material = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, ...columns.uniforms },
    defines,
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: v2 ? buildCloudsV2FragmentShader(detail, FAR) : /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_COLUMN_LOOKUP}
      ${CLOUD_DEPTH_GLSL}
      uniform mediump sampler3D uCloudNoise;
      uniform float uBase;
      uniform float uTop;
      uniform bool uVolumeOnly;
      uniform int uMarchSteps;
      varying vec3 vWorld;

      /** weather-map units per metre: one unit is about 9 km */
      const float K = ${WEATHER_SCALE};
      ${HIGH_CLOUD_GLSL}

      float remap(float v, float lo0, float hi0, float lo1, float hi1){
        return lo1 + (v - lo0) * (hi1 - lo1) / max(hi0 - lo0, 1e-5);
      }

      /** Static screen-space Interleaved Gradient Noise to break raymarch layering without temporal flicker. */
      float ign(vec2 p){
        return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
      }

      vec3 cloudCoord(vec3 pos){
        // Tileable 3D Perlin-Worley scale: bold buoyant cauliflower billows on towering nyudogumo.
        bool tower = isStyle(3.) || isStyle(4.);
        float invCell = isStyle(4.) ? .00062 : isStyle(3.) ? .00076 : isStyle(2.) || isStyle(5.) ? .00084 : .00096;
        vec3 p = pos - vec3(uWind.x, 0., uWind.y) / K;
        float yScale = tower ? .88 : 1.24;
        return vec3(p.x, p.y * yScale, p.z) * invCell;
      }

      /** Macro cloud envelope from the 2D weather column map and vertical profile (0..1). */
      float coarse(vec3 pos){
        float h = (pos.y - uBase) / (uTop - uBase);
        if (h <= 0. || h >= 1.) return 0.;
        bool tower = isStyle(3.) || isStyle(4.);
        vec2 xz = pos.xz;
        if (tower){
          // Towering summer thunderheads lean and bulge into stacked overhanging cauliflower lobes.
          vec3 pShift = pos - vec3(uWind.x, 0., uWind.y) / K;
          vec3 w0 = textureLod(uCloudNoise, pShift * .00018, 0.).rgb - .5;
          vec3 w1 = textureLod(uCloudNoise, pShift * .00048 + vec3(.31, .17, .73), 0.).rgb - .5;
          xz += (w0.xz * .18 + w1.xz * .07) * (uTop - uBase) * smoothstep(.05, .85, h);
        }
        vec3 column = lookupColumn(xz * K - uWind + uOffset);
        float topH = column.r;
        float cov = column.g;
        if (topH <= .001 || cov <= .001) return 0.;
        // Flat convective base and soft rounded cauliflower crown; strictly zero at h = 0 and h = topH
        // so emptyColumnRun acceleration remains conservative.
        float baseSoft = tower ? .065 : mix(.16, .07, cov);
        float baseGrad = smoothstep(0., baseSoft, h);
        float topGrad = 1. - smoothstep(topH * (tower ? .54 : .64), topH, h);
        // Gentle mid-upper tapering keeps towers stacked in rounded tiers instead of sheer vertical slabs.
        float tierShape = tower ? mix(1.0, .86, smoothstep(.22, .85, h)) : 1.0;
        float env = baseGrad * topGrad * cov * tierShape;
        if (isStyle(4.)){
          // Spreading fibrous anvil shelf crowning the tallest midsummer thunderheads.
          float anvil = smoothstep(.76, .86, h) * (1. - smoothstep(.93, 1., h)) * column.b * .74;
          env = max(env, anvil);
        }
        return env;
      }

      /** Full 3D volumetric cloud density with multi-scale cauliflower billows & frothy wisps. */
      float density(vec3 pos, float dist, float env){
        if (env <= .001) return 0.;
        bool tower = isStyle(3.) || isStyle(4.);
        float h = clamp((pos.y - uBase) / (uTop - uBase), 0., 1.);
        vec3 q = cloudCoord(pos);
        vec4 baseN = textureLod(uCloudNoise, q, 0.);
        float fbmLow = baseN.g * .625 + baseN.b * .25 + baseN.a * .125;
        // Perlin-Worley base shape forms bold cauliflower heads and deep sculptural crevices.
        float shape = clamp(remap(baseN.r, -(1. - fbmLow) * (tower ? .78 : .65), 1., 0., 1.), 0., 1.);
        float boost = tower ? 1.04 : 1.18;
        float d = clamp(remap(shape, 1. - min(1., env * boost), 1., 0., 1.), 0., 1.) * mix(.62, 1.0, env);
        if (d <= .0005) return 0.;

        // Keep cauliflower sub-lobes crisp even on distant 15-30 km summer thunderheads over the mountains.
        float detailFade = 1. - smoothstep(tower ? 18000. : 9000., tower ? 38000. : 24000., dist);
        if (detailFade > .001){
          vec3 curl = (baseN.gbr - .5) * (tower ? .32 : .26);
          vec4 hiN = textureLod(uCloudNoise, q * (tower ? 2.45 : 2.75) + curl + vec3(0., h * .18, 0.), 0.);
          float hiFbm = hiN.g * .625 + hiN.b * .25 + hiN.a * .125;
          float hiMod = mix(hiFbm, 1. - hiFbm, smoothstep(.04, .24, h));
          float edgeMask = 1. - d * (tower ? .36 : .48);
          float erodeStrength = (isStyle(4.) ? .66 : isStyle(3.) ? .62 : isStyle(5.) ? .36 : .52) * detailFade * edgeMask;
          d = clamp(remap(d, hiMod * erodeStrength, 1., 0., 1.), 0., 1.);

          // Close-up frothy turbulence (~20-50 m wisps) prevents smooth clay-like surfaces.
          #if DETAIL > 1
          float closeFade = 1. - smoothstep(tower ? 8000. : 3800., tower ? 20000. : 10500., dist);
          if (closeFade > .001 && d > .001){
            vec4 fineN = textureLod(uCloudNoise, q * 6.8 + curl * 2.0 + hiN.rgb * .16, 0.);
            float fineFbm = fineN.g * .55 + fineN.b * .30 + fineN.a * .15;
            float wispErode = (1. - fineFbm) * .44 * closeFade * (1. - d * .50);
            d = clamp(remap(d, wispErode, 1., 0., 1.), 0., 1.);
          }
          #endif
        }
        // Soft frothy edge feathering with dense sunlit upper interiors.
        float densityProfile = mix(.70, 1.24, smoothstep(.05, .42, h));
        return clamp(pow(max(d, 0.), 1.15) * densityProfile, 0., 1.);
      }

      void main(){
        vec3 ro = cameraPosition;
        vec3 rd = normalize(vWorld - ro);
        float mu = dot(rd, uSunDir);
        bool hasNightLight = uCity > .001 || dot(uMoonLight, uMoonLight) > 1e-6;
        vec3 cityGlow = hasNightLight ? vec3(.052, .027, .011) * uCity : vec3(0.);
        vec3 moon = hasNightLight ? uMoonLight * .36 : vec3(0.);

        vec3 L = vec3(0.);
        float T = 1.;
        float distSum = 0., wSum = 0.;

        // Ray interval inside the low-cloud slab, clamped to the nearest opaque scene surface.
        float sceneDist = cloudSceneDist();
        float t0 = 0., t1 = min(${FAR.toFixed(1)}, sceneDist);
        if (abs(rd.y) > 1e-7) {
          float baseHit = (uBase - ro.y) / rd.y, topHit = (uTop - ro.y) / rd.y;
          t0 = max(0., min(baseHit, topHit));
          t1 = min(t1, max(baseHit, topHit));
        } else if (ro.y < uBase || ro.y > uTop) {
          t1 = 0.;
        }

        if (t1 > t0) {
          float layerDepth = uTop - uBase;
          bool tower = isStyle(3.) || isStyle(4.);
          float qualityScale = ${detail > 1 ? '1.0' : '1.45'};
          float nearStep = isStyle(4.) ? 16. : isStyle(3.) ? 13. : 9.5;
          float farStep = isStyle(4.) ? 68. : isStyle(3.) ? 62. : 58.;
          // Keep empty-air skipping fast enough to span 44 km without ever coarsening in-cloud fine steps.
          float minEmptyStep = (t1 - t0) / (tower ? 78. : 96.);
          float verticalCap = layerDepth / (float(uMarchSteps) * max(abs(rd.y), .14));
          float jitter = ign(gl_FragCoord.xy);
          float firstStep = min(mix(nearStep, farStep, smoothstep(600., 32000., t0)) * qualityScale, verticalCap);
          float t = t0 + jitter * firstStep;
          float nextBlock = t0;
          bool useCeilings = uColumnsReady && !tower;
          bool fineMode = false;
          float fineUntil = 0.;
          int emptyFine = 0;
          int fineCount = 0;
          float extinction = isStyle(5.) ? .024 : isStyle(4.) ? .026 : isStyle(3.) ? .030 : .036;
          float ls = isStyle(4.) ? 2.4 : isStyle(3.) ? 1.55 : 1.0;

          float emptyStride = useCeilings ? 2.6 : 3.2;
          #if DETAIL > 1
          const int MAX_ITERS = 240;
          #else
          const int MAX_ITERS = 160;
          #endif

          // Dynamic-bound copies of fixed iteration counts prevent D3D11 FXC from unrolling
          // 6+ full copies of coarse() inside the raymarch loop while executing identical steps.
          int bisectSteps = min(uMarchSteps, 2);
          int sunSteps = min(uMarchSteps, ${detail > 1 ? 4 : 3});
          for (int i = 0; i < MAX_ITERS; ++i) {
            if (T < .005 || t >= t1) break;
            if (useCeilings && !fineMode && t >= nextBlock) {
              float run;
              bool empty = emptyColumnRun(uColumnEye + rd.xz * t / outerColumnMetres, rd.xz,
                (ro.y + rd.y * t - uBase) / layerDepth, rd.y / layerDepth, t1 - t, run);
              nextBlock = t + run + .05;
              if (empty) {
                if (run >= t1 - t) break;
                float skipStep = min(mix(nearStep, farStep, smoothstep(600., 32000., t + run)) * qualityScale, verticalCap);
                t += run + jitter * skipStep * .65;
                continue;
              }
            }

            float baseFine = min(mix(nearStep, farStep, smoothstep(600., 32000., t)) * qualityScale, verticalCap);
            // Only relax fine step size on unusually long grazing rays so normal edges stay silky-smooth.
            float relax = 1. + max(0., float(fineCount - 75)) * .055;
            float fineStep = baseFine * relax;
            // Cap coarse empty steps by distance so thin near/mid anvil rims are never jumped over.
            float maxEmpty = mix(95., 340., smoothstep(2500., 24000., t)) * qualityScale;
            float dt = fineMode ? fineStep : min(maxEmpty, max(minEmptyStep, baseFine * emptyStride));
            dt = min(dt, t1 - t);
            if (dt <= .01) break;

            vec3 pos = ro + rd * (t + dt * .5);
            float envVal = coarse(pos);

            if (!fineMode) {
              if (envVal > .001) {
                // Bisect the hit bracket cheaply on coarse() so fine marching starts right on the cloud surface
                // and cannot drop back to coarse before crossing the confirmed hit.
                float tLo = max(t0, t - dt * .5);
                float tHi = t + dt * .5;
                for (int b = 0; b < bisectSteps; ++b) {
                  float mid = .5 * (tLo + tHi);
                  if (coarse(ro + rd * mid) > .001) tHi = mid; else tLo = mid;
                }
                t = tLo;
                fineUntil = tHi + fineStep;
                fineMode = true;
                emptyFine = 0;
                continue;
              }
              t += dt;
              continue;
            }
            fineCount++;

            if (envVal <= .001) {
              if (t >= fineUntil) {
                emptyFine++;
                if (emptyFine >= 2) fineMode = false;
              }
              t += dt;
              continue;
            }
            emptyFine = 0;
            float sampleDist = t + dt * .5;
            float d = density(pos, sampleDist, envVal);
            if (uUseDepth && sceneDist < 1e8) {
              d *= smoothstep(0., 45., sceneDist - sampleDist);
            }
            if (d <= .0008) {
              t += dt;
              continue;
            }

            float h = clamp((pos.y - uBase) / layerDepth, 0., 1.);
            // Exponential sun-ray optical depth: dynamic loop bound keeps HLSL compact for fast D3D11 compilation.
            float od = 0.;
            #if DETAIL > 1
            const float sunDist[4] = float[4](22., 64., 145., 310.);
            const float sunW[4] = float[4](28., 58., 96., 180.);
            #else
            const float sunDist[3] = float[3](34., 110., 280.);
            const float sunW[3] = float[3](45., 95., 175.);
            #endif
            float sunBoost = tower ? 1.04 : 1.18;
            for (int s = 0; s < sunSteps; ++s) {
              vec3 sp = pos + uSunDir * (sunDist[s] * ls);
              float se = coarse(sp);
              if (se > .001) {
                float sd = se;
                if (s < sunSteps - 1) {
                  vec4 sn = textureLod(uCloudNoise, cloudCoord(sp), 0.);
                  float sfbm = sn.g * .625 + sn.b * .25 + sn.a * .125;
                  float ssh = clamp(remap(sn.r, -(1. - sfbm) * .72, 1., 0., 1.), 0., 1.);
                  sd = clamp(remap(ssh, 1. - min(1., se * sunBoost), 1., 0., 1.), 0., 1.) * mix(.62, 1.0, se);
                }
                od += sd * sunW[s];
              }
            }
            od *= ls * extinction * .95;

            // 3-octave multiple scattering: bright sunlit tops, silver rims, and soft blue-grey shadowed bellies.
            float atten = 1., contrib = 1., ecc = 1.;
            float sunScatter = 0.;
            for (int oct = 0; oct < 3; ++oct) {
              float ph = min(mix(hg(mu, -.25 * ecc), hg(mu, .72 * ecc), .66), 3.2);
              sunScatter += contrib * ph * exp(-od * atten);
              atten *= .40;
              contrib *= .46;
              ecc *= .50;
            }
            // Subtle powder dark-edge relief on shadowed sides facing away from the sun.
            float powder = mix(.64 + .36 * (1. - exp(-d * 5.0)), 1., .40 + .50 * max(mu, 0.));
            float towerBoost = isStyle(4.) ? 1.04 : isStyle(3.) ? .96 : isStyle(5.) ? .44 : .84;
            vec3 sun = uCloudLight * sunScatter * powder * towerBoost;

            // Ambient sky illumination: clean summer sky-blue shadow bellies vs dazzling sunlit white tops.
            float bellyFloor = (isStyle(3.) || isStyle(4.)) ? .40 : .36;
            float skyVis = mix(bellyFloor, 1.08, smoothstep(0., .70, h)) * mix(1.0, .78, clamp(d * 1.05, 0., 1.));
            vec3 skyTint = mix(mix(uHorizon, uZenith, .54), mix(uHorizon, uZenith, .74), h);
            vec3 sky = skyTint * skyVis * (1.06 - .54 * uCity) * (isStyle(5.) ? .74 : 1.0);
            vec3 below = vec3(0.);
            if (hasNightLight) {
              below = cityGlow * (1. - h) * (1. - h) * 1.65 + moon * exp(-od * .55);
            }
            vec3 col = (sun + sky + below) * (isStyle(5.) ? .66 : 1.);

            float sigma = d * extinction;
            float stepT = exp(-sigma * dt);
            float a = 1. - stepT;
            L += T * a * col;
            distSum += T * a * (t + dt * .5);
            wSum += T * a;
            T *= stepT;
            t += dt;
          }
        }

        float lowA = 1. - T;
        if (wSum > 0.){
          // Distant clouds blend smoothly into aerial perspective haze toward the horizon.
          float dist = distSum / wSum;
          float haze = smoothstep(7000., 36000., dist) * .85;
          vec3 hc = hazeColor(rd);
          L = mix(L, hc * lowA, haze);
          float fade = 1. - smoothstep(${(FAR * .62).toFixed(1)}, ${FAR.toFixed(1)}, dist);
          L *= fade;
          lowA *= fade;
        }
        // Behind the low clouds: altocumulus, then feathered cirrus (occluded by closer peaks).
        vec4 high = uVolumeOnly ? vec4(0.) : highClouds(ro, rd, sceneDist);
        vec3 C = L + high.rgb * (1. - lowA);
        float A = clamp(lowA + high.a * (1. - lowA), 0., 1.);
        vec3 rgb = A > .0005 ? C / A : vec3(0.);
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        gl_FragColor = ok && !any(isnan(rgb)) && !isnan(A) ? vec4(clamp(rgb, 0., 2000.), A) : vec4(0.);
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.BackSide,
  });
  // Camera-centred enclosing box covers every view direction at any altitude; scene depth occlusion
  // is evaluated analytically from the resolved depth buffer instead of a fixed-altitude drum cap.
  const geometry = new THREE.BoxGeometry(10000, 10000, 10000);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 2;
  mesh.frustumCulled = false;
  let shown = climate;
  let liveOverride: CloudWeather | null = null;
  let columnWeather = weather;
  let lastBakedCover = weather.cover;
  let lastBakedClear = weather.clear;
  let dynamicBakeAccum = 0;
  let dynamicBakeFirstAfterApply = true;
  let transition: {
    from: CloudWeather;
    to: CloudWeather;
    elapsed: number;
    duration: number;
    bakeAccum: number;
    lastStyle: number;
  } | null = null;

  const applyWeather = (next: CloudWeather, rebakeColumns = true) => {
    weather = next;
    if (rebakeColumns) {
      columnWeather = next;
      lastBakedCover = next.cover;
      lastBakedClear = next.clear;
      dynamicBakeAccum = 0;
      dynamicBakeFirstAfterApply = true;
    }
    uniforms.uCover.value = weather.cover;
    uniforms.uClear.value = weather.clear;
    uniforms.uStyle.value = weather.style;
    uniforms.uBase.value = weather.base;
    uniforms.uTop.value = weather.top;
    uniforms.uCirrus.value = weather.cirrus;
    uniforms.uAlto.value = weather.alto;
    uniforms.uOffset.value.set(...weather.offset);
    syncWindDir(weather);
    syncShadowEnv(weather);
  };

  const transitionTo = (target: CloudWeather, durationSec = 2.4, immediate = false) => {
    if (immediate || durationSec <= 0) {
      transition = null;
      applyWeather(target, true);
      return;
    }
    const start: CloudWeather = {
      ...weather,
      offset: [weather.offset[0], weather.offset[1]] as const,
      wind: [weather.wind[0], weather.wind[1]] as const,
    };
    dynamicBakeAccum = 0;
    transition = {
      from: start,
      to: target,
      elapsed: 0,
      duration: durationSec,
      bakeAccum: 0,
      lastStyle: start.style,
    };
  };
  const syncNoiseBindings = (path: CloudNoisePath, allowCpuPending: boolean) => {
    if (!noiseV2 || !v2Uniforms) return;
    let changed = false;
    if (path === 'v2-gpu') {
      v2Uniforms.uCloudShape.value = noiseV2.shapeTexture;
      v2Uniforms.uCloudDetail.value = noiseV2.detailTexture;
      v2Uniforms.uUseV2Noise.value = true;
    } else {
      if (path === 'legacy-48-tier' || path === 'legacy-48-fallback' || allowCpuPending) {
        const cached = getCachedCloudNoiseTexture();
        if (cached) {
          if (baseUniforms.uCloudNoise.value !== cached) {
            baseUniforms.uCloudNoise.value = cached;
            changed = true;
          }
        } else if (typeof Worker === 'function') {
          if (!legacyNoiseRequested) {
            legacyNoiseRequested = true;
            void loadCloudNoiseTextureAsync().then((tex) => {
              legacyNoiseRequested = false;
              if (disposed) return;
              if (baseUniforms.uCloudNoise.value !== tex) {
                baseUniforms.uCloudNoise.value = tex;
                if (activeNoisePath !== 'v2-gpu') {
                  noiseRevision++;
                }
              }
            });
          }
        } else {
          const tex = cloudNoiseTexture();
          if (baseUniforms.uCloudNoise.value !== tex) {
            baseUniforms.uCloudNoise.value = tex;
            changed = true;
          }
        }
      }
      v2Uniforms.uUseV2Noise.value = false;
    }
    if (path !== activeNoisePath) {
      activeNoisePath = path;
      changed = true;
    }
    if (changed) {
      noiseRevision++;
    }
  };
  return {
    mesh, uniforms, columnMesh: columns.mesh, columnMaxMesh: columns.columnMaxMesh, isV2: v2,
    get noiseRevision() { return noiseRevision; },
    get noiseStats() { return noiseV2 ? noiseV2.getStats(currentTier) : null; },
    get transitioning() { return transition !== null; },
    stepWeather(dt: number, reducedMotion = false) {
      if (!transition) return false;
      if (reducedMotion) {
        const target = transition.to;
        transition = null;
        applyWeather(target, true);
        return true;
      }
      const h = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
      transition.elapsed += h;
      transition.bakeAccum += h;
      const progress = Math.min(1, transition.elapsed / Math.max(0.05, transition.duration));
      const blended = lerpCloudWeather(transition.from, transition.to, progress);
      const styleFlipped = blended.style !== transition.lastStyle;
      const done = progress >= 1;
      // Throttle 2048x1024 column-map rebakes to ~12 Hz during smooth transitions (always bake on style flip & end).
      const shouldRebake = done || styleFlipped || transition.bakeAccum >= 0.08;
      if (shouldRebake) {
        transition.bakeAccum = 0;
        transition.lastStyle = blended.style;
      }
      applyWeather(done ? transition.to : blended, shouldRebake);
      if (done) transition = null;
      return true;
    },
    setQualityTier(tier: number) {
      if (!noiseV2 || !v2Uniforms) return;
      currentTier = tier;
      v2Uniforms.uV2SunSteps.value = tier >= 3 ? 5 : 4;
      const path = noiseV2.noteTier(tier);
      syncNoiseBindings(path, false);
    },
    setDepthJitterUv(offset: THREE.Vector2) {
      if (v2Uniforms) v2Uniforms.uDepthJitterUv.value = offset;
    },
    setAtmosphereDynamics(
      windDir: readonly [number, number],
      convectPhase: number,
      thermo: readonly [number, number, number, number],
      slab?: {
        baseOffsetM: number;
        depthScale: number;
        coverDelta: number;
        clearDelta: number;
        cirrusDelta: number;
        altoDelta: number;
      },
      dt = 0,
    ) {
      if (v2Uniforms) {
        const speed = Math.hypot(windDir[0], windDir[1]);
        if (Number.isFinite(speed) && speed > 1e-9) {
          v2Uniforms.uWindDir.value.set(windDir[0] / speed, windDir[1] / speed);
        } else {
          v2Uniforms.uWindDir.value.set(1, 0);
        }
        v2Uniforms.uConvectPhase.value = Number.isFinite(convectPhase) ? convectPhase : 0;
        v2Uniforms.uAtmoThermo.value.set(
          Number.isFinite(thermo[0]) ? thermo[0] : 0,
          Number.isFinite(thermo[1]) ? thermo[1] : 1,
          Number.isFinite(thermo[2]) ? thermo[2] : 0.25,
          Number.isFinite(thermo[3]) ? thermo[3] : 0.3,
        );
      }
      if (!slab) return;
      const safeDt = Number.isFinite(dt) ? Math.max(0, dt) : 0;
      dynamicBakeAccum = Math.min(1, dynamicBakeAccum + safeDt);
      const baseOffsetM = Number.isFinite(slab.baseOffsetM) ? slab.baseOffsetM : 0;
      const depthScale = Number.isFinite(slab.depthScale) ? slab.depthScale : 1;
      const coverDelta = Number.isFinite(slab.coverDelta) ? slab.coverDelta : 0;
      const clearDelta = Number.isFinite(slab.clearDelta) ? slab.clearDelta : 0;
      const cirrusDelta = Number.isFinite(slab.cirrusDelta) ? slab.cirrusDelta : 0;
      const altoDelta = Number.isFinite(slab.altoDelta) ? slab.altoDelta : 0;
      const effBase = Math.max(850, Math.min(2100, weather.base + baseOffsetM));
      const effDepth = Math.max(420, (weather.top - weather.base) * depthScale);
      const effTop = Math.min(8500, effBase + effDepth);
      const effCover = Math.max(0.03, Math.min(0.64, weather.cover + coverDelta));
      const effClear = Math.max(0.06, Math.min(0.94, weather.clear + clearDelta));
      const effCirrus = weather.style === 5 ? 0 : Math.max(0, Math.min(1, weather.cirrus + cirrusDelta));
      const effAlto = weather.style === 5 ? 0 : Math.max(0, Math.min(1, weather.alto + altoDelta));
      uniforms.uBase.value = effBase;
      uniforms.uTop.value = effTop;
      uniforms.uCover.value = effCover;
      uniforms.uClear.value = effClear;
      uniforms.uCirrus.value = effCirrus;
      uniforms.uAlto.value = effAlto;
      env.uCloudShadowBase.value = effBase;
      env.uCloudShadowTop.value = effTop;
      env.uCloudShadowCover.value = effCover;
      env.uCloudShadowClear.value = effClear;
      env.uCloudShadowAlto.value = effAlto;
      const shifted =
        Math.abs(effCover - lastBakedCover) >= 0.024 ||
        Math.abs(effClear - lastBakedClear) >= 0.032;
      if (shifted && (dynamicBakeFirstAfterApply || dynamicBakeAccum >= 0.25)) {
        columnWeather = {
          ...weather,
          base: effBase,
          top: effTop,
          cover: effCover,
          clear: effClear,
          cirrus: effCirrus,
          alto: effAlto,
        };
        lastBakedCover = effCover;
        lastBakedClear = effClear;
        dynamicBakeAccum = 0;
        dynamicBakeFirstAfterApply = false;
      }
    },
    setColumnSize(width: number, height: number) {
      columns.setSize(width, height);
      env.uCloudShadowReady.value = 0;
      env.uCloudShadowColumns.value = EMPTY_CLOUD_COLUMNS;
    },
    getRenderTargetBytes(): number {
      const noiseBytes = noiseV2 && noiseV2.ready ? (128 * 128 * 128 * 4 + 32 * 32 * 32 * 4) : 0;
      return columns.getRenderTargetBytes() + noiseBytes;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      const out = columns.getRenderTargetTextures();
      if (noiseV2 && noiseV2.ready) {
        out.push(noiseV2.shapeTexture, noiseV2.detailTexture);
      }
      return out;
    },
    async warmupNoise(renderer: THREE.WebGLRenderer) {
      if (!noiseV2 || disposed) return;
      const nextTick = () => new Promise<void>(resolve => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
        else setTimeout(resolve, 0);
      });
      while (!disposed && !noiseV2.ready && !noiseV2.failed && currentTier >= 2) {
        const { path } = noiseV2.step(renderer, currentTier);
        syncNoiseBindings(path, false);
        if (!disposed && !noiseV2.ready && !noiseV2.failed && currentTier >= 2) {
          await nextTick();
        }
      }
    },
    restored() {
      columns.restored();
      env.uCloudShadowReady.value = 0;
      env.uCloudShadowColumns.value = EMPTY_CLOUD_COLUMNS;
      if (noiseV2 && v2Uniforms) {
        noiseV2.restored();
        v2Uniforms.uCloudShape.value = noiseV2.placeholder;
        v2Uniforms.uCloudDetail.value = noiseV2.placeholder;
        v2Uniforms.uUseV2Noise.value = false;
        activeNoisePath = 'legacy-48-pending';
        noiseRevision++;
      }
    },
    prepareField(renderer: THREE.WebGLRenderer, eye: THREE.Vector3, skipV2Step = false) {
      columns.update(renderer, eye.x * WEATHER_SCALE - uniforms.uWind.value.x + weather.offset[0],
        eye.z * WEATHER_SCALE - uniforms.uWind.value.y + weather.offset[1], columnWeather);
      env.uCloudShadowAnchor.value.copy(columns.uniforms.uColumnAnchor.value);
      env.uCloudShadowEye.value.copy(columns.uniforms.uColumnEye.value);
      env.uCloudShadowReady.value = columns.uniforms.uColumnsReady.value ? 1 : 0;
      env.uCloudShadowColumns.value = columns.uniforms.uCloudColumns.value ?? EMPTY_CLOUD_COLUMNS;
      if (noiseV2) {
        if (skipV2Step && !noiseV2.ready) {
          syncNoiseBindings(activeNoisePath, true);
        } else {
          const { path } = noiseV2.step(renderer, currentTier);
          syncNoiseBindings(path, true);
        }
      }
    },
    get weather() { return weather; },
    /** Run a render callback with the low volumetric cumulus layer temporarily suppressed (preserving high cirrus). */
    withLowLayerSuppressed<T>(suppressed: boolean, fn: () => T): T {
      if (!suppressed) return fn();
      const prevCover = uniforms.uCover.value;
      const prevReady = columns.uniforms.uColumnsReady.value;
      uniforms.uCover.value = 0;
      columns.uniforms.uColumnsReady.value = false;
      try {
        return fn();
      } finally {
        uniforms.uCover.value = prevCover;
        columns.uniforms.uColumnsReady.value = prevReady;
      }
    },
    /** Override sky with opt-in live or manual Kyoto weather, or pass null to restore seasonal procedural sky. */
    setLiveWeather(next: CloudWeather | null, immediate = false) {
      liveOverride = next;
      transitionTo(next ?? cloudWeather(seed, shown), 2.4, immediate);
    },
    /** Redraw the sky for another season (the same visit keeps its seed). */
    setClimate(next: Climate, smooth = false) {
      if (next === shown) return;
      shown = next;
      if (liveOverride) return;
      transitionTo(cloudWeather(seed, next), 2.0, !smooth);
    },
    dispose() {
      disposed = true;
      columns.dispose();
      noiseV2?.dispose();
      geometry.dispose();
      material.dispose();
    },
  };
}

/** Cloud cover for a given day: different every day, the same all day. */
export function coverForDay(year: number, month: number, day: number) {
  let h = year * 372 + month * 31 + day;
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  const r = ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  return 0.34 + r * 0.3;
}
