import * as THREE from 'three';
import type { ColliderAabb, ColliderPrimitive } from './building-collider.ts';
import type { SacredBuilding } from '../kansai/sacred-models.ts';
import { SACRED } from '../kansai/sacred-models.ts';
import type { CompiledTile } from '../kansai/tile-compiler.ts';
import { tileMetresPerDegree } from '../kansai/coordinates.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, toLocal } from './geo.ts';
import { OUTLINES } from './landmark-outlines.ts';
import { at, centroid, dominantAngle, frame, localBounds, ringOf } from './landmark-kit.ts';
import { ATC_TOWERS, isKansaiAirport } from './airports-data.ts';
import { hasFrameBudget, yieldFrameWork } from './task-yield.ts';

/** Exact multi-stage collision primitives for Kyoto Tower (matches kyoto-tower.ts geometry). */
export function kyotoTowerColliders(pos: { x: number; y: number; z: number }): ColliderPrimitive[] {
  const { x, y, z } = pos;
  return [
    // Hotel podium (49 x 36 x 30.7 m)
    { kind: 'aabb', minX: x - 24.7, maxX: x + 24.7, minZ: z - 18.2, maxZ: z + 18.2, minY: y - 2, maxY: y + 30.8 },
    // Flared roof lounge bowl (30.7..39.3 m)
    { kind: 'cylinder', x, z, r: 16.5, yBase: y + 30.6, yTop: y + 39.4 },
    // Lower white monocoque tower shaft (39..62 m)
    { kind: 'cylinder', x, z, r: 6.4, yBase: y + 38.8, yTop: y + 62 },
    // Upper tapered white shaft (62..96 m)
    { kind: 'cylinder', x, z, r: 4.8, yBase: y + 62, yTop: y + 96 },
    // Observation deck cage & glazed drum (95.4..105.3 m)
    { kind: 'cylinder', x, z, r: 12.8, yBase: y + 95.3, yTop: y + 105.4, elevated: true },
    // Neck cylinder (105..112.7 m)
    { kind: 'cylinder', x, z, r: 4.0, yBase: y + 104.8, yTop: y + 112.8 },
    // Upper red/white mast & antenna needle (112.7..131.0 m)
    { kind: 'cylinder', x, z, r: 1.5, yBase: y + 112.5, yTop: y + 131.2 },
  ];
}

/** Heian Shrine Great Torii: two pillars + elevated kasagi lintel so eagles can fly right underneath! */
export function heianToriiColliders(pos: { x: number; y: number; z: number }): ColliderPrimitive[] {
  const { x, y, z } = pos;
  return [
    { kind: 'cylinder', x: x - 9.1, z, r: 2.1, yBase: y - 1, yTop: y + 22.5 },
    { kind: 'cylinder', x: x + 9.1, z, r: 2.1, yBase: y - 1, yTop: y + 22.5 },
    {
      kind: 'aabb',
      minX: x - 17.0,
      maxX: x + 17.0,
      minZ: z - 1.8,
      maxZ: z + 1.8,
      minY: y + 16.4,
      maxY: y + 24.4,
      elevated: true,
    },
  ];
}

/** Exact stepped 3-tier OBB + Kintetsu Wing polygon colliders for Abeno Harukas (300 m). */
export function abenoHarukasColliders(ground: (x: number, z: number) => number): ColliderPrimitive[] {
  const towerRing = ringOf(OUTLINES.harukasTower);
  const c = centroid(towerRing);
  const gy = ground(c.x, c.z);
  const angle = 0.279;
  const f = frame(c.x, c.z, gy, angle);
  const box = localBounds(f, towerRing);
  const x1 = box.x1 - 1;
  const z1 = box.z1 - 1;
  const x0 = box.x0 + 2;
  const z0 = box.z0 + 2;

  const makeTier = (lx0: number, lz0: number, y0: number, y1: number): ColliderPrimitive => {
    const midX = (lx0 + x1) * 0.5;
    const midZ = (lz0 + z1) * 0.5;
    const world = at(f, midX, 0, midZ);
    return {
      kind: 'obb',
      x: world[0],
      z: world[2],
      hx: Math.max(1, (x1 - lx0) * 0.5),
      hz: Math.max(1, (z1 - lz0) * 0.5),
      angle,
      yBase: gy + y0 - (y0 === 0 ? 2 : 0),
      yTop: gy + y1,
    };
  };

  const wing = ringOf(OUTLINES.harukasWing);
  const wc = centroid(wing);
  const wy = ground(wc.x, wc.z);
  const wingRing = new Float32Array(wing.length * 2);
  for (let i = 0; i < wing.length; i++) {
    wingRing[i * 2] = wing[i].x;
    wingRing[i * 2 + 1] = wing[i].z;
  }

  return [
    makeTier(x0, z0, 0, 61),
    makeTier(x0 + 17, z0 + 15, 61, 157),
    makeTier(x0 + 34, z0 + 31, 157, 303.5),
    { kind: 'poly', ring: wingRing, yBase: wy - 2, yTop: wy + 44 },
  ];
}

/** Exact multi-tier colliders for Tsutenkaku Tower (108 m), preserving open archways at street level. */
export function tsutenkakuColliders(ground: (x: number, z: number) => number): ColliderPrimitive[] {
  const ring = ringOf(OUTLINES.tsutenkaku);
  const c = centroid(ring);
  const gy = ground(c.x, c.z);
  const angle = dominantAngle(ring);
  const f = frame(c.x, c.z, gy, angle);
  const b = localBounds(f, ring);
  const half = Math.max(5, Math.min(b.x1 - b.x0, b.z1 - b.z0) * 0.5 - 0.5);
  const leg = 3.8;
  const out: ColliderPrimitive[] = [];

  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const lx = sx * (half - leg * 0.5);
      const lz = sz * (half - leg * 0.5);
      const w = at(f, lx, 0, lz);
      out.push({ kind: 'obb', x: w[0], z: w[2], hx: leg * 0.5, hz: leg * 0.5, angle, yBase: gy - 1, yTop: gy + 15.2 });
    }
  }
  out.push(
    { kind: 'obb', x: c.x, z: c.z, hx: half, hz: half, angle, yBase: gy + 14.5, yTop: gy + 21.2, elevated: true },
    { kind: 'obb', x: c.x, z: c.z, hx: 7.4, hz: 7.4, angle, yBase: gy + 21, yTop: gy + 84 },
    { kind: 'cylinder', x: c.x, z: c.z, r: 9.2, yBase: gy + 84, yTop: gy + 95.5, elevated: true },
    { kind: 'cylinder', x: c.x, z: c.z, r: 4.5, yBase: gy + 95, yTop: gy + 108.5 },
  );
  return out;
}

/** Airport ATC control towers (Kansai-only when `opts.kansaiOnly` is true, else all 11 nationwide), clear of all runways. */
export function atcTowerColliders(
  ground: (x: number, z: number) => number,
  opts?: { kansaiOnly?: boolean },
): ColliderPrimitive[] {
  const towers = opts?.kansaiOnly ? ATC_TOWERS.filter((t) => isKansaiAirport(t.id)) : ATC_TOWERS;
  return towers.map((t) => {
    const p = toLocal(t.lat, t.lon);
    const gy = ground(p.x, p.z);
    return { kind: 'cylinder', x: p.x, z: p.z, r: 9.5, yBase: gy - 2, yTop: gy + t.height };
  });
}

/** Convert procedural shrines, temples, pagodas, and torii gates into accurate 3D colliders. */
export function sacredBuildingColliders(
  sites: readonly SacredBuilding[],
  ground: (x: number, z: number) => number,
): ColliderPrimitive[] {
  const out: ColliderPrimitive[] = [];
  for (const s of sites) {
    const gy = ground(s.x, s.z);
    if (s.kind === SACRED.torii || s.kind === SACRED.toriiStone) {
      const span = Math.max(2.6, s.w);
      const h = Math.max(3.5, s.h);
      const c = Math.cos(s.angle);
      const sn = Math.sin(s.angle);
      const halfSpan = span * 0.36;
      const pR = Math.max(0.35, Math.min(1.2, span * 0.08));
      out.push(
        { kind: 'cylinder', x: s.x - c * halfSpan, z: s.z - sn * halfSpan, r: pR, yBase: gy - 1, yTop: gy + h * 0.92 },
        { kind: 'cylinder', x: s.x + c * halfSpan, z: s.z + sn * halfSpan, r: pR, yBase: gy - 1, yTop: gy + h * 0.92 },
        {
          kind: 'obb',
          x: s.x,
          z: s.z,
          hx: span * 0.58,
          hz: Math.max(0.6, pR * 1.4),
          angle: s.angle,
          yBase: gy + h * 0.72,
          yTop: gy + h * 1.04,
          elevated: true,
        },
      );
      continue;
    }
    const roofExtra = s.kind === SACRED.pagoda ? 0 : Math.min(4.5, Math.min(s.w, s.d) * 0.12);
    out.push({
      kind: 'obb',
      x: s.x,
      z: s.z,
      hx: Math.max(1, s.w * 0.5),
      hz: Math.max(1, s.d * 0.5),
      angle: s.angle,
      yBase: gy - 2,
      yTop: gy + Math.max(2.5, s.h + roofExtra),
    });
  }
  return out;
}

/** Extract per-building world AABBs from a compiled regional z16 street tile (skipping ground ID 0). */
export function extractSurveyedStreetColliders(tile: CompiledTile): ColliderPrimitive[] {
  const g = tile.geometry;
  if (!g || !g.positions.length || !g.ids.length) return [];

  const [mx, my] = tileMetresPerDegree(tile.center[1]);
  const origin = toLocal(tile.center[1], tile.center[0]);
  const sx = M_PER_DEG_LON / mx;
  const sz = M_PER_DEG_LAT / my;

  // Match streetMesh transform: rotation.x = -PI/2, scale(sx, sz, 1), position(origin.x, 0, origin.z).
  // (x, y, z) local -> world: wx = origin.x + x * sx, wy = z, wz = origin.z - y * sz
  const boxes = new Map<number, [number, number, number, number, number, number]>();
  const pos = g.positions;
  const ids = g.ids;
  const vertCount = ids.length;
  for (let i = 0; i < vertCount; i++) {
    const id = ids[i];
    if (id === 0) break; // Ground vertices follow all building vertices.
    const o = i * 3;
    const wx = origin.x + pos[o] * sx;
    const wz = origin.z - pos[o + 1] * sz;
    const wy = pos[o + 2];
    let b = boxes.get(id);
    if (!b) {
      b = [wx, wy, wz, wx, wy, wz];
      boxes.set(id, b);
    } else {
      if (wx < b[0]) b[0] = wx;
      if (wy < b[1]) b[1] = wy;
      if (wz < b[2]) b[2] = wz;
      if (wx > b[3]) b[3] = wx;
      if (wy > b[4]) b[4] = wy;
      if (wz > b[5]) b[5] = wz;
    }
  }

  const out: ColliderPrimitive[] = [];
  for (const b of boxes.values()) {
    if (b[3] - b[0] < 0.8 || b[5] - b[2] < 0.8 || b[4] - b[1] < 1.2) continue;
    out.push({ kind: 'aabb', minX: b[0], minY: b[1] - 1, minZ: b[2], maxX: b[3], maxY: b[4], maxZ: b[5] });
  }
  return out;
}

export interface MeshVoxelExtractOptions {
  /** Horizontal voxel cell size in metres (default 6). */
  cellXZ?: number;
  /** Vertical voxel layer thickness in metres (default 6). */
  cellY?: number;
  /** Ignore flat ground/plaza meshes whose total height is below this threshold (default 2.2 m). */
  minHeight?: number;
  /** Optional material/mesh name pattern to skip (e.g. plazas, ground slabs, water). */
  skipNamePattern?: RegExp;
  /** Optional bounding predicate to exclude points (e.g. skip kyotoTower / heianTorii handled by exact primitives). */
  excludePoint?: (x: number, z: number) => boolean;
}

export type MeshVoxelColliderOptions = MeshVoxelExtractOptions;

const COLLIDER_ASYNC_SLICE_MS = 3;

function shouldYieldColliderSlice(sliceStart: number): boolean {
  const elapsed = performance.now() - sliceStart;
  return elapsed >= COLLIDER_ASYNC_SLICE_MS || !hasFrameBudget(elapsed);
}

/**
 * Voxelize an arbitrary Three.js Object3D (glTF landmark, Kyoto Station, Osaka/Kyoto clusters)
 * into merged tight world-space AABBs so arches, twin towers, courtyards, and setbacks keep
 * their real navigable voids instead of collapsing into one giant bounding box.
 */
export function extractMeshVoxelColliders(
  root: THREE.Object3D,
  opts: MeshVoxelExtractOptions = {},
): ColliderPrimitive[] {
  const cellXZ = Math.max(2, opts.cellXZ ?? 6);
  const cellY = Math.max(2, opts.cellY ?? 6);
  const minHeight = opts.minHeight ?? 2.2;
  const skipRe = opts.skipNamePattern;
  const excludePt = opts.excludePoint;

  root.updateMatrixWorld(true);

  const directBoxes: ColliderAabb[] = [];
  // [minX, minY, minZ, maxX, maxY, maxZ, flags] where bit 1 = hasTop (+ny), bit 2 = hasBot (-ny), bit 4 = hasWall
  const cells = new Map<string, [number, number, number, number, number, number, number]>();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const nrm = new THREE.Vector3();

  const stampPoint = (x: number, y: number, z: number, flag: number) => {
    if (excludePt && excludePt(x, z)) return;
    const gx = Math.floor(x / cellXZ);
    const gy = Math.floor(y / cellY);
    const gz = Math.floor(z / cellXZ);
    const key = `${gx},${gy},${gz}`;
    let box = cells.get(key);
    if (!box) {
      box = [x, y, z, x, y, z, flag];
      cells.set(key, box);
    } else {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (z < box[2]) box[2] = z;
      if (x > box[3]) box[3] = x;
      if (y > box[4]) box[4] = y;
      if (z > box[5]) box[5] = z;
      box[6] |= flag;
    }
  };

  const stampTriangleSurface = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, flag: number) => {
    const stepSize = Math.min(cellXZ, cellY) * 0.72;
    const d01 = p0.distanceTo(p1);
    const d12 = p1.distanceTo(p2);
    const d20 = p2.distanceTo(p0);
    const maxEdge = Math.max(d01, d12, d20);
    if (maxEdge <= stepSize) return;
    const n = Math.min(96, Math.ceil(maxEdge / stepSize));
    const interiorN = Math.min(32, n);
    if (n > interiorN) {
      for (let i = 1; i < n; i++) {
        const t = i / n;
        stampPoint(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t, p0.z + (p1.z - p0.z) * t, flag);
        stampPoint(p1.x + (p2.x - p1.x) * t, p1.y + (p2.y - p1.y) * t, p1.z + (p2.z - p1.z) * t, flag);
        stampPoint(p2.x + (p0.x - p2.x) * t, p2.y + (p0.y - p2.y) * t, p2.z + (p0.z - p2.z) * t, flag);
      }
    }
    for (let i = 0; i <= interiorN; i++) {
      const u = i / interiorN;
      for (let j = 0; j <= interiorN - i; j++) {
        const v = j / interiorN;
        const w = 1 - u - v;
        stampPoint(
          p0.x * w + p1.x * u + p2.x * v,
          p0.y * w + p1.y * u + p2.y * v,
          p0.z * w + p1.z * u + p2.z * v,
          flag,
        );
      }
    }
  };

  let rootMinY = Infinity;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geo = mesh.geometry;
    if (!geo?.getAttribute('position')) return;
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (geo.boundingBox) {
      const wb = geo.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
      if (wb.min.y < rootMinY) rootMinY = wb.min.y;
    }
  });

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (skipRe) {
      if (skipRe.test(mesh.name)) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (mats.some((m) => m && skipRe.test(m.name))) return;
    }
    const geo = mesh.geometry;
    const pos = geo?.getAttribute('position');
    if (!pos || pos.count < 3) return;

    // Quick height check in world space to skip flat ground sheets / plazas.
    if (!geo.boundingBox) geo.computeBoundingBox();
    const bb = geo.boundingBox;
    let worldBb: THREE.Box3 | null = null;
    if (bb) {
      worldBb = bb.clone().applyMatrix4(mesh.matrixWorld);
      if (worldBb.max.y - worldBb.min.y < minHeight) return;
    }

    // Simple single-volume box/prism sub-meshes (<= 24 verts / <= 12 tris, e.g. standalone tower shafts or skybridges)
    // become one exact solid AABB directly (preserving solid interiors and zero wasted voxels).
    const index = geo.getIndex();
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    if (worldBb && triCount <= 16 && (!excludePt || !excludePt((worldBb.min.x + worldBb.max.x) * 0.5, (worldBb.min.z + worldBb.max.z) * 0.5))) {
      const spanX = worldBb.max.x - worldBb.min.x;
      const spanZ = worldBb.max.z - worldBb.min.z;
      if (spanX >= 0.4 && spanZ >= 0.4 && spanX <= 120 && spanZ <= 120) {
        const isElevated = Number.isFinite(rootMinY) && worldBb.min.y > rootMinY + 3.5;
        directBoxes.push({
          kind: 'aabb',
          minX: worldBb.min.x,
          minY: worldBb.min.y,
          minZ: worldBb.min.z,
          maxX: worldBb.max.x,
          maxY: worldBb.max.y,
          maxZ: worldBb.max.z,
          ...(isElevated ? { elevated: true } : {}),
        });
        return;
      }
    }

    const mat = mesh.matrixWorld;
    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(mat);
      b.fromBufferAttribute(pos, i1).applyMatrix4(mat);
      c.fromBufferAttribute(pos, i2).applyMatrix4(mat);
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      nrm.crossVectors(ab, ac);
      const nLen = nrm.length();
      const ny = nLen > 1e-8 ? nrm.y / nLen : 0;
      const flag = ny > 0.35 ? 1 : ny < -0.35 ? 2 : 4;

      stampPoint(a.x, a.y, a.z, flag);
      stampPoint(b.x, b.y, b.z, flag);
      stampPoint(c.x, c.y, c.z, flag);
      stampPoint((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3, flag);
      stampTriangleSurface(a, b, c, flag);
    }
  });

  if (!cells.size) return directBoxes;

  // Merge vertically contiguous voxel columns sharing the same (gx, gz) footprint, and also bridge
  // hollow shell interiors (bottom-facing ceiling slab below an upward-facing roof slab) while preserving
  // true navigable archways / skybridge voids (upward ground below downward ceiling stays open!).
  const byColumn = new Map<string, { gy: number; box: [number, number, number, number, number, number, number] }[]>();
  for (const [key, box] of cells) {
    const [gxStr, gyStr, gzStr] = key.split(',');
    const colKey = `${gxStr},${gzStr}`;
    let list = byColumn.get(colKey);
    if (!list) {
      list = [];
      byColumn.set(colKey, list);
    }
    list.push({ gy: Number(gyStr), box });
  }

  const out: ColliderAabb[] = [...directBoxes];
  for (const col of byColumn.values()) {
    col.sort((u, v) => u.gy - v.gy);
    let runMinX = col[0].box[0];
    let runMinY = col[0].box[1];
    let runMinZ = col[0].box[2];
    let runMaxX = col[0].box[3];
    let runMaxY = col[0].box[4];
    let runMaxZ = col[0].box[5];
    let prevFlags = col[0].box[6];
    let prevGy = col[0].gy;
    let firstRun = true;

    const flush = (isElevated: boolean) => {
      // Pad ultra-thin walls slightly (min 1.2 m thickness) so solid facades never feel paper-thin.
      const padX = Math.max(0, 0.6 - (runMaxX - runMinX) * 0.5);
      const padZ = Math.max(0, 0.6 - (runMaxZ - runMinZ) * 0.5);
      const padY = Math.max(0, 0.4 - (runMaxY - runMinY) * 0.5);
      const elevated = isElevated || (Number.isFinite(rootMinY) && runMinY > rootMinY + 3.5);
      out.push({
        kind: 'aabb',
        minX: runMinX - padX,
        minY: runMinY - padY,
        minZ: runMinZ - padZ,
        maxX: runMaxX + padX,
        maxY: runMaxY + padY,
        maxZ: runMaxZ + padZ,
        ...(elevated ? { elevated: true } : {}),
      });
    };

    for (let i = 1; i < col.length; i++) {
      const cur = col[i];
      const curFlags = cur.box[6];
      // Merge adjacent cells OR fill hollow solid interior spanning from a downward bottom face to an upward roof face.
      const isSolidInterior = (prevFlags & 2) !== 0 && (prevFlags & 1) === 0 && (curFlags & 1) !== 0;
      if (cur.gy === prevGy + 1 || isSolidInterior) {
        if (cur.box[0] < runMinX) runMinX = cur.box[0];
        if (cur.box[1] < runMinY) runMinY = cur.box[1];
        if (cur.box[2] < runMinZ) runMinZ = cur.box[2];
        if (cur.box[3] > runMaxX) runMaxX = cur.box[3];
        if (cur.box[4] > runMaxY) runMaxY = cur.box[4];
        if (cur.box[5] > runMaxZ) runMaxZ = cur.box[5];
        prevGy = cur.gy;
        prevFlags = curFlags;
      } else {
        flush(!firstRun);
        firstRun = false;
        runMinX = cur.box[0];
        runMinY = cur.box[1];
        runMinZ = cur.box[2];
        runMaxX = cur.box[3];
        runMaxY = cur.box[4];
        runMaxZ = cur.box[5];
        prevGy = cur.gy;
        prevFlags = curFlags;
      }
    }
    flush(!firstRun);
  }
  return out;
}

/**
 * Cooperative async version of `extractMeshVoxelColliders` that yields across meshes,
 * triangle voxelization loops, and vertical column merging (`<= 3 ms` budget per slice)
 * while producing 100% identical `ColliderPrimitive[]` output.
 */
export async function extractMeshVoxelCollidersAsync(
  root: THREE.Object3D,
  options: MeshVoxelColliderOptions & { yieldSlice?: () => Promise<void> } = {},
): Promise<ColliderPrimitive[]> {
  const cellXZ = Math.max(2, options.cellXZ ?? 6);
  const cellY = Math.max(2, options.cellY ?? 6);
  const minHeight = options.minHeight ?? 2.2;
  const skipRe = options.skipNamePattern;
  const excludePt = options.excludePoint;
  const yieldSlice = options.yieldSlice ?? (() => yieldFrameWork(3));

  root.updateMatrixWorld(true);

  const directBoxes: ColliderAabb[] = [];
  const cells = new Map<string, [number, number, number, number, number, number, number]>();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const nrm = new THREE.Vector3();

  const stampPoint = (x: number, y: number, z: number, flag: number) => {
    if (excludePt && excludePt(x, z)) return;
    const gx = Math.floor(x / cellXZ);
    const gy = Math.floor(y / cellY);
    const gz = Math.floor(z / cellXZ);
    const key = `${gx},${gy},${gz}`;
    let box = cells.get(key);
    if (!box) {
      box = [x, y, z, x, y, z, flag];
      cells.set(key, box);
    } else {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (z < box[2]) box[2] = z;
      if (x > box[3]) box[3] = x;
      if (y > box[4]) box[4] = y;
      if (z > box[5]) box[5] = z;
      box[6] |= flag;
    }
  };

  const stampTriangleSurface = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, flag: number) => {
    const stepSize = Math.min(cellXZ, cellY) * 0.72;
    const d01 = p0.distanceTo(p1);
    const d12 = p1.distanceTo(p2);
    const d20 = p2.distanceTo(p0);
    const maxEdge = Math.max(d01, d12, d20);
    if (maxEdge <= stepSize) return;
    const n = Math.min(96, Math.ceil(maxEdge / stepSize));
    const interiorN = Math.min(32, n);
    if (n > interiorN) {
      for (let i = 1; i < n; i++) {
        const t = i / n;
        stampPoint(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t, p0.z + (p1.z - p0.z) * t, flag);
        stampPoint(p1.x + (p2.x - p1.x) * t, p1.y + (p2.y - p1.y) * t, p1.z + (p2.z - p1.z) * t, flag);
        stampPoint(p2.x + (p0.x - p2.x) * t, p2.y + (p0.y - p2.y) * t, p2.z + (p0.z - p2.z) * t, flag);
      }
    }
    for (let i = 0; i <= interiorN; i++) {
      const u = i / interiorN;
      for (let j = 0; j <= interiorN - i; j++) {
        const v = j / interiorN;
        const w = 1 - u - v;
        stampPoint(
          p0.x * w + p1.x * u + p2.x * v,
          p0.y * w + p1.y * u + p2.y * v,
          p0.z * w + p1.z * u + p2.z * v,
          flag,
        );
      }
    }
  };

  const meshes: THREE.Mesh[] = [];
  let rootMinY = Infinity;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    meshes.push(mesh);
    const geo = mesh.geometry;
    if (!geo?.getAttribute('position')) return;
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (geo.boundingBox) {
      const wb = geo.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
      if (wb.min.y < rootMinY) rootMinY = wb.min.y;
    }
  });

  let sliceStart = performance.now();
  let yielded = false;

  for (let mi = 0; mi < meshes.length; mi++) {
    const mesh = meshes[mi];
    if (skipRe) {
      if (skipRe.test(mesh.name)) continue;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (mats.some((m) => m && skipRe.test(m.name))) continue;
    }
    const geo = mesh.geometry;
    const pos = geo?.getAttribute('position');
    if (!pos || pos.count < 3) continue;

    if (!geo.boundingBox) geo.computeBoundingBox();
    const bb = geo.boundingBox;
    let worldBb: THREE.Box3 | null = null;
    if (bb) {
      worldBb = bb.clone().applyMatrix4(mesh.matrixWorld);
      if (worldBb.max.y - worldBb.min.y < minHeight) continue;
    }

    const index = geo.getIndex();
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    if (worldBb && triCount <= 16 && (!excludePt || !excludePt((worldBb.min.x + worldBb.max.x) * 0.5, (worldBb.min.z + worldBb.max.z) * 0.5))) {
      const spanX = worldBb.max.x - worldBb.min.x;
      const spanZ = worldBb.max.z - worldBb.min.z;
      if (spanX >= 0.4 && spanZ >= 0.4 && spanX <= 120 && spanZ <= 120) {
        const isElevated = Number.isFinite(rootMinY) && worldBb.min.y > rootMinY + 3.5;
        directBoxes.push({
          kind: 'aabb',
          minX: worldBb.min.x,
          minY: worldBb.min.y,
          minZ: worldBb.min.z,
          maxX: worldBb.max.x,
          maxY: worldBb.max.y,
          maxZ: worldBb.max.z,
          ...(isElevated ? { elevated: true } : {}),
        });
        if (shouldYieldColliderSlice(sliceStart)) {
          await yieldSlice();
          yielded = true;
          sliceStart = performance.now();
        }
        continue;
      }
    }

    const mat = mesh.matrixWorld;
    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(mat);
      b.fromBufferAttribute(pos, i1).applyMatrix4(mat);
      c.fromBufferAttribute(pos, i2).applyMatrix4(mat);
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      nrm.crossVectors(ab, ac);
      const nLen = nrm.length();
      const ny = nLen > 1e-8 ? nrm.y / nLen : 0;
      const flag = ny > 0.35 ? 1 : ny < -0.35 ? 2 : 4;

      stampPoint(a.x, a.y, a.z, flag);
      stampPoint(b.x, b.y, b.z, flag);
      stampPoint(c.x, c.y, c.z, flag);
      stampPoint((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3, flag);
      stampTriangleSurface(a, b, c, flag);

      if ((t & 31) === 31 && shouldYieldColliderSlice(sliceStart)) {
        await yieldSlice();
        yielded = true;
        sliceStart = performance.now();
      }
    }

    if (shouldYieldColliderSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  if (!yielded && meshes.length > 0) {
    await yieldSlice();
    yielded = true;
    sliceStart = performance.now();
  }

  if (!cells.size) return directBoxes;

  const byColumn = new Map<string, { gy: number; box: [number, number, number, number, number, number, number] }[]>();
  let cellIdx = 0;
  for (const [key, box] of cells) {
    const [gxStr, gyStr, gzStr] = key.split(',');
    const colKey = `${gxStr},${gzStr}`;
    let list = byColumn.get(colKey);
    if (!list) {
      list = [];
      byColumn.set(colKey, list);
    }
    list.push({ gy: Number(gyStr), box });
    if ((++cellIdx & 511) === 0 && shouldYieldColliderSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }

  const out: ColliderAabb[] = [...directBoxes];
  let colIdx = 0;
  for (const col of byColumn.values()) {
    col.sort((u, v) => u.gy - v.gy);
    let runMinX = col[0].box[0];
    let runMinY = col[0].box[1];
    let runMinZ = col[0].box[2];
    let runMaxX = col[0].box[3];
    let runMaxY = col[0].box[4];
    let runMaxZ = col[0].box[5];
    let prevFlags = col[0].box[6];
    let prevGy = col[0].gy;
    let firstRun = true;

    const flush = (isElevated: boolean) => {
      const padX = Math.max(0, 0.6 - (runMaxX - runMinX) * 0.5);
      const padZ = Math.max(0, 0.6 - (runMaxZ - runMinZ) * 0.5);
      const padY = Math.max(0, 0.4 - (runMaxY - runMinY) * 0.5);
      const elevated = isElevated || (Number.isFinite(rootMinY) && runMinY > rootMinY + 3.5);
      out.push({
        kind: 'aabb',
        minX: runMinX - padX,
        minY: runMinY - padY,
        minZ: runMinZ - padZ,
        maxX: runMaxX + padX,
        maxY: runMaxY + padY,
        maxZ: runMaxZ + padZ,
        ...(elevated ? { elevated: true } : {}),
      });
    };

    for (let i = 1; i < col.length; i++) {
      const cur = col[i];
      const curFlags = cur.box[6];
      const isSolidInterior = (prevFlags & 2) !== 0 && (prevFlags & 1) === 0 && (curFlags & 1) !== 0;
      if (cur.gy === prevGy + 1 || isSolidInterior) {
        if (cur.box[0] < runMinX) runMinX = cur.box[0];
        if (cur.box[1] < runMinY) runMinY = cur.box[1];
        if (cur.box[2] < runMinZ) runMinZ = cur.box[2];
        if (cur.box[3] > runMaxX) runMaxX = cur.box[3];
        if (cur.box[4] > runMaxY) runMaxY = cur.box[4];
        if (cur.box[5] > runMaxZ) runMaxZ = cur.box[5];
        prevGy = cur.gy;
        prevFlags = curFlags;
      } else {
        flush(!firstRun);
        firstRun = false;
        runMinX = cur.box[0];
        runMinY = cur.box[1];
        runMinZ = cur.box[2];
        runMaxX = cur.box[3];
        runMaxY = cur.box[4];
        runMaxZ = cur.box[5];
        prevGy = cur.gy;
        prevFlags = curFlags;
      }
    }
    flush(!firstRun);
    if ((++colIdx & 255) === 0 && shouldYieldColliderSlice(sliceStart)) {
      await yieldSlice();
      yielded = true;
      sliceStart = performance.now();
    }
  }
  return out;
}
