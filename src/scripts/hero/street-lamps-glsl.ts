/**
 * Shared single-pass, 2-octave distance-LOD, screen-space Jacobian-filtered Japanese street lamp GLSL.
 *
 * Renders crisp ~1 px sodium-amber / warm-LED / cool-LED pinpoint streetlamps PLUS soft ~7.5 m
 * asphalt ground light pools directly inside terrain & road fragment shaders:
 * - ZERO extra draw calls, ZERO extra geometry, ZERO extra textures, ZERO daytime cost.
 * - Base octave = 16 m -> 32 m -> 64 m -> 128 m -> 256 m, so every octave divides 2,048 m
 *   exactly for rebase-invariant, seam-free periodic wrapping across all of Japan.
 * - Analytical inverse 2×2 Jacobian (`invJ = inverse(mat2(dpx, dpy))`) maps world-metre offsets
 *   directly into isotropic screen pixels so grazing horizon overlooks stay razor-sharp without
 *   orbit shimmer or muddy blobs.
 * - Depends ONLY on `hash12()` from `ENV_GLSL`. Callers MUST compute `dpx = dFdx(p)` and
 *   `dpy = dFdy(p)` in uniform control flow before any branch or `discard;`.
 */
export const STREET_LAMPS_GLSL = /* glsl */ `
  vec3 streetLampOctave(vec2 p, mat2 invJ, float spacing, float octaveId, float period, float density, float ledBias) {
    vec2 cellRaw = floor(p / spacing);
    vec2 cellId = period > 0.5 ? mod(cellRaw, period / spacing) : cellRaw;
    float s0 = hash12(cellId + vec2(octaveId * 17.31, octaveId * 9.73));
    if (s0 > density) return vec3(0.0);
    float s1 = fract(s0 * 19.37 + hash12(cellId * 1.37 + vec2(4.1, 13.7)));
    // Keep jitter within ±0.16 and smoothly taper light pools before cell edges so no hard square grid seams appear
    vec2 jitter = (vec2(fract(s0 * 31.7), s1) - 0.5) * 0.32;
    vec2 cellF = fract(p / spacing);
    float cellEdgeD = max(abs(cellF.x - 0.5), abs(cellF.y - 0.5));
    vec2 site = (cellRaw + 0.5 + jitter) * spacing;
    vec2 off = p - site;

    // Isotropic screen-space pinpoint (~1.1 px core at any grazing horizon angle)
    vec2 pxOff = invJ * off;
    float pinpoint = exp(-1.15 * dot(pxOff, pxOff)) * (1.0 - smoothstep(0.42, 0.50, cellEdgeD));

    // Soft world-space asphalt light pool (~5.5 m radius at street level, scaling smoothly with octave)
    float poolR2 = max(28.0, spacing * spacing * 0.036);
    float edgeFade = 1.0 - smoothstep(0.24, 0.50, cellEdgeD);
    float pool = exp(-dot(off, off) / poolR2) * edgeFade * 0.26;

    // Authentic Japanese night lighting mix: warm high-pressure sodium -> warm-white -> cool commercial LED
    float tone = fract(s1 * 11.13);
    vec3 sodium = vec3(1.0, 0.56, 0.20);
    vec3 warmLed = vec3(1.0, 0.84, 0.58);
    vec3 coolLed = vec3(0.82, 0.92, 1.0);
    vec3 col = mix(sodium, warmLed, smoothstep(0.28, 0.72, tone + ledBias * 0.34));
    col = mix(col, coolLed, smoothstep(0.76, 0.94, tone + ledBias * 0.22) * 0.52);

    float intensity = 0.72 + 0.56 * fract(s0 * 47.9);
    return col * ((pinpoint * 1.15 + pool) * intensity);
  }

  vec3 evalStreetLampsPeriodic(vec2 p, vec2 dpx, vec2 dpy, float period, float urbanMask, float roadBoost) {
    if (urbanMask <= 0.005) return vec3(0.0);
    float det = dpx.x * dpy.y - dpx.y * dpy.x;
    float fp = max(length(dpx), length(dpy));

    mat2 invJ;
    if (abs(det) > 1e-6) {
      invJ = (1.0 / det) * mat2(dpy.y, -dpx.y, -dpy.x, dpx.x);
    } else {
      float invFp = 1.0 / max(fp, 0.25);
      invJ = mat2(invFp, 0.0, 0.0, invFp);
    }
    // Bound column norms cleanly so close-up bulbs keep ~0.28 m realistic size & grazing silhouettes never explode
    float n0 = length(invJ[0]);
    if (n0 > 3.5) invJ[0] *= 3.5 / n0;
    float n1 = length(invJ[1]);
    if (n1 > 3.5) invJ[1] *= 3.5 / n1;

    // 2-octave distance-LOD spacing: 16 m -> 32 m -> 64 m -> 128 m -> 256 m (all exact divisors of 2048 m)
    float level = clamp(log2(max(fp * 0.32, 1.0)), 0.0, 4.0);
    float lo = floor(level);
    float blend = fract(level);
    float s0 = 16.0 * exp2(lo);
    float s1 = s0 * 2.0;

    float density = clamp(mix(0.34, 0.74, clamp(urbanMask * 0.65 + roadBoost * 0.55, 0.0, 1.0)), 0.20, 0.80);
    float ledBias = clamp(roadBoost * 0.68 + urbanMask * 0.32, 0.0, 1.0);

    vec3 c0 = streetLampOctave(p, invJ, s0, lo, period, density, ledBias);
    vec3 c1 = streetLampOctave(p, invJ, s1, lo + 1.0, period, density, ledBias);
    vec3 lamps = mix(c0, c1, blend);

    return lamps * (urbanMask * (0.55 + 0.65 * roadBoost));
  }

  vec3 evalStreetLamps(vec2 p, vec2 dpx, vec2 dpy, float urbanMask, float roadBoost) {
    return evalStreetLampsPeriodic(p, dpx, dpy, 0.0, urbanMask, roadBoost);
  }
`;
