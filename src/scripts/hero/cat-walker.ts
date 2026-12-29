import * as THREE from 'three';
import type { BuildingColliderQuery } from './building-collider.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import type { Box } from './geo.ts';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export type CatCameraMode = 'chase' | 'first-person';

export interface CatWalkState {
  x: number;
  y: number;
  z: number;
  yawDeg: number;
  /** Upward gaze pitch in degrees (positive = looking UP at skyscrapers, torii & lanterns!). */
  pitchDeg: number;
  speed: number;
  vx: number;
  vz: number;
  jumpOffset: number;
  jumpVel: number;
  grounded: boolean;
  gaitPhase: number;
  tailPhase: number;
  headYawRad: number;
  cameraMode: CatCameraMode;
}

export interface CatWalkInput {
  /** +1 forward (W / Up), -1 backward (S / Down). */
  forward: number;
  /** +1 turn right (D / Right), -1 turn left (A / Left). */
  turn: number;
  /** Pitch adjust rate in [-1, 1] (+1 look up, -1 look down). */
  lookPitch: number;
  /** Sprint / dash (Shift / Boost). */
  sprint: boolean;
  /** Trigger playful leap (Space / Jump). */
  jump: boolean;
  /** Speed multiplier from HUD slider [0.5..3.0]. */
  speedMult?: number;
}

export interface CatChaseCamera {
  x: number;
  y: number;
  z: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  vx: number;
  vy: number;
  vz: number;
  fovOffset: number;
  orbitYawDeg?: number;
  orbitPitchDeg?: number;
  orbitDistScale?: number;
  orbitReturning?: boolean;
  lastCameraMode?: CatCameraMode;
}

export interface CatRig {
  readonly group: THREE.Group;
  readonly triangleCount: number;
  setVisible(visible: boolean): void;
  update(state: CatWalkState, dt: number, reducedMotion: boolean, scaleX?: number, scaleZ?: number): void;
  dispose(): void;
}

const CAT_COLLIDER_RADIUS = 0.42;
const CAT_EYE_FIRST_PERSON_Y = 0.34;
const CAT_CHASE_BACK_DIST = 2.35;
const CAT_CHASE_HEIGHT = 0.72;
const CAT_GRAVITY = 17.5;
const CAT_JUMP_SPEED = 6.2;

function safeGround(groundAt: (x: number, z: number) => number, x: number, z: number): number {
  const g = groundAt(x, z);
  return Number.isFinite(g) ? g : 0;
}

/** Measure open sightline along `yawDeg` (up to `probeDistM`) so the cat spawns facing down an open street. */
function measureOpenSightline(
  x: number,
  y: number,
  z: number,
  yawDeg: number,
  collider: BuildingColliderQuery,
  probeDistM = 14,
): number {
  const rad = yawDeg * RAD;
  const hit = collider.raycastSpringArm(
    { x, y: y + 0.55, z },
    { x: x + Math.sin(rad) * probeDistM, y: y + 0.55, z: z - Math.cos(rad) * probeDistM },
    0.35,
  );
  return hit.hit ? hit.t * probeDistM : probeDistM;
}

/**
 * Place the cat safely on an open street or plaza outside building footprints, preferring a clear
 * forward sightline so the user never spawns inside a wall or staring straight into masonry.
 */
function findClearStreetSpot(
  x: number,
  z: number,
  yawDeg: number,
  groundAt: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
): { x: number; y: number; z: number; yawDeg: number } {
  const normYaw = ((yawDeg % 360) + 360) % 360;
  const y0 = safeGround(groundAt, x, z);
  if (!collider) return { x, y: y0, z, yawDeg: normYaw };

  const radii = [0, 4, 8, 13, 19, 27, 36, 48];
  let best: { x: number; y: number; z: number; yawDeg: number; score: number } | null = null;

  for (let rIdx = 0; rIdx < radii.length; rIdx++) {
    const r = radii[rIdx];
    const dirs = r === 0 ? 1 : 12;
    for (let k = 0; k < dirs; k++) {
      const ang = (k * Math.PI * 2) / dirs;
      const cx = x + Math.sin(ang) * r;
      const cz = z - Math.cos(ang) * r;
      const cy = safeGround(groundAt, cx, cz);
      // Require generous clearance around the cat so we never clip a building corner or overhang
      if (collider.resolveSphere({ x: cx, y: cy + 0.55, z: cz }, 0.65).hit) continue;
      if (collider.resolveSphere({ x: cx, y: cy + 1.8, z: cz }, 0.55).hit) continue;

      let sight = measureOpenSightline(cx, cy, cz, normYaw, collider, 16);
      let chosenYaw = normYaw;
      if (sight < 8) {
        for (let d = 0; d < 8; d++) {
          const testYaw = (normYaw + d * 45) % 360;
          const testSight = measureOpenSightline(cx, cy, cz, testYaw, collider, 16);
          if (testSight > sight + 0.5) {
            sight = testSight;
            chosenYaw = testYaw;
          }
        }
      }
      const backSight = measureOpenSightline(cx, cy, cz, (chosenYaw + 180) % 360, collider, 3.2);
      const score = sight + backSight * 1.5 - r * 0.14;
      if (!best || score > best.score) {
        best = { x: cx, y: cy, z: cz, yawDeg: chosenYaw, score };
      }
      if (sight >= 14 && backSight >= 2.8 && r <= 13) {
        return { x: cx, y: cy, z: cz, yawDeg: chosenYaw };
      }
    }
  }
  if (best) return { x: best.x, y: best.y, z: best.z, yawDeg: best.yawDeg };
  return { x, y: y0, z, yawDeg: normYaw };
}

export function createInitialCatState(
  pos: { x: number; y?: number; z: number },
  yawDeg: number,
  groundAt: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  collider?: BuildingColliderQuery,
  cameraMode: CatCameraMode = 'chase',
): CatWalkState {
  const bx = clamp(pos.x, bounds[0] + 100, bounds[2] - 100);
  const bz = clamp(pos.z, bounds[1] + 100, bounds[3] - 100);
  const spot = findClearStreetSpot(bx, bz, yawDeg, groundAt, collider);
  return {
    x: spot.x,
    y: spot.y,
    z: spot.z,
    yawDeg: spot.yawDeg,
    // Look gently upward (+9 deg) by default so streets, lanterns & skyscrapers tower overhead while the cat stays framed.
    pitchDeg: 9,
    speed: 0,
    vx: 0,
    vz: 0,
    jumpOffset: 0,
    jumpVel: 0,
    grounded: true,
    gaitPhase: 0,
    tailPhase: 0,
    headYawRad: 0,
    cameraMode,
  };
}

export function createCatChaseCamera(
  state: CatWalkState,
  groundAt: (x: number, z: number) => number,
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
): CatChaseCamera {
  const chase: CatChaseCamera = {
    x: state.x,
    y: state.y + CAT_CHASE_HEIGHT,
    z: state.z,
    lookX: state.x,
    lookY: state.y + 1.2,
    lookZ: state.z - 5,
    vx: 0,
    vy: 0,
    vz: 0,
    fovOffset: 8,
  };
  stepCatChaseCamera(chase, state, 0.016, groundAt, true, collider, scaleX, scaleZ, true);
  return chase;
}

export function stepCatWalk(
  state: CatWalkState,
  input: CatWalkInput,
  dtRaw: number,
  groundAt: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0, 0, 0.08);
  if (dt <= 0) return;
  const sx = Math.max(0.25, scaleX);
  const sz = Math.max(0.25, scaleZ);
  const invSx = 1 / sx;
  const invSz = 1 / sz;

  const mult = clamp(input.speedMult ?? 1.0, 0.5, 3.0);
  const turnRateDeg = 128;
  state.yawDeg = (((state.yawDeg + input.turn * turnRateDeg * dt) % 360) + 360) % 360;
  state.pitchDeg = clamp(state.pitchDeg + input.lookPitch * 68 * dt, -22, 58);

  const yawRad = state.yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);

  const maxSpeed = (input.sprint ? 9.5 : 4.2) * Math.min(1.65, 0.65 + mult * 0.35);
  const targetSpeed = input.forward >= 0
    ? input.forward * maxSpeed
    : input.forward * Math.min(2.6, maxSpeed * 0.5);
  const accelRate = Math.abs(targetSpeed) > Math.abs(state.speed) ? 10.5 : 13.0;
  state.speed += (targetSpeed - state.speed) * (1 - Math.exp(-accelRate * dt));
  if (Math.abs(state.speed) < 0.02 && Math.abs(targetSpeed) < 0.01) state.speed = 0;

  let nextX = clamp(state.x + fwdX * state.speed * dt * invSx, bounds[0] + 100, bounds[2] - 100);
  let nextZ = clamp(state.z + fwdZ * state.speed * dt * invSz, bounds[1] + 100, bounds[3] - 100);

  if (input.jump && state.grounded) {
    state.jumpVel = CAT_JUMP_SPEED;
    state.grounded = false;
  }

  if (!state.grounded || state.jumpOffset > 0) {
    state.jumpVel -= CAT_GRAVITY * dt;
    state.jumpOffset += state.jumpVel * dt;
    if (state.jumpOffset <= 0) {
      state.jumpOffset = 0;
      state.jumpVel = 0;
      state.grounded = true;
    }
  }

  const groundY = safeGround(groundAt, nextX, nextZ);
  let nextY = groundY + state.jumpOffset;

  if (collider) {
    const probe = { x: nextX, y: nextY + 0.36, z: nextZ };
    const hit = collider.resolveSphere(probe, CAT_COLLIDER_RADIUS, { maxIterations: 3 });
    if (hit.hit) {
      if (hit.hitSide) {
        nextX = clamp(probe.x, bounds[0] + 100, bounds[2] - 100);
        nextZ = clamp(probe.z, bounds[1] + 100, bounds[3] - 100);
      }
      if (hit.hitTop && Number.isFinite(hit.roofY) && hit.roofY > groundY && state.jumpVel <= 0) {
        const roofOffset = hit.roofY - groundY;
        if (roofOffset <= 1.6) {
          state.jumpOffset = roofOffset;
          state.jumpVel = 0;
          state.grounded = true;
          nextY = hit.roofY;
        }
      }
    }
  }

  state.vx = (nextX - state.x) / dt;
  state.vz = (nextZ - state.z) / dt;
  state.x = nextX;
  state.z = nextZ;
  const targetY = safeGround(groundAt, state.x, state.z) + state.jumpOffset;
  state.y = state.grounded
    ? state.y + (targetY - state.y) * (1 - Math.exp(-24 * dt))
    : targetY;

  const horizSpeed = Math.hypot(state.vx * sx, state.vz * sz);
  if (horizSpeed > 0.08 && state.grounded) {
    state.gaitPhase = (state.gaitPhase + horizSpeed * 3.1 * dt) % (Math.PI * 2);
  }
  state.tailPhase = (state.tailPhase + (2.6 + horizSpeed * 0.45) * dt) % (Math.PI * 2);
  const targetHeadYaw = clamp(-input.turn * 0.34, -0.38, 0.38);
  state.headYawRad += (targetHeadYaw - state.headYawRad) * (1 - Math.exp(-9 * dt));
}

/** Adjust free 360° orbit offset around the cat (360° in `chase`, head-look in `first-person`). */
export function orbitCatChaseCamera(
  chase: CatChaseCamera,
  dYawDeg: number,
  dPitchDeg: number,
  cameraMode: CatCameraMode = 'chase',
): void {
  if (!Number.isFinite(dYawDeg) || !Number.isFinite(dPitchDeg)) return;
  chase.orbitReturning = false;
  if (cameraMode === 'first-person') {
    chase.orbitYawDeg = clamp((chase.orbitYawDeg ?? 0) + dYawDeg, -58, 58);
    chase.orbitPitchDeg = clamp((chase.orbitPitchDeg ?? 0) + dPitchDeg, -20, 34);
    return;
  }
  const rawYaw = (chase.orbitYawDeg ?? 0) + dYawDeg;
  chase.orbitYawDeg = ((((rawYaw + 180) % 360) + 360) % 360) - 180;
  chase.orbitPitchDeg = clamp((chase.orbitPitchDeg ?? 0) + dPitchDeg, -18, 62);
}

/** Zoom the cat chase camera smoothly in/out (`scaleFactor < 1` zooms closer, `> 1` pulls out). */
export function zoomCatChaseCamera(chase: CatChaseCamera, scaleFactor: number): void {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
  chase.orbitReturning = false;
  const cur = Number.isFinite(chase.orbitDistScale) ? (chase.orbitDistScale as number) : 1;
  chase.orbitDistScale = clamp(cur * scaleFactor, 0.55, 2.5);
}

/** Smoothly spring free orbit angles & zoom back behind the cat. */
export function resetCatChaseOrbit(chase: CatChaseCamera): void {
  chase.orbitReturning = true;
}

export function stepCatChaseCamera(
  chase: CatChaseCamera,
  state: CatWalkState,
  dtRaw: number,
  groundAt: (x: number, z: number) => number,
  reducedMotion: boolean,
  collider?: BuildingColliderQuery,
  scaleX = 1,
  scaleZ = 1,
  snap = false,
): void {
  const dt = clamp(Number.isFinite(dtRaw) ? dtRaw : 0.016, 0, 0.1);
  if (!Number.isFinite(chase.orbitYawDeg)) chase.orbitYawDeg = 0;
  if (!Number.isFinite(chase.orbitPitchDeg)) chase.orbitPitchDeg = 0;
  if (!Number.isFinite(chase.orbitDistScale)) chase.orbitDistScale = 1;
  if (chase.lastCameraMode !== undefined && chase.lastCameraMode !== state.cameraMode) {
    chase.orbitYawDeg = 0;
    chase.orbitPitchDeg = 0;
    chase.orbitDistScale = 1;
    chase.orbitReturning = false;
  }
  chase.lastCameraMode = state.cameraMode;
  if (chase.orbitReturning) {
    const retAlpha = snap || reducedMotion ? 1 : 1 - Math.exp(-6.5 * dt);
    chase.orbitYawDeg = (chase.orbitYawDeg as number) * (1 - retAlpha);
    chase.orbitPitchDeg = (chase.orbitPitchDeg as number) * (1 - retAlpha);
    chase.orbitDistScale = (chase.orbitDistScale as number) + (1 - (chase.orbitDistScale as number)) * retAlpha;
    if (
      Math.abs(chase.orbitYawDeg) < 0.08 &&
      Math.abs(chase.orbitPitchDeg) < 0.08 &&
      Math.abs((chase.orbitDistScale as number) - 1) < 0.003
    ) {
      chase.orbitYawDeg = 0;
      chase.orbitPitchDeg = 0;
      chase.orbitDistScale = 1;
      chase.orbitReturning = false;
    }
  }
  const sx = Math.max(0.25, scaleX);
  const sz = Math.max(0.25, scaleZ);
  const invSx = 1 / sx;
  const invSz = 1 / sz;
  const yawRad = state.yawDeg * RAD;
  const fwdX = Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const orbitYaw = chase.orbitYawDeg ?? 0;
  const orbitPitch = chase.orbitPitchDeg ?? 0;
  const orbitDistScale = clamp(chase.orbitDistScale ?? 1, 0.55, 2.5);

  let desiredX: number;
  let desiredY: number;
  let desiredZ: number;
  let desiredLookX: number;
  let desiredLookY: number;
  let desiredLookZ: number;
  let desiredFovOffset: number;

  if (state.cameraMode === 'first-person') {
    const eyeY = state.y + CAT_EYE_FIRST_PERSON_Y;
    desiredX = state.x + fwdX * 0.28 * invSx;
    desiredY = eyeY;
    desiredZ = state.z + fwdZ * 0.28 * invSz;
    const lookYawRad = (state.yawDeg + clamp(orbitYaw, -58, 58)) * RAD;
    const lookPitchRad = clamp(state.pitchDeg + clamp(orbitPitch, -20, 34), -32, 62) * RAD;
    const lookDist = 10;
    desiredLookX = desiredX + Math.sin(lookYawRad) * Math.cos(lookPitchRad) * lookDist * invSx;
    desiredLookY = desiredY + Math.sin(lookPitchRad) * lookDist;
    desiredLookZ = desiredZ - Math.cos(lookYawRad) * Math.cos(lookPitchRad) * lookDist * invSz;
    desiredFovOffset = 14; // Wide 24mm street cat-eye perspective!
  } else {
    const anchorX = state.x;
    const anchorY = state.y + 0.38;
    const anchorZ = state.z;
    const effDist = CAT_CHASE_BACK_DIST * orbitDistScale;
    const chasePitchDeg = clamp(state.pitchDeg, -14, 24);
    const chasePitchRad = chasePitchDeg * RAD;
    const pitchDip = clamp(chasePitchDeg / 24, 0, 1) * 0.14;
    let camX = anchorX - fwdX * effDist * invSx;
    let camZ = anchorZ - fwdZ * effDist * invSz;
    const camGround = safeGround(groundAt, camX, camZ);
    // Low street-level camera: keep the calico cat comfortably framed in the lower third even while gazing upward!
    let camY = Math.max(camGround + 0.34, state.y + CAT_CHASE_HEIGHT - pitchDip);

    const orbitMag = Math.hypot(orbitYaw, orbitPitch);
    const lookDist = 8.5;
    let baseLookX = state.x + fwdX * Math.cos(chasePitchRad) * lookDist * invSx;
    let baseLookY = state.y + 0.56 + Math.sin(chasePitchRad) * lookDist;
    let baseLookZ = state.z + fwdZ * Math.cos(chasePitchRad) * lookDist * invSz;

    if (orbitMag > 0.05) {
      const t = clamp(orbitMag / 12, 0, 1);
      const obBlend = t * t * (3 - 2 * t);
      const azRad = (state.yawDeg + orbitYaw) * RAD;
      const elRad = clamp(14 + orbitPitch, -14, 68) * RAD;
      const cosEl = Math.cos(elRad);
      const orbX = anchorX - Math.sin(azRad) * cosEl * effDist * invSx;
      const orbZ = anchorZ + Math.cos(azRad) * cosEl * effDist * invSz;
      const orbGround = safeGround(groundAt, orbX, orbZ);
      const orbY = Math.max(orbGround + 0.34, anchorY + Math.sin(elRad) * effDist);
      camX = camX + (orbX - camX) * obBlend;
      camZ = camZ + (orbZ - camZ) * obBlend;
      const blendedGround = safeGround(groundAt, camX, camZ);
      camY = Math.max(blendedGround + 0.34, camY + (orbY - camY) * obBlend);
      baseLookX = baseLookX + (anchorX - baseLookX) * obBlend;
      baseLookY = baseLookY + (anchorY - baseLookY) * obBlend;
      baseLookZ = baseLookZ + (anchorZ - baseLookZ) * obBlend;
    }

    if (collider) {
      const hit = collider.raycastSpringArm(
        { x: anchorX, y: anchorY, z: anchorZ },
        { x: camX, y: camY, z: camZ },
        0.24,
      );
      if (hit.hit && hit.t < 0.99) {
        const minPull = clamp(0.55 / Math.max(0.55, effDist), 0.12, 0.45);
        const pull = Math.max(minPull, hit.t - 0.08);
        camX = anchorX + (camX - anchorX) * pull;
        camZ = anchorZ + (camZ - anchorZ) * pull;
        const pulledGround = safeGround(groundAt, camX, camZ);
        camY = Math.max(pulledGround + 0.30, anchorY + (camY - anchorY) * pull);
      }
      const camPos = { x: camX, y: camY, z: camZ };
      collider.resolveSphere(camPos, 0.28, { verticalRadius: 0.24 });
      camX = camPos.x;
      camZ = camPos.z;
      const resolvedGround = safeGround(groundAt, camX, camZ);
      camY = Math.max(resolvedGround + 0.30, camPos.y);
    }

    desiredX = camX;
    desiredY = camY;
    desiredZ = camZ;

    desiredLookX = baseLookX;
    desiredLookY = baseLookY;
    desiredLookZ = baseLookZ;
    desiredFovOffset = 9 + clamp(Math.hypot(state.vx * sx, state.vz * sz) / 9.5, 0, 1) * 4;
  }

  const k = snap || reducedMotion ? 1 : 1 - Math.exp(-11 * dt);
  const prevX = chase.x;
  const prevY = chase.y;
  const prevZ = chase.z;
  chase.x += (desiredX - chase.x) * k;
  chase.y += (desiredY - chase.y) * k;
  chase.z += (desiredZ - chase.z) * k;
  chase.lookX += (desiredLookX - chase.lookX) * k;
  chase.lookY += (desiredLookY - chase.lookY) * k;
  chase.lookZ += (desiredLookZ - chase.lookZ) * k;
  chase.fovOffset += (desiredFovOffset - chase.fovOffset) * (snap || reducedMotion ? 1 : 1 - Math.exp(-7 * dt));
  if (dt > 1e-4) {
    chase.vx = (chase.x - prevX) / dt;
    chase.vy = (chase.y - prevY) / dt;
    chase.vz = (chase.z - prevZ) / dt;
  }
}

// ---------------------------------------------------------------------------
// Articulated Voxel Kyoto Calico Cat (`三毛猫`) Rig
// ---------------------------------------------------------------------------

interface BoxPartDef {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  rgb: readonly [number, number, number];
}

function buildColoredBoxesGeometry(parts: readonly BoxPartDef[]): THREE.BufferGeometry {
  const posList: number[] = [];
  const normList: number[] = [];
  const colList: number[] = [];
  const idxList: number[] = [];
  let vBase = 0;

  for (let p = 0; p < parts.length; p++) {
    const b = parts[p];
    const g = new THREE.BoxGeometry(b.sx, b.sy, b.sz);
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    const idx = g.getIndex();
    for (let i = 0; i < pos.count; i++) {
      posList.push(pos.getX(i) + b.x, pos.getY(i) + b.y, pos.getZ(i) + b.z);
      normList.push(norm.getX(i), norm.getY(i), norm.getZ(i));
      colList.push(b.rgb[0], b.rgb[1], b.rgb[2]);
    }
    if (idx) {
      for (let i = 0; i < idx.count; i++) idxList.push(vBase + idx.getX(i));
    }
    vBase += pos.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(posList, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normList, 3));
  out.setAttribute('aColor', new THREE.Float32BufferAttribute(colList, 3));
  out.setIndex(idxList);
  out.computeBoundingSphere();
  return out;
}

function createCatVoxelMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...env },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      varying vec3 vColor;
      varying vec3 vNormal;
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      varying vec3 vColor;
      varying vec3 vNormal;
      varying vec3 vWorld;
      void main() {
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        vec3 lit = shade(vColor, n, vWorld, sh);
        // Subtle warm bounce rim so the cat reads crisply on shadowed alleys & night streets.
        vec3 viewDir = normalize(cameraPosition - vWorld);
        float rim = pow(1.0 - max(dot(n, viewDir), 0.0), 3.0);
        lit += vColor * (0.14 + 0.12 * uCity) * rim;
        gl_FragColor = vec4(applyHaze(lit, vec3(0.0), vWorld), 1.0);
      }
    `,
    side: THREE.FrontSide,
    transparent: false,
  });
  mat.customProgramCacheKey = () => 'cat-walker-voxel-v1';
  return mat;
}

// HDR-calibrated linear RGB Kyoto Calico (三毛猫) palette (tuned for AgX/bloom under direct midday sun)
const COL_CREAM: readonly [number, number, number] = [0.44, 0.41, 0.36];
const COL_WHITE: readonly [number, number, number] = [0.56, 0.54, 0.51];
const COL_GINGER: readonly [number, number, number] = [0.48, 0.17, 0.035];
const COL_INK: readonly [number, number, number] = [0.042, 0.040, 0.038];
const COL_PINK: readonly [number, number, number] = [0.54, 0.25, 0.29];
const COL_COLLAR: readonly [number, number, number] = [0.50, 0.038, 0.038];
const COL_BELL: readonly [number, number, number] = [0.64, 0.42, 0.06];
const COL_EYE: readonly [number, number, number] = [0.02, 0.03, 0.02];
const COL_EYE_AMBER: readonly [number, number, number] = [0.52, 0.32, 0.04];

export function createCatRig(env: Env): CatRig {
  const root = new THREE.Group();
  root.name = 'cat-walker-rig';
  root.visible = false;

  const mat = createCatVoxelMaterial(env);
  const geometries: THREE.BufferGeometry[] = [];
  let triangleCount = 0;

  const makeMesh = (parts: readonly BoxPartDef[], name: string): THREE.Mesh => {
    const geo = buildColoredBoxesGeometry(parts);
    geometries.push(geo);
    triangleCount += (geo.getIndex()?.count ?? 0) / 3;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.layers.enable(1); // SHADOW_LAYER so our calico cat casts crisp directional sun shadows
    return mesh;
  };

  // Heroic 1.18× voxel scale so our Kyoto Calico Cat reads adorably clearly in wide street framing.
  const actor = new THREE.Group();
  actor.scale.setScalar(1.18);
  root.add(actor);

  // 1. Torso + Japanese Calico (三毛猫) back patches + Kyoto red chirimen collar & brass bell
  const bodyPivot = new THREE.Group();
  bodyPivot.position.set(0, 0.24, 0);
  actor.add(bodyPivot);
  const bodyMesh = makeMesh(
    [
      { x: 0, y: 0, z: 0, sx: 0.22, sy: 0.18, sz: 0.44, rgb: COL_CREAM },
      // Soft white chest bib
      { x: 0, y: -0.02, z: -0.21, sx: 0.16, sy: 0.13, sz: 0.06, rgb: COL_WHITE },
      // Asymmetrical calico patches (warm ginger left-shoulder, charcoal ink right-hip)
      { x: -0.05, y: 0.045, z: -0.07, sx: 0.13, sy: 0.11, sz: 0.18, rgb: COL_GINGER },
      { x: 0.055, y: 0.04, z: 0.09, sx: 0.12, sy: 0.12, sz: 0.18, rgb: COL_INK },
      { x: -0.04, y: 0.02, z: 0.15, sx: 0.10, sy: 0.10, sz: 0.10, rgb: COL_GINGER },
      // Red Kyoto collar + golden brass bell (`鈴`)
      { x: 0, y: 0.045, z: -0.20, sx: 0.19, sy: 0.045, sz: 0.06, rgb: COL_COLLAR },
      { x: 0, y: 0.015, z: -0.245, sx: 0.042, sy: 0.042, sz: 0.042, rgb: COL_BELL },
    ],
    'cat-body',
  );
  bodyPivot.add(bodyMesh);

  // 2. Head + calico crown patches + pointed ears + amber eyes + tiny pink nose
  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.11, -0.22);
  bodyPivot.add(headPivot);
  const headMesh = makeMesh(
    [
      { x: 0, y: 0.05, z: -0.05, sx: 0.20, sy: 0.18, sz: 0.18, rgb: COL_WHITE },
      // Calico forehead patches
      { x: -0.055, y: 0.11, z: -0.05, sx: 0.10, sy: 0.07, sz: 0.15, rgb: COL_GINGER },
      { x: 0.055, y: 0.11, z: -0.05, sx: 0.10, sy: 0.07, sz: 0.15, rgb: COL_INK },
      // Pointed ears (left ginger, right ink) + soft pink inner ear
      { x: -0.068, y: 0.175, z: -0.04, sx: 0.06, sy: 0.075, sz: 0.05, rgb: COL_GINGER },
      { x: 0.068, y: 0.175, z: -0.04, sx: 0.06, sy: 0.075, sz: 0.05, rgb: COL_INK },
      { x: -0.068, y: 0.170, z: -0.062, sx: 0.032, sy: 0.045, sz: 0.014, rgb: COL_PINK },
      { x: 0.068, y: 0.170, z: -0.062, sx: 0.032, sy: 0.045, sz: 0.014, rgb: COL_PINK },
      // Muzzle & tiny pink nose
      { x: 0, y: 0.015, z: -0.145, sx: 0.095, sy: 0.065, sz: 0.045, rgb: COL_WHITE },
      { x: 0, y: 0.032, z: -0.170, sx: 0.032, sy: 0.022, sz: 0.018, rgb: COL_PINK },
      // Amber eyes + dark pupils
      { x: -0.055, y: 0.062, z: -0.142, sx: 0.042, sy: 0.042, sz: 0.014, rgb: COL_EYE_AMBER },
      { x: 0.055, y: 0.062, z: -0.142, sx: 0.042, sy: 0.042, sz: 0.014, rgb: COL_EYE_AMBER },
      { x: -0.055, y: 0.062, z: -0.147, sx: 0.020, sy: 0.034, sz: 0.010, rgb: COL_EYE },
      { x: 0.055, y: 0.062, z: -0.147, sx: 0.020, sy: 0.034, sz: 0.010, rgb: COL_EYE },
    ],
    'cat-head',
  );
  headPivot.add(headMesh);

  // 3. Four articulated trotting legs with cute white socks (`靴下`)
  const makeLeg = (lx: number, lz: number, upperCol: readonly [number, number, number], name: string) => {
    const pivot = new THREE.Group();
    pivot.position.set(lx, -0.06, lz);
    bodyPivot.add(pivot);
    const mesh = makeMesh(
      [
        { x: 0, y: -0.07, z: 0, sx: 0.068, sy: 0.12, sz: 0.072, rgb: upperCol },
        { x: 0, y: -0.15, z: -0.012, sx: 0.070, sy: 0.06, sz: 0.088, rgb: COL_WHITE },
      ],
      name,
    );
    pivot.add(mesh);
    return pivot;
  };
  const legFL = makeLeg(-0.072, -0.14, COL_GINGER, 'cat-leg-fl');
  const legFR = makeLeg(0.072, -0.14, COL_WHITE, 'cat-leg-fr');
  const legBL = makeLeg(-0.074, 0.14, COL_CREAM, 'cat-leg-bl');
  const legBR = makeLeg(0.074, 0.14, COL_INK, 'cat-leg-br');

  // 4. Articulated 2-segment gracefully curved calico tail (sweeps backward & gently up, keeping the head unobstructed!)
  const tailBase = new THREE.Group();
  tailBase.position.set(0, 0.06, 0.21);
  bodyPivot.add(tailBase);
  tailBase.add(
    makeMesh(
      [{ x: 0, y: 0.05, z: 0.09, sx: 0.048, sy: 0.055, sz: 0.18, rgb: COL_INK }],
      'cat-tail-base',
    ),
  );
  const tailTip = new THREE.Group();
  tailTip.position.set(0, 0.07, 0.17);
  tailBase.add(tailTip);
  tailTip.add(
    makeMesh(
      [
        { x: 0, y: 0.06, z: 0.04, sx: 0.044, sy: 0.12, sz: 0.048, rgb: COL_GINGER },
        { x: 0, y: 0.125, z: 0.02, sx: 0.040, sy: 0.050, sz: 0.050, rgb: COL_WHITE },
      ],
      'cat-tail-tip',
    ),
  );

  // 5. Subtle soft contact shadow right beneath paws
  const shadowGeo = new THREE.CircleGeometry(0.21, 16);
  shadowGeo.rotateX(-Math.PI / 2);
  geometries.push(shadowGeo);
  triangleCount += 16;
  const shadowMat = new THREE.MeshBasicMaterial({
    color: 0x05070b,
    transparent: true,
    opacity: 0.18,
    depthWrite: false,
  });
  const shadowDisc = new THREE.Mesh(shadowGeo, shadowMat);
  shadowDisc.name = 'cat-ground-shadow';
  shadowDisc.position.set(0, 0.03, 0);
  root.add(shadowDisc);

  return {
    group: root,
    triangleCount,
    setVisible(visible: boolean) {
      root.visible = visible;
    },
    update(state: CatWalkState, _dt: number, reducedMotion: boolean, scaleX = 1, scaleZ = 1) {
      root.visible = state.cameraMode !== 'first-person';
      if (!root.visible) return;
      // root sits in true-metric render-origin space, so keep uniform 1:1 cat proportions across all latitudes!
      actor.scale.setScalar(1.18);
      actor.rotation.y = -state.yawDeg * RAD;

      const horizSpeed = Math.hypot(state.vx * Math.max(0.25, scaleX), state.vz * Math.max(0.25, scaleZ));
      const strideAmp = reducedMotion ? 0 : clamp(horizSpeed / 5.0, 0, 1) * 0.62;
      const airPose = state.grounded ? 0 : clamp(state.jumpVel * 0.08, -0.45, 0.55);

      if (state.grounded) {
        const s = Math.sin(state.gaitPhase) * strideAmp;
        legFL.rotation.x = s;
        legBR.rotation.x = s;
        legFR.rotation.x = -s;
        legBL.rotation.x = -s;
        bodyPivot.position.y = 0.24 + (reducedMotion ? 0 : Math.abs(Math.sin(state.gaitPhase)) * strideAmp * 0.045);
        bodyPivot.rotation.x = 0;
      } else {
        legFL.rotation.x = -0.55 - airPose * 0.3;
        legFR.rotation.x = -0.55 - airPose * 0.3;
        legBL.rotation.x = 0.55 - airPose * 0.2;
        legBR.rotation.x = 0.55 - airPose * 0.2;
        bodyPivot.position.y = 0.24;
        bodyPivot.rotation.x = clamp(state.jumpVel * 0.055, -0.32, 0.32);
      }

      headPivot.rotation.y = state.headYawRad;
      headPivot.rotation.x = clamp(state.pitchDeg * RAD * 0.45, -0.25, 0.42);
      const swish = reducedMotion ? 0 : Math.sin(state.tailPhase) * 0.26;
      tailBase.rotation.y = swish;
      tailBase.rotation.x = 0.14 + clamp(horizSpeed * 0.03, 0, 0.18);
      tailTip.rotation.y = swish * 0.85;

      // Ground contact shadow stays flush on roofs when perched (grounded=true), and drops to pavement during jumps
      const airHeight = state.grounded ? 0 : Math.max(0, state.jumpOffset);
      shadowDisc.position.y = 0.03 - airHeight;
      const shScale = clamp(1 - airHeight * 0.32, 0.35, 1) * 1.18;
      shadowDisc.scale.set(shScale, 1, shScale);
      shadowMat.opacity = 0.18 * clamp(1 - airHeight * 0.45, 0.15, 1);
    },
    dispose() {
      for (let i = 0; i < geometries.length; i++) geometries[i].dispose();
      mat.dispose();
      shadowMat.dispose();
    },
  };
}
