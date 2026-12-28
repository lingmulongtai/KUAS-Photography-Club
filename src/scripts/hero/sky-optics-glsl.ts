/**
 * Zero-draw-call atmospheric sky optical phenomena for `sky.ts`:
 * 1. 22-degree Cirrus Ice Halo (日暈) & Parhelia / Sundogs (幻日)
 * 2. Post-Rain / Sunshower Double Rainbow (42° primary + 51° reversed secondary + Alexander's dark band)
 * 3. Distant slanted Virga / Rain Shaft Curtains (雨柱)
 *
 * Kept strictly separate from `ENV_GLSL` & `HIGH_CLOUD_GLSL` so legacy `clouds.ts` (`v2 = false`)
 * stays 100% SHA-256 byte-identical. Zero `dFdx`/`dFdy`, zero `discard`, zero `pow(negative)`.
 */

export const SKY_OPTICS_GLSL = /* glsl */ `
uniform float uRainbow;
uniform float uRainIntensity;

/** Smooth atmospheric spectrum from red (t=0) through gold/green/cyan to violet (t=1). */
vec3 opticsSpectrum(float t) {
  float x = clamp(t, 0.0, 1.0);
  float dr = (x - 0.10) / 0.24;
  float dv = (x - 0.96) / 0.14;
  float dg = (x - 0.46) / 0.27;
  float db = (x - 0.80) / 0.24;
  float r = exp(-(dr * dr)) + 0.34 * exp(-(dv * dv));
  float g = exp(-(dg * dg));
  float b = exp(-(db * db));
  vec3 spec = vec3(r, g, b);
  // Real atmospheric spectra carry substantial white-sky dilution rather than neon primaries
  float luma = dot(spec, vec3(0.2126, 0.7152, 0.0722));
  return mix(vec3(luma), spec, 0.78);
}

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
  float rainAmt = clamp(uRainIntensity, 0.0, 1.0);
  if (rainAmt > 0.08 && dir.y > -0.02 && dir.y < 0.38) {
    float elevEnv = smoothstep(-0.01, 0.035, dir.y) * (1.0 - smoothstep(0.14, 0.36, dir.y));
    float az = atan(dir.x, dir.z);
    // Subtle wind-slanted rain curtains drifting slowly across distant mountain valleys
    float uShaft = az * 7.5 + dir.y * 3.4 - uTime * 0.015;
    float s0 = vnoise(vec2(uShaft, dir.y * 5.0 + 1.3));
    float s1 = vnoise(vec2(uShaft * 2.3 + 4.7, dir.y * 9.0 - 2.1));
    float curtain = smoothstep(0.36, 0.78, s0 * 0.65 + s1 * 0.35) * elevEnv * smoothstep(0.08, 0.55, rainAmt);
    float dayScale = 0.24 + 0.76 * smoothstep(-0.04, 0.20, uSunDir.y);
    vec3 shaftCol = mix(uHorizon * 0.76, vec3(0.18, 0.22, 0.28) * dayScale, 0.45);
    col = mix(col, shaftCol, curtain * 0.36);
  }

  // Early-out below horizon or at night for solar optical phenomena (zero daytime/night overhead)
  if (uSunDir.y <= 0.015 || dir.y <= -0.01) return col;

  float coverC = clamp(cloudCover, 0.0, 1.0);
  float clearC = clamp(cloudClear, 0.0, 1.0);
  float aboveHorizon = smoothstep(0.0, 0.032, dir.y);

  // 2. 22-degree Cirrus Ice Halo (日暈) & Parhelia / Sundogs (幻日)
  // Appears subtly through high thin cirrus / crisp winter ice air; fades out in thick storm overcast.
  float cirrusAir = smoothstep(0.06, 0.36, clearC) * (1.0 - smoothstep(0.58, 0.84, coverC));
  float winterIce = clamp(uSnow, 0.0, 1.0) * 0.42 * (1.0 - smoothstep(0.55, 0.84, coverC));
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

  // 3. Post-Rain / Sunshower Double Rainbow (42° Primary + 51° Reversed Secondary + Alexander's Dark Band)
  float bowAmt = clamp(uRainbow, 0.0, 1.0);
  if (bowAmt > 0.004) {
    float cosAnti = clamp(dot(dir, -uSunDir), -1.0, 1.0);
    // Fast cosine bounding check (~34 deg .. ~56 deg from anti-solar point) skips >85% of sky
    if (cosAnti > 0.555 && cosAnti < 0.835) {
      float phi = acos(cosAnti);
      float moistureMod = 0.80 + 0.20 * vnoise(vec2(atan(dir.x, dir.z) * 5.0 + 1.4, dir.y * 10.0));
      float bowEnv = bowAmt * aboveHorizon * moistureMod;

      // Alexander's Dark Band between 42.8 deg (0.747 rad) and 49.4 deg (0.862 rad)
      float darkBand = smoothstep(0.735, 0.768, phi) * (1.0 - smoothstep(0.845, 0.878, phi));
      col *= 1.0 - 0.075 * darkBand * bowEnv;

      // Subtle brighter supernumerary interior inside the primary bow (< 40.5 deg)
      float innerLift = (1.0 - smoothstep(0.665, 0.722, phi)) * 0.028 * bowEnv;
      col += max(uSunLight, vec3(0.7)) * innerLift;

      // Primary rainbow: 42.5 deg (0.7418 rad, red outside) -> 40.4 deg (0.7051 rad, violet inside)
      float t1 = (0.743 - phi) / 0.038;
      float pMask = smoothstep(-0.18, 0.12, t1) * (1.0 - smoothstep(0.88, 1.22, t1));
      vec3 primaryCol = opticsSpectrum(t1) * pMask * 0.34;

      // Secondary rainbow: 49.6 deg (0.8657 rad, red inside) -> 52.9 deg (0.9233 rad, violet outside — reversed!)
      float t2 = (phi - 0.864) / 0.058;
      float sMask = smoothstep(-0.18, 0.12, t2) * (1.0 - smoothstep(0.88, 1.22, t2));
      vec3 secondaryCol = opticsSpectrum(t2) * sMask * 0.13;

      vec3 sunCol = mix(vec3(1.0, 0.94, 0.86), max(uSunLight, vec3(0.65)), 0.55);
      col += (primaryCol + secondaryCol) * sunCol * bowEnv;
    }
  }

  return col;
}
`;
