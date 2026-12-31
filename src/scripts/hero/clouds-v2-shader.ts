import { ENV_GLSL } from './env';
import { CLOUD_COLUMN_LOOKUP_V2, WEATHER_SCALE } from './cloud-columns.ts';
import { CLOUD_DEPTH_GLSL, HIGH_CLOUD_V2_GLSL } from './high-clouds.ts';

/**
 * Build the v2 volumetric cloud fragment shader implementing published SIGGRAPH techniques:
 * - Schneider & Vos (2015) / Schneider (2017): Perlin-Worley shape + high-frequency Worley
 *   detail erosion with rounded height gradients and Beer-Powder lighting.
 * - Wrenninge (2015): 3-octave scaled optical-depth multiple scattering with dual-lobe HG.
 * - Hillaire (2016): analytical energy-conserving step integration.
 */
export function buildCloudsV2FragmentShader(detail: number, far: number): string {
  return /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_COLUMN_LOOKUP_V2}
      ${CLOUD_DEPTH_GLSL}
      uniform mediump sampler3D uCloudNoise;
      uniform mediump sampler3D uCloudShape;
      uniform mediump sampler3D uCloudDetail;
      uniform bool uUseV2Noise;
      uniform int uV2SunSteps;
      uniform vec2 uWindDir;
      uniform float uConvectPhase;
      uniform vec4 uAtmoThermo;
      uniform float uBase;
      uniform float uTop;
      uniform float uStormDark;
      uniform float uStormFlash;
      uniform bool uVolumeOnly;
      uniform int uMarchSteps;
      uniform vec2 uSubpixelScale;
      uniform vec2 uSubpixelOffset;
      uniform float uTemporalJitter;
      uniform vec2 uDepthJitterUv;
      varying vec3 vWorld;

      float cloudSceneDistAt(vec2 fragCoord){
        if (!uUseDepth) return 1e9;
        vec2 uv = clamp(fragCoord / max(uDepthRes, vec2(1.)), vec2(.0001), vec2(.9999));
        vec2 dUv = clamp(uv + uDepthJitterUv, vec2(.0001), vec2(.9999));
        float raw = textureLod(uSceneDepth, dUv, 0.).r;
        if (raw >= .99999) return 1e9;
        vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
        return length(vp.xyz) / max(abs(vp.w), 1e-6);
      }

      /** weather-map units per metre: one unit is about 9 km */
      const float K = ${WEATHER_SCALE};
      ${HIGH_CLOUD_V2_GLSL}

      float remap(float v, float lo0, float hi0, float lo1, float hi1){
        return lo1 + (v - lo0) * (hi1 - lo1) / max(hi0 - lo0, 1e-5);
      }

      /** Exact integer screen hash in [0, 1] free of floating-point precision striping. */
      float pixelHash(ivec2 p){
        uint h = uint(p.x) * 374761393u + uint(p.y) * 668265263u;
        h = (h ^ (h >> 13u)) * 1274126177u;
        h ^= h >> 16u;
        return float(h >> 8u) * (1.0 / 16777216.0);
      }

      /**
       * Stable isotropic blue-noise-like screen-space dither.
       * Replaces IGN's rank-1 diagonal lattice without temporal shimmer or vertical strip seams
       * across cloud-history.ts's 2-snapshot strip reprojection.
       */
      float blueNoiseHash(vec2 fragCoord){
        ivec2 p = ivec2(floor(fragCoord));
        float c = pixelHash(p);
        float ring = (
          (pixelHash(p + ivec2( 1,  0)) + pixelHash(p + ivec2(-1,  0)) +
           pixelHash(p + ivec2( 0,  1)) + pixelHash(p + ivec2( 0, -1))) * 2.0 +
          (pixelHash(p + ivec2( 1,  1)) + pixelHash(p + ivec2(-1,  1)) +
           pixelHash(p + ivec2( 1, -1)) + pixelHash(p + ivec2(-1, -1)))
        ) * (1.0 / 12.0);
        float d = c - ring;
        float s = clamp(d * 1.48, -1.0, 1.0);
        return clamp(0.5 + 0.5 * s * (1.5 - 0.5 * s * s), 0.0, 1.0);
      }

      vec3 cloudCoordV2(vec3 pos){
        // Balanced world tile so each cumulus bank splits into rich multi-lobe cauliflower turrets instead of single smooth blobs.
        float invCell = isStyle(4.) ? .00034
                      : isStyle(3.) ? .00042
                      : isStyle(5.) ? .00044
                      : isStyle(2.) ? .00056
                      : .00056;
        vec2 windM = uWind / K;
        vec2 wDir = length(uWindDir) > 1e-3 ? normalize(uWindDir) : vec2(1., 0.);
        float windNorm = clamp(uAtmoThermo.w, 0., 1.);
        float relY = max(pos.y - uBase, 0.);
        // Calm, wind-speed-proportional downwind shear matched to lookupColumnV2 so turrets lean naturally without hitting vertical column walls.
        float shearSlope = (isStyle(4.) ? .20 : isStyle(3.) ? .18 : isStyle(5.) ? .05 : .12) * mix(.25, 1.15, windNorm);
        vec3 p = pos - vec3(windM.x, 0., windM.y);
        p.xz -= wDir * (relY * shearSlope);
        // Keep fair-weather cumulus horizontally cushioned (yScale > 1 -> never vertical thumbs) while tall towers stay vertically buoyant.
        float yScale = isStyle(4.) ? .78
                     : isStyle(3.) ? .80
                     : isStyle(5.) ? .72
                     : isStyle(2.) ? 1.02
                     : 1.18;
        vec3 q = vec3(p.x, p.y * yScale, p.z) * invCell;
        // Independent convective buoyant macro thermal updraft (exact 200.0 integer UV wrap across v2 & 0.85 legacy scales).
        float riseRate = isStyle(4.) ? .34 : isStyle(3.) ? .30 : isStyle(5.) ? .08 : isStyle(2.) ? .14 : .22;
        float macroRiseUV = mod(uConvectPhase * invCell * riseRate * 2.6, 200.0);
        q.y -= macroRiseUV;
        return q;
      }

      vec4 sampleShapeV2(vec3 q){
        if (uUseV2Noise) {
          return textureLod(uCloudShape, q, 0.);
        }
        // Legacy 48^3 CPU fallback stores inverted Worley (1 - d^2) in GBA; invert to F1 distance
        // so the HZD remap carves consistent rounded billows and crevices on tiers 0-1 / fallback.
        vec4 leg = textureLod(uCloudNoise, q * 1.35, 0.);
        return vec4(leg.r, 1. - leg.g, 1. - leg.b, 1. - leg.a);
      }

      vec3 sampleDetailV2(vec3 q){
        if (uUseV2Noise) {
          return textureLod(uCloudDetail, q, 0.).rgb;
        }
        return textureLod(uCloudNoise, q * .85, 0.).gba;
      }

      /**
       * Conservative column-map lookup returning (topH, cov, anvil).
       * Strictly zero outside (0, topH) for non-towers so emptyColumnRun acceleration stays exact.
       */
      vec3 lookupColumnV2(vec3 pos){
        float h = (pos.y - uBase) / (uTop - uBase);
        if (h <= 0. || h >= 1.) return vec3(0.);
        bool tower = isStyle(3.) || isStyle(4.);
        vec2 xz = pos.xz;
        if (tower){
          vec2 windM = uWind / K;
          vec2 wDir = length(uWindDir) > 1e-3 ? normalize(uWindDir) : vec2(1., 0.);
          float windNorm = clamp(uAtmoThermo.w, 0., 1.);
          vec3 pShift = pos - vec3(windM.x, 0., windM.y);
          vec3 w0 = sampleShapeV2(pShift * .00014).rgb - .5;
          vec3 w1 = sampleShapeV2(pShift * .00036 + vec3(.31, .17, .73)).rgb - .5;
          xz += (w0.xz * .18 + w1.xz * .07) * (uTop - uBase) * smoothstep(.05, .85, h);
          xz -= wDir * ((pos.y - uBase) * .18 * mix(.25, 1.15, windNorm));
        }
        vec3 col = lookupColumn(xz * K - uWind + uOffset);
        bool inAnvil = isStyle(4.) && col.b > .001 && h > .74;
        if ((col.r <= .001 || col.g <= .001 || h >= col.r) && !inAnvil) return vec3(0.);
        return col;
      }

      /**
       * Per-style HZD/Nubis vertical profile with crisp Lifting Condensation Level (LCL) base
       * and asymmetric evaporating base lift during cumulus thermal dissipation (decayAmt).
       */
      float heightGradientV2(float h, vec3 col, float baseNoise, float deckFill, float decayAmt){
        float topH = max(col.r, .08);
        float cov = col.g;
        float hn = clamp(h / topH, 0., 1.);
        bool isDeck = isStyle(2.) || isStyle(5.);

        // Active cumulus share the atmospheric LCL condensation floor with softly billowed organic undersides
        // (never razor-cut horizontal ruler lines); dissipating clouds lift gently from below without hollow tubes.
        float baseLift = isStyle(5.) ? mix(.14, .02, cov)
                       : isStyle(2.) ? mix(.11, .02, cov)
                       : (isStyle(3.) || isStyle(4.)) ? mix(.08, .01, cov)
                       : mix(.085, .015, cov);
        baseLift += decayAmt * ((isStyle(3.) || isStyle(4.)) ? .06 : .12);
        baseLift = clamp(baseLift + (.5 - baseNoise) * (isStyle(5.) ? .24 : mix(.12, .16, decayAmt)), 0., .48);
        float baseRise = (isStyle(5.) ? .30
                       : isStyle(2.) ? .20
                       : (isStyle(3.) || isStyle(4.)) ? .14
                       : .14) + decayAmt * .14;
        float baseGrad = smoothstep(baseLift, min(baseLift + baseRise, .78), hn);

        float baseTopStart = isStyle(5.) ? .56
                           : isStyle(2.) ? .50
                           : (isStyle(3.) || isStyle(4.)) ? .50
                           : .46;
        float topStart = mix(baseTopStart, isDeck ? .74 : .66, deckFill);
        float topGrad = 1. - smoothstep(topStart, 1., hn);
        topGrad = topGrad <= 1e-5 ? 0. : pow(topGrad, mix(.78, .68, deckFill));
        // Gentle upper turret tapering keeps tall thunderheads sculpted into rounded cauliflower summits, never boxy tubes.
        float flankTaper = (isStyle(3.) || isStyle(4.)) ? mix(1.0, .74, smoothstep(.32, .92, hn)) : 1.0;

        float grad = baseGrad * topGrad * flankTaper;
        if (isStyle(4.) && col.b > .001){
          float anvil = smoothstep(.76, .86, h) * (1. - smoothstep(.93, 1., h)) * col.b * .72;
          grad = max(grad, anvil);
        }
        return grad;
      }

      /** Single thermal cell phase evaluator returning vec2(growth, decay), strictly C1-zero at ph=0 and ph=1. */
      vec2 evalThermalPulse(float lifeClock, vec2 cellId, float seedOff){
        float rnd = hash12(cellId + vec2(3.1 + seedOff, 7.7 - seedOff));
        float freq = .75 + .25 * floor(fract(rnd * 13.7) * 3.);
        float ph = fract(lifeClock * freq + rnd);
        // Asymmetric atmospheric convection: brief clear-air gap -> brisk LCL surge -> lush mature hold -> organic wispy decay
        float rise = smoothstep(.06, .36, ph);
        float fall = 1. - smoothstep(.64, .96, ph);
        float growth = rise * fall;
        float decay = smoothstep(.60, .88, ph) * (1. - smoothstep(.94, 1., ph));
        return vec2(growth, decay);
      }

      vec2 sampleThermalGrid(vec2 p, float lifeClock, float seedOff){
        vec2 ci = floor(p);
        vec2 cf = fract(p);
        vec2 u = cf * cf * (3. - 2. * cf);
        vec2 v00 = evalThermalPulse(lifeClock, ci, seedOff);
        vec2 v10 = evalThermalPulse(lifeClock, ci + vec2(1., 0.), seedOff);
        vec2 v01 = evalThermalPulse(lifeClock, ci + vec2(0., 1.), seedOff);
        vec2 v11 = evalThermalPulse(lifeClock, ci + vec2(1., 1.), seedOff);
        return mix(mix(v00, v10, u.x), mix(v01, v11, u.x), u.y);
      }

      /**
       * Two-scale staggered asymmetric cumulus thermal lifecycle (nucleation at LCL -> rapid vertical
       * turret growth -> mature billowing -> base-lifting wispy dissipation), driven strictly by
       * independent convective phase (uConvectPhase, never wall-clock time) so clouds form, grow, boil, and
       * dissolve even in calm wind while reducedMotion & World Freeze pause cleanly.
       * Frequencies are quantized to 0.25 steps so mod(..., 4000.0) wraps with C1 continuity.
       * Zero extra raymarch steps and strictly <= col.r so emptyColumnRun acceleration stays exact.
       */
      vec2 cumulusCellLife(vec2 windPosXZ){
        float lifeClock = mod(uConvectPhase * .0055, 4000.0);
        // Primary ~1,350 m convective thermal cells + 37-deg rotated ~2,150 m mesoscale clusters
        vec2 primary = sampleThermalGrid(windPosXZ * .00074, lifeClock, 0.);
        vec2 rotXZ = mat2(.8, -.6, .6, .8) * windPosXZ;
        vec2 secondary = sampleThermalGrid(rotXZ * .00046 + vec2(11.3, -5.7), lifeClock, 19.3);
        float growth = clamp(max(primary.x, secondary.x * .92) * .74 + (primary.x + secondary.x) * .22, 0., 1.);
        float decay = mix(secondary.y, primary.y, smoothstep(-.12, .12, (primary.x + primary.y) - (secondary.x + secondary.y) * .75));
        return vec2(growth, decay);
      }

      /**
       * Full 3D HZD/Nubis volumetric density with coverage-faithful erosion.
       * detailLevel: 0 = shape only (far sun sample), 1 = shape + 32^3 detail (near sun samples),
       * 2 = shape + 32^3 detail + close-range fine florets (primary raymarch step).
       */
      float densityV2(vec3 pos, float dist, vec3 col, int detailLevel, out float effTopH){
        effTopH = col.r;
        float h = (pos.y - uBase) / (uTop - uBase);
        if (h <= 0. || h >= 1.) return 0.;

        bool tower = isStyle(3.) || isStyle(4.);
        bool isDeck = isStyle(2.) || isStyle(5.);
        bool isSnowDeck = isStyle(5.);
        float effCov = isStyle(4.) ? max(col.g, col.b * .85 * smoothstep(.74, .84, h)) : col.g;
        if (effCov <= .001) return 0.;
        // High-coverage factor: 0 for scattered/broken cumulus (full head separation),
        // smoothly rising toward 1 in overcast decks so heavy weather stays closed with soft lumpy bellies.
        float deckFill = smoothstep(isDeck ? .44 : .60, .92, effCov);
        float formBias = clamp(uAtmoThermo.x, -1., 1.);
        float vertGrowth = clamp(uAtmoThermo.y, .25, 1.30);
        float evapRate = clamp(uAtmoThermo.z, 0., 1.);

        // Staggered asymmetric cumulus cell nucleation, buoyant turret growth, and wispy dissipation
        // (gently damped on stratocumulus and excluded on solid rain/snow decks)
        vec3 effCol = col;
        float decayAmt = 0.;
        if (!isSnowDeck && deckFill < .95) {
          vec2 windPosXZ = pos.xz - uWind / K;
          vec2 life = cumulusCellLife(windPosXZ);
          float cellGrowth = life.x;
          float cellDecay = life.y;
          // Supercell thunderheads evolve slowly as coherent systems; fair/broken cumulus cycle briskly from LCL.
          float lifeW = (1. - deckFill * .88) * (isStyle(2.) ? .28 : tower ? .26 : .82);
          // True atmospheric cumulus physics modulated by pressure & humidity:
          // 1) Horizontal condensation spreads FIRST along the LCL floor (concave widthLife)
          // 2) Buoyant cauliflower dome surges vertically SECOND once the base is wide (convex topLife)
          // 3) On decay, height subsides into a wide soft wisp before fading cleanly — zero cones, zero needles, zero hollow tubes.
          // Strictly <= col.r so lookupColumnV2 emptyColumnRun acceleration stays exact.
          float effGrowth = clamp(cellGrowth + formBias * .28 * smoothstep(.02, .38, cellGrowth + .24), 0., 1.);
          float widthLife = smoothstep(.04, .46, effGrowth);
          float topLife = clamp(smoothstep(.16, .92, effGrowth) * vertGrowth, 0., 1.);
          effCov = clamp(effCov * mix(1., mix(tower ? .42 : 0., 1.16, widthLife), lifeW), 0., 1.);
          effCol.r = min(col.r, col.r * mix(1., mix(.20, 1., topLife), lifeW));
          effTopH = effCol.r;
          decayAmt = cellDecay * lifeW;
          if (effCov <= .005 || (h >= effCol.r && !(isStyle(4.) && col.b > .001 && h > .74))) return 0.;
        }

        vec3 q = cloudCoordV2(pos);
        vec4 shapeN = sampleShapeV2(q);

        float hGrad = heightGradientV2(h, effCol, shapeN.r, deckFill, decayAmt);
        if (hGrad <= .001) return 0.;

        // HZD base shape: crisp Worley-Perlin cauliflower florets with deep multi-lobe relief (never smooth gumdrops).
        float worleyFbm = shapeN.g * .625 + shapeN.b * .25 + shapeN.a * .125;
        float baseShape = clamp(remap(shapeN.r, -(1. - worleyFbm) * mix(.92, 1.0, deckFill), 1., 0., 1.), 0., 1.);
        float contrastLo = mix(isDeck ? .12 : .15, 0., deckFill);
        baseShape = clamp(remap(baseShape, contrastLo, .94, 0., 1.), 0., 1.);
        // Lift cellular crevice floor in overcast cores so decks undulate softly without sky punch-through.
        baseShape = mix(baseShape, .28 + .72 * baseShape, deckFill * (isDeck ? .82 : .55));
        float shaped = baseShape * hGrad;

        // Combine with horizontal coverage from the column map (never its old flat vertical envelope).
        float covBoost = mix(1.08, isDeck ? 1.26 : 1.18, deckFill);
        float d = clamp(remap(shaped, 1. - min(1., effCov * covBoost), 1., 0., 1.), 0., 1.) * mix(.70, 1., effCov);
        if (d <= .0005) return 0.;

        float highAlt = smoothstep(uTop + 200., uTop + 3200., cameraPosition.y);
        float hn = clamp(h / max(effCol.r, .08), 0., 1.);
        if (detailLevel > 0){
          // Keep 3D cauliflower sculpting crisp out to 40 km in normal views and 72 km when cruising above the cloud deck.
          float detailStart = tower ? 20000. : mix(14500., 28000., highAlt);
          float detailEnd = tower ? 44000. : mix(40000., 72000., highAlt);
          float detailFade = 1. - smoothstep(detailStart, detailEnd, dist);
          if (detailFade > .001){
            // Independent convective boiling & toroidal vortex roll-up driven by uConvectPhase (no wall-clock drift):
            // calm realistic cauliflower rolling even in calm wind, freezing cleanly under reducedMotion & World Freeze,
            // with exact integer UV wrap on BOTH v2-gpu (320 * 0.0625 = 20.0) and tiers 0-1 legacy 0.85 fallback
            // (320 * 0.0625 * 0.85 = 17.0), and exact 2*pi wave period (320 * pi/8 = 40*pi).
            vec2 wDir = length(uWindDir) > 1e-3 ? normalize(uWindDir) : vec2(1., 0.);
            float windNorm = clamp(uAtmoThermo.w, 0., 1.);
            float boilPhase = mod(uConvectPhase * .036, 320.0);
            float boilSin = sin(boilPhase * .39269908 + h * 3.14159265);
            float boilCos = cos(boilPhase * .39269908 - h * 2.3561945);
            float crownSpread = mix(.78, 1.24, smoothstep(.28, .85, hn));
            vec3 curl = vec3(
              shapeN.g - shapeN.b + boilSin * .065,
              shapeN.b - shapeN.a,
              shapeN.a - shapeN.g + boilCos * .065
            ) * ((tower ? .40 : .34) * crownSpread);
            // Wind-speed-proportional downwind shear drift of upper wisps + upward thermal billow roll-up
            float detailShear = .28 * mix(.25, 1.15, windNorm);
            vec3 shearShift = vec3(-wDir.x * hn * detailShear, -h * .26 - boilPhase * .0625, -wDir.y * hn * detailShear);
            vec3 detailQ = q * (tower ? 3.2 : 3.9) + curl + shearShift;
            vec3 detailN = sampleDetailV2(detailQ);
            float detailFbm = detailN.r * .625 + detailN.g * .25 + detailN.b * .125;
            // Invert toward the base for wispy frayed undersides and crisp cauliflower tops (HZD).
            float detailMod = mix(detailFbm, 1. - detailFbm, smoothstep(.04, .28, hn));
            // Relax hole-carving erosion as coverage -> 1; amplify wispy edge shredding under dry/high-pressure air & thermal decay.
            float covErodeScale = mix(1., isDeck ? .40 : .56, deckFill);
            float decayShred = 1. + decayAmt * (.38 + .42 * evapRate) + evapRate * .18;
            float edgeMask = 1. - d * mix(tower ? .26 : .28, .72, deckFill);
            float erodeStrength = (isStyle(4.) ? .72 : isStyle(3.) ? .70 : isStyle(5.) ? .46 : .72)
              * detailFade * edgeMask * covErodeScale * decayShred;
            d = clamp(remap(d, detailMod * erodeStrength, 1., 0., 1.), 0., 1.);

            // Fine close-range cauliflower floret pass (~25-50 m) on primary raymarch steps only.
            #if DETAIL > 1
            if (detailLevel > 1){
              float closeFade = 1. - smoothstep(tower ? 10000. : 7000., tower ? 26000. : 22000., dist);
              if (closeFade > .001 && d > .001){
                vec3 fineN = sampleDetailV2(q * (tower ? 7.6 : 8.8) + curl * 1.9 + detailN * .18 + vec3(0., -boilPhase * .125, 0.));
                float fineFbm = fineN.r * .625 + fineN.g * .25 + fineN.b * .125;
                float fineMod = mix(fineFbm, 1. - fineFbm, smoothstep(.04, .26, hn));
                float fineErode = fineMod * .38 * closeFade * (1. - d * mix(.44, .78, deckFill)) * covErodeScale * decayShred;
                d = clamp(remap(d, fineErode, 1., 0., 1.), 0., 1.);
              }
            }
            #endif
          }
        }

        effTopH = effCol.r;
        if (d <= 1e-5) return 0.;
        // Soften outer cloud-margin opacity gently when looking down from stratospheric cruise so
        // clouds read as wispy, billowing 3D formations rather than sharp uniform cutout blobs.
        float softMargin = mix(1.0, smoothstep(0.0, 0.34, effCov) * (0.48 + 0.52 * smoothstep(0.06, 0.45, d)), highAlt * 0.65);
        float densityProfile = mix(.66, 1.28, smoothstep(.05, .44, hn));
        return clamp(pow(d, mix(1.05, 1.26, highAlt * 0.5)) * densityProfile * softMargin, 0., 1.);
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
        // Extend draw distance from 44 km (ground views -> identical perf) out to 135 km at high cruise
        // so stratospheric views see continuous clouds sweeping all the way to the distant horizon.
        float highCruise = smoothstep(uTop + 300., uTop + 4200., ro.y);
        float effFar = mix(${far.toFixed(1)}, 135000., highCruise);
        vec2 reconFragCoord = floor(gl_FragCoord.xy) * max(uSubpixelScale, vec2(1.)) + uSubpixelOffset + .5;
        float sceneDist = cloudSceneDistAt(reconFragCoord);
        float t0 = 0., t1 = min(effFar, sceneDist);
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
          float nearStep = isStyle(4.) ? 16. : isStyle(3.) ? 13. : isStyle(5.) ? 9.0 : 9.5;
          // Tighten near marching step slightly while passing directly through the cloud slab (before firstStep)
          float inSlab = smoothstep(uBase - 45., uBase + 25., ro.y) * (1. - smoothstep(uTop - 25., uTop + 45., ro.y));
          nearStep *= mix(1.0, .82, inSlab);
          float farStep = isStyle(4.) ? 68. : isStyle(3.) ? 62. : isStyle(5.) ? 48. : 58.;
          float minEmptyStep = (t1 - t0) / (tower ? 78. : 96.);
          float verticalCap = layerDepth / (float(uMarchSteps) * max(abs(rd.y), .14));
          float baseJitter = blueNoiseHash(reconFragCoord);
          float jitter = uTemporalJitter > 0. ? fract(baseJitter + uTemporalJitter) : baseJitter;
          float firstStep = min(mix(nearStep, farStep, smoothstep(600., 32000., t0)) * qualityScale, verticalCap);
          float t = t0 + jitter * firstStep;
          float nextBlock = t0;
          bool useCeilings = uColumnsReady && !tower;
          bool fineMode = false;
          float fineUntil = 0.;
          int emptyFine = 0;
          int fineCount = 0;
          float extinction = isStyle(5.) ? .038 : isStyle(4.) ? .040 : isStyle(3.) ? .046 : .058;
          float ls = isStyle(4.) ? 2.2 : isStyle(3.) ? 1.5 : 1.0;

          // Orthonormal frame around uSunDir for cone-sampled sun optical depth.
          vec3 sunRef = abs(uSunDir.y) < .99 ? vec3(0., 1., 0.) : vec3(1., 0., 0.);
          vec3 sunRight = normalize(cross(sunRef, uSunDir));
          vec3 sunUp = cross(uSunDir, sunRight);
          float viewBack = clamp(-mu * .5 + .5, 0., 1.);
          // Hoist all ray-constant phase lobes, twilight tint weights & storm scalars outside the march loop
          // (saves 6 sqrt/div hg() evaluations on every occupied cloud sample -> strictly faster GPU shading!).
          // Cap ph0 at 2.35 so backlit sunset rims stay luminous without tripping post-process starburst flares.
          float ph0 = min(hg(mu, .84) * .32 + hg(mu, .52) * .46 + hg(mu, -.26) * .22, 2.35);
          float ph1 = min(hg(mu, .36) * .68 + hg(mu, -.12) * .32, 2.2);
          float ph2 = min(hg(mu, .17) * .68 + hg(mu, -.06) * .32, 1.8);
          float storm = clamp(uStormDark, 0., 1.);
          float towerBoost = (isStyle(4.) ? 1.12 : isStyle(3.) ? 1.06 : isStyle(5.) ? .56 : 1.04) * mix(1., .30, storm);
          float bellyFloor = mix((isStyle(3.) || isStyle(4.)) ? .48 : .46, .12, storm);
          vec3 skyTintLo = mix(uHorizon, uMid, .52);
          vec3 skyTintHi = mix(uHorizon, uZenith, .68);
          // Cloud Atlas 2.0 twilight coral/lavender + Neural Clouds daytime pure-white crest / cool sky-blue shadow split
          // (all hoisted once per pixel outside the raymarch loop -> zero per-step GPU cost; luminance-balanced)
          float dayAiry = smoothstep(.10, .30, uSunDir.y) * (1. - storm * .85);
          float goldenAmt = smoothstep(-.03, .04, uSunDir.y) * (1. - smoothstep(.11, .26, uSunDir.y)) * (1. - storm * .75);
          float duskRoseAmt = smoothstep(-.06, .005, uSunDir.y) * (1. - smoothstep(.02, .11, uSunDir.y)) * (1. - storm * .75);
          vec3 crestSunsetTint = mix(vec3(1.0), vec3(1.02, 1.01, .99), dayAiry);
          crestSunsetTint = mix(crestSunsetTint, vec3(1.12, .86, .66), goldenAmt * .68);
          crestSunsetTint = mix(crestSunsetTint, vec3(1.14, .74, .62), duskRoseAmt * .72);
          vec3 shadowSunsetTint = mix(vec3(1.0), vec3(.86, .93, 1.07), dayAiry);
          shadowSunsetTint = mix(shadowSunsetTint, vec3(.66, .74, 1.14), max(goldenAmt * .62, duskRoseAmt * .82));
          // Cloud Lab frontal relief shoulder keeps cauliflower billow contrast crisp even with sun behind camera
          float frontRel = smoothstep(.05, .90, -mu);
          // Above-cloud-sea detection: camera flying over the deck looking down onto sunlit cloud tops.
          // Anchor aboveTroughCol to true scene zenith (day-only blue lift) so night cloud hollows never glow bright blue.
          float aboveSea = smoothstep(uBase + .45 * layerDepth, uTop + 80., ro.y) * (1. - smoothstep(-.10, .06, rd.y));
          float silverPhase = pow(clamp(mu * .5 + .5, 0., 1.), 3.0);
          vec3 aboveTroughCol = uZenith * .72 + vec3(.03, .06, .12) * dayAiry;
          // Hoisted backlit silver-lining rim phase & golden-hour/dusk warm underside earth-bounce (0 extra march steps)
          float backlitRimPhase = pow(clamp(mu, 0., 1.), 8.0) * smoothstep(-.01, .16, uSunDir.y) * (1. - storm * .78);
          float rimGain = mix(.62, .92, max(goldenAmt, duskRoseAmt));
          float sunFaceWarmth = mix(0.62, 1.38, clamp(mu * 0.5 + 0.5, 0.0, 1.0));
          float duskBounceAmt = max(goldenAmt * .82, duskRoseAmt * 1.05) * (1. - storm * .70);
          vec3 horizonBounceCol = mix(vec3(1.14, .64, .34), vec3(1.18, .50, .40), duskRoseAmt) * (uCloudLight * .54 * sunFaceWarmth);

          float emptyStride = useCeilings ? 2.6 : 3.2;
          #if DETAIL > 1
          const int MAX_ITERS = 280;
          #else
          const int MAX_ITERS = 200;
          #endif

          int bisectSteps = min(uMarchSteps, 2);
          int sunSteps = min(min(uMarchSteps, uV2SunSteps), 5);
          const vec2 coneDir[5] = vec2[5](
            vec2( .35,  .15),
            vec2(-.42,  .48),
            vec2( .18, -.68),
            vec2( .66,  .42),
            vec2(-.55, -.52)
          );
          const float sunDist5[5] = float[5](22., 58., 130., 260., 500.);
          const float sunW5[5]    = float[5](24., 42., 78., 145., 260.);
          const float sunDist4[5] = float[5](26., 76., 180., 400., 400.);
          const float sunW4[5]    = float[5](32., 62., 120., 235., 235.);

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
                t += run + jitter * skipStep;
                continue;
              }
            }

            float ultraFarStep = mix(farStep, 195., smoothstep(38000., 125000., t) * highCruise);
            float baseFine = min(mix(nearStep, ultraFarStep, smoothstep(600., 36000., t)) * qualityScale, verticalCap * mix(1.0, 2.2, smoothstep(38000., 125000., t) * highCruise));
            float relax = 1. + max(0., float(fineCount - 75)) * .055;
            float fineStep = baseFine * relax;
            float maxEmpty = mix(95., mix(340., 780., smoothstep(36000., 120000., t) * highCruise), smoothstep(2500., 24000., t)) * qualityScale;
            float dt = fineMode ? fineStep : min(maxEmpty, max(minEmptyStep, baseFine * emptyStride));
            dt = min(dt, t1 - t);
            if (dt <= .01) break;

            vec3 pos = ro + rd * (t + dt * .5);
            vec3 colData = lookupColumnV2(pos);
            bool hitCol = colData.g > .001 || (isStyle(4.) && colData.b > .001);

            if (!fineMode) {
              if (hitCol) {
                float tLo = max(t0, t - dt * .5);
                float tHi = t + dt * .5;
                for (int b = 0; b < bisectSteps; ++b) {
                  float mid = .5 * (tLo + tHi);
                  vec3 midCol = lookupColumnV2(ro + rd * mid);
                  if (midCol.g > .001 || (isStyle(4.) && midCol.b > .001)) tHi = mid; else tLo = mid;
                }
                t = tLo + jitter * fineStep;
                fineUntil = tHi + fineStep;
                fineMode = true;
                emptyFine = 0;
                continue;
              }
              t += dt;
              continue;
            }
            fineCount++;

            if (!hitCol) {
              if (t >= fineUntil) {
                emptyFine++;
                if (emptyFine >= 2) fineMode = false;
              }
              t += dt;
              continue;
            }
            emptyFine = 0;

            float sampleDist = t + dt * .5;
            float effTopH = colData.r;
            float d = densityV2(pos, sampleDist, colData, 2, effTopH);
            if (uUseDepth && sceneDist < 1e8) {
              d *= smoothstep(0., 45., sceneDist - sampleDist);
            }
            if (d <= .0008) {
              t += dt;
              continue;
            }

            float h = clamp((pos.y - uBase) / layerDepth, 0., 1.);
            float hn = clamp(h / max(effTopH, .08), 0., 1.);

            // Cone-sampled sun optical depth using the v2 density (5 samples at tier >= 3, 4 at tier 2;
            // cap to 2 shape-only sun steps beyond 50 km cruise horizon to keep stratospheric FPS locked).
            float od = 0.;
            bool farCruiseSun = sampleDist > 50000.;
            int effSunSteps = farCruiseSun ? min(sunSteps, 2) : sunSteps;
            for (int s = 0; s < 5; ++s) {
              if (s >= effSunSteps) break;
              float sdDist = (farCruiseSun ? (s == 0 ? 1.4 : 4.2) : (sunSteps > 4 ? sunDist5[s] : sunDist4[s])) * ls;
              float sdWeight = farCruiseSun ? (s == 0 ? .55 : .45) : (sunSteps > 4 ? sunW5[s] : sunW4[s]);
              vec2 cd = coneDir[s];
              vec3 sp = pos + uSunDir * sdDist + (sunRight * cd.x + sunUp * cd.y) * (sdDist * .24);
              vec3 scol = lookupColumnV2(sp);
              if (scol.g > .001 || (isStyle(4.) && scol.b > .001)) {
                int sunDetail = (!farCruiseSun && s < effSunSteps - 1) ? 1 : 0;
                float sTopH;
                od += densityV2(sp, sampleDist + sdDist, scol, sunDetail, sTopH) * sdWeight;
              }
            }
            od *= ls * extinction * .72;

            // 3-octave Wrenninge multiple scattering with hoisted triple-lobe HG + Beer-Powder (HZD).
            // Octave 0 carries crisp forward silver-linings & Beer-Powder relief; octaves 1-2 carry
            // warm luminous internal diffusion.
            float powderAmt = viewBack * mix(.68, .26, smoothstep(.22, .80, hn));
            float beer = exp(-od);
            float powder = 1. - exp(-2. * od);
            float bp = 2. * beer * powder;
            float e0 = mix(beer, max(bp, beer * .46), powderAmt);
            float e1 = exp(-od * .36);
            float e2 = exp(-od * .135);
            float msDay = mix(1., 1.28, dayAiry * (1. - storm * .85));
            float sunScatter = ph0 * e0 + (.64 * msDay * ph1) * e1 + (.44 * msDay * ph2) * e2;

            // Frontal relief shoulder preserves crisp billow sculpting when sun is behind camera
            float crestFactor = smoothstep(.12, .80, beer * (.52 + .48 * hn));
            float shoulder = mix(1.0, mix(.78, 1.14, crestFactor), frontRel * .56);
            vec3 scatterTint = mix(shadowSunsetTint, crestSunsetTint, crestFactor);
            vec3 sun = uCloudLight * scatterTint * (sunScatter * towerBoost * shoulder * (1. + .46 * crestFactor * dayAiry));
            // Universal optical-depth-gated backlit silver-lining rim on thin cumulus fringes (pure ALU, 0 extra samples)
            if (backlitRimPhase > .005) {
              float rimEdge = exp(-od * 1.12) * (1. - exp(-d * 3.4));
              sun += uCloudLight * crestSunsetTint * (rimEdge * backlitRimPhase * rimGain);
            }

            // Ambient sky illumination: luminous cotton-white crowns and clean cool powder-blue bellies (zero muddy grey!);
            // storm weather sinks bases into dark brooding slate-indigo with subtle upper silver relief.
            float skyVis = mix(bellyFloor, mix(1.26, .52, storm), smoothstep(0., .68, hn)) * mix(1.0, .82, clamp(d * 1.0, 0., 1.));
            vec3 skyTint = mix(skyTintLo, skyTintHi, hn) * mix(shadowSunsetTint, vec3(1.0), hn * .72);
            vec3 stormTint = vec3(.09, .12, .18) * mix(.45, 1.0, smoothstep(0., .75, hn));
            vec3 sky = skyTint * skyVis * (1.16 - .58 * uCity) * (isStyle(5.) ? .78 : 1.0);
            sky = mix(sky, min(sky * .40, stormTint + sky * .14), storm);
            // Above-the-cloud-sea sculptural relief: warm luminous sunlit cloud crests, deep cool cerulean
            // hollows, crisp backlit silver cloud rims, and soft twilight sky-dome top bounce when flying high.
            if (aboveSea > .005) {
              float sunlitCrest = exp(-od * .52) * smoothstep(.26, .88, hn);
              float hollowCool = (1. - sunlitCrest) * (1. - smoothstep(.06, .76, hn));
              float silverRim = exp(-od * .85) * (1. - exp(-d * 3.8)) * silverPhase;
              sun *= mix(1.0, 1.0 + .56 * sunlitCrest * (1. - storm * .75), aboveSea);
              sun += uCloudLight * (silverRim * .48 * aboveSea * (1. - storm * .72));
              sky = mix(sky, aboveTroughCol * mix(.34, .88, hn), hollowCool * aboveSea * .56 * (1. - storm * .5));
              // Sculpted blue-hour/twilight dimensionality: luminous dome crests + deep indigo crevices so
              // clouds viewed from 8 km never look like flat uniform grey-purple cutouts.
              float domeGrad = smoothstep(.18, .92, hn) * exp(-od * .48);
              float duskNight = smoothstep(.18, .92, uCity);
              sky *= mix(1.0, mix(.42, 1.18, domeGrad), aboveSea * duskNight * .65);
              vec3 twilightTop = mix(uHorizon, uMid, .58) * (.26 + .20 * (1. - storm));
              sky += twilightTop * (domeGrad * aboveSea * duskNight * .62);
            }
            vec3 below = vec3(0.);
            if (hasNightLight) {
              below = cityGlow * (1. - h) * (1. - h) * 1.65 + moon * exp(-od * .55);
            }
            if (duskBounceAmt > .005) {
              // Warm salmon-apricot-gold horizon bounce illuminating sun-facing cumulus undersides at sunset/twilight
              below += horizonBounceCol * (1. - smoothstep(.05, .64, hn)) * exp(-od * .38) * duskBounceAmt;
            }
            vec3 flashGlow = uStormFlash > .001
              ? vec3(.72, .84, 1.18) * uStormFlash * (.42 + .95 * exp(-od * .30)) * mix(.55, 1.25, smoothstep(.08, .72, hn))
              : vec3(0.);
            float stormMul = mix(1., mix(.28, .56, smoothstep(.18, .92, hn)), storm);
            vec3 col = (sun + sky + below) * (isStyle(5.) ? .66 : 1.) * stormMul + flashGlow;

            // Hillaire (SIGGRAPH 2016) energy-conserving step integration: (S - S*exp(-sigma*dt)) / sigma.
            float sigma = d * extinction;
            float stepT = exp(-sigma * dt);
            vec3 S = col * sigma;
            vec3 Sint = (S - S * stepT) / max(sigma, 1e-6);
            L += T * Sint;
            float a = 1. - stepT;
            distSum += T * a * sampleDist;
            wSum += T * a;
            T *= stepT;
            t += dt;
          }
        }

        float lowA = 1. - T;
        if (wSum > 0.){
          // Distant clouds blend smoothly into aerial perspective haze; keep mid-range cumulus crisp & sculptural.
          float dist = distSum / wSum;
          float altHazeScale = mix(1.0, 2.35, highCruise);
          float haze = smoothstep(16000. * altHazeScale, 52000. * altHazeScale, dist) * .52;
          vec3 hc = hazeColor(rd);
          L = mix(L, hc * lowA, haze);
          float fade = 1. - smoothstep(effFar * .58, effFar, dist);
          L *= fade;
          lowA *= fade;
        }
        // High clouds (altocumulus & feathered cirrus) with physically exact front/back ordering for FL180+ cruise.
        vec4 high = uVolumeOnly ? vec4(0.) : highClouds(ro, rd, sceneDist);
        vec4 comp = compositeHighClouds(vec4(L, lowA), high, ro.y, rd.y);
        vec3 C = comp.rgb;
        float A = clamp(comp.a, 0., 1.);
        vec3 rgb = A > .0005 ? C / A : vec3(0.);
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        gl_FragColor = ok && !any(isnan(rgb)) && !isnan(A) ? vec4(clamp(rgb, 0., 2000.), A) : vec4(0.);
      }
    `;
}
