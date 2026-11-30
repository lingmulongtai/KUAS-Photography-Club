export interface OrbitSite {
  center: { x: number; z: number };
  /** Metres above the sampled ground at the object. */
  targetHeight: number;
}

/** Keep the object fixed while moving the eye around it, including full turns and overhead. */
export function landmarkOrbit(
  site: OrbitSite,
  eye: { x: number; y: number; z: number },
  yaw: number,
  pitch: number,
  ground: (x: number, z: number) => number,
  obstruction: (x: number, z: number) => number = (x,z) => ground(x,z)+4,
  canopy: (x: number, z: number) => number = () => 0,
) {
  const rad = Math.PI / 180;
  const target = { ...site.center, y: ground(site.center.x, site.center.z) + site.targetHeight };
  const dx = eye.x - target.x, dz = eye.z - target.z, dy = eye.y - target.y;
  const horizontal = Math.hypot(dx, dz);
  const distance = Math.hypot(horizontal, dy);
  const azimuth = Math.atan2(dx, -dz) + yaw * rad;
  const elevation = Math.max(5, Math.min(89, Math.atan2(dy, horizontal) / rad + pitch)) * rad;
  const radius = Math.cos(elevation) * distance;
  const pos = { x: target.x + Math.sin(azimuth) * radius, y: target.y + Math.sin(elevation) * distance, z: target.z - Math.cos(azimuth) * radius };
  const free = pos.y;
  // Sample more densely than the 10 m local elevation grid. A fixed eight-point
  // test can miss the narrow ridge immediately behind a temple.
  const samples = Math.max(16,Math.min(128,Math.ceil(radius/48)*8));
  // Tree cover around the landmark belongs to the scene being framed (a park, a temple
  // wood). Only the eye's end of the sightline has to clear it: requiring the centre point
  // to show over a crown a few dozen metres away lifted the eye by up to hundreds of metres
  // whenever turning moved a tree into or out of the sightline. Terrain is always cleared.
  const reach = Math.max(60, radius * .35);
  for (let i = 0; i < samples; i++) {
    const t = i / samples;
    const x = pos.x + (target.x - pos.x) * t, z = pos.z + (target.z - pos.z) * t;
    // The sample is a fraction t of the way from the eye to the centre.
    const fromTarget = radius * (1 - t);
    const cover = fromTarget > reach ? canopy(x, z) * Math.min(1, (fromTarget - reach) / reach) : 0;
    pos.y = Math.max(pos.y, (obstruction(x, z) + cover - target.y * t) / (1 - t));
  }
  // Keep the near view clear on both sides as well as directly beneath the eye.
  // This avoids a hillside occupying the whole screen while the centre ray is clear.
  const clearance=Math.max(12,Math.min(80,distance*.12));
  for(let i=0;i<8;i++) {
    const a=i*Math.PI/4;
    const x=pos.x+Math.cos(a)*clearance,z=pos.z+Math.sin(a)*clearance;
    pos.y=Math.max(pos.y,obstruction(x,z)+canopy(x,z)+8);
  }
  /** How far the eye was raised above its free orbit to clear terrain and trees. */
  return { pos, target, lift: pos.y - free };
}
