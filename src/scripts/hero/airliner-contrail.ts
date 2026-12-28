import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';

/**
 * Lightweight 1-draw-call volumetric twin-engine contrails for the player Boeing 787-8.
 *
 * - Emits two crossed-ribbon (horizontal + vertical) plumes from the Left & Right GEnx
 *   exhaust trails with a realistic condensation gap aft of the chevron nozzles.
 * - Single combined BufferGeometry (48 samples × 2 engines × 2 crossed planes = 376 tris),
 *   zero per-frame GC allocations, and `mesh.visible = false` when grounded/low-altitude/inactive.
 * - Stores knots in canonical world coordinates and writes root-local offsets using `(sx, sy)`
 *   so trails stay razor-precise across all of Japan and immune to 16 km floating-origin rebases.
 */

export const AIRLINER_CONTRAIL_KNOTS = 48;
export const AIRLINER_CONTRAIL_LIFETIME_SEC = 14.0;
export const AIRLINER_CONTRAIL_STEP_M = 28.0;
export const AIRLINER_CONTRAIL_MIN_ALT_M = 300.0;
export const AIRLINER_CONTRAIL_FULL_ALT_M = 760.0;
export const AIRLINER_CONTRAIL_MIN_SPEED_MPS = 56.0;

/** Compute smooth 0..1 contrail emission intensity from altitude, speed, flight phase & cruise warp. */
export function computeAirlinerContrailStrength(
  worldY: number,
  speedMps: number,
  phase: string,
  cruiseWarp: boolean,
  reducedMotion: boolean,
): number {
  if (reducedMotion || phase !== 'flying') return 0;
  if (!Number.isFinite(worldY) || !Number.isFinite(speedMps)) return 0;
  if (speedMps < AIRLINER_CONTRAIL_MIN_SPEED_MPS) return 0;
  const spdT = Math.max(0, Math.min(1, (speedMps - AIRLINER_CONTRAIL_MIN_SPEED_MPS) / 48));
  const spdSmooth = spdT * spdT * (3 - 2 * spdT);
  if (cruiseWarp) return Math.max(0.72, spdSmooth);
  if (worldY <= AIRLINER_CONTRAIL_MIN_ALT_M) return 0;
  const altT = Math.max(
    0,
    Math.min(1, (worldY - AIRLINER_CONTRAIL_MIN_ALT_M) / (AIRLINER_CONTRAIL_FULL_ALT_M - AIRLINER_CONTRAIL_MIN_ALT_M)),
  );
  const altSmooth = altT * altT * (3 - 2 * altT);
  return altSmooth * spdSmooth;
}

export interface AirlinerContrailRig {
  mesh: THREE.Mesh;
  update(
    craftWx: number,
    craftY: number,
    craftWz: number,
    planeMatrix: THREE.Matrix4,
    engX: number,
    engY: number,
    engZ: number,
    strength: number,
    dtSec: number,
    sx: number,
    sy: number,
  ): void;
  reset(): void;
  dispose(): void;
}

interface ContrailKnot {
  wx: number;
  wy: number;
  wz: number;
  /** World-space wing-right unit axis at stamp time (for horizontal ribbon plane). */
  rx: number;
  ry: number;
  rz: number;
  /** World-space wing-up unit axis at stamp time (for vertical crossed ribbon plane). */
  ux: number;
  uy: number;
  uz: number;
  age: number;
  strength: number;
  distM: number;
}

const PLANES_PER_ENGINE = 2; // 0 = horizontal (along wing-right), 1 = vertical (along wing-up)
const ENGINES = 2;
const STRIPS = ENGINES * PLANES_PER_ENGINE; // 4 strips combined into 1 single draw call
const VERTS_PER_STRIP = AIRLINER_CONTRAIL_KNOTS * 2;
const QUADS_PER_STRIP = AIRLINER_CONTRAIL_KNOTS - 1;

export function createAirlinerContrailRig(env: Env): AirlinerContrailRig {
  const totalVerts = STRIPS * VERTS_PER_STRIP;
  const totalIndices = STRIPS * QUADS_PER_STRIP * 6;

  const positions = new Float32Array(totalVerts * 3);
  // aMeta: x = across (0..1), y = normalized age (0..1), z = longitudinal metre coord, w = alpha/strength
  const metas = new Float32Array(totalVerts * 4);
  const indices = new Uint16Array(totalIndices);

  let iPtr = 0;
  for (let s = 0; s < STRIPS; s++) {
    const vBase = s * VERTS_PER_STRIP;
    for (let k = 0; k < QUADS_PER_STRIP; k++) {
      const a = vBase + k * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices[iPtr++] = a;
      indices[iPtr++] = b;
      indices[iPtr++] = c;
      indices[iPtr++] = b;
      indices[iPtr++] = d;
      indices[iPtr++] = c;
    }
  }

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const metaAttr = new THREE.BufferAttribute(metas, 4);
  metaAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('aMeta', metaAttr);
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));

  const material = new THREE.ShaderMaterial({
    uniforms: { ...env },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec4 aMeta;
      varying vec4 vMeta;
      varying vec3 vWorld;
      void main() {
        vMeta = aMeta;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec4 vMeta;
      varying vec3 vWorld;
      void main() {
        float str = vMeta.w;
        if (str < 0.004) discard;
        float across = vMeta.x;
        float ageT = clamp(vMeta.y, 0.0, 1.0);
        float alongM = vMeta.z;

        // Smooth cylindrical Gaussian cross-section (explicit square avoids GLSL ES 3.00 pow(neg) NaN)
        float radD = (across - 0.5) * 2.45;
        float core = exp(-(radD * radD) * 1.9);

        // Turbulent wingtip/exhaust vortex curl grows gradually as the contrail ages into soft cirrus
        float n1 = vnoise(vec2(alongM * 0.032 - uTime * 0.14, across * 3.2 + ageT * 2.1));
        float n2 = vnoise(vec2(alongM * 0.085 + 7.3, across * 6.5 - ageT * 1.7));
        float turb = n1 * 0.65 + n2 * 0.35;
        float billow = mix(0.88 + 0.14 * n1, 0.35 + 0.85 * smoothstep(0.18, 0.86, turb), smoothstep(0.06, 0.55, ageT));

        // Condensation gap taper at nozzle + smooth tail dissolution
        float headFade = smoothstep(0.0, 0.035, ageT);
        float tailFade = (1.0 - smoothstep(0.45, 1.0, ageT));
        tailFade *= tailFade;
        float alpha = clamp(core * billow * headFade * tailFade * str * 0.64, 0.0, 0.72);
        if (alpha < 0.005) discard;

        // Physical high-altitude ice-crystal lighting: pure bright white by day, luminous gold/rose at sunset,
        // modulated by actual scene uCloudLight so storm/overcast skies never produce glowing white plumes.
        vec3 viewOff = vWorld - cameraPosition;
        vec3 viewDir = viewOff * inversesqrt(max(dot(viewOff, viewOff), 1e-6));
        float mu = clamp(dot(viewDir, uSunDir), -1.0, 1.0);
        float mie = exp(-max(0.0, 1.0 - mu) * 10.0) * 0.42;

        float sunY = uSunDir.y;
        float highSun = smoothstep(-0.088, 0.025, sunY);
        float golden = smoothstep(-0.055, 0.03, sunY) * (1.0 - smoothstep(0.10, 0.28, sunY));
        float rose = smoothstep(-0.088, -0.015, sunY) * (1.0 - smoothstep(0.01, 0.085, sunY));
        float cloudSunLum = clamp(dot(uCloudLight, vec3(0.28, 0.52, 0.20)), 0.12, 1.25);

        vec3 dayCol = vec3(0.95, 0.98, 1.02) * cloudSunLum;
        vec3 warmCol = mix(dayCol, vec3(1.12, 0.74, 0.44) * max(cloudSunLum, 0.42), golden * 0.78);
        warmCol = mix(warmCol, vec3(1.06, 0.48, 0.50) * max(cloudSunLum, 0.36), rose * 0.82);

        // Subtle shaded underside vs bright sunlit core
        float shadeGrad = 0.82 + 0.24 * core;
        vec3 skyFill = mix(uHorizon, uZenith, 0.48) * (0.44 + 0.28 * highSun);
        vec3 moonGlow = uMoonLight * 0.55 * (1.0 - highSun);
        vec3 col = (warmCol * (0.76 + mie) * highSun + skyFill * 0.52 + moonGlow) * shadeGrad;
        col = applyHaze(col, vec3(0.0), vWorld);

        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  material.customProgramCacheKey = () => 'airliner-contrail-v1';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'player-airliner-contrails';
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = 18;

  // Per-engine ring buffers (index 0 = left engine, index 1 = right engine)
  const rings: ContrailKnot[][] = [0, 1].map(() =>
    Array.from({ length: AIRLINER_CONTRAIL_KNOTS }, () => ({
      wx: 0,
      wy: 0,
      wz: 0,
      rx: 1,
      ry: 0,
      rz: 0,
      ux: 0,
      uy: 1,
      uz: 0,
      age: AIRLINER_CONTRAIL_LIFETIME_SEC + 1,
      strength: 0,
      distM: 0,
    })),
  );
  const counts = [0, 0];
  const totalDistM = [0, 0];
  const wasEmitting = [false, false];
  let lastCraftWx = NaN;
  let lastCraftWz = NaN;
  let lastCraftY = NaN;

  // Scratch vectors (zero per-frame allocations)
  const vLocal = new THREE.Vector3();
  const vRight = new THREE.Vector3();
  const vUp = new THREE.Vector3();
  const vBasisX = new THREE.Vector3();
  const vBasisY = new THREE.Vector3();
  const vBasisZ = new THREE.Vector3();

  function reset(): void {
    for (let e = 0; e < ENGINES; e++) {
      counts[e] = 0;
      totalDistM[e] = 0;
      wasEmitting[e] = false;
      const ring = rings[e];
      for (let i = 0; i < AIRLINER_CONTRAIL_KNOTS; i++) {
        ring[i].age = AIRLINER_CONTRAIL_LIFETIME_SEC + 1;
        ring[i].strength = 0;
      }
    }
    lastCraftWx = NaN;
    lastCraftWz = NaN;
    lastCraftY = NaN;
    mesh.visible = false;
  }

  function update(
    craftWx: number,
    craftY: number,
    craftWz: number,
    planeMatrix: THREE.Matrix4,
    engX: number,
    engY: number,
    engZ: number,
    strength: number,
    dtSec: number,
    sx: number,
    sy: number,
  ): void {
    const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.1) : 0;

    // Auto-reset cleanly if the airliner teleported (> 400 m in a single frame; max warp step is ~76 m)
    if (
      Number.isFinite(lastCraftWx) &&
      Math.hypot(craftWx - lastCraftWx, craftWz - lastCraftWz, craftY - lastCraftY) > 400
    ) {
      reset();
    }
    lastCraftWx = craftWx;
    lastCraftWz = craftWz;
    lastCraftY = craftY;

    // Extract aircraft right & up basis vectors from planeMatrix (zero allocations)
    planeMatrix.extractBasis(vBasisX, vBasisY, vBasisZ);
    vRight.copy(vBasisX).normalize();
    vUp.copy(vBasisY).normalize();

    const safeSx = sx > 1e-4 ? sx : 1;
    const safeSy = sy > 1e-4 ? sy : 1;
    const invSx = 1 / safeSx;
    const invSy = 1 / safeSy;

    let anyAlive = false;
    for (let e = 0; e < ENGINES; e++) {
      const side = e === 0 ? -1 : 1;
      const ring = rings[e];

      // Age existing knots and apply subtle downward wake vortex sink (~0.35 m/s)
      let aliveCount = 0;
      for (let i = 0; i < counts[e]; i++) {
        const k = ring[i];
        k.age += dt;
        k.wy -= 0.35 * dt;
        if (k.age < AIRLINER_CONTRAIL_LIFETIME_SEC && k.strength > 0.005) {
          aliveCount = i + 1;
        } else {
          k.strength = 0;
        }
      }
      counts[e] = aliveCount;

      // Compute current engine condensation emitter world position (aft of chevron nozzle by +8.2 m)
      vLocal.set(side * engX, engY, engZ + 8.2).applyMatrix4(planeMatrix);
      const emitWx = craftWx + vLocal.x * invSx;
      const emitWy = craftY + vLocal.y;
      const emitWz = craftWz + vLocal.z * invSy;

      if (strength > 0.01) {
        // If emission paused earlier (or counts dropped below 2, or aircraft jumped > 180 m from ring[1]),
        // start a clean new plume instead of bridging a stretched polygon across the gap.
        let needFresh = counts[e] < 2 || !wasEmitting[e];
        if (!needFresh) {
          const prev = ring[1];
          const gapMoved = Math.hypot((emitWx - prev.wx) * safeSx, emitWy - prev.wy, (emitWz - prev.wz) * safeSy);
          if (gapMoved > 180) needFresh = true;
        }
        if (needFresh) {
          // Seed initial 2 knots cleanly so the ribbon starts without a jump
          for (let s = 0; s < 2; s++) {
            const k = ring[s];
            k.wx = emitWx;
            k.wy = emitWy;
            k.wz = emitWz;
            k.rx = vRight.x;
            k.ry = vRight.y;
            k.rz = vRight.z;
            k.ux = vUp.x;
            k.uy = vUp.y;
            k.uz = vUp.z;
            k.age = s === 0 ? 0 : 0.02;
            k.strength = strength;
            k.distM = totalDistM[e];
          }
          counts[e] = 2;
        } else {
          const prev = ring[1];
          const moved = Math.hypot((emitWx - prev.wx) * safeSx, emitWy - prev.wy, (emitWz - prev.wz) * safeSy);
          if (moved >= AIRLINER_CONTRAIL_STEP_M) {
            totalDistM[e] = prev.distM + moved;
            // Shift knots backward cleanly (reuse existing knot objects -> zero GC)
            const nextCount = Math.min(counts[e] + 1, AIRLINER_CONTRAIL_KNOTS);
            for (let i = nextCount - 1; i >= 1; i--) {
              const dst = ring[i];
              const src = ring[i - 1];
              dst.wx = src.wx;
              dst.wy = src.wy;
              dst.wz = src.wz;
              dst.rx = src.rx;
              dst.ry = src.ry;
              dst.rz = src.rz;
              dst.ux = src.ux;
              dst.uy = src.uy;
              dst.uz = src.uz;
              dst.age = src.age;
              dst.strength = src.strength;
              dst.distM = src.distM;
            }
            counts[e] = nextCount;
          }
          // Pin head knot (index 0) live to current engine emitter with continuous distM (no 28 m UV jump)
          const head = ring[0];
          const livePrev = ring[1];
          const liveMoved = Math.hypot(
            (emitWx - livePrev.wx) * safeSx,
            emitWy - livePrev.wy,
            (emitWz - livePrev.wz) * safeSy,
          );
          head.wx = emitWx;
          head.wy = emitWy;
          head.wz = emitWz;
          head.rx = vRight.x;
          head.ry = vRight.y;
          head.rz = vRight.z;
          head.ux = vUp.x;
          head.uy = vUp.y;
          head.uz = vUp.z;
          head.age = 0;
          head.strength = strength;
          head.distM = livePrev.distM + liveMoved;
        }
        wasEmitting[e] = true;
      } else {
        wasEmitting[e] = false;
      }

      if (counts[e] >= 2) anyAlive = true;

      // Populate both orthogonal crossed ribbon planes (horizontal + vertical) for this engine.
      // CRITICAL: inactive tail vertices (i >= activeN) MUST collapse onto the LAST VALID KNOT position
      // (never to aircraft center 0,0,0), otherwise quad (activeN-1 -> activeN) slices back through the fuselage!
      const activeN = counts[e];
      const tailKnot = activeN > 0 ? ring[activeN - 1] : null;
      const tailLx = tailKnot ? (tailKnot.wx - craftWx) * safeSx : 0;
      const tailLy = tailKnot ? tailKnot.wy - craftY : 0;
      const tailLz = tailKnot ? (tailKnot.wz - craftWz) * safeSy : 0;

      for (let p = 0; p < PLANES_PER_ENGINE; p++) {
        const stripIdx = e * PLANES_PER_ENGINE + p;
        const vBase = stripIdx * VERTS_PER_STRIP;
        for (let i = 0; i < AIRLINER_CONTRAIL_KNOTS; i++) {
          const kIdx = activeN > 0 ? Math.min(i, activeN - 1) : 0;
          const k = ring[kIdx];
          const valid = i < activeN && k.strength > 0.005 && k.age < AIRLINER_CONTRAIL_LIFETIME_SEC;
          const slotT = i / (AIRLINER_CONTRAIL_KNOTS - 1);
          const ageSec = valid ? k.age : AIRLINER_CONTRAIL_LIFETIME_SEC;
          // Combine time-based ageT with slot index taper so fast cruise/warp never cuts off abruptly at knot 47
          const ageT = valid ? Math.max(Math.min(1, ageSec / AIRLINER_CONTRAIL_LIFETIME_SEC), slotT) : 1;
          const slotFade = i >= AIRLINER_CONTRAIL_KNOTS - 1 ? 0 : slotT >= 0.8 ? Math.max(0, 1 - (slotT - 0.8) / 0.2) : 1;
          // Half-width grows naturally from 0.75 m near engine to ~18 m soft cirrus tail
          const halfW = valid ? 0.75 + ageSec * 0.82 + ageSec * ageSec * 0.032 : 0;
          const lx = valid ? (k.wx - craftWx) * safeSx : tailLx;
          const ly = valid ? k.wy - craftY : tailLy;
          const lz = valid ? (k.wz - craftWz) * safeSy : tailLz;
          const ax = p === 0 ? k.rx : k.ux;
          const ay = p === 0 ? k.ry : k.uy;
          const az = p === 0 ? k.rz : k.uz;
          const w = valid ? k.strength * slotFade : 0;

          const v0 = (vBase + i * 2) * 3;
          const v1 = v0 + 3;
          positions[v0] = lx - ax * halfW;
          positions[v0 + 1] = ly - ay * halfW;
          positions[v0 + 2] = lz - az * halfW;
          positions[v1] = lx + ax * halfW;
          positions[v1 + 1] = ly + ay * halfW;
          positions[v1 + 2] = lz + az * halfW;

          const m0 = (vBase + i * 2) * 4;
          const m1 = m0 + 4;
          metas[m0] = 0;
          metas[m0 + 1] = ageT;
          metas[m0 + 2] = k.distM;
          metas[m0 + 3] = w;
          metas[m1] = 1;
          metas[m1 + 1] = ageT;
          metas[m1 + 2] = k.distM;
          metas[m1 + 3] = w;
        }
      }
    }

    mesh.visible = anyAlive;
    if (anyAlive) {
      posAttr.needsUpdate = true;
      metaAttr.needsUpdate = true;
    }
  }

  function dispose(): void {
    geometry.dispose();
    material.dispose();
  }

  return { mesh, update, reset, dispose };
}
