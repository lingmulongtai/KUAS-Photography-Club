/**
 * Zero-draw-call atmospheric sky optical phenomena for `sky.ts` & foreground depth-aware
 * rainbow rain-curtains for `post.ts`:
 * 1. Physical Airy / Descartes Double Rainbow (42° primary with wavelength-exact RGB caustics,
 *    subtle supernumerary interference fringes, full luminous interior scatter, Alexander's
 *    dark band, 51° reversed secondary bow, true solar airmass tint, vertical rain-curtain
 *    streaks, and seamless descent in front of distant rain-veiled mountains).
 * 2. 22-degree Cirrus Ice Halo (日暈) & Parhelia / Sundogs (幻日)
 * 3. Distant slanted Virga / Rain Shaft Curtains (雨柱)
 *
 * Kept strictly separate from `ENV_GLSL` & `HIGH_CLOUD_GLSL` so legacy `clouds.ts` (`v2 = false`)
 * stays 100% SHA-256 byte-identical. Zero `dFdx`/`dFdy`, zero `discard`, zero `pow(negative)`,
 * and zero `atan()` azimuth branch-cut seams anywhere on the sky dome.
 */

/**
 * Self-contained physical Airy / Descartes rainbow evaluator shared by `sky.ts` (sky dome &
 * planar water reflections) and `post.ts` (distant mountain-front rain-curtain leg descent).
 * Requires `hash12(vec2)` (already provided by both `ENV_GLSL` and `HASH` in `post.ts`).
 */
export const RAINBOW_OPTICS_GLSL = /* glsl */ `
float rainbowNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
    mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

/**
 * Asymmetric Airy-caustic spectral lobe for a single wavelength peak:
 * - Outside the Descartes angle (x < 0): sharp Gaussian shadow edge (width sharpOut).
 * - Inside the Descartes angle (x >= 0): broad physical bright tail (decay tailIn) that
 *   naturally merges all RGB wavelengths into luminous white-sky interior scattering.
 */
float rainbowAiryLobe(float x, float sharpOut, float tailIn) {
  if (x < 0.0) {
    float q = x / sharpOut;
    return exp(-(q * q));
  }
  float q = x / tailIn;
  return exp(-q) * (1.0 / (1.0 + 0.35 * q));
}

/**
 * Apply physically grounded double rainbow with Airy dispersion, supernumerary interference
 * ripples, full zero-order interior brightening, Alexander's dark band, solar airmass reddening,
 * and vertically streaked rain-curtain density modulation.
 * - depthMask: 0..1 optical column thickness (1.0 for sky dome; distance-ramped 0..1 for distant mountains).
 * - skyMode: > 0.5 on clear sky dome (applies full Alexander's dark band & full interior contrast);
 *            <= 0.5 on foreground mountains/clouds (translucent rain-curtain spectral veil without dark shadow tint).
 */
vec3 applyPhysicalRainbow(
  vec3 baseCol,
  vec3 dir,
  vec3 sunDir,
  vec3 sunLight,
  float bowAmt,
  float tSec,
  float depthMask,
  float skyMode
) {
  float strength = clamp(bowAmt, 0.0, 1.0) * clamp(depthMask, 0.0, 1.0);
  if (strength <= 0.004 || sunDir.y <= 0.015) return baseCol;

  // Shared smooth horizon curve for every visible ridge above mathematical horizon (dir.y >= 0.005),
  // preventing any brightness step between sky pixels and low mountain silhouettes while still letting
  // mountain-front rainbow legs descend softly into distant valleys (dir.y down to -0.095).
  float horizMask = smoothstep(-0.095, 0.015, dir.y)
                  * (skyMode > 0.5 ? smoothstep(-0.020, 0.005, dir.y) : 1.0);
  if (horizMask <= 0.004) return baseCol;

  float cosAnti = clamp(dot(dir, -sunDir), -1.0, 1.0);
  // Outer bounding check (60.0 deg from anti-solar point) cleanly encloses secondary bow outer feather (<=57.9 deg);
  // NO inner cutoff so full zero-order interior scattering fills smoothly all the way to the anti-solar axis.
  if (cosAnti <= 0.500) return baseCol;

  float phi = acos(cosAnti);
  vec3 col = baseCol;

  // Seamless 3D unit-circle horizontal coordinates (zero due-North branch-cut seam)
  float hLen2 = dot(dir.xz, dir.xz);
  vec2 hDir = hLen2 > 1e-6 ? dir.xz * inversesqrt(hLen2) : vec2(1.0, 0.0);

  // Vertically elongated falling rain-curtain streaks (+tSec moves constant phase downward along -dir.y)
  float shaft0 = rainbowNoise(hDir * 9.5 + vec2(dir.y * 1.35 + tSec * 0.006, 2.3));
  float shaft1 = rainbowNoise(hDir * 21.0 + vec2(dir.y * 2.8 + tSec * 0.011, -4.1));
  float patchM = rainbowNoise(hDir * 3.4 + vec2(dir.y * 2.2 + tSec * 0.004, 6.7));
  float rainCurtain = mix(0.40, 1.22, smoothstep(0.16, 0.84, shaft0 * 0.52 + shaft1 * 0.24 + patchM * 0.24));

  // Raindrop column path length is thickest near the misty lower legs and gossamer-thin at the high arch crown
  float legWeight = mix(1.16, 0.56, smoothstep(0.05, 0.44, max(dir.y, 0.0)));
  float env = strength * horizMask * rainCurtain * legWeight;

  // True solar spectrum chromaticity; smoothstep on sunL ensures rainbow dims cleanly to 0 in sudden dark storms
  float sunL = max(dot(sunLight, vec3(0.2126, 0.7152, 0.0722)), 1e-3);
  vec3 sunChrom = clamp(sunLight / sunL, vec3(0.32), vec3(1.85));
  float sunScale = smoothstep(0.0, 0.30, sunL) * clamp(0.42 + 0.58 * sunL, 0.0, 1.22);
  vec3 bowIlluminant = mix(vec3(1.0, 0.98, 0.95), sunChrom, 0.72) * sunScale;

  // 1. Primary Rainbow (~42.2 deg red outer -> ~40.1 deg violet inner) via real Descartes angles
  float pR = rainbowAiryLobe(0.7374 - phi, 0.0072, 0.0205); // 42.25 deg
  float pG = rainbowAiryLobe(0.7234 - phi, 0.0078, 0.0215); // 41.45 deg
  float pB = rainbowAiryLobe(0.7082 - phi, 0.0085, 0.0225); // 40.58 deg
  // Delicate 415 nm violet inner fringe (soft indigo-lavender, never harsh neon magenta)
  float dV = (phi - 0.7005) / 0.0075;
  float pV = exp(-(dV * dV)) * 0.42;
  vec3 primaryRaw = vec3(pR + pV * 0.36, pG, pB + pV * 0.68);
  // Subtle atmospheric white-scatter dilution keeps spectral colors genuinely photographic under AgX
  float pLuma = dot(primaryRaw, vec3(0.2126, 0.7152, 0.0722));
  vec3 primaryCol = mix(vec3(pLuma), primaryRaw, 0.68);

  // 2. Supernumerary Interference Fringes (過剰虹): 1-2 faint pastel green/rose ripples feathered cleanly to 0
  vec3 superCol = vec3(0.0);
  if (phi > 0.650 && phi < 0.708) {
    float uSup = max(0.0, 0.7045 - phi);
    float supEnv = smoothstep(0.0, 0.0055, uSup) * exp(-uSup / 0.0175) * smoothstep(0.652, 0.668, phi);
    float fringeR = 0.5 + 0.5 * cos(uSup * 320.0 - 0.5);
    float fringeG = 0.5 + 0.5 * cos(uSup * 358.0 + 0.6);
    float fringeB = 0.5 + 0.5 * cos(uSup * 395.0 + 1.5);
    vec3 supRaw = vec3(fringeR * 0.85, fringeG * 0.95, fringeB * 0.78);
    float supL = dot(supRaw, vec3(0.2126, 0.7152, 0.0722));
    superCol = mix(vec3(supL), supRaw, 0.56) * supEnv * 0.19;
  }

  // 3. Secondary Rainbow (~50.3 deg red inner -> ~53.1 deg violet outer — reversed, feathered to exact 0 before cutoff)
  vec3 secondaryCol = vec3(0.0);
  if (phi > 0.840 && phi < 1.015) {
    float sR = rainbowAiryLobe(phi - 0.8775, 0.0115, 0.0320); // 50.28 deg
    float sG = rainbowAiryLobe(phi - 0.8975, 0.0125, 0.0340); // 51.42 deg
    float sB = rainbowAiryLobe(phi - 0.9195, 0.0135, 0.0360); // 52.68 deg
    float dSV = (phi - 0.9285) / 0.012;
    float sV = exp(-(dSV * dSV)) * 0.34;
    vec3 secRaw = vec3(sR + sV * 0.32, sG, sB + sV * 0.62);
    float sLuma = dot(secRaw, vec3(0.2126, 0.7152, 0.0722));
    float secOuterFeather = 1.0 - smoothstep(0.945, 1.010, phi);
    secondaryCol = mix(vec3(sLuma), secRaw, 0.62) * (0.34 * secOuterFeather);
  }

  // 4. Full Zero-Order Interior Brightening (< 40.8 deg) vs Alexander's Dark Band (42.5..50.0 deg)
  if (skyMode > 0.5) {
    float darkBand = smoothstep(0.739, 0.768, phi) * (1.0 - smoothstep(0.856, 0.890, phi));
    col *= 1.0 - 0.125 * darkBand * strength * horizMask * mix(0.65, 1.0, rainCurtain) * smoothstep(0.0, 0.25, sunL);

    // Smooth zero-order scattered sunlight filling the entire arch interior (zero cutoff!)
    float interior = 1.0 - smoothstep(0.692, 0.736, phi);
    col += bowIlluminant * (0.056 * interior * strength * horizMask * mix(0.72, 1.0, rainCurtain));
  } else {
    // Gentle misty sunlit glow inside the mountain-front leg without darkening mountain foliage
    float interior = 1.0 - smoothstep(0.692, 0.736, phi);
    col += bowIlluminant * (0.018 * interior * env);
  }

  float bowGain = skyMode > 0.5 ? 0.185 : 0.148;
  vec3 bowSpectral = (primaryCol + superCol + secondaryCol) * (bowGain * env) * bowIlluminant;
  col += bowSpectral;
  return col;
}
`;

export const SKY_OPTICS_GLSL = /* glsl */ `
uniform float uRainbow;
uniform float uRainIntensity;
uniform float uCirrus;

${RAINBOW_OPTICS_GLSL}

/**
 * Overlay physically grounded 22-deg ice halo + sundogs, post-rain double rainbow,
 * and distant slanted rain-shaft curtains onto the sky dome (0 extra draw calls).
 */
vec3 addSkyAtmosphericOptics(
  vec3 baseSky,
  vec3 dir,
  vec2 skyKm,
  float cloudCover,
  float cloudClear
) {
  vec3 col = baseSky;

  // 1. Distant Virga / Rain Shaft Curtains near the horizon during active rain/storms
  // Uses seamless unit-circle horizontal direction (dir.xz) with zero due-North branch-cut seam.
  float rainAmt = clamp(uRainIntensity, 0.0, 1.0);
  if (rainAmt > 0.08 && dir.y > -0.02 && dir.y < 0.38) {
    float elevEnv = smoothstep(-0.01, 0.035, dir.y) * (1.0 - smoothstep(0.14, 0.36, dir.y));
    float hLen2 = dot(dir.xz, dir.xz);
    vec2 hDir = hLen2 > 1e-6 ? dir.xz * inversesqrt(hLen2) : vec2(1.0, 0.0);
    // Wind-slanted rain curtains drifting slowly across distant mountain valleys
    vec2 slant = vec2(dir.y * 2.6 - uTime * 0.014, -dir.y * 1.4 + uTime * 0.008);
    float s0 = vnoise(hDir * 5.2 + slant + vec2(1.3, 4.1));
    float s1 = vnoise(hDir * 11.4 + slant * 2.1 + vec2(7.7, -2.3));
    float curtain = smoothstep(0.36, 0.78, s0 * 0.65 + s1 * 0.35) * elevEnv * smoothstep(0.08, 0.55, rainAmt);
    float dayScale = 0.24 + 0.76 * smoothstep(-0.04, 0.20, uSunDir.y);
    vec3 shaftCol = mix(uHorizon * 0.76, vec3(0.18, 0.22, 0.28) * dayScale, 0.45);
    col = mix(col, shaftCol, curtain * 0.36);
  }

  // Early-out below horizon or at night for solar optical phenomena (zero overhead)
  if (uSunDir.y <= 0.015 || dir.y <= -0.01) return col;

  float coverC = clamp(cloudCover, 0.0, 1.0);
  float clearC = clamp(cloudClear, 0.0, 1.0);
  float aboveHorizon = smoothstep(0.0, 0.032, dir.y);

  // 2. 22-degree Cirrus Ice Halo (日暈) & Parhelia / Sundogs (幻日)
  // Gated strictly on ACTUAL high-altitude cirrus (uCirrus) or crisp winter snow air (uSnow * uSnowLatScale),
  // so cloudless summer clear days (uCirrus == 0) skip this branch completely.
  float cirrusAir = smoothstep(0.16, 0.55, clamp(uCirrus, 0.0, 1.0))
                  * smoothstep(0.08, 0.35, clearC)
                  * (1.0 - smoothstep(0.48, 0.62, coverC));
  float winterIce = clamp(uSnow * uSnowLatScale, 0.0, 1.0) * 0.44 * (1.0 - smoothstep(0.46, 0.60, coverC));
  float haloGate = max(cirrusAir, winterIce) * smoothstep(0.02, 0.12, uSunDir.y) * (1.0 - smoothstep(0.15, 0.60, rainAmt));
  if (haloGate > 0.008) {
    float cosSun = clamp(dot(dir, uSunDir), -1.0, 1.0);
    // Fast cosine bounding check (~18 deg .. ~29 deg) skips ~92% of sky dome immediately
    if (cosSun > 0.870 && cosSun < 0.954) {
      float theta = acos(cosSun);
      float wisp = 0.74 + 0.26 * vnoise(skyKm * 0.032 + vec2(uTime * 0.0018, 2.7));
      // 22 deg = 0.38397 rad: crisp red-amber inner edge -> bright ice-white peak -> soft pale outer skirt
      float innerRed = exp(-((theta - 0.378) * (theta - 0.378)) / (0.0062 * 0.0062));
      float coreWhite = exp(-((theta - 0.388) * (theta - 0.388)) / (0.0125 * 0.0125));
      float outerSkirt = step(0.384, theta) * exp(-(theta - 0.384) / 0.028) * 0.38;
      vec3 haloCol = vec3(1.0, 0.62, 0.34) * innerRed * 0.42
                   + vec3(0.96, 0.97, 1.0) * (coreWhite * 0.56 + outerSkirt);

      // Parhelia / Sundogs (幻日): prismatic left/right knots on the parhelic circle at low-to-mid sun
      float lowSun = smoothstep(0.03, 0.10, uSunDir.y) * (1.0 - smoothstep(0.45, 0.68, uSunDir.y));
      float dElev = dir.y - uSunDir.y;
      float parhelionBand = exp(-(dElev * dElev) / (0.018 * 0.018));
      float parRad = 0.386 + 0.036 * uSunDir.y * uSunDir.y;
      float dogInner = exp(-((theta - (parRad - 0.006)) * (theta - (parRad - 0.006))) / (0.008 * 0.008));
      float dogMid = exp(-((theta - (parRad + 0.004)) * (theta - (parRad + 0.004))) / (0.012 * 0.012));
      float dogTail = step(parRad, theta) * exp(-(theta - parRad) / 0.042) * 0.45;
      vec3 dogCol = (vec3(1.0, 0.48, 0.20) * dogInner + vec3(0.92, 0.97, 1.0) * (dogMid + dogTail))
                  * parhelionBand * lowSun * 1.15;

      vec3 sunTint = max(uSunLight, vec3(0.75, 0.68, 0.60));
      col += (haloCol * 0.095 + dogCol * 0.145) * sunTint * haloGate * wisp * aboveHorizon;
    }
  }

  // 3. Post-Rain / Sunshower Double Rainbow on Sky Dome (also reflected naturally in planar water)
  if (uRainbow > 0.004) {
    col = applyPhysicalRainbow(col, dir, uSunDir, uSunLight, uRainbow, uTime, 1.0, 1.0);
  }

  return col;
}
`;
