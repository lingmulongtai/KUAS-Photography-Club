import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { rng } from './util.ts';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Maximum instanced petals/leaves allocated once at startup (~38 KB GPU VRAM total). */
export const DRIFT_MAX_INSTANCES = 1200;

/**
 * Nested toroidal wrap boxes in metres (mid X/Z = 144 m is an exact 2x multiple of near X/Z = 72 m
 * so a single `uDriftOrigin` modulo 144 m keeps both layers 100% phase-locked across origin rebases,
 * while comfortably clearing the 20 m default Kyoto camera near clip plane).
 */
export const DRIFT_NEAR_BOX: readonly [number, number, number] = [72, 36, 72];
export const DRIFT_MID_BOX: readonly [number, number, number] = [144, 72, 144];
export const DRIFT_ORIGIN_PERIOD_M = 144;

export interface SeasonalDriftInput {
  spring: number;
  autumn: number;
  snow: number;
  rainIntensity: number;
  stormIntensity: number;
  /** Camera height above ground level (m). */
  camAgl: number;
  /** Active adaptive quality tier (0..4). */
  tier: number;
  reducedMotion: boolean;
  /** Suppress inside enclosed interiors such as the pressurized Boeing 787 cockpit. */
  suppressed?: boolean;
}

export interface SeasonalDriftState {
  active: boolean;
  /** 0 = Sakura petals (spring), 1 = Kyoto Momiji maple leaves (autumn). */
  mode: 0 | 1;
  /** Effective normalized particle visibility density (0..1). */
  density: number;
  /** Active instanced draw count bounded by quality tier. */
  instanceCount: number;
}

/** Monotonic instance budget per adaptive quality tier (tier 0 disables drift cleanly). */
export function seasonalDriftCountForTier(tier: number): number {
  if (!Number.isFinite(tier) || tier <= 0) return 0;
  const t = Math.round(tier);
  if (t <= 0) return 0;
  if (t <= 1) return 280;
  if (t <= 2) return 560;
  if (t <= 3) return 900;
  return DRIFT_MAX_INSTANCES;
}

/**
 * Pure CPU state gate for seasonal drifting sakura petals (spring) and autumn maple leaves.
 * - Zero draw calls (`active: false`) during summer, winter/snow, storms, heavy rain, high-altitude flight,
 *   enclosed cockpit views, tier 0, or `prefers-reduced-motion`.
 * - Reuses optional caller `out` object for 0 heap allocations per frame.
 */
export function computeSeasonalDriftState(
  input: SeasonalDriftInput,
  out?: SeasonalDriftState,
): SeasonalDriftState {
  const spring = Number.isFinite(input.spring) ? clamp01(input.spring) : 0;
  const autumn = Number.isFinite(input.autumn) ? clamp01(input.autumn) : 0;
  const snow = Number.isFinite(input.snow) ? clamp01(input.snow) : 0;
  const rain = Number.isFinite(input.rainIntensity) ? clamp01(input.rainIntensity) : 0;
  const storm = Number.isFinite(input.stormIntensity) ? clamp01(input.stormIntensity) : 0;
  const camAgl = Number.isFinite(input.camAgl) ? Math.max(0, input.camAgl) : 0;
  const tierCount = seasonalDriftCountForTier(input.tier);

  const mode: 0 | 1 = autumn > spring ? 1 : 0;
  const dominant = mode === 1 ? autumn : spring;

  let density = 0;
  if (
    !input.reducedMotion &&
    !input.suppressed &&
    tierCount > 0 &&
    dominant >= 0.08 &&
    camAgl <= 540 &&
    storm < 0.25 &&
    rain < 0.55 &&
    snow < 0.45
  ) {
    const seasonRamp = smoothstep01(0.08, 0.52, dominant);
    const altTaper = 1 - smoothstep01(280, 520, camAgl);
    const rainTaper = 1 - smoothstep01(0.18, 0.55, rain);
    const stormTaper = 1 - smoothstep01(0.05, 0.25, storm);
    const snowTaper = 1 - smoothstep01(0.15, 0.45, snow);
    density = clamp01(seasonRamp * altTaper * rainTaper * stormTaper * snowTaper);
  }

  const active = density > 0.01 && tierCount > 0;
  const instanceCount = active ? tierCount : 0;

  if (out) {
    out.active = active;
    out.mode = mode;
    out.density = active ? density : 0;
    out.instanceCount = instanceCount;
    return out;
  }
  return { active, mode, density: active ? density : 0, instanceCount };
}

/**
 * Pure GPU vertex shader:
 * - Morphs cleanly between sculpted 11-vertex cupped sakura petal (`position`) and 5-lobe Kyoto momiji maple leaf (`aLeafPos`).
 * - Wraps particles in two nested world-space toroidal volumes locked to `uDriftOrigin` (zero CPU per-frame loop),
 *   biased forward along camera view direction to keep near-tier density rich beyond `uNear` without losing world lock.
 * - Constant per-instance breeze + bounded gust/flutter displacement (zero secular `sin(t) * t` blowup).
 * - Clip-collapses hidden / out-of-bounds particles in the vertex stage (zero fragment `discard`, Early-Z clean).
 */
export const SEASONAL_DRIFT_VS = /* glsl */ `
  uniform float uTime;
  uniform float uDriftMode;     // 0 = sakura petal, 1 = autumn momiji leaf
  uniform float uDriftDensity;  // 0..1 effective visibility density
  uniform float uGroundY;       // active ground height beneath camera (m ASL)
  uniform float uNear;          // active camera near plane (m)
  uniform vec2 uDriftOrigin;    // floating-origin mod 144 m offset (scaled render space)

  attribute vec3 aLeafPos;
  attribute float aRadial;
  attribute vec4 aSeed;   // xyz: normalized base coords [0..1), w: color variation [0..1)
  attribute vec4 aMotion; // x: fallSpeed, y: spinRate, z: sizeScale, w: nearTier (<0.62)

  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vRadial;
  varying float vHue;
  varying float vFade;

  void main() {
    // Independent density cull key so partial density preserves the full sakura/momiji color palette.
    float densityKey = fract(aSeed.x * 37.7 + aSeed.y * 17.3 + aSeed.z * 53.1);
    float activeMask = step(densityKey * 0.92, uDriftDensity);
    if (uDriftDensity <= 0.01 || activeMask < 0.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vFade = 0.0;
      vWorld = vec3(0.0);
      vNormal = vec3(0.0, 1.0, 0.0);
      vRadial = 0.0;
      vHue = 0.0;
      return;
    }

    bool nearTier = aMotion.w < 0.62;
    vec3 box = nearTier
      ? vec3(${DRIFT_NEAR_BOX[0].toFixed(1)}, ${DRIFT_NEAR_BOX[1].toFixed(1)}, ${DRIFT_NEAR_BOX[2].toFixed(1)})
      : vec3(${DRIFT_MID_BOX[0].toFixed(1)}, ${DRIFT_MID_BOX[1].toFixed(1)}, ${DRIFT_MID_BOX[2].toFixed(1)});

    // Constant per-instance mean wind + bounded sinusoidal gust (no secular sin(t) * t velocity growth).
    float fallSpeed = mix(mix(0.85, 1.55, aMotion.x), mix(1.15, 1.98, aMotion.x), uDriftMode);
    float breezeX = mix(2.25, 1.85, uDriftMode) + 0.68 * (aSeed.y - 0.5);
    float breezeZ = mix(0.90, 1.20, uDriftMode) + 0.52 * (aSeed.x - 0.5);
    vec3 gust = vec3(
      2.4 * sin(uTime * 0.24 + aSeed.y * 6.2831853),
      0.0,
      2.0 * cos(uTime * 0.19 + aSeed.x * 6.2831853)
    );

    float swayFreq = 0.78 + aMotion.y * 0.85;
    float swayPhase = uTime * swayFreq + densityKey * 6.2831853;
    float swayAmp = mix(1.1, 2.4, aMotion.z);
    vec3 flutter = vec3(
      sin(swayPhase) * swayAmp,
      sin(swayPhase * 1.65 + 0.7) * 0.36,
      cos(swayPhase * 0.82 + 1.3) * swayAmp
    );

    vec3 worldSeed = aSeed.xyz * box + vec3(breezeX * uTime, -fallSpeed * uTime, breezeZ * uTime) + gust + flutter;
    // Offset toroidal anchor ahead of the camera along horizontal look direction (cancels in world space -> 100% world-locked)
    // so both near and mid tiers populate richly in front of DEFAULT_NEAR = 20 m without near-plane clipping.
    vec2 camFwdXZ = vec2(-viewMatrix[0][2], -viewMatrix[2][2]);
    float fwdLen2 = dot(camFwdXZ, camFwdXZ);
    vec2 fwdDirXZ = fwdLen2 > 1e-4 ? camFwdXZ * inversesqrt(fwdLen2) : vec2(0.0, -1.0);
    float fwdBias = min(uNear + box.x * 0.28, box.x * 0.48);
    float safeGroundY = max(uGroundY, 0.0);
    vec3 anchor = vec3(
      cameraPosition.x + fwdDirXZ.x * fwdBias,
      max(cameraPosition.y, safeGroundY + box.y * 0.42),
      cameraPosition.z + fwdDirXZ.y * fwdBias
    );

    // Shift by floating-origin phase so 16,384 m nationwide origin rebases never pop particles.
    vec3 originOffset = vec3(uDriftOrigin.x, 0.0, uDriftOrigin.y);
    vec3 rel = mod(worldSeed - (anchor + originOffset) + 0.5 * box, box) - 0.5 * box;
    vec3 centerW = anchor + rel;

    vec3 edge = abs(rel) / (0.5 * box);
    float boxFade = 1.0 - smoothstep(0.68, 0.98, max(edge.x, max(edge.y, edge.z)));
    float agl = centerW.y - safeGroundY;
    float groundFade = smoothstep(0.35, 2.8, agl) * (1.0 - smoothstep(340.0, 500.0, agl));

    vec4 mvCenter = viewMatrix * vec4(centerW, 1.0);
    float camDist = -mvCenter.z;
    float minNear = max(uNear + 1.5, 4.5);
    float nearFade = smoothstep(minNear, minNear + 7.5, camDist);
    float farFade = 1.0 - smoothstep(nearTier ? 48.0 : 92.0, nearTier ? 74.0 : 138.0, camDist);
    float fade = boxFade * groundFade * nearFade * farFade * smoothstep(0.01, 0.18, uDriftDensity);

    if (fade <= 0.015 || camDist <= max(uNear + 0.8, 3.8)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vFade = 0.0;
      vWorld = centerW;
      vNormal = vec3(0.0, 1.0, 0.0);
      vRadial = 0.0;
      vHue = aSeed.w;
      return;
    }

    // Morph smoothly between sakura petal and 5-lobe momiji maple leaf geometry.
    vec3 localP = mix(position, aLeafPos, uDriftMode);
    float baseSize = mix(mix(0.24, 0.36, aMotion.z), mix(0.32, 0.46, aMotion.z), uDriftMode);
    // Attenuate close-range size in low-near walking/driving modes and lift gently at panorama distances.
    float closeScale = mix(0.38, 1.0, smoothstep(4.5, 18.0, camDist));
    float distBoost = mix(1.0, 2.1, smoothstep(22.0, 88.0, camDist));
    localP *= baseSize * closeScale * distBoost;

    // Continuous 3D tumbling flutter (yaw -> pitch -> roll, zero matrix upload overhead).
    float spin = 1.45 + aMotion.y * 2.35;
    float ax = uTime * spin * 0.86 + aSeed.x * 6.2831853;
    float ay = uTime * spin * 1.12 + aSeed.y * 6.2831853;
    float az = uTime * spin * 0.68 + aSeed.z * 6.2831853;
    float cx = cos(ax), sx = sin(ax);
    float cy = cos(ay), sy = sin(ay);
    float cz = cos(az), sz = sin(az);

    // Rotate local vertex & surface normal (0, 0, 1) around X, Y, Z.
    vec3 p1 = vec3(localP.x, localP.y * cx - localP.z * sx, localP.y * sx + localP.z * cx);
    vec3 p2 = vec3(p1.x * cy + p1.z * sy, p1.y, -p1.x * sy + p1.z * cy);
    vec3 p3 = vec3(p2.x * cz - p2.y * sz, p2.x * sz + p2.y * cz, p2.z);

    vec3 n0 = vec3(0.0, 0.0, 1.0);
    vec3 n1 = vec3(n0.x, n0.y * cx - n0.z * sx, n0.y * sx + n0.z * cx);
    vec3 n2 = vec3(n1.x * cy + n1.z * sy, n1.y, -n1.x * sy + n1.z * cy);
    vec3 n3 = vec3(n2.x * cz - n2.y * sz, n2.x * sz + n2.y * cz, n2.z);

    vec3 wp = centerW + p3;
    vWorld = wp;
    vNormal = normalize(n3);
    vRadial = aRadial;
    vHue = aSeed.w;
    vFade = fade;
    gl_Position = projectionMatrix * (viewMatrix * vec4(wp, 1.0));
  }
`;

/**
 * Fragment shader:
 * - Zero `discard`, zero `dFdx`/`dFdy`, zero `pow()` UB, zero reversed `smoothstep`.
 * - Authentic Kyoto Yoshino Sakura blush & Takao/Arashiyama Momiji crimson/amber linear palettes.
 * - Translucent sunlit backlighting, nocturnal warm streetlamp catchlight, aerial haze & valley mist.
 */
export const SEASONAL_DRIFT_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}
  uniform float uDriftMode;
  uniform float uGroundY;

  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vRadial;
  varying float vHue;
  varying float vFade;

  void main() {
    vec3 n = normalize(gl_FrontFacing ? vNormal : -vNormal);

    // Spring Sakura palette (linear RGB): Yoshino pale blush -> soft sakura pink -> white-pink rim.
    vec3 sakCore = mix(vec3(0.86, 0.36, 0.48), vec3(0.92, 0.56, 0.66), vHue);
    vec3 sakRim = mix(vec3(0.95, 0.74, 0.80), vec3(0.99, 0.90, 0.93), fract(vHue * 3.7));
    vec3 sakuraAlb = mix(sakCore, sakRim, smoothstep(0.08, 0.88, vRadial));

    // Autumn Kyoto Momiji palette (linear RGB): deep Takao crimson -> scarlet -> fiery amber -> golden ginkgo.
    vec3 momijiAlb = vHue < 0.34
      ? mix(vec3(0.46, 0.045, 0.032), vec3(0.68, 0.085, 0.042), vHue / 0.34)
      : vHue < 0.72
        ? mix(vec3(0.72, 0.13, 0.038), vec3(0.84, 0.34, 0.055), (vHue - 0.34) / 0.38)
        : mix(vec3(0.82, 0.44, 0.065), vec3(0.88, 0.62, 0.10), (vHue - 0.72) / 0.28);
    // Subtle darker leaf stem center & glowing translucent tips
    momijiAlb *= mix(0.76, 1.08, smoothstep(0.10, 0.90, vRadial));

    vec3 albedo = mix(sakuraAlb, momijiAlb, uDriftMode);

    // Double-sided diffuse + sunlit translucent scattering (guarded inversesqrt, zero pow() UB).
    vec3 toCam = cameraPosition - vWorld;
    vec3 viewDir = toCam * inversesqrt(max(dot(toCam, toCam), 1e-6));
    float ndl = max(dot(n, uSunDir), 0.0);
    float wrapSun = 0.28 + 0.72 * ndl;
    float moonLit = 0.25 + 0.75 * max(dot(n, uMoonDir), 0.0);
    vec3 lit = albedo * (uSunLight * wrapSun + uMoonLight * moonLit + skyLight(n) * 1.15);

    // Translucent petal/leaf backlighting when between sun and camera.
    float backDot = max(dot(-viewDir, uSunDir), 0.0);
    float backLobe = backDot * backDot * backDot;
    float sunDay = smoothstep(-0.02, 0.16, uSunDir.y) * (1.0 - 0.85 * uCity);
    vec3 sssTint = mix(vec3(1.05, 0.82, 0.88), vec3(1.18, 0.68, 0.34), uDriftMode);
    lit += uSunLight * albedo * sssTint * (0.28 + 0.58 * backLobe) * sunDay;

    // Warm Kyoto streetlamp catchlight on drifting petals/leaves at night near ground.
    float agl = max(0.0, vWorld.y - max(uGroundY, 0.0));
    float lampGlow = (1.0 - smoothstep(18.0, 190.0, agl)) * uCity;
    lit += albedo * vec3(0.85, 0.56, 0.28) * (0.48 * lampGlow);

    // Gently compress HDR peak below bloom threshold so sunlit sakura stays delicate, not neon white.
    float peak = max(max(lit.r, lit.g), lit.b);
    if (peak > 0.90) {
      float comp = 0.90 + 0.22 * (1.0 - exp(-(peak - 0.90) * 1.8));
      lit *= comp / peak;
    }

    vec3 col = applyValleyMist(applyHaze(lit, vec3(0.0), vWorld), vWorld);
    float edgeSoft = 1.0 - 0.16 * smoothstep(0.82, 1.0, vRadial);
    float alpha = clamp(vFade * edgeSoft * mix(0.86, 0.94, uDriftMode), 0.0, 0.94);
    gl_FragColor = vec4(col, alpha);
  }
`;

/**
 * Build a compact 11-vertex, 10-triangle fan geometry storing both:
 * - `position`: cupped sakura petal silhouette with delicate apical notch
 * - `aLeafPos`: 5-lobed palmate Kyoto momiji maple leaf silhouette with gentle autumn curl
 */
function createMorphablePetalLeafGeometry(maxInstances: number): THREE.InstancedBufferGeometry {
  const RING_VERTS = 10;
  const vertCount = 1 + RING_VERTS;
  const sakuraPos = new Float32Array(vertCount * 3);
  const leafPos = new Float32Array(vertCount * 3);
  const radial = new Float32Array(vertCount);

  // Center vertex (index 0): gently cupped
  sakuraPos[0] = 0;
  sakuraPos[1] = -0.05;
  sakuraPos[2] = 0.06;
  leafPos[0] = 0;
  leafPos[1] = -0.08;
  leafPos[2] = 0.04;
  radial[0] = 0;

  // 10 perimeter vertices around full circle (alternating 5 lobes + 5 sinuses for momiji!)
  for (let i = 0; i < RING_VERTS; i++) {
    const angle = (i / RING_VERTS) * Math.PI * 2 + Math.PI * 0.5;
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);

    // Sakura petal: elongated teardrop-heart (wider upper lobes, delicate notch at +Y tip, tapered base at -Y)
    const notch = i === 0 ? 0.68 : 1.0; // index 0 sits at +Y (angle = PI/2) -> iconic sakura apical cleft!
    const baseTaper = sa < -0.5 ? 0.62 : 1.0;
    const rxSak = 0.44 * notch * baseTaper;
    const rySak = 0.60 * notch * baseTaper;
    const idx = (i + 1) * 3;
    sakuraPos[idx] = ca * rxSak;
    sakuraPos[idx + 1] = sa * rySak;
    sakuraPos[idx + 2] = -0.04 * (ca * ca);

    // Momiji 5-lobed palmate maple leaf: even indices are sharp palmate lobes, odd indices are deep sinuses
    const isLobe = i % 2 === 0;
    const lobeRadius = isLobe ? (i === 0 ? 0.72 : i === 2 || i === 8 ? 0.64 : 0.50) : 0.24;
    leafPos[idx] = ca * lobeRadius;
    leafPos[idx + 1] = sa * lobeRadius;
    leafPos[idx + 2] = isLobe ? 0.05 * Math.sin(angle * 2) : -0.02;
    radial[i + 1] = 1;
  }

  const indices: number[] = [];
  for (let i = 0; i < RING_VERTS; i++) {
    const cur = i + 1;
    const next = ((i + 1) % RING_VERTS) + 1;
    indices.push(0, cur, next);
  }

  const random = rng(20260401);
  const seeds = new Float32Array(maxInstances * 4);
  const motions = new Float32Array(maxInstances * 4);
  for (let i = 0; i < maxInstances; i++) {
    const o = i * 4;
    seeds[o] = random();
    seeds[o + 1] = random();
    seeds[o + 2] = random();
    seeds[o + 3] = random();
    motions[o] = random();
    motions[o + 1] = random();
    motions[o + 2] = random();
    motions[o + 3] = random();
  }

  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(sakuraPos, 3));
  geo.setAttribute('aLeafPos', new THREE.BufferAttribute(leafPos, 3));
  geo.setAttribute('aRadial', new THREE.BufferAttribute(radial, 1));
  geo.setIndex(indices);
  geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
  geo.setAttribute('aMotion', new THREE.InstancedBufferAttribute(motions, 4));
  geo.instanceCount = 0;
  return geo;
}

export interface SeasonalDriftController {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  uniforms: {
    uDriftMode: { value: number };
    uDriftDensity: { value: number };
    uGroundY: { value: number };
    uNear: { value: number };
    uDriftOrigin: { value: THREE.Vector2 };
  };
  state: SeasonalDriftState;
  update(
    input: SeasonalDriftInput,
    groundY: number,
    nearPlane: number,
    originOxScaled: number,
    originOzScaled: number,
  ): void;
  dispose(): void;
}

/**
 * Create the 1-draw-call pure GPU seasonal drifting sakura petals (spring) & autumn maple leaves (autumn).
 */
export function buildSeasonalDrift(env: Env, _initialTier = 3): SeasonalDriftController {
  const geometry = createMorphablePetalLeafGeometry(DRIFT_MAX_INSTANCES);
  const uDriftMode = { value: 0 };
  const uDriftDensity = { value: 0 };
  const uGroundY = { value: 40 };
  const uNear = { value: 20 };
  const uDriftOrigin = { value: new THREE.Vector2(0, 0) };

  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uDriftMode,
      uDriftDensity,
      uGroundY,
      uNear,
      uDriftOrigin,
    },
    vertexShader: SEASONAL_DRIFT_VS,
    fragmentShader: SEASONAL_DRIFT_FS,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  material.customProgramCacheKey = () => 'seasonal-drift-v1';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'seasonal-drift';
  mesh.frustumCulled = false;
  mesh.renderOrder = 26;
  mesh.visible = false;

  const state: SeasonalDriftState = {
    active: false,
    mode: 0,
    density: 0,
    instanceCount: 0,
  };

  const update = (
    input: SeasonalDriftInput,
    groundY: number,
    nearPlane: number,
    originOxScaled: number,
    originOzScaled: number,
  ) => {
    computeSeasonalDriftState(input, state);
    mesh.visible = state.active;
    if (!state.active) {
      geometry.instanceCount = 0;
      uDriftDensity.value = 0;
      return;
    }
    geometry.instanceCount = state.instanceCount;
    uDriftMode.value = state.mode;
    uDriftDensity.value = state.density;
    uGroundY.value = Number.isFinite(groundY) ? Math.max(0, groundY) : 0;
    uNear.value = Number.isFinite(nearPlane) ? clamp(nearPlane, 0.1, 60) : 20;
    const ox = Number.isFinite(originOxScaled) ? originOxScaled : 0;
    const oz = Number.isFinite(originOzScaled) ? originOzScaled : 0;
    uDriftOrigin.value.set(
      ((ox % DRIFT_ORIGIN_PERIOD_M) + DRIFT_ORIGIN_PERIOD_M) % DRIFT_ORIGIN_PERIOD_M,
      ((oz % DRIFT_ORIGIN_PERIOD_M) + DRIFT_ORIGIN_PERIOD_M) % DRIFT_ORIGIN_PERIOD_M,
    );
  };

  const dispose = () => {
    geometry.dispose();
    material.dispose();
  };

  return {
    mesh,
    uniforms: { uDriftMode, uDriftDensity, uGroundY, uNear, uDriftOrigin },
    state,
    update,
    dispose,
  };
}
