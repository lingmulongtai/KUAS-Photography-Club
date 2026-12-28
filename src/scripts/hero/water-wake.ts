import * as THREE from 'three';

/**
 * Low-Altitude Water Skimming Wake & Spray (Phase 3B).
 *
 * Drives a zero-allocation 10-knot wake ring buffer directly into shared water shaders
 * (`water.ts`, `nationwide-ground.ts`, `nationwide-city.ts` urban rivers) with:
 * - ZERO extra draw calls, ZERO extra geometry, ZERO cost when `uWaterWakeActive < 0.005`.
 * - 150 m bounding-radius early-out in GLSL so >99% of ocean pixels skip the knot loop.
 * - Floating-origin shift compensation so wake trails stay pinned to real water during rebases.
 */

export const WATER_WAKE_POINTS = 6;
export const WATER_SKIM_MAX_AGL_M = 28;
export const WATER_WAKE_LIFETIME_SEC = 3.6;
export const WATER_WAKE_STEP_DIST_M = 7.0;

export interface WaterWakeUniforms {
  uWaterWakeActive: { value: number };
  /** 10 trailing wake knots in render-space XZ: `(x, z, ageSec, intensity)`. */
  uWaterWake: { value: THREE.Vector4[] };
  /** Live craft skim state in render-space XZ: `(craftX, craftZ, aglM, strength)`. */
  uWaterSkim: { value: THREE.Vector4 };
}

export function createWaterWakeUniforms(): WaterWakeUniforms {
  const knots: THREE.Vector4[] = [];
  for (let i = 0; i < WATER_WAKE_POINTS; i++) {
    knots.push(new THREE.Vector4(0, 0, WATER_WAKE_LIFETIME_SEC + 1, 0));
  }
  return {
    uWaterWakeActive: { value: 0 },
    uWaterWake: { value: knots },
    uWaterSkim: { value: new THREE.Vector4(0, 0, 999, 0) },
  };
}

/**
 * Shared GLSL helper for water skimming turbulent white foam wake + concentric surface ripples.
 * Requires `uWaterWakeActive`, `uWaterWake[10]`, `uWaterSkim` (supplied automatically by `createEnv()`).
 * Returns `vec3(foamAmt, slopeDeltaX, slopeDeltaZ)`.
 */
export const WATER_WAKE_GLSL = /* glsl */ `
  uniform float uWaterWakeActive;
  uniform vec4 uWaterWake[${WATER_WAKE_POINTS}];
  uniform vec4 uWaterSkim;

  vec3 evalWaterWake(vec2 wpXZ, float timeSec) {
    if (uWaterWakeActive < 0.005) return vec3(0.0);
    // Fast 280 m radius cull around live craft so >99% of ocean pixels skip the wake loop without clipping fast trails
    vec2 toCraft = wpXZ - uWaterSkim.xy;
    float dCraftSq = dot(toCraft, toCraft);
    if (dCraftSq > 78400.0) return vec3(0.0);

    float foam = 0.0;
    vec2 slopeAdd = vec2(0.0);

    // Live downwash spray & depression ring directly beneath low-skimming craft (< 16 m AGL)
    if (uWaterSkim.w > 0.01 && dCraftSq < 484.0) {
      float dc = sqrt(max(dCraftSq, 1e-4));
      float sprayR = mix(2.2, 6.5, clamp(uWaterSkim.z / 16.0, 0.0, 1.0));
      float core = exp(-dCraftSq / (sprayR * sprayR)) * uWaterSkim.w;
      float ringD = (dc - sprayR * 1.15) * 0.55;
      float ring = exp(-(ringD * ringD)) * uWaterSkim.w * 0.58;
      foam = max(foam, (core * 0.85 + ring) * (0.76 + 0.24 * sin(dc * 2.8 - timeSec * 12.0)));
      slopeAdd += (toCraft / dc) * (sin(dc * 2.4 - timeSec * 11.0) * 0.16 * core);
    }

    // Trailing expanding V-wake foam & concentric surface ripples (rational bell avoids heavy FXC exp() unrolling)
    for (int i = 0; i < ${WATER_WAKE_POINTS}; i++) {
      vec4 k = uWaterWake[i];
      if (k.w <= 0.01 || k.z >= ${WATER_WAKE_LIFETIME_SEC.toFixed(1)}) continue;
      vec2 d = wpXZ - k.xy;
      float d2 = dot(d, d);
      float life = 1.0 - clamp(k.z / ${WATER_WAKE_LIFETIME_SEC.toFixed(1)}, 0.0, 1.0);
      float outerR = 2.4 + k.z * 5.2;
      float maxR = outerR + 6.5;
      if (d2 > maxR * maxR) continue;
      float dist = sqrt(max(d2, 1e-4));
      float crestD = (dist - outerR) / (1.55 + k.z * 0.65);
      float crestX2 = crestD * crestD;
      float crest = 1.0 / (1.0 + crestX2 * (1.0 + 0.5 * crestX2));
      float churnX2 = d2 / max(6.0, outerR * outerR * 0.34);
      float churn = (1.0 / (1.0 + churnX2 * (1.0 + 0.5 * churnX2))) * 0.62;
      float ripple = sin((dist - outerR) * 2.6 - timeSec * 4.2);
      float w = k.w * life * life;
      foam = max(foam, (crest * 0.72 + churn) * w * (0.78 + 0.22 * ripple));
      slopeAdd += (d / dist) * (ripple * crest * 0.15 * w);
    }

    return vec3(clamp(foam, 0.0, 0.92), slopeAdd.x, slopeAdd.y);
  }
`;

export interface WakeRenderOrigin {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
}

export interface WaterWakeTracker {
  update(
    craftX: number,
    craftZ: number,
    craftY: number,
    waterSurfaceY: number,
    speedMps: number,
    overWater: boolean,
    dt: number,
    originShiftX?: number,
    originShiftZ?: number,
  ): number;
  syncRenderOrigin(origin: WakeRenderOrigin): void;
  reset(): void;
}

/**
 * Pure stateful zero-GC tracker driving `env.uWaterWakeActive`, `env.uWaterWake`, and `env.uWaterSkim`.
 * Internally tracks canonical world XZ positions and projects into GPU render space via `syncRenderOrigin()`.
 */
export function createWaterWakeTracker(uniforms: WaterWakeUniforms): WaterWakeTracker {
  const knotWx = new Float64Array(WATER_WAKE_POINTS);
  const knotWz = new Float64Array(WATER_WAKE_POINTS);
  let craftWorldX = 0;
  let craftWorldZ = 0;
  let head = 0;
  let lastStampX = NaN;
  let lastStampZ = NaN;
  let hasActive = false;

  function reset(): void {
    const knots = uniforms.uWaterWake.value;
    for (let i = 0; i < knots.length; i++) {
      knots[i].set(0, 0, WATER_WAKE_LIFETIME_SEC + 1, 0);
      knotWx[i] = 0;
      knotWz[i] = 0;
    }
    uniforms.uWaterSkim.value.set(0, 0, 999, 0);
    uniforms.uWaterWakeActive.value = 0;
    craftWorldX = 0;
    craftWorldZ = 0;
    head = 0;
    lastStampX = NaN;
    lastStampZ = NaN;
    hasActive = false;
  }

  function update(
    craftX: number,
    craftZ: number,
    craftY: number,
    waterSurfaceY: number,
    speedMps: number,
    overWater: boolean,
    dt: number,
    originShiftX = 0,
    originShiftZ = 0,
  ): number {
    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.25) : 0;
    const knots = uniforms.uWaterWake.value;

    // Optional manual shift for callers operating directly in render space (unit tests / local callers)
    if (originShiftX !== 0 || originShiftZ !== 0) {
      for (let i = 0; i < knots.length; i++) {
        if (knots[i].w > 0.005) {
          knotWx[i] -= originShiftX;
          knotWz[i] -= originShiftZ;
          knots[i].x = knotWx[i];
          knots[i].y = knotWz[i];
        }
      }
      if (Number.isFinite(lastStampX)) lastStampX -= originShiftX;
      if (Number.isFinite(lastStampZ)) lastStampZ -= originShiftZ;
    }

    // Age existing knots and track whether any knot remains visible
    let maxStrength = 0;
    if (hasActive) {
      for (let i = 0; i < knots.length; i++) {
        const k = knots[i];
        if (k.w <= 0.005) continue;
        k.z += safeDt;
        if (k.z >= WATER_WAKE_LIFETIME_SEC) {
          k.w = 0;
        } else {
          const life = 1 - k.z / WATER_WAKE_LIFETIME_SEC;
          const eff = k.w * life * life;
          if (eff > maxStrength) maxStrength = eff;
        }
      }
    }

    const rawAgl = craftY - waterSurfaceY;
    const safeAgl = Number.isFinite(rawAgl) ? Math.max(0, rawAgl) : 999;
    let skimStrength = 0;
    if (overWater && Number.isFinite(rawAgl) && rawAgl >= -2 && rawAgl < WATER_SKIM_MAX_AGL_M && speedMps > 6) {
      const altFactor = Math.max(0, Math.min(1, 1 - safeAgl / WATER_SKIM_MAX_AGL_M));
      const spdFactor = Math.max(0.25, Math.min(1, (speedMps - 5) / 36));
      skimStrength = altFactor * altFactor * spdFactor;

      const movedSq =
        Number.isFinite(lastStampX) && Number.isFinite(lastStampZ)
          ? (craftX - lastStampX) * (craftX - lastStampX) + (craftZ - lastStampZ) * (craftZ - lastStampZ)
          : Infinity;
      if (movedSq >= WATER_WAKE_STEP_DIST_M * WATER_WAKE_STEP_DIST_M) {
        knotWx[head] = craftX;
        knotWz[head] = craftZ;
        knots[head].set(craftX, craftZ, 0, skimStrength);
        head = (head + 1) % WATER_WAKE_POINTS;
        lastStampX = craftX;
        lastStampZ = craftZ;
        if (skimStrength > maxStrength) maxStrength = skimStrength;
      }
    }

    craftWorldX = Number.isFinite(craftX) ? craftX : 0;
    craftWorldZ = Number.isFinite(craftZ) ? craftZ : 0;
    uniforms.uWaterSkim.value.set(craftWorldX, craftWorldZ, safeAgl, skimStrength);
    const active = Math.max(maxStrength, skimStrength);
    uniforms.uWaterWakeActive.value = active > 0.005 ? 1 : 0;
    hasActive = active > 0.005;
    return active;
  }

  function syncRenderOrigin(origin: WakeRenderOrigin): void {
    if (!hasActive && uniforms.uWaterWakeActive.value < 0.005) return;
    const { ox, oz, sx, sy } = origin;
    uniforms.uWaterSkim.value.x = (craftWorldX - ox) * sx;
    uniforms.uWaterSkim.value.y = (craftWorldZ - oz) * sy;
    const knots = uniforms.uWaterWake.value;
    for (let i = 0; i < knots.length; i++) {
      if (knots[i].w > 0.005) {
        knots[i].x = (knotWx[i] - ox) * sx;
        knots[i].y = (knotWz[i] - oz) * sy;
      }
    }
  }

  return { update, syncRenderOrigin, reset };
}
