import type { Box } from './geo.ts';
import type { BoxBuilding, PolyBuilding } from './buildings-data.ts';
import type { Heightfield } from './heightfield.ts';
import { yieldFrameWork } from './task-yield.ts';
import { sanitizeBuildingHeight, sanitizePolyBuildingHeight } from './voxel/voxel-city-pack.ts';
import {
  COLLIDER_CELL_SIZE as CELL_SIZE,
  COLLIDER_COS_LUT as COS_LUT,
  COLLIDER_SIN_LUT as SIN_LUT,
  collectBoxGridInputTransferables,
  type BuildingColliderWorkerRequest,
  type BuildingColliderWorkerResponse,
  type HeightfieldSnapshot,
  type PackedBoxGridInput,
  type PackedBoxGridSource,
} from './building-collider-pack.ts';

export type { PackedBoxGridInput, PackedBoxGridSource };

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const WORKER_MIN_BUILDINGS = 2000;
const COOPERATIVE_PACK_SLICE_MS = 3;

export interface ColliderObb {
  kind: 'obb';
  x: number;
  z: number;
  /** Half-width along angle axis (cos(angle), sin(angle)) in metres. */
  hx: number;
  /** Half-depth perpendicular to angle axis (-sin(angle), cos(angle)) in metres. */
  hz: number;
  /** Building rotation angle in radians matching buildings.ts & sacred-models.ts. */
  angle: number;
  yBase: number;
  yTop: number;
  /** True for elevated beams/canopies where players may fly underneath (e.g. torii lintels, sky bridges). */
  elevated?: boolean;
}

export interface ColliderAabb {
  kind: 'aabb';
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  elevated?: boolean;
}

export interface ColliderCylinder {
  kind: 'cylinder';
  x: number;
  z: number;
  r: number;
  yBase: number;
  yTop: number;
  elevated?: boolean;
}

export interface ColliderPoly {
  kind: 'poly';
  /** Flat [x0, z0, x1, z1, ...] ring in world XZ metres. */
  ring: Float32Array | readonly number[];
  yBase: number;
  yTop: number;
  minX?: number;
  minZ?: number;
  maxX?: number;
  maxZ?: number;
  elevated?: boolean;
}

export type ColliderPrimitive = ColliderObb | ColliderAabb | ColliderCylinder | ColliderPoly;

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface SphereCollisionOptions {
  /** Vertical half-axis of the collision ellipsoid (defaults to horizontal radius). */
  verticalRadius?: number;
  /** Maximum iterative push-out passes for corners and tight alleys (default 4). */
  maxIterations?: number;
}

export interface SphereCollisionResult {
  hit: boolean;
  hitSide: boolean;
  hitTop: boolean;
  hitBottom: boolean;
  /** Dominant outward unit normal of contact. */
  nx: number;
  ny: number;
  nz: number;
  /** Total displacement magnitude applied to resolve penetration (m). */
  penetration: number;
  pushX: number;
  pushY: number;
  pushZ: number;
  /** Highest rooftop elevation touched during top contact (-Infinity if none). */
  roofY: number;
}

export interface SpringArmHit {
  hit: boolean;
  /** Parametric hit fraction along [from -> to] in [0, 1]. */
  t: number;
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
}

/** Read-only query interface passed to flight and camera physics modules. */
export interface BuildingColliderQuery {
  resolveSphere(pos: Vec3Like, radius: number, opts?: SphereCollisionOptions): SphereCollisionResult;
  sweepSphere(from: Vec3Like, to: Vec3Like, radius: number, opts?: SphereCollisionOptions): SphereCollisionResult;
  raycastSpringArm(from: Vec3Like, to: Vec3Like, probeRadius?: number): SpringArmHit;
  /** Exact highest building roof elevation covering (x, z) within optional footprint radius and ceiling ref. */
  roofHeightAt(x: number, z: number, radius?: number, maxRefY?: number): number | null;
}

interface InternalContact {
  hit: boolean;
  face: 'none' | 'side' | 'top' | 'bottom';
  nx: number;
  ny: number;
  nz: number;
  pushX: number;
  pushY: number;
  pushZ: number;
  penMag: number;
  roofY: number;
}

interface InternalRayHit {
  hit: boolean;
  t: number;
  nx: number;
  ny: number;
  nz: number;
}

function makeEmptyContact(): InternalContact {
  return { hit: false, face: 'none', nx: 0, ny: 0, nz: 0, pushX: 0, pushY: 0, pushZ: 0, penMag: 0, roofY: -Infinity };
}

function setContact(
  out: InternalContact,
  face: 'side' | 'top' | 'bottom',
  nx: number,
  ny: number,
  nz: number,
  pushX: number,
  pushY: number,
  pushZ: number,
  roofY: number,
) {
  out.hit = true;
  out.face = face;
  out.nx = nx;
  out.ny = ny;
  out.nz = nz;
  out.pushX = pushX;
  out.pushY = pushY;
  out.pushZ = pushZ;
  out.penMag = Math.hypot(pushX, pushY, pushZ);
  out.roofY = roofY;
}

/** Test ellipsoid (rx horizontal, ry vertical) against an oriented box prism. */
function testEllipsoidObb(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  ox: number,
  oz: number,
  hx: number,
  hz: number,
  c: number,
  s: number,
  yBase: number,
  yTop: number,
  elevated: boolean,
  out: InternalContact,
): boolean {
  if (py + ry <= yBase || py - ry >= yTop) return false;
  const dx = px - ox;
  const dz = pz - oz;
  // World -> local (matching buildings.ts: u = (c, s), v = (-s, c))
  const lx = dx * c + dz * s;
  const lz = -dx * s + dz * c;
  if (Math.abs(lx) >= hx + rx || Math.abs(lz) >= hz + rx) return false;

  const qx = clamp(lx, -hx, hx);
  const qz = clamp(lz, -hz, hz);
  const qy = clamp(py, yBase, yTop);

  const ex = (lx - qx) / rx;
  const ez = (lz - qz) / rx;
  const ey = (py - qy) / ry;
  const distSq = ex * ex + ey * ey + ez * ez;

  if (distSq > 1e-12) {
    if (distSq >= 1) return false;
    const dist = Math.sqrt(distSq);
    const pen = 1 - dist;
    if (ex === 0 && ez === 0) {
      if (ey >= 0) {
        setContact(out, 'top', 0, 1, 0, 0, pen * ry, 0, yTop);
      } else {
        setContact(out, 'bottom', 0, -1, 0, 0, -pen * ry, 0, yTop);
      }
      return true;
    }
    const pushLx = (ex / dist) * pen * rx;
    const pushLz = (ez / dist) * pen * rx;
    const pushY = (ey / dist) * pen * ry;
    // Local -> world: wx = c*lx - s*lz, wz = s*lx + c*lz
    const pushX = c * pushLx - s * pushLz;
    const pushZ = s * pushLx + c * pushLz;
    const inv = 1 / (Math.hypot(pushX, pushY, pushZ) || 1);
    const nx = pushX * inv;
    const ny = pushY * inv;
    const nz = pushZ * inv;
    const face = ny >= 0.55 ? 'top' : ny <= -0.55 ? 'bottom' : 'side';
    setContact(out, face, nx, ny, nz, pushX, pushY, pushZ, yTop);
    return true;
  }

  // Center is inside the box: escape along the shallowest face.
  const dPx = (hx - lx) / rx + 1;
  const dNx = (hx + lx) / rx + 1;
  const dPz = (hz - lz) / rx + 1;
  const dNz = (hz + lz) / rx + 1;
  const dTop = (yTop - py) / ry + 1;
  const allowBottom = elevated && py < (yBase + yTop) * 0.5;
  const dBot = allowBottom ? (py - yBase) / ry + 1 : Infinity;

  let best = dPx;
  let dir = 0; // 0:+lx, 1:-lx, 2:+lz, 3:-lz, 4:+y, 5:-y
  if (dNx < best) { best = dNx; dir = 1; }
  if (dPz < best) { best = dPz; dir = 2; }
  if (dNz < best) { best = dNz; dir = 3; }
  // Favor escaping smoothly onto the roof when near the top of the building.
  if (dTop <= best * 1.08) { best = dTop; dir = 4; }
  if (dBot < best) { best = dBot; dir = 5; }

  if (dir === 4) {
    setContact(out, 'top', 0, 1, 0, 0, (yTop - py) + ry, 0, yTop);
  } else if (dir === 5) {
    setContact(out, 'bottom', 0, -1, 0, 0, -((py - yBase) + ry), 0, yTop);
  } else if (dir === 0) {
    const push = (hx - lx) + rx;
    setContact(out, 'side', c, 0, s, c * push, 0, s * push, yTop);
  } else if (dir === 1) {
    const push = (hx + lx) + rx;
    setContact(out, 'side', -c, 0, -s, -c * push, 0, -s * push, yTop);
  } else if (dir === 2) {
    const push = (hz - lz) + rx;
    setContact(out, 'side', -s, 0, c, -s * push, 0, c * push, yTop);
  } else {
    const push = (hz + lz) + rx;
    setContact(out, 'side', s, 0, -c, s * push, 0, -c * push, yTop);
  }
  return true;
}

/** Test ellipsoid against an axis-aligned box. */
function testEllipsoidAabb(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  elevated: boolean,
  out: InternalContact,
): boolean {
  if (py + ry <= minY || py - ry >= maxY || px + rx <= minX || px - rx >= maxX || pz + rx <= minZ || pz - rx >= maxZ) {
    return false;
  }
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  return testEllipsoidObb(px, py, pz, rx, ry, cx, cz, (maxX - minX) * 0.5, (maxZ - minZ) * 0.5, 1, 0, minY, maxY, elevated, out);
}

/** Test ellipsoid against a vertical cylinder. */
function testEllipsoidCylinder(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  cx: number,
  cz: number,
  r: number,
  yBase: number,
  yTop: number,
  elevated: boolean,
  out: InternalContact,
): boolean {
  if (py + ry <= yBase || py - ry >= yTop) return false;
  const dx = px - cx;
  const dz = pz - cz;
  const dSq = dx * dx + dz * dz;
  const maxR = r + rx;
  if (dSq >= maxR * maxR) return false;

  const d = Math.sqrt(dSq);
  const qy = clamp(py, yBase, yTop);
  const ey = (py - qy) / ry;

  if (d > r) {
    const eh = (d - r) / rx;
    const distSq = eh * eh + ey * ey;
    if (distSq >= 1) return false;
    const dist = Math.sqrt(distSq);
    const pen = 1 - dist;
    const invD = d > 1e-6 ? 1 / d : 0;
    const pushH = (eh / dist) * pen * rx;
    const pushX = dx * invD * pushH;
    const pushZ = dz * invD * pushH;
    const pushY = (ey / dist) * pen * ry;
    const inv = 1 / (Math.hypot(pushX, pushY, pushZ) || 1);
    const nx = pushX * inv;
    const ny = pushY * inv;
    const nz = pushZ * inv;
    const face = ny >= 0.55 ? 'top' : ny <= -0.55 ? 'bottom' : 'side';
    setContact(out, face, nx, ny, nz, pushX, pushY, pushZ, yTop);
    return true;
  }

  // Horizontally inside cylinder footprint.
  if (ey > 0) {
    if (ey >= 1) return false;
    setContact(out, 'top', 0, 1, 0, 0, (1 - ey) * ry, 0, yTop);
    return true;
  }
  if (ey < 0) {
    if (ey <= -1) return false;
    setContact(out, 'bottom', 0, -1, 0, 0, -(1 + ey) * ry, 0, yTop);
    return true;
  }

  // Center strictly inside cylinder volume.
  const dSide = (r - d) / rx + 1;
  const dTop = (yTop - py) / ry + 1;
  const dBot = elevated && py < (yBase + yTop) * 0.5 ? (py - yBase) / ry + 1 : Infinity;
  if (dTop <= dSide * 1.08 && dTop <= dBot) {
    setContact(out, 'top', 0, 1, 0, 0, (yTop - py) + ry, 0, yTop);
  } else if (dBot < dSide) {
    setContact(out, 'bottom', 0, -1, 0, 0, -((py - yBase) + ry), 0, yTop);
  } else {
    const push = (r - d) + rx;
    const nx = d > 1e-6 ? dx / d : 1;
    const nz = d > 1e-6 ? dz / d : 0;
    setContact(out, 'side', nx, 0, nz, nx * push, 0, nz * push, yTop);
  }
  return true;
}

/** 2D point-in-polygon + closest point on ring edges in a single pass. */
function analyzePointRing(
  px: number,
  pz: number,
  ring: ArrayLike<number>,
  offset: number,
  vertexCount: number,
): { inside: boolean; closestX: number; closestZ: number; distSq: number } {
  let inside = false;
  let bestDistSq = Infinity;
  let closestX = px;
  let closestZ = pz;
  for (let i = 0, j = vertexCount - 1; i < vertexCount; j = i++) {
    const ax = ring[offset + j * 2];
    const az = ring[offset + j * 2 + 1];
    const bx = ring[offset + i * 2];
    const bz = ring[offset + i * 2 + 1];
    if ((az > pz) !== (bz > pz)) {
      const hitX = ax + ((pz - az) * (bx - ax)) / (bz - az);
      if (px < hitX) inside = !inside;
    }
    const abx = bx - ax;
    const abz = bz - az;
    const abSq = abx * abx + abz * abz;
    let t = abSq > 1e-10 ? ((px - ax) * abx + (pz - az) * abz) / abSq : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const qx = ax + abx * t;
    const qz = az + abz * t;
    const dSq = (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      closestX = qx;
      closestZ = qz;
    }
  }
  return { inside, closestX, closestZ, distSq: bestDistSq };
}

/** Test ellipsoid against an arbitrary 2D polygon prism (supports concave L/U-shaped footprints). */
function testEllipsoidPoly(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  ring: ArrayLike<number>,
  offset: number,
  vertexCount: number,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  yBase: number,
  yTop: number,
  elevated: boolean,
  out: InternalContact,
): boolean {
  if (vertexCount < 3) return false;
  if (py + ry <= yBase || py - ry >= yTop) return false;
  if (px + rx <= minX || px - rx >= maxX || pz + rx <= minZ || pz - rx >= maxZ) return false;

  const { inside, closestX, closestZ, distSq: edgeDistSq } = analyzePointRing(px, pz, ring, offset, vertexCount);
  const qy = clamp(py, yBase, yTop);
  const ey = (py - qy) / ry;

  if (!inside) {
    if (edgeDistSq >= rx * rx) return false;
    const edgeDist = Math.sqrt(edgeDistSq);
    const eh = edgeDist / rx;
    const distSq = eh * eh + ey * ey;
    if (distSq >= 1) return false;
    if (distSq <= 1e-12) {
      // Right on the boundary edge; push slightly upward or radially.
      setContact(out, 'top', 0, 1, 0, 0, ry, 0, yTop);
      return true;
    }
    const dist = Math.sqrt(distSq);
    const pen = 1 - dist;
    const invE = edgeDist > 1e-6 ? 1 / edgeDist : 0;
    const pushH = (eh / dist) * pen * rx;
    const pushX = (px - closestX) * invE * pushH;
    const pushZ = (pz - closestZ) * invE * pushH;
    const pushY = (ey / dist) * pen * ry;
    const inv = 1 / (Math.hypot(pushX, pushY, pushZ) || 1);
    const nx = pushX * inv;
    const ny = pushY * inv;
    const nz = pushZ * inv;
    const face = ny >= 0.55 ? 'top' : ny <= -0.55 ? 'bottom' : 'side';
    setContact(out, face, nx, ny, nz, pushX, pushY, pushZ, yTop);
    return true;
  }

  // Horizontally inside polygon footprint.
  if (ey > 0) {
    if (ey >= 1) return false;
    setContact(out, 'top', 0, 1, 0, 0, (1 - ey) * ry, 0, yTop);
    return true;
  }
  if (ey < 0) {
    if (ey <= -1) return false;
    setContact(out, 'bottom', 0, -1, 0, 0, -(1 + ey) * ry, 0, yTop);
    return true;
  }

  // Strictly inside polygon volume: escape to nearest edge or roof.
  const edgeDist = Math.sqrt(edgeDistSq);
  const dSide = edgeDist / rx + 1;
  const dTop = (yTop - py) / ry + 1;
  const dBot = elevated && py < (yBase + yTop) * 0.5 ? (py - yBase) / ry + 1 : Infinity;
  if (dTop <= dSide * 1.08 && dTop <= dBot) {
    setContact(out, 'top', 0, 1, 0, 0, (yTop - py) + ry, 0, yTop);
  } else if (dBot < dSide) {
    setContact(out, 'bottom', 0, -1, 0, 0, -((py - yBase) + ry), 0, yTop);
  } else {
    const push = edgeDist + rx;
    const outDx = closestX - px;
    const outDz = closestZ - pz;
    const inv = 1 / (Math.hypot(outDx, outDz) || 1);
    const nx = outDx * inv;
    const nz = outDz * inv;
    setContact(out, 'side', nx, 0, nz, nx * push, 0, nz * push, yTop);
  }
  return true;
}

/** Exact ray-segment vs expanded OBB slab intersection for spring-arm camera checks. */
function raycastObb(
  fx: number,
  fy: number,
  fz: number,
  dx: number,
  dy: number,
  dz: number,
  ox: number,
  oz: number,
  hx: number,
  hz: number,
  c: number,
  s: number,
  yBase: number,
  yTop: number,
  pad: number,
  tMax: number,
  out: InternalRayHit,
): boolean {
  const rx = hx + pad;
  const rz = hz + pad;
  const minY = yBase - pad;
  const maxY = yTop + pad;

  const relX = fx - ox;
  const relZ = fz - oz;
  const flx = relX * c + relZ * s;
  const flz = -relX * s + relZ * c;
  const dlx = dx * c + dz * s;
  const dlz = -dx * s + dz * c;

  let t0 = 0;
  let t1 = tMax;
  let hitAxis = -1; // 0:x, 1:y, 2:z
  let hitSign = 0;

  // X slab
  if (Math.abs(dlx) < 1e-8) {
    if (flx < -rx || flx > rx) return false;
  } else {
    const inv = 1 / dlx;
    let a = (-rx - flx) * inv;
    let b = (rx - flx) * inv;
    let sign = -1;
    if (a > b) { const tmp = a; a = b; b = tmp; sign = 1; }
    if (a > t0) { t0 = a; hitAxis = 0; hitSign = sign; }
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  // Y slab
  if (Math.abs(dy) < 1e-8) {
    if (fy < minY || fy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let a = (minY - fy) * inv;
    let b = (maxY - fy) * inv;
    let sign = -1;
    if (a > b) { const tmp = a; a = b; b = tmp; sign = 1; }
    if (a > t0) { t0 = a; hitAxis = 1; hitSign = sign; }
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  // Z slab
  if (Math.abs(dlz) < 1e-8) {
    if (flz < -rz || flz > rz) return false;
  } else {
    const inv = 1 / dlz;
    let a = (-rz - flz) * inv;
    let b = (rz - flz) * inv;
    let sign = -1;
    if (a > b) { const tmp = a; a = b; b = tmp; sign = 1; }
    if (a > t0) { t0 = a; hitAxis = 2; hitSign = sign; }
    if (b < t1) t1 = b;
    if (t0 > t1) return false;
  }

  if (t0 < 0.015 || t0 >= tMax) return false;
  out.hit = true;
  out.t = t0;
  if (hitAxis === 0) {
    out.nx = c * hitSign;
    out.ny = 0;
    out.nz = s * hitSign;
  } else if (hitAxis === 1) {
    out.nx = 0;
    out.ny = hitSign;
    out.nz = 0;
  } else if (hitAxis === 2) {
    out.nx = -s * hitSign;
    out.ny = 0;
    out.nz = c * hitSign;
  } else {
    out.nx = 0;
    out.ny = 1;
    out.nz = 0;
  }
  return true;
}

/** Exact ray-segment vs expanded vertical cylinder intersection. */
function raycastCylinder(
  fx: number,
  fy: number,
  fz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cz: number,
  r: number,
  yBase: number,
  yTop: number,
  pad: number,
  tMax: number,
  out: InternalRayHit,
): boolean {
  const rr = r + pad;
  const minY = yBase - pad;
  const maxY = yTop + pad;

  let ty0 = 0;
  let ty1 = tMax;
  let ySign = 0;
  if (Math.abs(dy) < 1e-8) {
    if (fy < minY || fy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let a = (minY - fy) * inv;
    let b = (maxY - fy) * inv;
    let sgn = -1;
    if (a > b) { const tmp = a; a = b; b = tmp; sgn = 1; }
    if (a > ty0) { ty0 = a; ySign = sgn; }
    if (b < ty1) ty1 = b;
    if (ty0 > ty1) return false;
  }

  const ox = fx - cx;
  const oz = fz - cz;
  const A = dx * dx + dz * dz;
  const B = 2 * (ox * dx + oz * dz);
  const C = ox * ox + oz * oz - rr * rr;

  let th0 = 0;
  let th1 = tMax;
  if (A < 1e-10) {
    if (C > 0) return false;
  } else {
    const disc = B * B - 4 * A * C;
    if (disc < 0) return false;
    const sqrtD = Math.sqrt(disc);
    th0 = (-B - sqrtD) / (2 * A);
    th1 = (-B + sqrtD) / (2 * A);
  }

  const tEnter = Math.max(ty0, th0);
  const tExit = Math.min(ty1, th1);
  if (tEnter > tExit || tEnter < 0.015 || tEnter >= tMax) return false;

  out.hit = true;
  out.t = tEnter;
  if (ty0 >= th0 && ySign !== 0) {
    out.nx = 0;
    out.ny = ySign;
    out.nz = 0;
  } else {
    const hx = ox + dx * tEnter;
    const hz = oz + dz * tEnter;
    const inv = 1 / (Math.hypot(hx, hz) || 1);
    out.nx = hx * inv;
    out.ny = 0;
    out.nz = hz * inv;
  }
  return true;
}

/** Ray-segment vs polygon prism intersection (exact edge & cap tests, with lateral pad). */
function raycastPoly(
  fx: number,
  fy: number,
  fz: number,
  dx: number,
  dy: number,
  dz: number,
  ring: ArrayLike<number>,
  offset: number,
  vertexCount: number,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  yBase: number,
  yTop: number,
  pad: number,
  tMax: number,
  out: InternalRayHit,
): boolean {
  // Fast AABB pre-filter
  const aabbHit: InternalRayHit = { hit: false, t: tMax, nx: 0, ny: 1, nz: 0 };
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5;
  const hz = (maxZ - minZ) * 0.5;
  if (!raycastObb(fx, fy, fz, dx, dy, dz, cx, cz, hx, hz, 1, 0, yBase, yTop, pad, tMax, aabbHit)) {
    // Also handle segments starting inside the AABB
    if (
      fx < minX - pad || fx > maxX + pad ||
      fz < minZ - pad || fz > maxZ + pad ||
      fy < yBase - pad || fy > yTop + pad
    ) {
      return false;
    }
  }

  // Sweep segment inside the AABB interval with adaptive micro-steps + bisection for exact concave accuracy.
  const totalLen = Math.hypot(dx, dy, dz);
  const steps = Math.max(4, Math.min(28, Math.ceil((totalLen * tMax) / Math.max(0.75, pad * 0.85))));
  const probe = makeEmptyContact();
  let prevT = 0.015;
  for (let i = 1; i <= steps; i++) {
    const t = 0.015 + ((tMax - 0.015) * i) / steps;
    const px = fx + dx * t;
    const py = fy + dy * t;
    const pz = fz + dz * t;
    if (testEllipsoidPoly(px, py, pz, pad, pad, ring, offset, vertexCount, minX, minZ, maxX, maxZ, yBase, yTop, false, probe)) {
      let lo = prevT;
      let hi = t;
      for (let b = 0; b < 5; b++) {
        const mid = (lo + hi) * 0.5;
        if (
          testEllipsoidPoly(
            fx + dx * mid,
            fy + dy * mid,
            fz + dz * mid,
            pad,
            pad,
            ring,
            offset,
            vertexCount,
            minX,
            minZ,
            maxX,
            maxZ,
            yBase,
            yTop,
            false,
            probe,
          )
        ) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      out.hit = true;
      out.t = hi;
      out.nx = probe.nx;
      out.ny = probe.ny;
      out.nz = probe.nz;
      return true;
    }
    prevT = t;
  }
  return false;
}

export interface BoxGridSourceOptions {
  boxFilter?: (b: BoxBuilding) => boolean;
  polyFilter?: (p: PolyBuilding, cx: number, cz: number) => boolean;
  /** When true, treat b.ground as absolute elevation rather than offset above ground(x, z). */
  absoluteBase?: boolean;
}

function* packBoxGridSteps(
  bounds: Box,
  boxes: readonly BoxBuilding[],
  polys: readonly PolyBuilding[],
  ground: (x: number, z: number) => number,
  options?: BoxGridSourceOptions,
): Generator<void, PackedBoxGridSource> {
  const [bx0, bz0, bx1, bz1] = bounds;
  const spanX = Math.max(1, bx1 - bx0);
  const spanZ = Math.max(1, bz1 - bz0);
  const cols = Math.max(1, Math.ceil(spanX / CELL_SIZE));
  const rows = Math.max(1, Math.ceil(spanZ / CELL_SIZE));
  const cellCount = cols * rows;

  const filterBox = options?.boxFilter;
  const filterPoly = options?.polyFilter;
  const absBase = Boolean(options?.absoluteBase);

  // 1. Pack boxes
  const keptBoxes: BoxBuilding[] = [];
  for (let i = 0; i < boxes.length; i++) {
    if ((i & 2047) === 2047) yield;
    const b = boxes[i];
    if (b.h <= 0.4 || b.w <= 0.4 || b.d <= 0.4) continue;
    if (filterBox && !filterBox(b)) continue;
    keptBoxes.push(b);
  }
  yield;

  const nb = keptBoxes.length;
  const qx = new Uint16Array(nb);
  const qz = new Uint16Array(nb);
  const qhx = new Uint16Array(nb);
  const qhz = new Uint16Array(nb);
  const qBase = new Int16Array(nb);
  const qTop = new Int16Array(nb);
  const qAng = new Uint8Array(nb);

  const boxCounts = new Uint32Array(cellCount);
  const invSpanX = 65535 / spanX;
  const invSpanZ = 65535 / spanZ;
  let maxY = -Infinity;

  for (let i = 0; i < nb; i++) {
    if ((i & 2047) === 2047) yield;
    const b = keptBoxes[i];
    const hx = b.w * 0.5;
    const hz = b.d * 0.5;
    const groundBase = absBase ? b.ground : ground(b.x, b.z) + b.ground;
    const base = groundBase - 1.5;
    const ridge = b.roof ? (b.roof.type > 0 ? b.roof.rh * 0.5 : b.roof.rh) : 0;
    const top = groundBase + sanitizeBuildingHeight(b.h, b.w, b.d, b.kind) + ridge;
    if (top > maxY) maxY = top;

    qx[i] = clamp(Math.round((b.x - bx0) * invSpanX), 0, 65535);
    qz[i] = clamp(Math.round((b.z - bz0) * invSpanZ), 0, 65535);
    qhx[i] = clamp(Math.round(hx * 20), 1, 65535);
    qhz[i] = clamp(Math.round(hz * 20), 1, 65535);
    qBase[i] = clamp(Math.round(base * 10), -32768, 32767);
    qTop[i] = clamp(Math.round(top * 10), -32768, 32767);
    const normAng = ((b.angle % Math.PI) + Math.PI) % Math.PI;
    const angIdx = Math.round((normAng / Math.PI) * 256) & 255;
    qAng[i] = angIdx;

    const c = COS_LUT[angIdx];
    const s = SIN_LUT[angIdx];
    const ex = Math.abs(c) * hx + Math.abs(s) * hz;
    const ez = Math.abs(s) * hx + Math.abs(c) * hz;
    const c0 = clamp(Math.floor((b.x - ex - bx0) / CELL_SIZE), 0, cols - 1);
    const c1 = clamp(Math.floor((b.x + ex - bx0) / CELL_SIZE), 0, cols - 1);
    const r0 = clamp(Math.floor((b.z - ez - bz0) / CELL_SIZE), 0, rows - 1);
    const r1 = clamp(Math.floor((b.z + ez - bz0) / CELL_SIZE), 0, rows - 1);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) boxCounts[baseIdx + col]++;
    }
  }
  yield;

  const boxCellStart = new Uint32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i++) boxCellStart[i + 1] = boxCellStart[i] + boxCounts[i];
  const boxCellItems = new Uint32Array(boxCellStart[cellCount]);
  const boxCursor = new Uint32Array(boxCellStart.subarray(0, cellCount));
  for (let i = 0; i < nb; i++) {
    if ((i & 2047) === 2047) yield;
    const b = keptBoxes[i];
    const hx = b.w * 0.5;
    const hz = b.d * 0.5;
    const angIdx = qAng[i];
    const c = COS_LUT[angIdx];
    const s = SIN_LUT[angIdx];
    const ex = Math.abs(c) * hx + Math.abs(s) * hz;
    const ez = Math.abs(s) * hx + Math.abs(c) * hz;
    const c0 = clamp(Math.floor((b.x - ex - bx0) / CELL_SIZE), 0, cols - 1);
    const c1 = clamp(Math.floor((b.x + ex - bx0) / CELL_SIZE), 0, cols - 1);
    const r0 = clamp(Math.floor((b.z - ez - bz0) / CELL_SIZE), 0, rows - 1);
    const r1 = clamp(Math.floor((b.z + ez - bz0) / CELL_SIZE), 0, rows - 1);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) {
        boxCellItems[boxCursor[baseIdx + col]++] = i;
      }
    }
  }
  yield;

  // 2. Pack polygons
  const keptPolys: { p: PolyBuilding; minX: number; minZ: number; maxX: number; maxZ: number; cx: number; cz: number }[] = [];
  let totalCoordFloats = 0;
  for (let i = 0; i < polys.length; i++) {
    if ((i & 511) === 511) yield;
    const p = polys[i];
    if (p.h <= 0.4 || p.ring.length < 6) continue;
    let pMinX = Infinity, pMinZ = Infinity, pMaxX = -Infinity, pMaxZ = -Infinity;
    let sx = 0, sz = 0;
    const verts = p.ring.length >> 1;
    for (let k = 0; k < p.ring.length; k += 2) {
      const vx = p.ring[k], vz = p.ring[k + 1];
      if (vx < pMinX) pMinX = vx;
      if (vx > pMaxX) pMaxX = vx;
      if (vz < pMinZ) pMinZ = vz;
      if (vz > pMaxZ) pMaxZ = vz;
      sx += vx;
      sz += vz;
    }
    const cx = sx / verts;
    const cz = sz / verts;
    if (filterPoly && !filterPoly(p, cx, cz)) continue;
    keptPolys.push({ p, minX: pMinX, minZ: pMinZ, maxX: pMaxX, maxZ: pMaxZ, cx, cz });
    totalCoordFloats += p.ring.length;
  }
  yield;

  const np = keptPolys.length;
  const polyRingStart = new Uint32Array(np);
  const polyRingLen = new Uint16Array(np);
  const polyCoords = new Float32Array(totalCoordFloats);
  const polyMinX = new Float32Array(np);
  const polyMinZ = new Float32Array(np);
  const polyMaxX = new Float32Array(np);
  const polyMaxZ = new Float32Array(np);
  const polyBase = new Float32Array(np);
  const polyTop = new Float32Array(np);

  const polyCounts = new Uint32Array(cellCount);
  let coordOffset = 0;
  for (let i = 0; i < np; i++) {
    if ((i & 511) === 511) yield;
    const { p, minX, minZ, maxX, maxZ, cx, cz } = keptPolys[i];
    polyRingStart[i] = coordOffset;
    polyRingLen[i] = p.ring.length >> 1;
    polyCoords.set(p.ring, coordOffset);
    coordOffset += p.ring.length;
    polyMinX[i] = minX;
    polyMinZ[i] = minZ;
    polyMaxX[i] = maxX;
    polyMaxZ[i] = maxZ;
    const baseRef = absBase ? p.ground : ground(cx, cz) + p.ground;
    polyBase[i] = baseRef - 1.5;
    polyTop[i] = baseRef + sanitizePolyBuildingHeight(p.h, p.ring, p.kind);
    if (polyTop[i] > maxY) maxY = polyTop[i];

    const c0 = clamp(Math.floor((minX - bx0) / CELL_SIZE), 0, cols - 1);
    const c1 = clamp(Math.floor((maxX - bx0) / CELL_SIZE), 0, cols - 1);
    const r0 = clamp(Math.floor((minZ - bz0) / CELL_SIZE), 0, rows - 1);
    const r1 = clamp(Math.floor((maxZ - bz0) / CELL_SIZE), 0, rows - 1);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) polyCounts[baseIdx + col]++;
    }
  }
  yield;

  const polyCellStart = new Uint32Array(cellCount + 1);
  for (let i = 0; i < cellCount; i++) polyCellStart[i + 1] = polyCellStart[i] + polyCounts[i];
  const polyCellItems = new Uint32Array(polyCellStart[cellCount]);
  const polyCursor = new Uint32Array(polyCellStart.subarray(0, cellCount));
  for (let i = 0; i < np; i++) {
    if ((i & 511) === 511) yield;
    const c0 = clamp(Math.floor((polyMinX[i] - bx0) / CELL_SIZE), 0, cols - 1);
    const c1 = clamp(Math.floor((polyMaxX[i] - bx0) / CELL_SIZE), 0, cols - 1);
    const r0 = clamp(Math.floor((polyMinZ[i] - bz0) / CELL_SIZE), 0, rows - 1);
    const r1 = clamp(Math.floor((polyMaxZ[i] - bz0) / CELL_SIZE), 0, rows - 1);
    for (let r = r0; r <= r1; r++) {
      const baseIdx = r * cols;
      for (let col = c0; col <= c1; col++) {
        polyCellItems[polyCursor[baseIdx + col]++] = i;
      }
    }
  }

  return {
    minX: bx0,
    minZ: bz0,
    maxX: bx1,
    maxZ: bz1,
    maxY,
    cols,
    rows,
    spanX,
    spanZ,
    boxCount: nb,
    qx,
    qz,
    qhx,
    qhz,
    qBase,
    qTop,
    qAng,
    boxCellStart,
    boxCellItems,
    polyCount: np,
    polyRingStart,
    polyRingLen,
    polyCoords,
    polyMinX,
    polyMinZ,
    polyMaxX,
    polyMaxZ,
    polyBase,
    polyTop,
    polyCellStart,
    polyCellItems,
  };
}

/**
 * Cooperatively scans `boxes` and `polys` once in `<= 3 ms` slices, evaluating `boxFilter` /
 * `polyFilter` and packing only kept entries into flat TypedArrays for zero-copy Worker transfer.
 * Never mutates caller arrays.
 */
async function packBoxGridInputCooperative(
  bounds: Box,
  boxes: readonly BoxBuilding[],
  polys: readonly PolyBuilding[],
  options: BoxGridSourceOptions | undefined,
  yieldSlice: () => Promise<void>,
  isCancelled: () => boolean,
): Promise<PackedBoxGridInput | null> {
  const filterBox = options?.boxFilter;
  const filterPoly = options?.polyFilter;
  const absBase = Boolean(options?.absoluteBase);

  const rawNb = boxes.length;
  let boxGeom = new Float32Array(rawNb * 6);
  let boxAngle = new Float64Array(rawNb);
  let boxRoofRidge: Float32Array | null = null;
  let keptBoxes = 0;
  let sliceStart = performance.now();

  for (let i = 0; i < rawNb; i++) {
    if (i && (i & 511) === 0 && performance.now() - sliceStart >= COOPERATIVE_PACK_SLICE_MS) {
      await yieldSlice();
      if (isCancelled()) return null;
      sliceStart = performance.now();
    }
    const b = boxes[i];
    if (!b || b.h <= 0.4 || b.w <= 0.4 || b.d <= 0.4) continue;
    if (filterBox && !filterBox(b)) continue;
    const o6 = keptBoxes * 6;
    boxGeom[o6] = b.x;
    boxGeom[o6 + 1] = b.z;
    boxGeom[o6 + 2] = b.w;
    boxGeom[o6 + 3] = b.d;
    boxGeom[o6 + 4] = sanitizeBuildingHeight(b.h, b.w, b.d, b.kind);
    boxGeom[o6 + 5] = b.ground;
    boxAngle[keptBoxes] = b.angle;
    if (b.roof) {
      if (!boxRoofRidge) boxRoofRidge = new Float32Array(rawNb);
      boxRoofRidge[keptBoxes] = b.roof.type > 0 ? b.roof.rh * 0.5 : b.roof.rh;
    }
    keptBoxes++;
  }

  if (keptBoxes === 0) {
    boxGeom = new Float32Array(0);
    boxAngle = new Float64Array(0);
    boxRoofRidge = null;
  } else if (keptBoxes < rawNb * 0.75) {
    boxGeom = boxGeom.slice(0, keptBoxes * 6);
    boxAngle = boxAngle.slice(0, keptBoxes);
    if (boxRoofRidge) boxRoofRidge = boxRoofRidge.slice(0, keptBoxes);
  }

  if (performance.now() - sliceStart >= COOPERATIVE_PACK_SLICE_MS) {
    await yieldSlice();
    if (isCancelled()) return null;
    sliceStart = performance.now();
  }

  const rawNp = polys.length;
  let polyRingOffsets = new Uint32Array(rawNp + 1);
  let polyH = new Float32Array(rawNp);
  let polyGround = new Float32Array(rawNp);
  let polyRingCoords = new Float32Array(rawNp > 0 ? Math.max(256, rawNp * 20) : 0);
  let keptPolys = 0;
  let ringCursor = 0;

  for (let i = 0; i < rawNp; i++) {
    if (i && (i & 255) === 0 && performance.now() - sliceStart >= COOPERATIVE_PACK_SLICE_MS) {
      await yieldSlice();
      if (isCancelled()) return null;
      sliceStart = performance.now();
    }
    const p = polys[i];
    if (!p || p.h <= 0.4 || p.ring.length < 6) continue;
    if (filterPoly) {
      const ring = p.ring;
      const verts = ring.length >> 1;
      let sx = 0;
      let sz = 0;
      for (let k = 0; k < ring.length; k += 2) {
        sx += ring[k];
        sz += ring[k + 1];
      }
      if (!filterPoly(p, sx / verts, sz / verts)) continue;
    }
    const len = p.ring.length;
    if (ringCursor + len > polyRingCoords.length) {
      let nextCap = Math.max(256, polyRingCoords.length * 2);
      while (nextCap < ringCursor + len) nextCap *= 2;
      const grown = new Float32Array(nextCap);
      grown.set(polyRingCoords.subarray(0, ringCursor));
      polyRingCoords = grown;
    }
    polyRingOffsets[keptPolys] = ringCursor;
    polyRingCoords.set(p.ring, ringCursor);
    ringCursor += len;
    polyH[keptPolys] = sanitizePolyBuildingHeight(p.h, p.ring, p.kind);
    polyGround[keptPolys] = p.ground;
    keptPolys++;
  }
  polyRingOffsets[keptPolys] = ringCursor;

  if (keptPolys === 0) {
    polyRingCoords = new Float32Array(0);
    polyRingOffsets = new Uint32Array(1);
    polyH = new Float32Array(0);
    polyGround = new Float32Array(0);
  } else {
    if (ringCursor !== polyRingCoords.length) polyRingCoords = polyRingCoords.slice(0, ringCursor);
    if (keptPolys < rawNp) {
      polyRingOffsets = polyRingOffsets.slice(0, keptPolys + 1);
      polyH = polyH.slice(0, keptPolys);
      polyGround = polyGround.slice(0, keptPolys);
    }
  }

  return {
    bounds,
    boxCount: keptBoxes,
    boxGeom,
    boxAngle,
    boxRoofRidge,
    polyCount: keptPolys,
    polyRingCoords,
    polyRingOffsets,
    polyH,
    polyGround,
    absoluteBase: absBase,
  };
}

type BoxGridWorkerOutcome =
  | { status: 'ok'; result: PackedBoxGridSource }
  | { status: 'cancelled' }
  | { status: 'failed' };

async function runBoxGridWorker(
  input: PackedBoxGridInput,
  heightfieldSnapshot: HeightfieldSnapshot,
  isCancelled: () => boolean,
  onRegisterCancel: (cancel: () => void) => () => void,
): Promise<BoxGridWorkerOutcome> {
  if (isCancelled()) return { status: 'cancelled' };
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('./building-collider.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return { status: 'failed' };
  }

  let terminated = false;
  const terminateWorker = () => {
    if (!terminated && worker) {
      terminated = true;
      worker.terminate();
    }
  };

  let unregisterCancel = () => {};
  try {
    return await new Promise<BoxGridWorkerOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: BoxGridWorkerOutcome) => {
        if (settled) return;
        settled = true;
        unregisterCancel();
        unregisterCancel = () => {};
        resolve(outcome);
      };

      unregisterCancel = onRegisterCancel(() => {
        terminateWorker();
        settle({ status: 'cancelled' });
      });

      worker!.onmessage = ({ data }: MessageEvent<BuildingColliderWorkerResponse>) => {
        if (isCancelled()) {
          settle({ status: 'cancelled' });
          return;
        }
        if (data && data.ok) {
          settle({ status: 'ok', result: data.result });
          return;
        }
        settle({ status: 'failed' });
      };
      worker!.onerror = () => settle(isCancelled() ? { status: 'cancelled' } : { status: 'failed' });
      worker!.onmessageerror = () => settle(isCancelled() ? { status: 'cancelled' } : { status: 'failed' });

      try {
        const req: BuildingColliderWorkerRequest = {
          ...input,
          heightfieldSnapshot,
        };
        const transfer = collectBoxGridInputTransferables(input);
        worker!.postMessage(req, transfer);
      } catch {
        settle({ status: 'failed' });
      }
    });
  } finally {
    unregisterCancel();
    terminateWorker();
  }
}

/** Packed spatial grid source for dense city blocks (up to 300k+ boxes and 30k+ polys in ~5 MB). */
class BoxGridColliderSource {
  readonly id: string;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly maxY: number;

  private readonly cols: number;
  private readonly rows: number;
  private readonly spanX: number;
  private readonly spanZ: number;

  // Quantized OBB arrays (13 bytes/building!)
  private readonly boxCount: number;
  private readonly qx: Uint16Array;
  private readonly qz: Uint16Array;
  private readonly qhx: Uint16Array;
  private readonly qhz: Uint16Array;
  private readonly qBase: Int16Array;
  private readonly qTop: Int16Array;
  private readonly qAng: Uint8Array;
  private readonly boxCellStart: Uint32Array;
  private readonly boxCellItems: Uint32Array;

  // Polygon prism arrays
  private readonly polyCount: number;
  private readonly polyRingStart: Uint32Array;
  private readonly polyRingLen: Uint16Array;
  private readonly polyCoords: Float32Array;
  private readonly polyMinX: Float32Array;
  private readonly polyMinZ: Float32Array;
  private readonly polyMaxX: Float32Array;
  private readonly polyMaxZ: Float32Array;
  private readonly polyBase: Float32Array;
  private readonly polyTop: Float32Array;
  private readonly polyCellStart: Uint32Array;
  private readonly polyCellItems: Uint32Array;

  private constructor(id: string, data: PackedBoxGridSource) {
    this.id = id;
    this.minX = data.minX;
    this.minZ = data.minZ;
    this.maxX = data.maxX;
    this.maxZ = data.maxZ;
    this.maxY = data.maxY;
    this.cols = data.cols;
    this.rows = data.rows;
    this.spanX = data.spanX;
    this.spanZ = data.spanZ;
    this.boxCount = data.boxCount;
    this.qx = data.qx;
    this.qz = data.qz;
    this.qhx = data.qhx;
    this.qhz = data.qhz;
    this.qBase = data.qBase;
    this.qTop = data.qTop;
    this.qAng = data.qAng;
    this.boxCellStart = data.boxCellStart;
    this.boxCellItems = data.boxCellItems;
    this.polyCount = data.polyCount;
    this.polyRingStart = data.polyRingStart;
    this.polyRingLen = data.polyRingLen;
    this.polyCoords = data.polyCoords;
    this.polyMinX = data.polyMinX;
    this.polyMinZ = data.polyMinZ;
    this.polyMaxX = data.polyMaxX;
    this.polyMaxZ = data.polyMaxZ;
    this.polyBase = data.polyBase;
    this.polyTop = data.polyTop;
    this.polyCellStart = data.polyCellStart;
    this.polyCellItems = data.polyCellItems;
  }

  /** Zero-copy O(1) attachment of pre-packed CSR TypedArrays (e.g. from `building-collider.worker.ts`). */
  static fromPacked(id: string, data: PackedBoxGridSource): BoxGridColliderSource {
    return new BoxGridColliderSource(id, data);
  }

  static createSync(
    id: string,
    bounds: Box,
    boxes: readonly BoxBuilding[],
    polys: readonly PolyBuilding[],
    ground: (x: number, z: number) => number,
    options?: BoxGridSourceOptions,
  ): BoxGridColliderSource {
    const gen = packBoxGridSteps(bounds, boxes, polys, ground, options);
    for (;;) {
      const step = gen.next();
      if (step.done) return new BoxGridColliderSource(id, step.value);
    }
  }

  static async createAsync(
    id: string,
    bounds: Box,
    boxes: readonly BoxBuilding[],
    polys: readonly PolyBuilding[],
    ground: (x: number, z: number) => number,
    options: BoxGridSourceOptions | undefined,
    yieldSlice: () => Promise<void>,
    isCancelled: () => boolean,
  ): Promise<BoxGridColliderSource | null> {
    const gen = packBoxGridSteps(bounds, boxes, polys, ground, options);
    let sliceStart = performance.now();
    try {
      for (;;) {
        if (isCancelled()) return null;
        const step = gen.next();
        if (step.done) return new BoxGridColliderSource(id, step.value);
        if (performance.now() - sliceStart >= 5) {
          await yieldSlice();
          if (isCancelled()) return null;
          sliceStart = performance.now();
        }
      }
    } finally {
      gen.return(undefined as never);
    }
  }

  private decodeBox(i: number) {
    return {
      ox: this.minX + (this.qx[i] / 65535) * this.spanX,
      oz: this.minZ + (this.qz[i] / 65535) * this.spanZ,
      hx: this.qhx[i] * 0.05,
      hz: this.qhz[i] * 0.05,
      yBase: this.qBase[i] * 0.1,
      yTop: this.qTop[i] * 0.1,
      c: COS_LUT[this.qAng[i]],
      s: SIN_LUT[this.qAng[i]],
    };
  }

  findDeepestContact(
    px: number,
    py: number,
    pz: number,
    rx: number,
    ry: number,
    best: InternalContact,
    probe: InternalContact,
  ) {
    if (py - ry >= this.maxY) return;
    if (px + rx < this.minX || px - rx > this.maxX || pz + rx < this.minZ || pz - rx > this.maxZ) return;

    const c0 = clamp(Math.floor((px - rx - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const c1 = clamp(Math.floor((px + rx - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const r0 = clamp(Math.floor((pz - rx - this.minZ) / CELL_SIZE), 0, this.rows - 1);
    const r1 = clamp(Math.floor((pz + rx - this.minZ) / CELL_SIZE), 0, this.rows - 1);

    const scaleX = this.spanX / 65535;
    const scaleZ = this.spanZ / 65535;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        if (this.boxCount > 0) {
          const s0 = this.boxCellStart[cell];
          const s1 = this.boxCellStart[cell + 1];
          for (let k = s0; k < s1; k++) {
            const idx = this.boxCellItems[k];
            const yTop = this.qTop[idx] * 0.1;
            if (py - ry >= yTop) continue;
            const yBase = this.qBase[idx] * 0.1;
            if (py + ry <= yBase) continue;
            const ox = this.minX + this.qx[idx] * scaleX;
            const oz = this.minZ + this.qz[idx] * scaleZ;
            const hx = this.qhx[idx] * 0.05;
            const hz = this.qhz[idx] * 0.05;
            const ang = this.qAng[idx];
            if (testEllipsoidObb(px, py, pz, rx, ry, ox, oz, hx, hz, COS_LUT[ang], SIN_LUT[ang], yBase, yTop, false, probe)) {
              if (!best.hit || probe.penMag > best.penMag) {
                Object.assign(best, probe);
              }
            }
          }
        }
        if (this.polyCount > 0) {
          const p0 = this.polyCellStart[cell];
          const p1 = this.polyCellStart[cell + 1];
          for (let k = p0; k < p1; k++) {
            const idx = this.polyCellItems[k];
            if (
              testEllipsoidPoly(
                px,
                py,
                pz,
                rx,
                ry,
                this.polyCoords,
                this.polyRingStart[idx],
                this.polyRingLen[idx],
                this.polyMinX[idx],
                this.polyMinZ[idx],
                this.polyMaxX[idx],
                this.polyMaxZ[idx],
                this.polyBase[idx],
                this.polyTop[idx],
                false,
                probe,
              )
            ) {
              if (!best.hit || probe.penMag > best.penMag) {
                Object.assign(best, probe);
              }
            }
          }
        }
      }
    }
  }

  raycast(
    fx: number,
    fy: number,
    fz: number,
    dx: number,
    dy: number,
    dz: number,
    pad: number,
    best: InternalRayHit,
    probe: InternalRayHit,
  ) {
    const segMinY = Math.min(fy, fy + dy) - pad;
    if (segMinY >= this.maxY) return;
    const segMinX = Math.min(fx, fx + dx) - pad;
    const segMaxX = Math.max(fx, fx + dx) + pad;
    const segMinZ = Math.min(fz, fz + dz) - pad;
    const segMaxZ = Math.max(fz, fz + dz) + pad;
    if (segMaxX < this.minX || segMinX > this.maxX || segMaxZ < this.minZ || segMinZ > this.maxZ) return;

    const c0 = clamp(Math.floor((segMinX - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const c1 = clamp(Math.floor((segMaxX - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const r0 = clamp(Math.floor((segMinZ - this.minZ) / CELL_SIZE), 0, this.rows - 1);
    const r1 = clamp(Math.floor((segMaxZ - this.minZ) / CELL_SIZE), 0, this.rows - 1);

    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        if (this.boxCount > 0) {
          const s0 = this.boxCellStart[cell];
          const s1 = this.boxCellStart[cell + 1];
          for (let k = s0; k < s1; k++) {
            const b = this.decodeBox(this.boxCellItems[k]);
            if (segMinY >= b.yTop) continue;
            if (raycastObb(fx, fy, fz, dx, dy, dz, b.ox, b.oz, b.hx, b.hz, b.c, b.s, b.yBase, b.yTop, pad, best.t, probe)) {
              best.hit = true;
              best.t = probe.t;
              best.nx = probe.nx;
              best.ny = probe.ny;
              best.nz = probe.nz;
            }
          }
        }
        if (this.polyCount > 0) {
          const p0 = this.polyCellStart[cell];
          const p1 = this.polyCellStart[cell + 1];
          for (let k = p0; k < p1; k++) {
            const idx = this.polyCellItems[k];
            if (segMinY >= this.polyTop[idx]) continue;
            if (
              raycastPoly(
                fx,
                fy,
                fz,
                dx,
                dy,
                dz,
                this.polyCoords,
                this.polyRingStart[idx],
                this.polyRingLen[idx],
                this.polyMinX[idx],
                this.polyMinZ[idx],
                this.polyMaxX[idx],
                this.polyMaxZ[idx],
                this.polyBase[idx],
                this.polyTop[idx],
                pad,
                best.t,
                probe,
              )
            ) {
              best.hit = true;
              best.t = probe.t;
              best.nx = probe.nx;
              best.ny = probe.ny;
              best.nz = probe.nz;
            }
          }
        }
      }
    }
  }

  roofHeightAt(x: number, z: number, radius: number, maxRefY: number, currentBest: number): number {
    if (x + radius < this.minX || x - radius > this.maxX || z + radius < this.minZ || z - radius > this.maxZ) {
      return currentBest;
    }
    let best = currentBest;
    const c0 = clamp(Math.floor((x - radius - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const c1 = clamp(Math.floor((x + radius - this.minX) / CELL_SIZE), 0, this.cols - 1);
    const r0 = clamp(Math.floor((z - radius - this.minZ) / CELL_SIZE), 0, this.rows - 1);
    const r1 = clamp(Math.floor((z + radius - this.minZ) / CELL_SIZE), 0, this.rows - 1);

    const scaleX = this.spanX / 65535;
    const scaleZ = this.spanZ / 65535;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        if (this.boxCount > 0) {
          const s0 = this.boxCellStart[cell];
          const s1 = this.boxCellStart[cell + 1];
          for (let k = s0; k < s1; k++) {
            const idx = this.boxCellItems[k];
            const yTop = this.qTop[idx] * 0.1;
            if (yTop <= best || yTop > maxRefY) continue;
            const ox = this.minX + this.qx[idx] * scaleX;
            const oz = this.minZ + this.qz[idx] * scaleZ;
            const hx = this.qhx[idx] * 0.05;
            const hz = this.qhz[idx] * 0.05;
            const ang = this.qAng[idx];
            const dx = x - ox;
            const dz = z - oz;
            const lx = dx * COS_LUT[ang] + dz * SIN_LUT[ang];
            const lz = -dx * SIN_LUT[ang] + dz * COS_LUT[ang];
            if (Math.abs(lx) <= hx + radius && Math.abs(lz) <= hz + radius) {
              best = yTop;
            }
          }
        }
        if (this.polyCount > 0) {
          const p0 = this.polyCellStart[cell];
          const p1 = this.polyCellStart[cell + 1];
          for (let k = p0; k < p1; k++) {
            const idx = this.polyCellItems[k];
            const yTop = this.polyTop[idx];
            if (yTop <= best || yTop > maxRefY) continue;
            if (x + radius < this.polyMinX[idx] || x - radius > this.polyMaxX[idx] || z + radius < this.polyMinZ[idx] || z - radius > this.polyMaxZ[idx]) {
              continue;
            }
            const info = analyzePointRing(x, z, this.polyCoords, this.polyRingStart[idx], this.polyRingLen[idx]);
            if (info.inside || info.distSq <= radius * radius) {
              best = yTop;
            }
          }
        }
      }
    }
    return best;
  }
}

interface NormalizedPrimitive {
  prim: ColliderPrimitive;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  yBase: number;
  yTop: number;
  c: number;
  s: number;
}

/** Spatial container for heterogeneous primitives (landmarks, glTF sub-blocks, regional z16/z12, ATC towers). */
class PrimitiveColliderSource {
  readonly id: string;
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly maxY: number;

  private readonly items: NormalizedPrimitive[];
  private readonly cols: number;
  private readonly rows: number;
  private readonly cellStart: Uint32Array | null;
  private readonly cellItems: Uint32Array | null;

  constructor(id: string, primitives: readonly ColliderPrimitive[]) {
    this.id = id;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxY = -Infinity;
    const items: NormalizedPrimitive[] = [];

    for (const p of primitives) {
      let pMinX = 0, pMinZ = 0, pMaxX = 0, pMaxZ = 0, yBase = 0, yTop = 0, c = 1, s = 0;
      if (p.kind === 'obb') {
        if (p.hx <= 0.05 || p.hz <= 0.05 || p.yTop <= p.yBase + 0.05) continue;
        c = Math.cos(p.angle);
        s = Math.sin(p.angle);
        const ex = Math.abs(c) * p.hx + Math.abs(s) * p.hz;
        const ez = Math.abs(s) * p.hx + Math.abs(c) * p.hz;
        pMinX = p.x - ex; pMaxX = p.x + ex;
        pMinZ = p.z - ez; pMaxZ = p.z + ez;
        yBase = p.yBase; yTop = p.yTop;
      } else if (p.kind === 'aabb') {
        if (p.maxX <= p.minX + 0.05 || p.maxZ <= p.minZ + 0.05 || p.maxY <= p.minY + 0.05) continue;
        pMinX = p.minX; pMaxX = p.maxX;
        pMinZ = p.minZ; pMaxZ = p.maxZ;
        yBase = p.minY; yTop = p.maxY;
      } else if (p.kind === 'cylinder') {
        if (p.r <= 0.05 || p.yTop <= p.yBase + 0.05) continue;
        pMinX = p.x - p.r; pMaxX = p.x + p.r;
        pMinZ = p.z - p.r; pMaxZ = p.z + p.r;
        yBase = p.yBase; yTop = p.yTop;
      } else {
        if (p.ring.length < 6 || p.yTop <= p.yBase + 0.05) continue;
        if (p.minX !== undefined && p.maxX !== undefined && p.minZ !== undefined && p.maxZ !== undefined) {
          pMinX = p.minX; pMaxX = p.maxX; pMinZ = p.minZ; pMaxZ = p.maxZ;
        } else {
          pMinX = Infinity; pMinZ = Infinity; pMaxX = -Infinity; pMaxZ = -Infinity;
          for (let i = 0; i < p.ring.length; i += 2) {
            const vx = p.ring[i], vz = p.ring[i + 1];
            if (vx < pMinX) pMinX = vx;
            if (vx > pMaxX) pMaxX = vx;
            if (vz < pMinZ) pMinZ = vz;
            if (vz > pMaxZ) pMaxZ = vz;
          }
        }
        yBase = p.yBase; yTop = p.yTop;
      }
      if (pMinX < minX) minX = pMinX;
      if (pMaxX > maxX) maxX = pMaxX;
      if (pMinZ < minZ) minZ = pMinZ;
      if (pMaxZ > maxZ) maxZ = pMaxZ;
      if (yTop > maxY) maxY = yTop;
      items.push({ prim: p, minX: pMinX, minZ: pMinZ, maxX: pMaxX, maxZ: pMaxZ, yBase, yTop, c, s });
    }

    this.items = items;
    this.minX = minX;
    this.minZ = minZ;
    this.maxX = maxX;
    this.maxZ = maxZ;
    this.maxY = maxY;

    // Build internal CSR grid when source has enough primitives to benefit from binning.
    if (items.length >= 24 && Number.isFinite(minX)) {
      const spanX = Math.max(1, maxX - minX);
      const spanZ = Math.max(1, maxZ - minZ);
      const cell = Math.max(CELL_SIZE, Math.ceil(Math.max(spanX, spanZ) / 160));
      this.cols = Math.max(1, Math.ceil(spanX / cell));
      this.rows = Math.max(1, Math.ceil(spanZ / cell));
      this.cellStep = cell;
      const cellCount = this.cols * this.rows;
      const counts = new Uint32Array(cellCount);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const c0 = clamp(Math.floor((it.minX - minX) / cell), 0, this.cols - 1);
        const c1 = clamp(Math.floor((it.maxX - minX) / cell), 0, this.cols - 1);
        const r0 = clamp(Math.floor((it.minZ - minZ) / cell), 0, this.rows - 1);
        const r1 = clamp(Math.floor((it.maxZ - minZ) / cell), 0, this.rows - 1);
        for (let r = r0; r <= r1; r++) {
          const base = r * this.cols;
          for (let col = c0; col <= c1; col++) counts[base + col]++;
        }
      }
      const start = new Uint32Array(cellCount + 1);
      for (let i = 0; i < cellCount; i++) start[i + 1] = start[i] + counts[i];
      const cellItems = new Uint32Array(start[cellCount]);
      const cursor = new Uint32Array(start.subarray(0, cellCount));
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const c0 = clamp(Math.floor((it.minX - minX) / cell), 0, this.cols - 1);
        const c1 = clamp(Math.floor((it.maxX - minX) / cell), 0, this.cols - 1);
        const r0 = clamp(Math.floor((it.minZ - minZ) / cell), 0, this.rows - 1);
        const r1 = clamp(Math.floor((it.maxZ - minZ) / cell), 0, this.rows - 1);
        for (let r = r0; r <= r1; r++) {
          const base = r * this.cols;
          for (let col = c0; col <= c1; col++) cellItems[cursor[base + col]++] = i;
        }
      }
      this.cellStart = start;
      this.cellItems = cellItems;
    } else {
      this.cols = 0;
      this.rows = 0;
      this.cellStep = CELL_SIZE;
      this.cellStart = null;
      this.cellItems = null;
    }
  }

  private readonly cellStep: number;

  private testItem(
    it: NormalizedPrimitive,
    px: number,
    py: number,
    pz: number,
    rx: number,
    ry: number,
    probe: InternalContact,
  ): boolean {
    if (py - ry >= it.yTop || py + ry <= it.yBase) return false;
    if (px + rx <= it.minX || px - rx >= it.maxX || pz + rx <= it.minZ || pz - rx >= it.maxZ) return false;
    const p = it.prim;
    if (p.kind === 'obb') {
      return testEllipsoidObb(px, py, pz, rx, ry, p.x, p.z, p.hx, p.hz, it.c, it.s, p.yBase, p.yTop, Boolean(p.elevated), probe);
    }
    if (p.kind === 'aabb') {
      return testEllipsoidAabb(px, py, pz, rx, ry, p.minX, p.minY, p.minZ, p.maxX, p.maxY, p.maxZ, Boolean(p.elevated), probe);
    }
    if (p.kind === 'cylinder') {
      return testEllipsoidCylinder(px, py, pz, rx, ry, p.x, p.z, p.r, p.yBase, p.yTop, Boolean(p.elevated), probe);
    }
    return testEllipsoidPoly(
      px,
      py,
      pz,
      rx,
      ry,
      p.ring,
      0,
      p.ring.length >> 1,
      it.minX,
      it.minZ,
      it.maxX,
      it.maxZ,
      p.yBase,
      p.yTop,
      Boolean(p.elevated),
      probe,
    );
  }

  private rayItem(
    it: NormalizedPrimitive,
    fx: number,
    fy: number,
    fz: number,
    dx: number,
    dy: number,
    dz: number,
    pad: number,
    tMax: number,
    probe: InternalRayHit,
  ): boolean {
    const p = it.prim;
    if (p.kind === 'obb') {
      return raycastObb(fx, fy, fz, dx, dy, dz, p.x, p.z, p.hx, p.hz, it.c, it.s, p.yBase, p.yTop, pad, tMax, probe);
    }
    if (p.kind === 'aabb') {
      const cx = (p.minX + p.maxX) * 0.5;
      const cz = (p.minZ + p.maxZ) * 0.5;
      return raycastObb(fx, fy, fz, dx, dy, dz, cx, cz, (p.maxX - p.minX) * 0.5, (p.maxZ - p.minZ) * 0.5, 1, 0, p.minY, p.maxY, pad, tMax, probe);
    }
    if (p.kind === 'cylinder') {
      return raycastCylinder(fx, fy, fz, dx, dy, dz, p.x, p.z, p.r, p.yBase, p.yTop, pad, tMax, probe);
    }
    return raycastPoly(
      fx,
      fy,
      fz,
      dx,
      dy,
      dz,
      p.ring,
      0,
      p.ring.length >> 1,
      it.minX,
      it.minZ,
      it.maxX,
      it.maxZ,
      p.yBase,
      p.yTop,
      pad,
      tMax,
      probe,
    );
  }

  findDeepestContact(
    px: number,
    py: number,
    pz: number,
    rx: number,
    ry: number,
    best: InternalContact,
    probe: InternalContact,
  ) {
    if (!this.items.length || py - ry >= this.maxY) return;
    if (px + rx < this.minX || px - rx > this.maxX || pz + rx < this.minZ || pz - rx > this.maxZ) return;

    if (!this.cellStart || !this.cellItems) {
      for (let i = 0; i < this.items.length; i++) {
        if (this.testItem(this.items[i], px, py, pz, rx, ry, probe)) {
          if (!best.hit || probe.penMag > best.penMag) Object.assign(best, probe);
        }
      }
      return;
    }

    const c0 = clamp(Math.floor((px - rx - this.minX) / this.cellStep), 0, this.cols - 1);
    const c1 = clamp(Math.floor((px + rx - this.minX) / this.cellStep), 0, this.cols - 1);
    const r0 = clamp(Math.floor((pz - rx - this.minZ) / this.cellStep), 0, this.rows - 1);
    const r1 = clamp(Math.floor((pz + rx - this.minZ) / this.cellStep), 0, this.rows - 1);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        const s0 = this.cellStart[cell];
        const s1 = this.cellStart[cell + 1];
        for (let k = s0; k < s1; k++) {
          if (this.testItem(this.items[this.cellItems[k]], px, py, pz, rx, ry, probe)) {
            if (!best.hit || probe.penMag > best.penMag) Object.assign(best, probe);
          }
        }
      }
    }
  }

  raycast(
    fx: number,
    fy: number,
    fz: number,
    dx: number,
    dy: number,
    dz: number,
    pad: number,
    best: InternalRayHit,
    probe: InternalRayHit,
  ) {
    if (!this.items.length) return;
    const segMinY = Math.min(fy, fy + dy) - pad;
    if (segMinY >= this.maxY) return;
    const segMinX = Math.min(fx, fx + dx) - pad;
    const segMaxX = Math.max(fx, fx + dx) + pad;
    const segMinZ = Math.min(fz, fz + dz) - pad;
    const segMaxZ = Math.max(fz, fz + dz) + pad;
    if (segMaxX < this.minX || segMinX > this.maxX || segMaxZ < this.minZ || segMinZ > this.maxZ) return;

    if (!this.cellStart || !this.cellItems) {
      for (let i = 0; i < this.items.length; i++) {
        const it = this.items[i];
        if (segMinY >= it.yTop) continue;
        if (this.rayItem(it, fx, fy, fz, dx, dy, dz, pad, best.t, probe)) {
          best.hit = true; best.t = probe.t; best.nx = probe.nx; best.ny = probe.ny; best.nz = probe.nz;
        }
      }
      return;
    }

    const c0 = clamp(Math.floor((segMinX - this.minX) / this.cellStep), 0, this.cols - 1);
    const c1 = clamp(Math.floor((segMaxX - this.minX) / this.cellStep), 0, this.cols - 1);
    const r0 = clamp(Math.floor((segMinZ - this.minZ) / this.cellStep), 0, this.rows - 1);
    const r1 = clamp(Math.floor((segMaxZ - this.minZ) / this.cellStep), 0, this.rows - 1);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        const s0 = this.cellStart[cell];
        const s1 = this.cellStart[cell + 1];
        for (let k = s0; k < s1; k++) {
          const it = this.items[this.cellItems[k]];
          if (segMinY >= it.yTop) continue;
          if (this.rayItem(it, fx, fy, fz, dx, dy, dz, pad, best.t, probe)) {
            best.hit = true; best.t = probe.t; best.nx = probe.nx; best.ny = probe.ny; best.nz = probe.nz;
          }
        }
      }
    }
  }

  roofHeightAt(x: number, z: number, radius: number, maxRefY: number, currentBest: number): number {
    if (!this.items.length || x + radius < this.minX || x - radius > this.maxX || z + radius < this.minZ || z - radius > this.maxZ) {
      return currentBest;
    }
    let best = currentBest;
    const testOne = (it: NormalizedPrimitive) => {
      if (it.yTop <= best || it.yTop > maxRefY) return;
      if (x + radius < it.minX || x - radius > it.maxX || z + radius < it.minZ || z - radius > it.maxZ) return;
      const p = it.prim;
      if (p.kind === 'aabb') {
        best = it.yTop;
      } else if (p.kind === 'obb') {
        const dx = x - p.x;
        const dz = z - p.z;
        const lx = dx * it.c + dz * it.s;
        const lz = -dx * it.s + dz * it.c;
        if (Math.abs(lx) <= p.hx + radius && Math.abs(lz) <= p.hz + radius) best = it.yTop;
      } else if (p.kind === 'cylinder') {
        const d = Math.hypot(x - p.x, z - p.z);
        if (d <= p.r + radius) best = it.yTop;
      } else {
        const info = analyzePointRing(x, z, p.ring, 0, p.ring.length >> 1);
        if (info.inside || info.distSq <= radius * radius) best = it.yTop;
      }
    };

    if (!this.cellStart || !this.cellItems) {
      for (let i = 0; i < this.items.length; i++) testOne(this.items[i]);
      return best;
    }

    const c0 = clamp(Math.floor((x - radius - this.minX) / this.cellStep), 0, this.cols - 1);
    const c1 = clamp(Math.floor((x + radius - this.minX) / this.cellStep), 0, this.cols - 1);
    const r0 = clamp(Math.floor((z - radius - this.minZ) / this.cellStep), 0, this.rows - 1);
    const r1 = clamp(Math.floor((z + radius - this.minZ) / this.cellStep), 0, this.rows - 1);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * this.cols;
      for (let col = c0; col <= c1; col++) {
        const cell = rowBase + col;
        const s0 = this.cellStart[cell];
        const s1 = this.cellStart[cell + 1];
        for (let k = s0; k < s1; k++) testOne(this.items[this.cellItems[k]]);
      }
    }
    return best;
  }
}

type ColliderSource = BoxGridColliderSource | PrimitiveColliderSource;

/**
 * World-wide 3D building collision registry combining dense city OBB/polygon CSR grids
 * with dynamically streamed regional tiles, skyscrapers, and architectural landmarks.
 */
export class BuildingColliderWorld implements BuildingColliderQuery {
  private readonly sources = new Map<string, ColliderSource>();
  private readonly sourceGen = new Map<string, number>();
  private readonly activeCancel = new Map<string, () => void>();
  private clearGen = 0;
  private sourceList: ColliderSource[] = [];
  private readonly scratchBest = makeEmptyContact();
  private readonly scratchProbe = makeEmptyContact();

  private bumpSourceGen(id: string): number {
    const next = (this.sourceGen.get(id) ?? 0) + 1;
    this.sourceGen.set(id, next);
    const cancel = this.activeCancel.get(id);
    if (cancel) {
      this.activeCancel.delete(id);
      cancel();
    }
    return next;
  }

  private rebuildList() {
    this.sourceList = Array.from(this.sources.values());
  }

  get sourceCount(): number {
    return this.sourceList.length;
  }

  registerBoxGridSource(
    id: string,
    bounds: Box,
    boxes: readonly BoxBuilding[],
    polys: readonly PolyBuilding[],
    ground: (x: number, z: number) => number,
    options?: BoxGridSourceOptions,
  ): void {
    this.bumpSourceGen(id);
    const src = BoxGridColliderSource.createSync(id, bounds, boxes, polys, ground, options);
    this.sources.set(id, src);
    this.rebuildList();
  }

  /**
   * Attaches a pre-built flat CSR `PackedBoxGridSource` directly in O(1) (< 0.1 ms, zero copy).
   */
  registerPackedBoxGridSource(id: string, packed: PackedBoxGridSource): void {
    this.bumpSourceGen(id);
    const src = BoxGridColliderSource.fromPacked(id, packed);
    this.sources.set(id, src);
    this.rebuildList();
  }

  /**
   * Cooperative time-sliced variant of `registerBoxGridSource` yielding whenever a slice reaches
   * ~5 ms (checked every 2048 boxes / 512 polys) so 282k+ Kyoto buildings register without Long Tasks.
   * Aborts cleanly if superseded by a synchronous registration, unregistration, or `clear()`.
   */
  async registerBoxGridSourceAsync(
    id: string,
    bounds: Box,
    boxes: readonly BoxBuilding[],
    polys: readonly PolyBuilding[],
    ground: (x: number, z: number) => number,
    options?: BoxGridSourceOptions,
    yieldSlice: () => Promise<void> = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  ): Promise<void> {
    const clearGen = this.clearGen;
    const gen = this.bumpSourceGen(id);
    const isCancelled = () => this.clearGen !== clearGen || this.sourceGen.get(id) !== gen;
    const src = await BoxGridColliderSource.createAsync(id, bounds, boxes, polys, ground, options, yieldSlice, isCancelled);
    if (!src || isCancelled()) return;
    this.sources.set(id, src);
    this.rebuildList();
  }

  /**
   * Off-thread Web Worker variant of `registerBoxGridSource`: cooperatively packs filtered
   * boxes/polys in `<= 3 ms` slices on the main thread, transfers flat TypedArrays zero-copy to
   * `building-collider.worker.ts` to build the CSR spatial grid off-thread, and attaches the
   * result in O(1). Falls back cleanly to `registerBoxGridSourceAsync` for small sources,
   * non-Worker environments, or worker runtime/CSP errors.
   */
  async registerBoxGridSourceWorkerAsync(
    id: string,
    bounds: Box,
    boxes: readonly BoxBuilding[],
    polys: readonly PolyBuilding[],
    hf: Pick<Heightfield, 'height'> & { snapshot?: () => HeightfieldSnapshot },
    options?: BoxGridSourceOptions,
    yieldSlice?: () => Promise<void>,
  ): Promise<void> {
    const resolvedYield = yieldSlice ?? (() => yieldFrameWork(3));
    if (
      typeof Worker !== 'function' ||
      typeof hf.snapshot !== 'function' ||
      boxes.length + polys.length < WORKER_MIN_BUILDINGS
    ) {
      return this.registerBoxGridSourceAsync(
        id,
        bounds,
        boxes,
        polys,
        (x, z) => hf.height(x, z),
        options,
        resolvedYield,
      );
    }

    const clearGen = this.clearGen;
    const gen = this.bumpSourceGen(id);
    const isCancelled = () => this.clearGen !== clearGen || this.sourceGen.get(id) !== gen;

    const packedInput = await packBoxGridInputCooperative(
      bounds,
      boxes,
      polys,
      options,
      resolvedYield,
      isCancelled,
    );
    if (!packedInput || isCancelled()) return;

    const outcome = await runBoxGridWorker(
      packedInput,
      hf.snapshot(),
      isCancelled,
      (cancel) => {
        this.activeCancel.set(id, cancel);
        return () => {
          if (this.activeCancel.get(id) === cancel) this.activeCancel.delete(id);
        };
      },
    );

    if (outcome.status === 'cancelled' || isCancelled()) return;
    if (outcome.status === 'ok') {
      this.registerPackedBoxGridSource(id, outcome.result);
      return;
    }

    // Worker construction / CSP / runtime failure: fall back seamlessly to cooperative main-thread build.
    await this.registerBoxGridSourceAsync(
      id,
      bounds,
      boxes,
      polys,
      (x, z) => hf.height(x, z),
      options,
      resolvedYield,
    );
  }

  registerPrimitiveSource(id: string, primitives: readonly ColliderPrimitive[]): void {
    this.bumpSourceGen(id);
    if (!primitives.length) {
      if (this.sources.delete(id)) this.rebuildList();
      return;
    }
    const src = new PrimitiveColliderSource(id, primitives);
    this.sources.set(id, src);
    this.rebuildList();
  }

  unregisterSource(id: string): void {
    this.bumpSourceGen(id);
    if (this.sources.delete(id)) {
      this.rebuildList();
    }
  }

  clear(): void {
    this.clearGen++;
    this.sourceGen.clear();
    this.sources.clear();
    this.sourceList = [];
    if (this.activeCancel.size > 0) {
      const cancels = Array.from(this.activeCancel.values());
      this.activeCancel.clear();
      for (const cancel of cancels) cancel();
    }
  }

  resolveSphere(pos: Vec3Like, radius: number, opts?: SphereCollisionOptions): SphereCollisionResult {
    const rx = Math.max(0.1, radius);
    const ry = Math.max(0.1, opts?.verticalRadius ?? rx);
    const maxIter = Math.max(1, Math.min(8, opts?.maxIterations ?? 4));

    const startX = pos.x;
    const startY = pos.y;
    const startZ = pos.z;

    let hit = false;
    let hitSide = false;
    let hitTop = false;
    let hitBottom = false;
    let accNx = 0;
    let accNy = 0;
    let accNz = 0;
    let roofY = -Infinity;

    const best = this.scratchBest;
    const probe = this.scratchProbe;
    const sources = this.sourceList;

    for (let iter = 0; iter < maxIter; iter++) {
      best.hit = false;
      best.penMag = 0;
      for (let s = 0; s < sources.length; s++) {
        sources[s].findDeepestContact(pos.x, pos.y, pos.z, rx, ry, best, probe);
      }
      if (!best.hit || best.penMag < 1e-4) break;

      // Tiny bias (+2 cm) avoids floating-point re-penetration on subsequent frames.
      const scale = (best.penMag + 0.02) / best.penMag;
      pos.x += best.pushX * scale;
      pos.y += best.pushY * scale;
      pos.z += best.pushZ * scale;

      hit = true;
      if (best.face === 'top') {
        hitTop = true;
        if (best.roofY > roofY) roofY = best.roofY;
      } else if (best.face === 'bottom') {
        hitBottom = true;
      } else {
        hitSide = true;
      }
      accNx += best.nx * best.penMag;
      accNy += best.ny * best.penMag;
      accNz += best.nz * best.penMag;
    }

    const pushX = pos.x - startX;
    const pushY = pos.y - startY;
    const pushZ = pos.z - startZ;
    const penetration = Math.hypot(pushX, pushY, pushZ);
    const nLen = Math.hypot(accNx, accNy, accNz);
    return {
      hit,
      hitSide,
      hitTop,
      hitBottom,
      nx: nLen > 1e-6 ? accNx / nLen : 0,
      ny: nLen > 1e-6 ? accNy / nLen : 0,
      nz: nLen > 1e-6 ? accNz / nLen : 0,
      penetration,
      pushX,
      pushY,
      pushZ,
      roofY,
    };
  }

  /**
   * Sub-stepped swept sphere resolution from `from` to `to` (mutating `to` in-place),
   * preventing fast eagles or airliners from tunneling through thin walls or towers.
   */
  sweepSphere(from: Vec3Like, to: Vec3Like, radius: number, opts?: SphereCollisionOptions): SphereCollisionResult {
    const rx = Math.max(0.1, radius);
    const ry = Math.max(0.1, opts?.verticalRadius ?? rx);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const moveRatio = Math.hypot(dx / rx, dy / ry, dz / rx);
    const steps = clamp(Math.ceil(moveRatio / 0.72), 1, 8);

    if (steps === 1) {
      return this.resolveSphere(to, rx, opts);
    }

    const targetX = to.x;
    const targetY = to.y;
    const targetZ = to.z;
    const stepX = dx / steps;
    const stepY = dy / steps;
    const stepZ = dz / steps;

    const cur = { x: from.x, y: from.y, z: from.z };
    let hit = false;
    let hitSide = false;
    let hitTop = false;
    let hitBottom = false;
    let accNx = 0;
    let accNy = 0;
    let accNz = 0;
    let roofY = -Infinity;

    for (let i = 0; i < steps; i++) {
      cur.x += stepX;
      cur.y += stepY;
      cur.z += stepZ;
      const res = this.resolveSphere(cur, rx, opts);
      if (res.hit) {
        hit = true;
        if (res.hitSide) hitSide = true;
        if (res.hitTop) {
          hitTop = true;
          if (res.roofY > roofY) roofY = res.roofY;
        }
        if (res.hitBottom) hitBottom = true;
        accNx += res.nx * Math.max(0.1, res.penetration);
        accNy += res.ny * Math.max(0.1, res.penetration);
        accNz += res.nz * Math.max(0.1, res.penetration);
      }
    }

    to.x = cur.x;
    to.y = cur.y;
    to.z = cur.z;
    const pushX = to.x - targetX;
    const pushY = to.y - targetY;
    const pushZ = to.z - targetZ;
    const nLen = Math.hypot(accNx, accNy, accNz);
    return {
      hit,
      hitSide,
      hitTop,
      hitBottom,
      nx: nLen > 1e-6 ? accNx / nLen : 0,
      ny: nLen > 1e-6 ? accNy / nLen : 0,
      nz: nLen > 1e-6 ? accNz / nLen : 0,
      penetration: Math.hypot(pushX, pushY, pushZ),
      pushX,
      pushY,
      pushZ,
      roofY,
    };
  }

  /**
   * Spring-arm segment query from subject (`from`) to ideal chase camera (`to`).
   * Returns the earliest building obstruction so chase cameras pull in cleanly instead of clipping walls.
   */
  raycastSpringArm(from: Vec3Like, to: Vec3Like, probeRadius = 0.85): SpringArmHit {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) {
      return { hit: false, t: 1, x: to.x, y: to.y, z: to.z, nx: 0, ny: 0, nz: 0 };
    }
    const pad = Math.max(0.1, probeRadius);
    const best: InternalRayHit = { hit: false, t: 1, nx: 0, ny: 1, nz: 0 };
    const probe: InternalRayHit = { hit: false, t: 1, nx: 0, ny: 1, nz: 0 };
    const sources = this.sourceList;
    for (let i = 0; i < sources.length; i++) {
      sources[i].raycast(from.x, from.y, from.z, dx, dy, dz, pad, best, probe);
    }
    if (!best.hit) {
      return { hit: false, t: 1, x: to.x, y: to.y, z: to.z, nx: 0, ny: 0, nz: 0 };
    }
    return {
      hit: true,
      t: best.t,
      x: from.x + dx * best.t,
      y: from.y + dy * best.t,
      z: from.z + dz * best.t,
      nx: best.nx,
      ny: best.ny,
      nz: best.nz,
    };
  }

  roofHeightAt(x: number, z: number, radius = 0.75, maxRefY = Infinity): number | null {
    let best = -Infinity;
    const r = Math.max(0, radius);
    const sources = this.sourceList;
    for (let i = 0; i < sources.length; i++) {
      best = sources[i].roofHeightAt(x, z, r, maxRefY, best);
    }
    return best > -Infinity ? best : null;
  }
}

export function createBuildingColliderWorld(): BuildingColliderWorld {
  return new BuildingColliderWorld();
}
