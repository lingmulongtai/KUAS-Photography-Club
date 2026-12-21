import type { Box } from './geo.ts';
import { cameraUpVector, findGroundPivot, viewForward } from './spacemouse-camera.ts';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export const ORBIT_PITCH_MIN = -88;
export const ORBIT_PITCH_MAX = -5;
export const EXPLORE_CEILING = 12000;

export interface ExplorerPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export interface GrabPanState {
  anchorX: number;
  anchorY: number;
  anchorZ: number;
  pinned: boolean;
  maxDist: number;
  lastClientX: number;
  lastClientY: number;
}

export interface OrbitPivotState {
  pivotX: number;
  pivotY: number;
  pivotZ: number;
  dist: number;
  /** 'orbit': locked spherical orbit around pivot; 'leveling': started above -5° pitch so turns without snapping until tilted down. */
  phase: 'orbit' | 'leveling';
  maxPitch: number;
  startY: number;
  vyaw: number;
  vpitch: number;
}

/** User-driven desktop travel, bounded by the supplied terrain (metres, east/south). */
export function moveExplorer(p:{x:number;y:number;z:number},yaw:number,forward:number,side:number,up:number,seconds:number,fast:boolean,ground:(x:number,z:number)=>number,bounds:Box=[-34000,-19000,13000,20000]){
  const speed=fast?650:180,a=yaw*Math.PI/180,n=Math.max(1,Math.hypot(forward,side,up)),step=Math.min(.1,Math.max(0,seconds))*speed/n;
  p.x=Math.max(bounds[0]+500,Math.min(bounds[2]-500,p.x+(Math.sin(a)*forward+Math.cos(a)*side)*step));
  p.z=Math.max(bounds[1]+500,Math.min(bounds[3]-500,p.z+(-Math.cos(a)*forward+Math.sin(a)*side)*step));
  const groundY=ground(p.x,p.z);
  const maxAlt=Math.max(EXPLORE_CEILING,groundY+4000);
  p.y=clamp(p.y+up*step,groundY+25,maxAlt);
  return p;
}

export const EXPLORE_ALTITUDE_PRESETS = { street: 45, outlook: 240, aerial: 880 } as const;
export type AltitudePreset = keyof typeof EXPLORE_ALTITUDE_PRESETS;

/** Keep an explorer pose within horizontal map bounds and terrain clearance. */
export function clampExplorerPosition(
  p: { x: number; y: number; z: number },
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
) {
  p.x = Math.max(bounds[0] + 500, Math.min(bounds[2] - 500, p.x));
  p.z = Math.max(bounds[1] + 500, Math.min(bounds[3] - 500, p.z));
  const groundY = ground(p.x, p.z);
  const maxAlt = Math.max(EXPLORE_CEILING, groundY + 4000);
  p.y = clamp(p.y, groundY + 25, maxAlt);
  return p;
}

function cameraBasis(yawDeg: number, pitchDeg: number, rollDeg = 0) {
  const fwd = viewForward(yawDeg, pitchDeg);
  const upHint = cameraUpVector(yawDeg, pitchDeg, rollDeg);
  // right = normalize(fwd x upHint)
  let rx = fwd.y * upHint.z - fwd.z * upHint.y;
  let ry = fwd.z * upHint.x - fwd.x * upHint.z;
  let rz = fwd.x * upHint.y - fwd.y * upHint.x;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    const yRad = yawDeg * RAD;
    rx = Math.cos(yRad);
    ry = 0;
    rz = Math.sin(yRad);
  }
  // camUp = right x fwd
  const ux = ry * fwd.z - rz * fwd.y;
  const uy = rz * fwd.x - rx * fwd.z;
  const uz = rx * fwd.y - ry * fwd.x;
  return { fwd, right: { x: rx, y: ry, z: rz }, up: { x: ux, y: uy, z: uz } };
}

/** Unit world-space ray through NDC (-1..1, left..right, bottom..top) matching Three.js PerspectiveCamera. */
export function screenRayDirection(
  ndcX: number,
  ndcY: number,
  yawDeg: number,
  pitchDeg: number,
  fovDeg: number,
  aspect: number,
  rollDeg = 0,
): { x: number; y: number; z: number } {
  const safeNdcX = Number.isFinite(ndcX) ? ndcX : 0;
  const safeNdcY = Number.isFinite(ndcY) ? ndcY : 0;
  const safeFov = clamp(Number.isFinite(fovDeg) ? fovDeg : 50, 5, 140);
  const safeAspect = Math.max(0.1, Number.isFinite(aspect) ? aspect : 1);
  const tanHalfV = Math.tan((safeFov * RAD) / 2);
  const tanHalfH = tanHalfV * safeAspect;
  const { fwd, right, up } = cameraBasis(yawDeg, pitchDeg, rollDeg);
  const dx = fwd.x + right.x * (safeNdcX * tanHalfH) + up.x * (safeNdcY * tanHalfV);
  const dy = fwd.y + right.y * (safeNdcX * tanHalfH) + up.y * (safeNdcY * tanHalfV);
  const dz = fwd.z + right.z * (safeNdcX * tanHalfH) + up.z * (safeNdcY * tanHalfV);
  const len = Math.hypot(dx, dy, dz) || 1;
  return { x: dx / len, y: dy / len, z: dz / len };
}

/** Project a world point into NDC (-1..1) for the given explorer camera pose. */
export function projectPointToNdc(
  point: { x: number; y: number; z: number },
  pos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  fovDeg: number,
  aspect: number,
  rollDeg = 0,
): { ndcX: number; ndcY: number; depth: number } {
  const { fwd, right, up } = cameraBasis(yawDeg, pitchDeg, rollDeg);
  const vx = point.x - pos.x;
  const vy = point.y - pos.y;
  const vz = point.z - pos.z;
  const depth = vx * fwd.x + vy * fwd.y + vz * fwd.z;
  if (depth <= 1e-6) return { ndcX: NaN, ndcY: NaN, depth };
  const tanHalfV = Math.tan((clamp(fovDeg, 5, 140) * RAD) / 2);
  const tanHalfH = tanHalfV * Math.max(0.1, aspect);
  const ndcX = (vx * right.x + vy * right.y + vz * right.z) / (depth * tanHalfH);
  const ndcY = (vx * up.x + vy * up.y + vz * up.z) / (depth * tanHalfV);
  return { ndcX, ndcY, depth };
}

function raycastTerrainHeight(
  origin: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  ground: (x: number, z: number) => number,
  maxDist: number,
): { x: number; y: number; z: number; dist: number; hit: boolean } {
  const steps = 24;
  let prevS = 10;
  for (let i = 0; i <= steps; i++) {
    const s = 10 + (maxDist - 10) * Math.pow(i / steps, 1.45);
    const rx = origin.x + dir.x * s;
    const ry = origin.y + dir.y * s;
    const rz = origin.z + dir.z * s;
    if (ry <= ground(rx, rz)) {
      let lo = prevS;
      let hi = s;
      for (let b = 0; b < 6; b++) {
        const mid = 0.5 * (lo + hi);
        const mx = origin.x + dir.x * mid;
        const my = origin.y + dir.y * mid;
        const mz = origin.z + dir.z * mid;
        if (my <= ground(mx, mz)) hi = mid;
        else lo = mid;
      }
      const hx = origin.x + dir.x * hi;
      const hz = origin.z + dir.z * hi;
      return { x: hx, y: ground(hx, hz), z: hz, dist: hi, hit: true };
    }
    prevS = s;
  }
  return { x: origin.x, y: ground(origin.x, origin.z), z: origin.z, dist: maxDist, hit: false };
}

/** Pick the ground point under the cursor to begin an exact plane-grab pan gesture. */
export function startGrabPan(
  pos: { x: number; y: number; z: number },
  yawDeg: number,
  pitchDeg: number,
  fovDeg: number,
  aspect: number,
  ndcX: number,
  ndcY: number,
  clientX: number,
  clientY: number,
  ground: (x: number, z: number) => number,
  rollDeg = 0,
): GrabPanState {
  const agl = Math.max(25, pos.y - ground(pos.x, pos.z));
  const maxDist = clamp(agl * 14, 3000, 20000);
  const dir = screenRayDirection(ndcX, ndcY, yawDeg, pitchDeg, fovDeg, aspect, rollDeg);

  if (dir.y < -0.02) {
    const hit = raycastTerrainHeight(pos, dir, ground, maxDist);
    if (hit.hit && hit.y < pos.y - 1 && hit.dist <= maxDist) {
      return {
        anchorX: hit.x,
        anchorY: hit.y,
        anchorZ: hit.z,
        pinned: true,
        maxDist,
        lastClientX: clientX,
        lastClientY: clientY,
      };
    }
    // Fallback to the horizontal plane at local terrain elevation when the ray is gently below the horizon.
    const baseY = ground(pos.x, pos.z);
    const h = pos.y - baseY;
    if (h > 1 && dir.y < -0.04) {
      const t = h / -dir.y;
      if (t <= maxDist) {
        return {
          anchorX: pos.x + dir.x * t,
          anchorY: baseY,
          anchorZ: pos.z + dir.z * t,
          pinned: true,
          maxDist,
          lastClientX: clientX,
          lastClientY: clientY,
        };
      }
    }
  }

  return {
    anchorX: pos.x,
    anchorY: ground(pos.x, pos.z),
    anchorZ: pos.z,
    pinned: false,
    maxDist,
    lastClientX: clientX,
    lastClientY: clientY,
  };
}

/**
 * Grab the map: intersect the cursor ray with the horizontal plane at the grabbed ground
 * elevation so the picked ground point stays locked under the pointer, while smoothly
 * limiting speed near or above the horizon so the camera never leaps.
 */
export function stepGrabPan(
  pos: { x: number; y: number; z: number },
  state: GrabPanState,
  yawDeg: number,
  pitchDeg: number,
  fovDeg: number,
  aspect: number,
  ndcX: number,
  ndcY: number,
  clientX: number,
  clientY: number,
  viewportHeight: number,
  dtSec: number,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  rollDeg = 0,
): { vx: number; vz: number } {
  const prevX = pos.x;
  const prevZ = pos.z;
  const agl = Math.max(25, pos.y - ground(pos.x, pos.z));
  const dir = screenRayDirection(ndcX, ndcY, yawDeg, pitchDeg, fovDeg, aspect, rollDeg);
  const h = pos.y - state.anchorY;
  const minDown = Math.max(0.04, h > 0 ? h / state.maxDist : 0.04);

  if (state.pinned && h > 1 && dir.y <= -minDown) {
    const t = h / -dir.y;
    const targetX = state.anchorX - dir.x * t;
    const targetZ = state.anchorZ - dir.z * t;
    pos.x = targetX;
    pos.z = targetZ;
    const yBefore = pos.y;
    clampExplorerPosition(pos, ground, bounds);
    // If climbing terrain lifted pos.y, solve once more at the lifted height so the anchor stays under the cursor.
    if (pos.y > yBefore + 1e-3 && pos.x === targetX && pos.z === targetZ) {
      const h2 = pos.y - state.anchorY;
      if (h2 > 1 && h2 / -dir.y <= state.maxDist * 1.25) {
        const t2 = h2 / -dir.y;
        pos.x = state.anchorX - dir.x * t2;
        pos.z = state.anchorZ - dir.z * t2;
        clampExplorerPosition(pos, ground, bounds);
      }
    }
    // Re-sync anchor when clamped against map bounds so dragging back responds without deadzone.
    if (Math.abs(pos.x - targetX) > 1 || Math.abs(pos.z - targetZ) > 1) {
      const hClamped = pos.y - state.anchorY;
      if (hClamped > 1) {
        const tClamped = hClamped / -dir.y;
        state.anchorX = pos.x + dir.x * tClamped;
        state.anchorZ = pos.z + dir.z * tClamped;
      }
    }
  } else {
    const dxPx = Number.isFinite(clientX - state.lastClientX) ? clientX - state.lastClientX : 0;
    const dyPx = Number.isFinite(clientY - state.lastClientY) ? clientY - state.lastClientY : 0;
    const safeFov = clamp(Number.isFinite(fovDeg) ? fovDeg : 50, 5, 140);
    const mpp = Math.min(18, ((2 * agl * Math.tan((safeFov * RAD) / 2)) / Math.max(1, viewportHeight)) * 1.15);
    // Smoothly cap horizontal/forward glide speed near and above the horizon.
    const damp = dir.y > 0 ? 1 / (1 + dir.y * 4) : 1;
    const foreshorten = dir.y < 0 ? Math.min(3.5, 1 / Math.max(0.28, -dir.y)) : 1;
    const a = yawDeg * RAD;
    const moveRight = -dxPx * mpp * damp;
    const moveForward = dyPx * mpp * foreshorten * damp;
    pos.x += Math.sin(a) * moveForward + Math.cos(a) * moveRight;
    pos.z += -Math.cos(a) * moveForward + Math.sin(a) * moveRight;
    clampExplorerPosition(pos, ground, bounds);

    // If the cursor returns cleanly below the horizon, re-pin so exact grab resumes without a jump.
    const rePinMin = Math.max(0.08, agl / state.maxDist);
    if (dir.y <= -rePinMin) {
      const fresh = startGrabPan(pos, yawDeg, pitchDeg, fovDeg, aspect, ndcX, ndcY, clientX, clientY, ground, rollDeg);
      state.anchorX = fresh.anchorX;
      state.anchorY = fresh.anchorY;
      state.anchorZ = fresh.anchorZ;
      state.pinned = fresh.pinned;
      state.maxDist = fresh.maxDist;
    } else {
      state.pinned = false;
    }
  }

  state.lastClientX = clientX;
  state.lastClientY = clientY;
  const dt = Math.max(1 / 120, Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 1 / 60);
  const vx = clamp((pos.x - prevX) / dt, -1800, 1800);
  const vz = clamp((pos.z - prevZ) / dt, -1800, 1800);
  return {
    vx: Number.isFinite(vx) ? vx : 0,
    vz: Number.isFinite(vz) ? vz : 0,
  };
}

/** Analytical frame-rate-independent exponential inertia decay for ground panning. */
export function stepExplorerInertia(
  p: { x: number; y: number; z: number },
  vel: { vx: number; vz: number },
  dtSec: number,
  reduced: boolean,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
): boolean {
  if (reduced || dtSec <= 0 || !Number.isFinite(dtSec)) {
    vel.vx = 0;
    vel.vz = 0;
    return false;
  }
  const speed = Math.hypot(vel.vx, vel.vz);
  if (speed < 0.5) {
    vel.vx = 0;
    vel.vz = 0;
    return false;
  }
  const k = 7;
  const decay = Math.exp(-k * dtSec);
  const step = (1 - decay) / k;
  p.x += vel.vx * step;
  p.z += vel.vz * step;
  vel.vx *= decay;
  vel.vz *= decay;
  if (Math.hypot(vel.vx, vel.vz) < 0.5) {
    vel.vx = 0;
    vel.vz = 0;
  }
  clampExplorerPosition(p, ground, bounds);
  return true;
}

/**
 * Pick the ground pivot at the middle of the screen to begin a Google Maps-style orbit gesture.
 * Reuses `findGroundPivot`; when looking at the sky or very far away, orbits around a sensible
 * ground point ahead without snapping the current upward pitch.
 */
export function startOrbitPivot(
  pose: ExplorerPose,
  ground: (x: number, z: number) => number,
): OrbitPivotState {
  const gp = findGroundPivot(pose, pose.yaw, pose.pitch, ground);
  const agl = Math.max(25, pose.y - ground(pose.x, pose.z));

  if (pose.pitch <= ORBIT_PITCH_MAX || (gp.hit && pose.pitch <= -1 && gp.dist <= 10000)) {
    const dist = clamp(gp.dist, 35, 10000);
    const fwd = viewForward(pose.yaw, pose.pitch);
    return {
      pivotX: pose.x + fwd.x * dist,
      pivotY: pose.y + fwd.y * dist,
      pivotZ: pose.z + fwd.z * dist,
      dist,
      phase: 'orbit',
      maxPitch: Math.max(ORBIT_PITCH_MAX, pose.pitch),
      startY: pose.y,
      vyaw: 0,
      vpitch: 0,
    };
  }

  // Looking near or above the horizon (e.g. street-level upward view): pivot around ground ahead without snapping.
  const aheadDist = clamp(agl * 3, 120, 2000);
  const yawRad = pose.yaw * RAD;
  const px = pose.x + Math.sin(yawRad) * aheadDist;
  const pz = pose.z - Math.cos(yawRad) * aheadDist;
  return {
    pivotX: px,
    pivotY: ground(px, pz),
    pivotZ: pz,
    dist: aheadDist,
    phase: 'leveling',
    maxPitch: Math.max(ORBIT_PITCH_MAX, pose.pitch),
    startY: pose.y,
    vyaw: 0,
    vpitch: 0,
  };
}

function placeCameraOnOrbitRay(
  orbit: OrbitPivotState,
  yawDeg: number,
  requestedPitch: number,
  ground: (x: number, z: number) => number,
  bounds: Box,
): { x: number; y: number; z: number; pitch: number; pitchClamped: boolean } {
  let pitch = clamp(requestedPitch, ORBIT_PITCH_MIN, orbit.maxPitch);
  let pitchClamped = Math.abs(pitch - requestedPitch) > 1e-4;
  let usedDist = orbit.dist;

  const evalAt = (pDeg: number, d: number) => {
    const fwd = viewForward(yawDeg, pDeg);
    return {
      x: orbit.pivotX - fwd.x * d,
      y: orbit.pivotY - fwd.y * d,
      z: orbit.pivotZ - fwd.z * d,
      fwd,
    };
  };

  let cand = evalAt(pitch, usedDist);
  const minY = ground(cand.x, cand.z) + 25;
  if (cand.y < minY) {
    // Tilt steeper instead of lifting y off the optical axis, so the screen-centre pivot never jumps.
    const steep = evalAt(ORBIT_PITCH_MIN, usedDist);
    if (steep.y >= ground(steep.x, steep.z) + 25) {
      let lo = ORBIT_PITCH_MIN;
      let hi = pitch;
      for (let i = 0; i < 10; i++) {
        const mid = 0.5 * (lo + hi);
        const test = evalAt(mid, usedDist);
        if (test.y >= ground(test.x, test.z) + 25) lo = mid;
        else hi = mid;
      }
      pitch = lo;
      pitchClamped = true;
      cand = evalAt(pitch, usedDist);
    } else {
      pitch = ORBIT_PITCH_MIN;
      pitchClamped = true;
      const steepFloor = ground(steep.x, steep.z) + 25;
      usedDist = Math.max(usedDist, (steepFloor - orbit.pivotY) / Math.max(0.05, -steep.fwd.y));
      cand = evalAt(pitch, usedDist);
      const refinedFloor = ground(cand.x, cand.z) + 25;
      if (cand.y < refinedFloor) {
        usedDist = Math.max(usedDist, (refinedFloor - orbit.pivotY) / Math.max(0.05, -cand.fwd.y));
        cand = evalAt(pitch, usedDist);
      }
    }
  }

  // Keep under the altitude ceiling along the same pivot ray so the pivot stays centered.
  const maxAlt = Math.max(EXPLORE_CEILING, ground(cand.x, cand.z) + 4000);
  if (cand.y > maxAlt && -cand.fwd.y > 1e-4) {
    const maxCeilingDist = (maxAlt - orbit.pivotY) / -cand.fwd.y;
    if (maxCeilingDist >= 35) {
      usedDist = Math.min(usedDist, maxCeilingDist);
      cand = evalAt(pitch, usedDist);
    }
  }

  // Keep inside travel bounds by shortening along the pivot ray when the pivot itself is inside bounds.
  const minX = bounds[0] + 500;
  const maxX = bounds[2] - 500;
  const minZ = bounds[1] + 500;
  const maxZ = bounds[3] - 500;
  const dx = cand.x - orbit.pivotX;
  const dz = cand.z - orbit.pivotZ;
  let scale = 1;
  if (orbit.pivotX >= minX && orbit.pivotX <= maxX && orbit.pivotZ >= minZ && orbit.pivotZ <= maxZ) {
    if (cand.x < minX && dx < -1e-6) scale = Math.min(scale, (minX - orbit.pivotX) / dx);
    else if (cand.x > maxX && dx > 1e-6) scale = Math.min(scale, (maxX - orbit.pivotX) / dx);
    if (cand.z < minZ && dz < -1e-6) scale = Math.min(scale, (minZ - orbit.pivotZ) / dz);
    else if (cand.z > maxZ && dz > 1e-6) scale = Math.min(scale, (maxZ - orbit.pivotZ) / dz);
    if (scale < 1 && usedDist * scale >= 35) {
      usedDist *= scale;
      cand = evalAt(pitch, usedDist);
    }
  }

  const out = { x: cand.x, y: cand.y, z: cand.z };
  clampExplorerPosition(out, ground, bounds);
  return { x: out.x, y: out.y, z: out.z, pitch, pitchClamped };
}

/** Apply bearing (dYawDeg) and tilt (dPitchDeg) deltas around the active screen-centre pivot. */
export function applyOrbitDelta(
  pose: ExplorerPose,
  orbit: OrbitPivotState,
  dYawDeg: number,
  dPitchDeg: number,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
): { pitchClamped: boolean } {
  if (!Number.isFinite(dYawDeg) || !Number.isFinite(dPitchDeg)) return { pitchClamped: false };
  const nextYaw = pose.yaw + dYawDeg;
  const rawPitch = pose.pitch + dPitchDeg;

  if (orbit.phase === 'leveling') {
    const nextPitch = clamp(rawPitch, ORBIT_PITCH_MIN, orbit.maxPitch);
    const pitchClamped = Math.abs(nextPitch - rawPitch) > 1e-4;
    orbit.maxPitch = Math.max(ORBIT_PITCH_MAX, Math.min(orbit.maxPitch, nextPitch));
    const yawRad = nextYaw * RAD;
    const p = {
      x: orbit.pivotX - Math.sin(yawRad) * orbit.dist,
      y: orbit.startY,
      z: orbit.pivotZ + Math.cos(yawRad) * orbit.dist,
    };
    clampExplorerPosition(p, ground, bounds);
    pose.x = p.x;
    pose.y = p.y;
    pose.z = p.z;
    pose.yaw = nextYaw;
    pose.pitch = nextPitch;

    // Once tilted down into the normal orbit range, lock onto the exact ground point at screen centre.
    if (nextPitch <= ORBIT_PITCH_MAX) {
      const gp = findGroundPivot(pose, pose.yaw, pose.pitch, ground);
      const dist = clamp(gp.dist, 35, 10000);
      const fwd = viewForward(pose.yaw, pose.pitch);
      orbit.pivotX = pose.x + fwd.x * dist;
      orbit.pivotY = pose.y + fwd.y * dist;
      orbit.pivotZ = pose.z + fwd.z * dist;
      orbit.dist = dist;
      orbit.phase = 'orbit';
      orbit.maxPitch = ORBIT_PITCH_MAX;
    }
    return { pitchClamped };
  }

  const placed = placeCameraOnOrbitRay(orbit, nextYaw, rawPitch, ground, bounds);
  orbit.maxPitch = Math.max(ORBIT_PITCH_MAX, Math.min(orbit.maxPitch, placed.pitch));
  pose.x = placed.x;
  pose.y = placed.y;
  pose.z = placed.z;
  pose.yaw = nextYaw;
  pose.pitch = placed.pitch;
  return { pitchClamped: placed.pitchClamped };
}

/**
 * Convert screen drag pixels into Google Maps-style orbit deltas around the screen-centre pivot:
 * dragging right moves the foreground right (+yaw); dragging down tilts toward straight down (-pitch),
 * dragging up tilts toward the horizon (+pitch).
 */
export function dragOrbitPivot(
  pose: ExplorerPose,
  orbit: OrbitPivotState,
  dxPx: number,
  dyPx: number,
  viewportWidth: number,
  viewportHeight: number,
  dtSec: number,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
) {
  const safeDx = Number.isFinite(dxPx) ? dxPx : 0;
  const safeDy = Number.isFinite(dyPx) ? dyPx : 0;
  const dYaw = (safeDx / Math.max(320, viewportWidth)) * 220;
  const dPitch = -(safeDy / Math.max(240, viewportHeight)) * 120;
  const beforePitch = pose.pitch;
  const res = applyOrbitDelta(pose, orbit, dYaw, dPitch, ground, bounds);
  const dt = Math.max(1 / 120, Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 1 / 60);
  orbit.vyaw = clamp(dYaw / dt, -180, 180);
  orbit.vpitch = res.pitchClamped ? 0 : clamp((pose.pitch - beforePitch) / dt, -90, 90);
}

/** Short smooth frame-rate-independent orbit inertia around the same pivot; disabled with reduced motion. */
export function stepOrbitInertia(
  pose: ExplorerPose,
  orbit: OrbitPivotState,
  dtSec: number,
  reduced: boolean,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
): boolean {
  if (reduced || dtSec <= 0 || !Number.isFinite(dtSec)) {
    orbit.vyaw = 0;
    orbit.vpitch = 0;
    return false;
  }
  if (Math.hypot(orbit.vyaw, orbit.vpitch) < 0.25) {
    orbit.vyaw = 0;
    orbit.vpitch = 0;
    return false;
  }
  const k = 8;
  const decay = Math.exp(-k * dtSec);
  const step = (1 - decay) / k;
  const res = applyOrbitDelta(pose, orbit, orbit.vyaw * step, orbit.vpitch * step, ground, bounds);
  orbit.vyaw *= decay;
  orbit.vpitch = res.pitchClamped ? 0 : orbit.vpitch * decay;
  if (Math.hypot(orbit.vyaw, orbit.vpitch) < 0.25) {
    orbit.vyaw = 0;
    orbit.vpitch = 0;
  }
  return true;
}

/** Smoothly dolly toward or away from a picked cursor ray without crossing below terrain clearance. */
export function zoomExplorerTowardRay(
  p: { x: number; y: number; z: number },
  rayDir: { x: number; y: number; z: number },
  factor: number,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
) {
  if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) < 1e-4) return p;
  const len = Math.hypot(rayDir.x, rayDir.y, rayDir.z);
  if (len < 1e-6) return p;
  const dx = rayDir.x / len;
  const dy = rayDir.y / len;
  const dz = rayDir.z / len;
  const groundY = ground(p.x, p.z);
  const agl = Math.max(25, p.y - groundY);
  if (factor < 1) {
    // Zoom out climbs: each notch scales the height above ground, backing away along the
    // ray but never flatter than ~30°, so shallow views do not slide kilometres backwards.
    const maxAlt = Math.max(EXPLORE_CEILING, groundY + 4000);
    const rise = Math.min(maxAlt - p.y, agl * (1 / factor - 1));
    if (rise <= 1) return p;
    const flat = Math.hypot(dx, dz);
    if (flat > 1e-6) {
      const run = rise * Math.min(1.75, flat / Math.max(1e-3, -dy));
      p.x -= (dx / flat) * run;
      p.z -= (dz / flat) * run;
    }
    p.y += rise;
    return clampExplorerPosition(p, ground, bounds);
  }
  const hitDist = dy < -0.05
    ? Math.min(6000, Math.max(40, -agl / dy))
    : Math.min(6000, Math.max(120, agl * 2.5));
  const travel = Math.min(1800, hitDist * (1 - 1 / factor));
  p.x += dx * travel;
  p.y += dy * travel;
  p.z += dz * travel;
  return clampExplorerPosition(p, ground, bounds);
}

/** Snap or prepare target pose for one-tap Street / Outlook / Aerial elevation presets. */
export function applyAltitudePreset(
  p: { x: number; y: number; z: number },
  preset: AltitudePreset,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
): { pitchDeg: number } {
  p.y = ground(p.x, p.z) + EXPLORE_ALTITUDE_PRESETS[preset];
  clampExplorerPosition(p, ground, bounds);
  return { pitchDeg: preset === 'street' ? -8 : preset === 'outlook' ? -18 : -42 };
}
