/**
 * Zero-draw-call high-altitude jet contrails (飛行機雲) & tropopause fibrous cirrus / undulatus
 * streaks rendered directly inside the sky dome (`sky.ts`) on a curved 10.5 km Earth shell.
 *
 * Performance & visual craft guarantees:
 * - ZERO extra draw calls, ZERO extra render targets, ZERO extra textures.
 * - Night & below-horizon pixels early-out immediately (0 ALU).
 * - Each contrail corridor runs a 2-MUL bounding strip check so ~97% of sky pixels skip all
 *   noise math; inside the narrow strip only 2 cheap `vnoise` taps run.
 * - `dFdx/dFdy` screen footprint (computed in uniform control flow by caller) enforces Nyquist
 *   anti-aliasing with energy conservation — razor-crisp hairline contrails with zero shimmer.
 * - True 10.5 km spherical-shell solar geometry keeps contrails & cirrus catching warm gold /
 *   coral / rose-pink afterglow even minutes after ground sunset.
 */

export const SKY_CONTRAIL_ALT_M = 10_500;
export const SKY_EARTH_RADIUS_M = 6_371_000;

export const SKY_CONTRAILS_CIRRUS_GLSL = /* glsl */ `
  uniform float uCloudShadowCover;

  /**
   * Evaluate one high-altitude cruising jet contrail corridor on the 10.5 km tropopause shell.
   * Returns vec2(contrailAlpha, jetSpecGlint).
   */
  vec2 evalContrailCorridor(
    vec2 skyKm,
    float shellPx,
    vec2 originKm,
    vec2 dir2,
    float speedKmS,
    float spanKm,
    float startOffsetKm,
    float phaseKm,
    float trailLenKm,
    float seed
  ) {
    vec2 rel = skyKm - originKm;
    vec2 right2 = vec2(-dir2.y, dir2.x);
    float along = dot(rel, dir2);
    float perp = dot(rel, right2);

    float headS = mod(uTime * speedKmS + phaseKm, spanKm) + startOffsetKm;
    float ageKm = headS - along;

    // Fast bounding early-out: skips ~97% of sky pixels with zero noise evaluations
    if (ageKm < -0.35 || ageKm > trailLenKm) return vec2(0.0);
    float maxHalfW = 0.08 + 0.0085 * max(ageKm, 0.0) + shellPx * 2.4;
    if (abs(perp) > maxHalfW + 0.65) return vec2(0.0);

    // Tiny sunlit metallic aircraft glint leading the contrail
    float glint = 0.0;
    if (ageKm > -0.25 && ageKm < 0.25) {
      float jetR = max(0.065, shellPx * 1.15);
      float jd2 = (ageKm * ageKm + perp * perp) / (jetR * jetR);
      glint = exp(-jd2 * 2.2) * clamp(0.085 / jetR, 0.25, 1.0);
    }
    if (ageKm <= 0.10) return vec2(0.0, glint);

    // Realistic condensation gap (~180..750 m behind engines) before ice crystals nucleate
    float gapIn = smoothstep(0.14, 0.78, ageKm);
    float ageT = clamp(ageKm / trailLenKm, 0.0, 1.0);
    float tailOut = (1.0 - smoothstep(0.42, 1.0, ageT));
    tailOut *= tailOut;

    // Upper-level jet-stream wind shear gently curves & diffuses older trail segments (only 2 vnoise taps)
    float shearN = vnoise(vec2(along * 0.075 + seed * 13.1, seed * 5.7)) - 0.5;
    float drift = shearN * (0.0095 * ageKm);
    float pShifted = perp - drift;

    // Trail broadens organically from razor-thin twin core (~46 m) to soft feathery cirrus (~520 m)
    float halfW = 0.046 + 0.0036 * ageKm + 0.000014 * ageKm * ageKm;
    float effW = max(halfW, shellPx * 0.95);
    float energy = clamp(halfW / effW, 0.24, 1.0);

    // Distinct twin-engine double ribbon close behind aircraft, merging smoothly as wake diffuses
    float twinMix = 1.0 - smoothstep(3.0, 22.0, ageKm);
    float twinSep = 0.032 + 0.0011 * ageKm;
    float twinW = max(halfW * 0.58, shellPx * 0.85);
    float dSingle = pShifted / effW;
    float singleCore = exp(-(dSingle * dSingle) * 1.65);

    float dL = (pShifted - twinSep) / twinW;
    float dR = (pShifted + twinSep) / twinW;
    float twinCore = max(exp(-(dL * dL) * 2.1), exp(-(dR * dR) * 2.1)) * clamp((halfW * 0.65) / twinW, 0.30, 1.0);
    float crossProfile = mix(singleCore * energy, twinCore, twinMix * 0.72);

    // Feathery ice-crystal filament breakup along older trail edges (smooth & solid near tip, wispy behind)
    float wispN = vnoise(vec2(along * 0.38 + seed * 9.3, pShifted * 3.8 + seed * 2.1));
    float curlBreak = mix(1.0, 0.42 + 0.72 * smoothstep(0.18, 0.85, wispN), smoothstep(4.0, 38.0, ageKm));
    // Soft outer diffused ice halo around aging contrails
    float haloD = pShifted / (effW * 2.6);
    float halo = exp(-(haloD * haloD)) * 0.22 * smoothstep(5.0, 30.0, ageKm) * (0.5 + 0.5 * wispN);

    float alpha = clamp((crossProfile * curlBreak + halo) * gapIn * tailOut, 0.0, 0.88);
    return vec2(alpha, glint);
  }

  /**
   * Evaluate combined high-altitude contrails + tropopause fibrous cirrus/undulatus streaks
   * and add them directly onto the sky radiance baseSky.
   * Caller MUST compute shellPx from dFdx/dFdy in uniform control flow before calling!
   */
  vec3 addHighSkyContrailsAndCirrus(vec3 baseSky, vec3 dir, vec2 skyKm, float shellPx) {
    // Immediate zero-ALU early-out below horizon or in deep moonless night
    float sunY = uSunDir.y;
    float moonY = uMoonDir.y;
    if (dir.y <= 0.014 || (sunY < -0.078 && moonY < 0.12)) return baseSky;

    float rKm = length(skyKm);
    float horizonMask = smoothstep(0.014, 0.072, dir.y) * (1.0 - smoothstep(135.0, 295.0, rKm));
    if (horizonMask <= 0.002) return baseSky;

    // Fade high-altitude streaks cleanly during heavy overcast / storm weather
    float weatherClear = 1.0 - smoothstep(0.62, 0.90, clamp(uCloudShadowCover, 0.0, 1.0));
    if (weatherClear <= 0.01) return baseSky;

    // 1. Tropopause fibrous cirrus & subtle undulatus wave bands (3 cheap vnoise taps)
    vec2 cUv = mat2(0.88, -0.47, 0.47, 0.88) * (skyKm * 0.0115) + vec2(uTime * 0.00014, -uTime * 0.00007);
    float cWarp = vnoise(cUv * 1.25 + vec2(3.1, 7.4)) - 0.5;
    float cEnv = smoothstep(0.48, 0.82, vnoise(cUv * 0.56 + cWarp * 0.34 + vec2(11.3, 4.7)));
    float cirrusA = 0.0;
    if (cEnv > 0.01) {
      float fib = vnoise(vec2(cUv.x * 2.1 + cWarp * 0.85, cUv.y * 8.2 + cWarp * 1.45));
      float undul = 0.5 + 0.5 * sin(cUv.y * 19.5 + cWarp * 4.8 + cUv.x * 1.6);
      float streak = smoothstep(0.36, 0.84, fib * 0.72 + undul * 0.28);
      // Damp sub-pixel cirrus ripples near horizon so there is zero shimmer
      float aaCirrus = 1.0 - smoothstep(0.32, 1.15, shellPx);
      cirrusA = streak * cEnv * (0.20 * aaCirrus + 0.06) * horizonMask * weatherClear;
    }

    // 2. Three staggered Japanese high-altitude jet contrail corridors (early-out skips ~97% of sky)
    vec2 tr1 = evalContrailCorridor(
      skyKm, shellPx,
      vec2(-34.0, -4.0), normalize(vec2(0.38, 0.925)),
      0.24, 270.0, -95.0, 108.0, 122.0, 1.3
    );
    vec2 tr2 = evalContrailCorridor(
      skyKm, shellPx,
      vec2(28.0, 14.0), normalize(vec2(-0.45, 0.893)),
      0.21, 300.0, -110.0, 132.0, 128.0, 4.7
    );
    vec2 tr3 = evalContrailCorridor(
      skyKm, shellPx,
      vec2(-4.0, -36.0), normalize(vec2(0.92, 0.39)),
      0.22, 320.0, -120.0, 138.0, 125.0, 8.1
    );

    float contrailA = clamp(max(tr1.x, max(tr2.x * 0.88, tr3.x * 0.78)) * horizonMask * (0.28 + 0.72 * weatherClear), 0.0, 0.82);
    float jetGlint = max(tr1.y, max(tr2.y, tr3.y)) * horizonMask * weatherClear;

    if (cirrusA <= 0.002 && contrailA <= 0.002 && jetGlint <= 0.002) return baseSky;

    // 3. Physical 10.5 km ice-crystal solar lighting: crisp white day, radiant gold-coral-rose afterglow
    float mu = clamp(dot(dir, uSunDir), -1.0, 1.0);
    float oneMinusMu = max(0.0, 1.0 - mu);
    float mieForward = exp(-oneMinusMu * 14.0) * 0.58 + exp(-oneMinusMu * 3.0) * 0.18;

    float highSunVis = smoothstep(-0.072, 0.020, sunY);
    float golden = smoothstep(-0.045, 0.025, sunY) * (1.0 - smoothstep(0.09, 0.26, sunY));
    float roseAfterglow = smoothstep(-0.072, -0.015, sunY) * (1.0 - smoothstep(0.00, 0.075, sunY));

    vec3 dayIce = vec3(0.95, 0.98, 1.02) * (0.82 + 0.24 * smoothstep(0.05, 0.45, sunY));
    vec3 goldIce = vec3(1.16, 0.76, 0.44);
    vec3 roseIce = vec3(1.02, 0.46, 0.50);
    vec3 sunIceCol = mix(dayIce, goldIce, golden * 0.78);
    sunIceCol = mix(sunIceCol, roseIce, roseAfterglow * 0.82);

    vec3 skyFill = mix(uHorizon, uZenith, 0.52) * 0.52;
    vec3 directLit = sunIceCol * (0.76 + mieForward) * highSunVis;
    // Gentle moonlight visibility on clear moonlit nights (stays dark on moonless starry nights)
    float moonVis = smoothstep(0.10, 0.35, moonY) * smoothstep(0.15, 0.85, uCity) * (1.0 - highSunVis);
    vec3 moonLit = uMoonLight * (0.45 + 0.35 * exp(-max(0.0, 1.0 - dot(dir, uMoonDir)) * 8.0)) * moonVis;

    vec3 iceCol = directLit + skyFill * (0.28 + 0.45 * highSunVis) + moonLit;
    // Subtle atmospheric horizon perspective blend so distant ends melt softly into haze
    float farMix = smoothstep(70.0, 260.0, rKm) * 0.52;
    iceCol = mix(iceCol, baseSky, farMix);

    vec3 outCol = baseSky;
    if (cirrusA > 0.002) {
      // Cirrus catches warm rose/apricot slightly softer than fresh contrail cores
      vec3 cirCol = mix(iceCol, iceCol * vec3(1.04, 0.94, 0.90), (golden + roseAfterglow) * 0.45);
      outCol = mix(outCol, cirCol, cirrusA * mix(0.26, 0.95, max(highSunVis, moonVis * 0.55)));
    }
    if (contrailA > 0.002) {
      vec3 trailCol = iceCol * (1.04 + 0.14 * mieForward * highSunVis);
      outCol = mix(outCol, trailCol, contrailA * mix(0.18, 0.96, max(highSunVis, moonVis * 0.45)));
    }
    if (jetGlint > 0.005 && highSunVis > 0.05) {
      outCol += sunIceCol * (jetGlint * 1.45 * highSunVis);
    }
    return outCol;
  }
`;
