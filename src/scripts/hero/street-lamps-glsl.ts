/**
 * Shared single-pass, zero-dot continuous organic Japanese urban & corridor night-radiance GLSL.
 *
 * Replaces artificial Cartesian polka-dot lamp grids with smooth, domain-warped warm urban
 * street/district radiance calibrated for Japanese cities at dusk and night:
 * - ZERO discrete dot-matrix sprinkles or repeating grid points at any altitude or camera angle.
 * - ZERO extra draw calls, ZERO extra geometry, ZERO extra textures, ZERO daytime cost.
 * - Seamless periodic wrapping when `period > 0.5` (exact integer cycles on 2,048 m tiles)
 *   for rebase-invariant continuity across all of Japan.
 * - Depends ONLY on `hash12()` from `ENV_GLSL`. Callers MUST compute `dpx = dFdx(p)` and
 *   `dpy = dFdy(p)` in uniform control flow before any branch or `discard;`.
 */
export const STREET_LAMPS_GLSL = /* glsl */ `
  float streetGlowNoise(vec2 p, float per) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 i00 = per > 0.5 ? mod(i, per) : i;
    vec2 i10 = per > 0.5 ? mod(i + vec2(1.0, 0.0), per) : (i + vec2(1.0, 0.0));
    vec2 i01 = per > 0.5 ? mod(i + vec2(0.0, 1.0), per) : (i + vec2(0.0, 1.0));
    vec2 i11 = per > 0.5 ? mod(i + vec2(1.0, 1.0), per) : (i + vec2(1.0, 1.0));
    float a = hash12(i00);
    float b = hash12(i10);
    float c = hash12(i01);
    float d = hash12(i11);
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  vec3 evalStreetLampsPeriodic(vec2 p, vec2 dpx, vec2 dpy, float period, float urbanMask, float roadBoost) {
    if (urbanMask <= 0.005) return vec3(0.0);
    float fpMin = min(length(dpx), length(dpy));
    float fpMax = max(length(dpx), length(dpy));
    float fp = mix(fpMin, fpMax, 0.28);
    float detailFade = 1.0 - smoothstep(14.0, 85.0, fp);

    // Smooth continuous domain-warped organic corridors & warm neighborhood pools (ZERO grid dots).
    float nDistrict;
    float nCorridorA;
    float nCorridorB;
    float nWarmth;
    if (period > 0.5) {
      vec2 q = p / period;
      vec2 warp = vec2(
        streetGlowNoise(q * 8.0 + vec2(1.7, 3.1), 8.0),
        streetGlowNoise(q * 8.0 + vec2(7.3, 2.9), 8.0)
      ) - 0.5;
      nDistrict = streetGlowNoise(q * 16.0 + warp * 1.15, 16.0);
      nCorridorA = streetGlowNoise(q * 24.0 + warp * 1.85 + vec2(4.1, 1.3), 24.0);
      nCorridorB = streetGlowNoise(q * 32.0 - warp * 1.45 + vec2(2.7, 6.9), 32.0);
      nWarmth = streetGlowNoise(q * 12.0 + vec2(5.3, 8.1), 12.0);
    } else {
      const mat2 ROT_A = mat2(0.848, -0.530, 0.530, 0.848);
      const mat2 ROT_B = mat2(0.574, 0.819, -0.819, 0.574);
      vec2 warp = vec2(
        streetGlowNoise(p * 0.0038 + vec2(1.7, 3.1), 0.0),
        streetGlowNoise(p * 0.0038 + vec2(7.3, 2.9), 0.0)
      ) - 0.5;
      nDistrict = streetGlowNoise(p * 0.0072 + warp * 1.15, 0.0);
      nCorridorA = streetGlowNoise((ROT_A * p) * 0.0115 + warp * 1.85 + vec2(4.1, 1.3), 0.0);
      nCorridorB = streetGlowNoise((ROT_B * p) * 0.0165 - warp * 1.45 + vec2(2.7, 6.9), 0.0);
      nWarmth = streetGlowNoise(p * 0.0055 + vec2(5.3, 8.1), 0.0);
    }

    float ribbonWidth = mix(0.10, 0.20, 1.0 - detailFade);
    float dA = (nCorridorA - 0.5) / ribbonWidth;
    float dB = (nCorridorB - 0.5) / (ribbonWidth * 1.15);
    float ribA = exp(-(dA * dA));
    float ribB = exp(-(dB * dB));
    float corridor = max(ribA, ribB * 0.65) * (0.35 + 0.65 * detailFade);
    float ambient = (0.34 + 0.66 * smoothstep(0.18, 0.84, nDistrict));

    // Authentic Japanese warm sodium-amber to warm-LED district lighting palette
    vec3 sodium = vec3(1.0, 0.60, 0.26);
    vec3 warmLed = vec3(1.0, 0.84, 0.60);
    vec3 col = mix(sodium, warmLed, smoothstep(0.24, 0.82, nWarmth * 0.55 + roadBoost * 0.45));

    float radiance = ambient * 0.22 + corridor * (0.14 + 0.22 * roadBoost);
    return col * (radiance * urbanMask * (0.45 + 0.55 * roadBoost));
  }

  vec3 evalStreetLamps(vec2 p, vec2 dpx, vec2 dpy, float urbanMask, float roadBoost) {
    return evalStreetLampsPeriodic(p, dpx, dpy, 0.0, urbanMask, roadBoost);
  }
`;
