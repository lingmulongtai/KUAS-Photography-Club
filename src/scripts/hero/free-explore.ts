import type {Box} from './geo';

/** User-driven desktop travel, bounded by the supplied terrain (metres, east/south). */
export function moveExplorer(p:{x:number;y:number;z:number},yaw:number,forward:number,side:number,up:number,seconds:number,fast:boolean,ground:(x:number,z:number)=>number,bounds:Box=[-34000,-19000,13000,20000]){
  const speed=fast?650:180,a=yaw*Math.PI/180,n=Math.max(1,Math.hypot(forward,side,up)),step=Math.min(.1,Math.max(0,seconds))*speed/n;
  p.x=Math.max(bounds[0]+500,Math.min(bounds[2]-500,p.x+(Math.sin(a)*forward+Math.cos(a)*side)*step));
  p.z=Math.max(bounds[1]+500,Math.min(bounds[3]-500,p.z+(-Math.cos(a)*forward+Math.sin(a)*side)*step));
  p.y=Math.max(ground(p.x,p.z)+25,Math.min(3000,p.y+up*step));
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
  p.y = Math.max(ground(p.x, p.z) + 25, Math.min(3000, p.y));
  return p;
}

/** Grab the ground plane under the cursor: MapLibre-style left-drag pan scaled to camera AGL. */
export function panExplorerOnGround(
  p: { x: number; y: number; z: number },
  yawDeg: number,
  dxPx: number,
  dyPx: number,
  viewportHeight: number,
  fovDeg: number,
  dtSec: number,
  ground: (x: number, z: number) => number,
  bounds: Box = [-34000, -19000, 13000, 20000],
  pitchDeg = -35,
): { vx: number; vz: number } {
  const agl = Math.max(25, p.y - ground(p.x, p.z));
  const mpp = Math.min(18, ((2 * agl * Math.tan((fovDeg * Math.PI) / 360)) / Math.max(1, viewportHeight)) * 1.15);
  const foreshorten = 1 / Math.max(Math.sin(Math.abs((pitchDeg * Math.PI) / 180)), 0.25);
  const a = (yawDeg * Math.PI) / 180;
  const moveRight = -dxPx * mpp;
  const moveForward = dyPx * mpp * foreshorten;
  const prevX = p.x;
  const prevZ = p.z;
  p.x += Math.sin(a) * moveForward + Math.cos(a) * moveRight;
  p.z += -Math.cos(a) * moveForward + Math.sin(a) * moveRight;
  clampExplorerPosition(p, ground, bounds);
  const dt = Math.max(1 / 120, Number.isFinite(dtSec) ? dtSec : 1 / 60);
  const limit = (v: number) => Math.max(-1200, Math.min(1200, v));
  return {
    vx: limit((p.x - prevX) / dt),
    vz: limit((p.z - prevZ) / dt),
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
  const agl = Math.max(25, p.y - ground(p.x, p.z));
  const hitDist = dy < -0.05
    ? Math.min(6000, Math.max(40, -agl / dy))
    : Math.min(6000, Math.max(120, agl * 2.5));
  const rawTravel = factor > 1 ? hitDist * (1 - 1 / factor) : -hitDist * (1 / factor - 1);
  const travel = Math.max(-1800, Math.min(1800, rawTravel));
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
