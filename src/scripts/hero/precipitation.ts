import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import type { QualityTier } from './adaptive-quality.ts';
import { rng } from './util.ts';

export interface PrecipitationCounts {
  rain: number;
  snow: number;
}

const TIER_COUNTS: readonly PrecipitationCounts[] = [
  { rain: 0, snow: 0 },
  { rain: 450, snow: 320 },
  { rain: 900, snow: 600 },
  { rain: 1400, snow: 900 },
  { rain: 1900, snow: 1200 },
];

export const MAX_RAIN_INSTANCES = TIER_COUNTS[TIER_COUNTS.length - 1].rain;
export const MAX_SNOW_INSTANCES = TIER_COUNTS[TIER_COUNTS.length - 1].snow;

/** Instance counts scale with quality tier and disable completely at tier 0. */
export function precipitationCountsForTier(tier: QualityTier | number): PrecipitationCounts {
  const idx = Math.max(0, Math.min(TIER_COUNTS.length - 1, Math.round(Number.isFinite(tier) ? tier : 0)));
  return { ...TIER_COUNTS[idx] };
}

export interface StormFlashState {
  cooldown: number;
  pulseTime: number;
  pulseDuration: number;
  intensity: number;
}

/** Create initial state for soft, non-strobe storm cloud flashes (at most 1 per 6-10 s). */
export function createStormFlashState(): StormFlashState {
  return {
    cooldown: 3.5,
    pulseTime: -1,
    pulseDuration: 0.46,
    intensity: 0,
  };
}

/**
 * Step the storm cloud-flash state machine.
 * Enforces >= 6 s quiet interval between flashes and disables flashes under prefers-reduced-motion.
 */
export function stepStormFlash(
  state: StormFlashState,
  dtSec: number,
  stormIntensity: number,
  reducedMotion: boolean,
  rand: () => number = Math.random,
): number {
  const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
  if (reducedMotion || !Number.isFinite(stormIntensity) || stormIntensity < 0.35) {
    state.pulseTime = -1;
    state.intensity = 0;
    if (state.cooldown < 2.5) state.cooldown = 3.5;
    return 0;
  }

  if (state.pulseTime >= 0) {
    state.pulseTime += dt;
    if (state.pulseTime >= state.pulseDuration) {
      state.pulseTime = -1;
      state.intensity = 0;
      const r = Math.max(0, Math.min(1, Number.isFinite(rand()) ? rand() : 0.5));
      state.cooldown = 6.2 + r * 3.8; // 6.2 .. 10.0 s strictly
      return 0;
    }
    const u = state.pulseTime / state.pulseDuration;
    // Single smooth cloud swell (fast gentle rise + soft decay, never multi-spike strobe).
    const rise = Math.min(1, u / 0.16);
    const decay = Math.exp(-Math.max(0, u - 0.16) * 4.8);
    const smoothRise = rise * rise * (3 - 2 * rise);
    state.intensity = smoothRise * decay * Math.min(1, stormIntensity);
    return state.intensity;
  }

  state.cooldown -= dt;
  if (state.cooldown <= 0) {
    state.pulseTime = 0;
    state.pulseDuration = 0.44;
    state.intensity = 0;
  } else {
    state.intensity = 0;
  }
  return state.intensity;
}

export interface PrecipitationUpdate {
  rainIntensity: number;
  snowIntensity: number;
  stormIntensity: number;
  flash: number;
  nearPlane: number;
  pxPerM: number;
  reducedMotion: boolean;
  dt: number;
}

export interface PrecipitationLayer {
  group: THREE.Group;
  rainMesh: THREE.InstancedMesh;
  snowMesh: THREE.InstancedMesh;
  setQualityTier(tier: QualityTier): void;
  update(params: PrecipitationUpdate): void;
  dispose(): void;
}

function createSeededQuad(maxCount: number, seedNum: number): THREE.PlaneGeometry {
  const geo = new THREE.PlaneGeometry(1, 1);
  const seeds = new Float32Array(maxCount * 4);
  const random = rng(seedNum);
  for (let i = 0; i < maxCount; i++) {
    seeds[i * 4 + 0] = random();
    seeds[i * 4 + 1] = random();
    seeds[i * 4 + 2] = random();
    seeds[i * 4 + 3] = random();
  }
  geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
  return geo;
}

function initIdentityMatrices(mesh: THREE.InstancedMesh, maxCount: number): void {
  const m = new THREE.Matrix4();
  for (let i = 0; i < maxCount; i++) {
    mesh.setMatrixAt(i, m);
  }
  mesh.instanceMatrix.needsUpdate = true;
}

/**
 * Lightweight camera-attached instanced precipitation layer (<= 2 draw calls, zero per-frame allocations).
 * GPU-driven toroidal wrapping around cameraPosition keeps rain streaks and drifting snow flakes
 * anchored in world space during panorama views, free exploration, and high-speed bird flight.
 */
export function buildPrecipitation(env: Env, initialTier: QualityTier = 2): PrecipitationLayer {
  const group = new THREE.Group();
  group.name = 'hero-precipitation';

  const sharedUniforms = {
    ...env,
    uPrecipTime: { value: 0 },
    uRainIntensity: { value: 0 },
    uSnowIntensity: { value: 0 },
    uStormIntensity: { value: 0 },
    uFlash: { value: 0 },
    uNear: { value: 20 },
    uPxPerM: { value: 900 },
  };

  // --- Rain streaks (1 draw call) ---
  const rainGeo = createSeededQuad(MAX_RAIN_INSTANCES, 4219);
  const rainMat = new THREE.ShaderMaterial({
    uniforms: sharedUniforms,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float uPrecipTime;
      uniform float uRainIntensity;
      uniform float uStormIntensity;
      uniform float uNear;
      uniform float uPxPerM;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vAlpha;

      void main() {
        vUv = uv;
        float h1 = aSeed.w;
        float h2 = fract(aSeed.x * 53.7 + aSeed.y * 19.3 + aSeed.z * 37.1);
        float enabled = step(h1, uRainIntensity);
        bool nearShell = h2 < 0.60;
        vec3 box = nearShell ? vec3(92., 58., 92.) : vec3(195., 105., 195.);

        float fallSpeed = mix(24., 34., h1) * mix(1.0, 1.28, uStormIntensity);
        float slantX = mix(4.2, 9.6, uStormIntensity) * (0.75 + 0.5 * h2);
        float slantZ = mix(0.8, 2.6, uStormIntensity);
        vec3 vel = vec3(slantX, -fallSpeed, slantZ);

        // Bias wrap center ahead of the camera frustum so most streaks fall in view at zero extra cost.
        vec3 camFwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
        vec3 anchor = cameraPosition + camFwd * (nearShell ? 42. : 92.);
        vec3 worldSeed = aSeed.xyz * box + vel * uPrecipTime;
        vec3 rel = mod(worldSeed - anchor + 0.5 * box, box) - 0.5 * box;
        vec3 center = anchor + rel;

        vec3 edge = abs(rel) / (0.5 * box);
        float boxFade = 1.0 - smoothstep(0.76, 1.0, max(edge.x, max(edge.y, edge.z)));
        float altFade = smoothstep(-20., 6., center.y) * (1.0 - smoothstep(1800., 2600., center.y));

        vec4 mvCenter = viewMatrix * vec4(center, 1.0);
        float depth = -mvCenter.z;
        float nearFade = smoothstep(uNear + 1.5, uNear + 12.0, depth);
        float farFade = 1.0 - smoothstep(135., 240., depth);
        vAlpha = enabled * boxFade * altFade * nearFade * farFade * (0.52 + 0.48 * uRainIntensity);

        vec3 streakDir = normalize(vel);
        vec3 toCam = normalize(cameraPosition - center + vec3(0.0, 0.0, 1e-4));
        vec3 side = cross(streakDir, toCam);
        float sideLen = length(side);
        side = sideLen > 1e-4 ? side / sideLen : vec3(1.0, 0.0, 0.0);

        float pxSize = max(depth, uNear) / max(uPxPerM, 1.0);
        float halfW = clamp(max(nearShell ? 0.036 : 0.054, pxSize * 0.88), 0.026, 0.18);
        float halfL = mix(1.3, 2.5, h2) * mix(1.0, 1.32, uStormIntensity) * (nearShell ? 1.0 : 1.28);

        vec3 worldPos = center + side * (position.x * halfW * 2.0) + streakDir * (position.y * halfL * 2.0);
        vWorld = worldPos;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      uniform float uStormIntensity;
      uniform float uFlash;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vAlpha;

      void main() {
        if (vAlpha < 0.01) discard;
        float across = abs(vUv.x - 0.5) * 2.0;
        float along = sin(vUv.y * 3.14159265);
        float core = exp(-across * across * 3.4) * pow(max(along, 0.0), 0.68);
        float a = core * vAlpha * mix(0.48, 0.66, uStormIntensity);
        if (a < 0.008) discard;

        float dayMix = smoothstep(-0.06, 0.12, uSunDir.y);
        vec3 dayCol = mix(uHorizon, vec3(0.88, 0.93, 0.98), 0.65) * (0.96 + 0.32 * length(uSunLight));
        // Keep night rain luminance just below the nocturnal bloom threshold so streaks read as crisp rain, not glowing lasers.
        vec3 nightCol = skyLight(vec3(0.0, 1.0, 0.0)) * 0.55 + vec3(0.24, 0.21, 0.17) * (0.48 * uCity + 0.16);
        vec3 col = mix(nightCol, dayCol, dayMix);
        col += vec3(0.70, 0.80, 0.95) * (uFlash * 0.95);
        gl_FragColor = vec4(clamp(col, 0.0, 2.4), clamp(a, 0.0, 0.72));
      }
    `,
  });

  const rainMesh = new THREE.InstancedMesh(rainGeo, rainMat, MAX_RAIN_INSTANCES);
  rainMesh.name = 'hero-rain';
  rainMesh.frustumCulled = false;
  rainMesh.renderOrder = 3;
  initIdentityMatrices(rainMesh, MAX_RAIN_INSTANCES);
  rainMesh.visible = false;
  group.add(rainMesh);

  // --- Drifting snow flakes (1 draw call) ---
  const snowGeo = createSeededQuad(MAX_SNOW_INSTANCES, 7351);
  const snowMat = new THREE.ShaderMaterial({
    uniforms: sharedUniforms,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float uPrecipTime;
      uniform float uSnowIntensity;
      uniform float uNear;
      uniform float uPxPerM;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vAlpha;

      void main() {
        vUv = uv;
        float h1 = aSeed.w;
        float h2 = fract(aSeed.x * 41.3 + aSeed.y * 71.9 + aSeed.z * 23.7);
        float enabled = step(h1, uSnowIntensity);
        bool nearShell = h2 < 0.58;
        vec3 box = nearShell ? vec3(88., 54., 88.) : vec3(190., 102., 190.);

        float fallSpeed = mix(2.5, 4.9, h1);
        float phase = uPrecipTime * (0.75 + h2 * 0.65) + h1 * 6.2831853;
        vec3 flutter = vec3(sin(phase), sin(phase * 0.47) * 0.35, cos(phase * 0.82 + 1.3)) * mix(1.6, 3.4, h2);
        vec3 drift = vec3(1.6, -fallSpeed, 0.55) * uPrecipTime;

        vec3 camFwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
        vec3 anchor = cameraPosition + camFwd * (nearShell ? 40. : 88.);
        vec3 worldSeed = aSeed.xyz * box + drift + flutter;
        vec3 rel = mod(worldSeed - anchor + 0.5 * box, box) - 0.5 * box;
        vec3 center = anchor + rel;

        vec3 edge = abs(rel) / (0.5 * box);
        float boxFade = 1.0 - smoothstep(0.74, 1.0, max(edge.x, max(edge.y, edge.z)));
        float altFade = smoothstep(-20., 6., center.y) * (1.0 - smoothstep(1800., 2600., center.y));

        vec4 mvCenter = viewMatrix * vec4(center, 1.0);
        float depth = -mvCenter.z;
        float nearFade = smoothstep(uNear + 1.5, uNear + 12.0, depth);
        float farFade = 1.0 - smoothstep(130., 235., depth);
        vAlpha = enabled * boxFade * altFade * nearFade * farFade;

        vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        float pxSize = max(depth, uNear) / max(uPxPerM, 1.0);
        float radius = clamp(max(nearShell ? (0.16 + h1 * 0.18) : (0.24 + h1 * 0.20), pxSize * 2.3), 0.14, 0.56);

        vec3 worldPos = center + (camRight * position.x + camUp * position.y) * (radius * 2.0);
        vWorld = worldPos;
        gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vAlpha;

      void main() {
        float r = length(vUv - 0.5);
        if (r > 0.5 || vAlpha < 0.01) discard;
        float core = 1.0 - smoothstep(0.12, 0.5, r);
        float a = core * vAlpha * 0.86;
        if (a < 0.01) discard;

        float dayMix = smoothstep(-0.05, 0.10, uSunDir.y);
        vec3 dayCol = vec3(0.96, 0.98, 1.0) * (1.02 + 0.38 * length(uSunLight)) + uHorizon * 0.30;
        vec3 nightCol = skyLight(vec3(0.0, 1.0, 0.0)) * 1.65 + vec3(1.0, 0.82, 0.58) * (0.35 * uCity + 0.12);
        vec3 col = clamp(mix(nightCol, dayCol, dayMix), 0.0, 3.2);
        gl_FragColor = vec4(col, clamp(a, 0.0, 0.88));
      }
    `,
  });

  const snowMesh = new THREE.InstancedMesh(snowGeo, snowMat, MAX_SNOW_INSTANCES);
  snowMesh.name = 'hero-snow-precip';
  snowMesh.frustumCulled = false;
  snowMesh.renderOrder = 3;
  initIdentityMatrices(snowMesh, MAX_SNOW_INSTANCES);
  snowMesh.visible = false;
  group.add(snowMesh);

  let rainCount = 0;
  let snowCount = 0;
  let precipTime = 0;

  const setQualityTier = (tier: QualityTier) => {
    const counts = precipitationCountsForTier(tier);
    rainCount = counts.rain;
    snowCount = counts.snow;
    rainMesh.count = rainCount;
    snowMesh.count = snowCount;
    if (rainCount === 0) rainMesh.visible = false;
    if (snowCount === 0) snowMesh.visible = false;
  };
  setQualityTier(initialTier);

  return {
    group,
    rainMesh,
    snowMesh,
    setQualityTier,
    update({ rainIntensity, snowIntensity, stormIntensity, flash, nearPlane, pxPerM, reducedMotion, dt }) {
      const h = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
      if (!reducedMotion) precipTime += h;
      sharedUniforms.uPrecipTime.value = precipTime;
      sharedUniforms.uRainIntensity.value = Math.max(0, Math.min(1, rainIntensity));
      sharedUniforms.uSnowIntensity.value = Math.max(0, Math.min(1, snowIntensity));
      sharedUniforms.uStormIntensity.value = Math.max(0, Math.min(1, stormIntensity));
      sharedUniforms.uFlash.value = reducedMotion ? 0 : Math.max(0, Math.min(1, flash));
      sharedUniforms.uNear.value = Math.max(1, nearPlane);
      sharedUniforms.uPxPerM.value = Math.max(100, pxPerM);
      rainMesh.visible = rainCount > 0 && rainIntensity > 0.005;
      snowMesh.visible = snowCount > 0 && snowIntensity > 0.005;
    },
    dispose() {
      rainGeo.dispose();
      rainMat.dispose();
      snowGeo.dispose();
      snowMat.dispose();
    },
  };
}
