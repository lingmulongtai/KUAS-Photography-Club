import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { toLocal } from '../geo.ts';
import { KAMO_BRIDGES, bridgeFrame, type Bridge } from '../bridges.ts';
import { LAKE_BRIDGES } from '../biwa-bridges-data.ts';
import { hasFrameBudget, yieldFrameWork } from '../task-yield.ts';
import { releaseObjectGeometriesOnUpload } from '../geometry-memory.ts';
import { RAIL_BALLAST } from '../rail-ballast.ts';
import type { Heightfield } from '../heightfield.ts';
import type { LineFeature } from '../lines-data.ts';
import type { KamoChannel } from '../kamo-channel.ts';
import type { TransportSpan } from '../transport-spans.ts';
import type { LinearRGB } from './voxel-types.ts';
import {
  DenseVoxelGrid,
  VoxelPalette,
  meshVoxelGrid,
  packVoxelColors,
  packVoxelNormals,
  voxelMeshToGeometry,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import {
  VOXEL_SHADE_GLSL,
  createVoxelMaterial,
  type VoxelLightRig,
  type VoxelPointLight,
} from './voxel-shader.ts';

/** Standard voxel module size for bridge railings, lamp posts, and seam grid lines (metres). */
export const BRIDGE_VOXEL_SIZE = 0.35;

export { KAMO_BRIDGES, bridgeFrame, type Bridge };

interface VoxelBufferAcc {
  positions: number[];
  normals: number[];
  colors: number[];
  voxels: number[];
  indices: number[];
}

function createBufferAcc(): VoxelBufferAcc {
  return { positions: [], normals: [], colors: [], voxels: [], indices: [] };
}

/**
 * Append a strictly horizontal, orthogonal axis-aligned voxel box in a rotated local frame
 * `(originX, originY, originZ)` rotated by `cos/sin` (angle in XZ plane, east toward south).
 * Every emitted face is strictly horizontal (`normal.y = ±1`) or strictly vertical (`normal.y = 0`).
 * Never emits sloped faces.
 */
function pushOrientedVoxelBox(
  acc: VoxelBufferAcc,
  ox: number,
  oy: number,
  oz: number,
  cosA: number,
  sinA: number,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: LinearRGB,
  voxelScale = BRIDGE_VOXEL_SIZE,
  aoTop = 1.0,
  aoSideTop = 0.94,
  aoSideBot = 0.72,
  aoBottom = 0.56,
  signedEmit = 0,
  skipBottom = false,
): void {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;

  // Local corner transform: local +x -> (cosA, 0, sinA), local +z -> (-sinA, 0, cosA)
  const tx = (lx: number, lz: number) => ox + lx * cosA - lz * sinA;
  const tz = (lx: number, lz: number) => oz + lx * sinA + lz * cosA;
  const nyBase = oy + cy;
  const y0 = nyBase - hy;
  const y1 = nyBase + hy;

  const invV = 1 / voxelScale;
  const uLen = sx * invV;
  const vLen = sy * invV;
  const wLen = sz * invV;

  const emitQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
    uv0: [number, number],
    uv1: [number, number],
    uv2: [number, number],
    uv3: [number, number],
    a0: number,
    a1: number,
    a2: number,
    a3: number,
  ) => {
    const base = acc.positions.length / 3;
    const pts = [p0, p1, p2, p3];
    const uvs = [uv0, uv1, uv2, uv3];
    const aos = [a0, a1, a2, a3];
    for (let i = 0; i < 4; i++) {
      acc.positions.push(pts[i][0], pts[i][1], pts[i][2]);
      acc.normals.push(n[0], n[1], n[2]);
      acc.colors.push(color[0], color[1], color[2]);
      acc.voxels.push(uvs[i][0], uvs[i][1], Math.max(0.38, Math.min(1.0, aos[i])), signedEmit);
    }
    acc.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  const x0 = cx - hx;
  const x1 = cx + hx;
  const z0 = cz - hz;
  const z1 = cz + hz;

  const b00: [number, number, number] = [tx(x0, z0), y0, tz(x0, z0)];
  const b10: [number, number, number] = [tx(x1, z0), y0, tz(x1, z0)];
  const b11: [number, number, number] = [tx(x1, z1), y0, tz(x1, z1)];
  const b01: [number, number, number] = [tx(x0, z1), y0, tz(x0, z1)];
  const t00: [number, number, number] = [tx(x0, z0), y1, tz(x0, z0)];
  const t10: [number, number, number] = [tx(x1, z0), y1, tz(x1, z0)];
  const t11: [number, number, number] = [tx(x1, z1), y1, tz(x1, z1)];
  const t01: [number, number, number] = [tx(x0, z1), y1, tz(x0, z1)];

  // Note: because local +X × local +Y = (cos,0,sin)×(0,1,0) = (-sin,0,cos) = +Z,
  // the local frame (X, Y, Z) is RIGHT-HANDED!
  // +Y (top): CCW looking from above (+Y) is t00 -> t01 -> t11 -> t10
  emitQuad(t00, t01, t11, t10, [0, 1, 0], [0, 0], [0, wLen], [uLen, wLen], [uLen, 0], aoTop, aoTop, aoTop, aoTop);
  // -Y (bottom): CCW looking from below (-Y) is b00 -> b10 -> b11 -> b01
  if (!skipBottom) {
    emitQuad(
      b00, b10, b11, b01, [0, -1, 0],
      [0, 0], [uLen, 0], [uLen, wLen], [0, wLen],
      aoBottom, aoBottom, aoBottom, aoBottom,
    );
  }
  // +X (east end): normal (cosA, 0, sinA), CCW looking from +X is b10 -> t10 -> t11 -> b11
  emitQuad(
    b10, t10, t11, b11, [cosA, 0, sinA],
    [0, 0], [0, vLen], [wLen, vLen], [wLen, 0],
    aoSideBot, aoSideTop, aoSideTop, aoSideBot,
  );
  // -X (west end): normal (-cosA, 0, -sinA), CCW looking from -X is b01 -> t01 -> t00 -> b00
  emitQuad(
    b01, t01, t00, b00, [-cosA, 0, -sinA],
    [0, 0], [0, vLen], [wLen, vLen], [wLen, 0],
    aoSideBot, aoSideTop, aoSideTop, aoSideBot,
  );
  // +Z (south side): normal (-sinA, 0, cosA), CCW looking from +Z is b11 -> t11 -> t01 -> b01
  emitQuad(
    b11, t11, t01, b01, [-sinA, 0, cosA],
    [0, 0], [0, vLen], [uLen, vLen], [uLen, 0],
    aoSideBot, aoSideTop, aoSideTop, aoSideBot,
  );
  // -Z (north side): normal (sinA, 0, -cosA), CCW looking from -Z is b00 -> t00 -> t10 -> b10
  emitQuad(
    b00, t00, t10, b10, [sinA, 0, -cosA],
    [0, 0], [0, vLen], [uLen, vLen], [uLen, 0],
    aoSideBot, aoSideTop, aoSideTop, aoSideBot,
  );
}

/** Transform and append a Greedy-Meshed `RawVoxelMesh` into an oriented world `VoxelBufferAcc`. */
function appendRawVoxelMeshOriented(
  acc: VoxelBufferAcc,
  raw: ReturnType<typeof meshVoxelGrid>,
  ox: number,
  oy: number,
  oz: number,
  cosA: number,
  sinA: number,
): void {
  const base = acc.positions.length / 3;
  const vCount = raw.positions.length / 3;
  for (let i = 0; i < vCount; i++) {
    const lx = raw.positions[i * 3];
    const ly = raw.positions[i * 3 + 1];
    const lz = raw.positions[i * 3 + 2];
    acc.positions.push(ox + lx * cosA - lz * sinA, oy + ly, oz + lx * sinA + lz * cosA);
    const nx = raw.normals[i * 3];
    const ny = raw.normals[i * 3 + 1];
    const nz = raw.normals[i * 3 + 2];
    acc.normals.push(nx * cosA - nz * sinA, ny, nx * sinA + nz * cosA);
    acc.colors.push(raw.colors[i * 3], raw.colors[i * 3 + 1], raw.colors[i * 3 + 2]);
    acc.voxels.push(
      raw.voxels[i * 4],
      raw.voxels[i * 4 + 1],
      raw.voxels[i * 4 + 2],
      raw.voxels[i * 4 + 3],
    );
  }
  for (let i = 0; i < raw.indices.length; i++) {
    acc.indices.push(raw.indices[i] + base);
  }
}

function accToBufferGeometry(acc: VoxelBufferAcc): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(packVoxelNormals(acc.normals), 3, true));
  const packedColors = packVoxelColors(acc.colors);
  geo.setAttribute(
    'aColor',
    new THREE.BufferAttribute(packedColors, 3, packedColors instanceof Uint8Array),
  );
  geo.setAttribute('aVoxel', new THREE.Float32BufferAttribute(acc.voxels, 4));
  const vertCount = acc.positions.length / 3;
  if (vertCount <= 65535) {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(acc.indices), 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(acc.indices), 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Sculpt a traditional Kyoto Sanjo-style timber post capped with a stepped bronze/gold 擬宝珠 (giboshi)
 * and a warm glowing bridge lantern using `DenseVoxelGrid` + `meshVoxelGrid` (Greedy Meshed + baked AO).
 */
function buildGiboshiPostRaw(timber: boolean, withLantern: boolean): ReturnType<typeof meshVoxelGrid> {
  const vs = 0.14; // crisp 14 cm ornament voxels
  const palette = new VoxelPalette();
  const mPost = palette.add({ rgb: timber ? VOXEL_PALETTE.woodAged : VOXEL_PALETTE.concreteDark });
  const mPostTrim = palette.add({ rgb: timber ? VOXEL_PALETTE.woodCedar : VOXEL_PALETTE.concreteMid });
  const mBronze = palette.add({ rgb: [0.22, 0.16, 0.08] });
  const mGold = palette.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const mLanternCore = palette.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 3.0 });
  const mLanternEdge = palette.add({ rgb: VOXEL_PALETTE.lanternEdge, emit: 1.2 });
  const mRoof = palette.add({ rgb: VOXEL_PALETTE.tileRidge });

  // Grid: 5 wide × 16 tall (with lantern) or 13 tall (giboshi only) × 5 deep
  const h = withLantern ? 17 : 13;
  const grid = new DenseVoxelGrid(5, h, 5);
  // Base plinth
  grid.fillBox(0, 0, 0, 4, 0, 4, mPostTrim);
  // Square timber/stone column
  grid.fillBox(1, 1, 1, 3, 8, 3, mPost);
  // Rail collar band
  grid.fillBox(0, 4, 0, 4, 4, 4, mPostTrim);
  grid.fillBox(0, 8, 0, 4, 8, 4, mPostTrim);

  if (withLantern) {
    // Traditional warm bridge lantern atop the post
    grid.fillBox(1, 9, 1, 3, 9, 3, mBronze);
    grid.fillBox(1, 10, 1, 3, 12, 3, mLanternCore);
    // Warm orange vertical edges
    for (const [ex, ez] of [[1, 1], [3, 1], [1, 3], [3, 3]] as const) {
      grid.set(ex, 10, ez, mLanternEdge);
      grid.set(ex, 12, ez, mLanternEdge);
    }
    // Overhanging stepped voxel lantern cap
    grid.fillBox(0, 13, 0, 4, 13, 4, mRoof);
    grid.fillBox(1, 14, 1, 3, 14, 3, mRoof);
    grid.set(2, 15, 2, mGold);
    grid.set(2, 16, 2, mGold);
  } else {
    // Iconic stepped onion-dome bronze/gold 擬宝珠 (giboshi) cap
    grid.fillBox(1, 9, 1, 3, 9, 3, mBronze);
    grid.fillBox(0, 10, 0, 4, 10, 4, mGold);
    grid.fillBox(1, 11, 1, 3, 11, 3, mGold);
    grid.set(2, 12, 2, mGold);
  }

  return meshVoxelGrid(grid, palette, {
    voxelSize: vs,
    origin: [-2.5 * vs, 0, -2.5 * vs],
    emitBottomAtZero: false,
    greedy: true,
  });
}

const RAMP_LENGTH = 8;

function rampStepCount(heightDiff: number): number {
  const absH = Math.abs(heightDiff);
  if (absH < 0.05) return 1;
  return Math.max(4, Math.min(10, Math.ceil(absH / 0.25)));
}

/** Exact stepped ramp height offset for `0 <= distFromDeck <= RAMP_LENGTH`. */
function steppedRampY(deck: number, target: number, distFromDeck: number): number {
  const h = target - deck;
  const n = rampStepCount(h);
  if (n <= 1) return deck;
  const t = Math.max(0, Math.min(1, distFromDeck / RAMP_LENGTH));
  const stepIdx = Math.min(n - 1, Math.floor(t * n));
  return deck + (h * stepIdx) / (n - 1);
}

/**
 * Drop-in voxel replacement for `buildBridges(env, hf, lines, channel)`.
 * - ZERO sloped approach ramps: every ramp uses crisp multi-stepped horizontal voxel blocks.
 * - Sanjo timber bridge features wooden posts, bronze/gold 擬宝珠 caps, and glowing lanterns.
 * - All Kamo River & channel crossings feature orthogonal stepped piers, stepped arch undersides,
 *   raised voxel sidewalks, 3-tier 0.35 m voxel railings, and raised lane stripes.
 * - Emits `VoxelPointLight[]` for bridge lanterns and registers `'bridges'` into `voxelLights`.
 */
export function buildVoxelBridges(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  lines: LineFeature[],
  channel: KamoChannel,
) {
  const definitions = [...KAMO_BRIDGES];
  for (const f of lines) {
    if (f.kind !== 0 || (f.attr & 15) < 1) continue;
    for (let i = 0; i < f.pts.length - 2; i += 2) {
      if (definitions.length >= 180) break;
      const ax = f.pts[i];
      const az = f.pts[i + 1];
      const dx = f.pts[i + 2] - ax;
      const dz = f.pts[i + 3] - az;
      const len = Math.hypot(dx, dz);
      if (len < 8 || Math.abs(dx) < Math.abs(dz) * 0.7 || !channel.inBounds((ax + f.pts[i + 2]) / 2, (az + f.pts[i + 3]) / 2)) continue;
      let start = -1;
      let end = -1;
      for (let t = 0; t <= len; t += 2) {
        if (channel.contains(ax + (dx * t) / len, az + (dz * t) / len)) {
          if (start < 0) start = t;
          end = t;
        }
      }
      if (end - start < 6 || end - start > 180) continue;
      const x = ax + (dx * (start + end)) / 2 / len;
      const z = az + (dz * (start + end)) / 2 / len;
      if (definitions.some((b) => {
        const p = bridgeFrame(b, x, z);
        return Math.abs(p.along) < b.length / 2 + 20 && Math.abs(p.across) < b.width / 2 + 12;
      })) continue;
      definitions.push({
        id: 'channel-' + definitions.length,
        x,
        z,
        angle: (Math.atan2(dz, dx) * 180) / Math.PI,
        length: end - start + 12,
        width: [3, 6, 11, 18, 28][Math.min(4, f.attr & 15)],
      });
    }
  }

  const acc = createBufferAcc();
  const bridges: Bridge[] = [];
  const lights: VoxelPointLight[] = [];

  // Reusable Greedy-Meshed giboshi & bridge-lantern post sculptures
  const timberGiboshiRaw = buildGiboshiPostRaw(true, false);
  const timberLanternRaw = buildGiboshiPostRaw(true, true);
  const stoneLanternRaw = buildGiboshiPostRaw(false, true);

  const stoneBase = VOXEL_PALETTE.concreteMid;
  const stoneLight = VOXEL_PALETTE.concreteLight;
  const stoneDark = VOXEL_PALETTE.concreteDark;
  const asphalt = VOXEL_PALETTE.asphalt;
  const sidewalk = VOXEL_PALETTE.sidewalkTile;
  const curb = VOXEL_PALETTE.curbTop;
  const woodMain = VOXEL_PALETTE.woodCedar;
  const woodDark = VOXEL_PALETTE.woodAged;
  const metalRail: LinearRGB = [0.095, 0.105, 0.115];
  const centerStripe: LinearRGB = [0.68, 0.50, 0.14];
  const laneMark = VOXEL_PALETTE.laneMark;

  for (const def of definitions) {
    const a = (def.angle * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    let deck = channel.level(def.z) + 1.3;
    for (let i = 0; i <= 12; i++) {
      const x = (i / 12 - 0.5) * def.length;
      deck = Math.max(deck, hf.height(def.x + c * x, def.z + s * x) + 0.25);
    }
    const ramps = [-1, 1].map((end) => {
      const x = end * (def.length / 2 + RAMP_LENGTH);
      return hf.height(def.x + c * x, def.z + s * x);
    }) as [number, number];
    const b: Bridge = { ...def, deck, ramps };
    bridges.push(b);

    const major = !def.id.startsWith('channel-');
    const isTimber = !!b.timber;
    const box = (
      cx: number,
      cy: number,
      cz: number,
      sx: number,
      sy: number,
      sz: number,
      color: LinearRGB,
      aoTop = 1.0,
      aoSideTop = 0.94,
      aoSideBot = 0.72,
      aoBottom = 0.56,
      emit = 0,
      skipBottom = false,
    ) => pushOrientedVoxelBox(
      acc, b.x, b.deck, b.z, c, s,
      cx, cy, cz, sx, sy, sz, color,
      BRIDGE_VOXEL_SIZE, aoTop, aoSideTop, aoSideBot, aoBottom, emit, skipBottom,
    );

    // 1. Main horizontal structural girder deck
    box(0, -0.45, 0, b.length, 0.72, b.width, isTimber ? woodDark : stoneBase, 0.96, 0.88, 0.64, 0.48);
    // Crisp lower fascia trim along both bridge edges
    for (const side of [-1, 1]) {
      box(0, -0.68, side * (b.width * 0.5 - 0.35), b.length, 0.42, 0.7, isTimber ? woodDark : stoneDark, 0.9, 0.82, 0.62, 0.50);
    }

    // 2. Asphalt carriageway (slightly recessed between raised sidewalks)
    const roadW = Math.max(2.4, b.width - (major ? 3.5 : 2.2));
    box(0, -0.045, 0, b.length, 0.09, roadW, asphalt, 0.98, 0.88, 0.78, 0.62, 0, true);

    // 3. ZERO sloped approach ramps: multi-stepped horizontal voxel blocks!
    for (const end of [-1, 1]) {
      const target = b.ramps[end < 0 ? 0 : 1];
      const h = target - b.deck;
      const n = rampStepCount(h);
      const stepLen = RAMP_LENGTH / n;
      for (let k = 0; k < n; k++) {
        const topOffset = n <= 1 ? 0 : (h * k) / (n - 1);
        const stepDepth = Math.max(0.42, Math.abs(h / Math.max(1, n - 1)) + 0.42);
        const stepCx = end * (b.length * 0.5 + (k + 0.5) * stepLen);
        // Horizontal asphalt step block
        box(
          stepCx,
          topOffset - stepDepth * 0.5,
          0,
          stepLen,
          stepDepth,
          b.width,
          asphalt,
          0.98,
          0.86,
          0.66,
          0.52,
        );
        // Crisp horizontal stone/curb side cheek blocks matching each step
        for (const side of [-1, 1]) {
          box(
            stepCx,
            topOffset + 0.07,
            side * (b.width * 0.5 - 0.65),
            stepLen,
            0.14,
            1.3,
            sidewalk,
            0.98,
            0.90,
            0.78,
            0.62,
          );
        }
      }
    }

    // 4. Raised voxel sidewalks + curb + 3-tier voxel railings (0.35 m voxel scale)
    const walkW = major ? 1.75 : 1.1;
    const railColor = isTimber ? woodMain : metalRail;
    const railTierY = [0.35, 0.72, 1.09]; // 3-tier orthogonal voxel railings
    const postSpacing = major ? (isTimber ? 4.2 : 3.2) : 3.6;
    const nPosts = Math.max(2, Math.round(b.length / postSpacing));
    for (const side of [-1, 1]) {
      const walkZ = side * (b.width * 0.5 - walkW * 0.5);
      const curbZ = side * (b.width * 0.5 - walkW);
      const railZ = side * (b.width * 0.5 - 0.22);

      // Raised sidewalk & crisp lighter curb rim
      box(0, 0.09, walkZ, b.length, 0.18, walkW, sidewalk, 0.99, 0.90, 0.74, 0.60, 0, true);
      box(0, 0.10, curbZ, b.length, 0.20, 0.28, curb, 1.0, 0.92, 0.76, 0.60, 0, true);

      // 3 horizontal railing tiers
      for (const ry of railTierY) {
        box(0, ry, railZ, b.length, 0.14, 0.16, railColor, 0.98, 0.92, 0.78, 0.62);
      }

      // Vertical posts along the span
      for (let i = 0; i <= nPosts; i++) {
        const px = (i / nPosts - 0.5) * (b.length - 0.35);
        const isEnd = i === 0 || i === nPosts;
        const isLanternSlot = major && (
          (isTimber && (isEnd || i % 3 === 0)) ||
          (!isTimber && b.width >= 18 && (isEnd || i === Math.floor(nPosts / 2)))
        );

        if (isTimber && (isEnd || i % 2 === 0)) {
          // Sculpted Sanjo giboshi or warm lantern post via DenseVoxelGrid!
          const wx = b.x + px * c - railZ * s;
          const wz = b.z + px * s + railZ * c;
          const sculpture = isLanternSlot ? timberLanternRaw : timberGiboshiRaw;
          appendRawVoxelMeshOriented(acc, sculpture, wx, b.deck + 0.16, wz, c, s);
          if (isLanternSlot) {
            lights.push({
              x: wx,
              y: b.deck + 1.85,
              z: wz,
              radius: 13,
              color: [2.0, 0.78, 0.22],
              r0: 0.9,
            });
          }
        } else if (isLanternSlot) {
          // Ornate stone lamp post on wide Kamo bridges (Gojo, Shijo, Oike, Kamo-ohashi, Marutamachi)
          const wx = b.x + px * c - railZ * s;
          const wz = b.z + px * s + railZ * c;
          appendRawVoxelMeshOriented(acc, stoneLanternRaw, wx, b.deck + 0.16, wz, c, s);
          lights.push({
            x: wx,
            y: b.deck + 1.85,
            z: wz,
            radius: 15,
            color: [2.1, 0.88, 0.30],
            r0: 1.0,
          });
        } else {
          // Crisp 0.35 m orthogonal railing post
          box(px, 0.68, railZ, 0.24, 1.08, 0.24, isTimber ? woodDark : metalRail, 1.0, 0.90, 0.72, 0.56);
        }
      }
    }

    // 5. Stepped orthogonal voxel piers + footings + stepped voxel arch undersides
    const waterY = channel.level(b.z);
    const pierCount = b.length > 85 ? 3 : 2;
    const pierXs: number[] = [];
    for (let p = 1; p <= pierCount; p++) {
      pierXs.push((p / (pierCount + 1) - 0.5) * b.length);
    }

    for (const px of pierXs) {
      const bottom = waterY - 3.0;
      const top = b.deck - 0.80;
      const h = Math.max(2.0, top - bottom);
      const shaftW = major ? 2.1 : 1.5;
      // Main vertical pier shaft
      box(px, -0.80 - h * 0.5, 0, shaftW, h, b.width * 0.72, stoneBase, 0.85, 0.86, 0.58, 0.44, 0, true);
      // Wider stepped pier cap beam under deck
      box(px, -1.05, 0, shaftW + 0.9, 0.55, b.width * 0.88, stoneLight, 0.82, 0.88, 0.64, 0.48);
      // Lower stepped footing collar near waterline
      box(px, bottom + Math.min(h * 0.45, 3.2), 0, shaftW + 1.05, 0.85, b.width * 0.80, stoneDark, 0.78, 0.78, 0.54, 0.42);
      // Cutwater voxel noses upstream/downstream (orthogonal stepped blocks)
      for (const side of [-1, 1]) {
        box(px, -0.80 - h * 0.5, side * (b.width * 0.36 + 0.55), shaftW * 0.65, h, 1.1, stoneBase, 0.84, 0.86, 0.58, 0.44, 0, true);
        box(px, -0.80 - h * 0.5, side * (b.width * 0.36 + 1.25), shaftW * 0.35, h, 0.55, stoneLight, 0.88, 0.88, 0.60, 0.44, 0, true);
      }
    }

    // Stepped voxel arch corbels beneath each span between abutments and piers
    const spanNodes = [-b.length * 0.5, ...pierXs, b.length * 0.5];
    const archSteps = major ? 4 : 2;
    const archColor = isTimber ? woodDark : stoneBase;
    for (let si = 0; si < spanNodes.length - 1; si++) {
      const s0 = spanNodes[si];
      const s1 = spanNodes[si + 1];
      const spanLen = s1 - s0;
      if (spanLen < 6) continue;
      for (let k = 0; k < archSteps; k++) {
        const drop = (archSteps - k) * (major ? 0.42 : 0.28);
        const stepW = Math.min(spanLen * 0.42, (k + 1) * (spanLen * 0.085));
        const innerOff = k * (spanLen * 0.085);
        for (const endDir of [1, -1]) {
          const baseEnd = endDir > 0 ? s0 : s1;
          const cx = baseEnd + endDir * (innerOff + stepW * 0.5);
          box(
            cx,
            -0.80 - drop * 0.5,
            0,
            Math.max(0.8, stepW),
            drop,
            b.width * 0.82,
            archColor,
            0.70,
            0.76,
            0.52,
            0.40,
          );
        }
      }
    }

    // 6. Raised voxel center lane stripes + dashed outer lane dividers
    if (b.width > 12) {
      box(0, 0.025, 0, b.length * 0.94, 0.05, 0.24, centerStripe, 1.0, 0.92, 0.84, 0.70, 0, true);
      if (b.width >= 24) {
        const dashLen = 3.5;
        const dashGap = 4.0;
        const laneOff = roadW * 0.25;
        for (const side of [-1, 1]) {
          for (let dx = -b.length * 0.44; dx < b.length * 0.44; dx += dashLen + dashGap) {
            box(dx + dashLen * 0.5, 0.025, side * laneOff, dashLen, 0.05, 0.18, laneMark, 1.0, 0.92, 0.84, 0.70, 0, true);
          }
        }
      }
    }
  }

  voxelLights.setSource('bridges', lights);

  const geometry = accToBufferGeometry(acc);
  const material = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.95,
    snow: true,
    cacheKey: 'voxel-bridges',
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'voxel-kamo-bridges';
  releaseObjectGeometriesOnUpload(mesh);

  // Fast spatial lookup grid identical in contract to buildBridges()
  type Span = { bridge: Bridge; cos: number; sin: number; halfLength: number; halfWidth: number };
  const cells = new Map<number, Map<number, Span[]>>();
  let minCellX = Infinity;
  let maxCellX = -Infinity;
  let minCellZ = Infinity;
  let maxCellZ = -Infinity;
  for (const b of bridges) {
    const angle = (b.angle * Math.PI) / 180;
    const span: Span = {
      bridge: b,
      cos: Math.cos(angle),
      sin: Math.sin(angle),
      halfLength: b.length / 2,
      halfWidth: b.width / 2,
    };
    const r = (b.length + b.width) / 2 + 10;
    for (let x = Math.floor((b.x - r) / 100); x <= Math.floor((b.x + r) / 100); x++) {
      for (let z = Math.floor((b.z - r) / 100); z <= Math.floor((b.z + r) / 100); z++) {
        let row = cells.get(x);
        if (!row) {
          row = new Map();
          cells.set(x, row);
        }
        const list = row.get(z) ?? [];
        list.push(span);
        row.set(z, list);
        minCellX = Math.min(minCellX, x);
        maxCellX = Math.max(maxCellX, x);
        minCellZ = Math.min(minCellZ, z);
        maxCellZ = Math.max(maxCellZ, z);
      }
    }
  }
  const minX = minCellX * 100;
  const maxX = (maxCellX + 1) * 100;
  const minZ = minCellZ * 100;
  const maxZ = (maxCellZ + 1) * 100;

  const deckAt = (x: number, z: number, ux?: number, uz?: number): number => {
    if (x < minX || x >= maxX || z < minZ || z >= maxZ) return -Infinity;
    for (const { bridge: b, cos, sin, halfLength, halfWidth } of cells.get(Math.floor(x / 100))?.get(Math.floor(z / 100)) ?? []) {
      if (ux !== undefined && uz !== undefined && Math.abs(ux * cos + uz * sin) < 0.88) continue;
      const dx = x - b.x;
      const dz = z - b.z;
      const along = dx * cos + dz * sin;
      const across = -dx * sin + dz * cos;
      if (Math.abs(across) > halfWidth || Math.abs(along) > halfLength + RAMP_LENGTH) continue;
      if (Math.abs(along) <= halfLength) return b.deck;
      const target = b.ramps[along < 0 ? 0 : 1];
      return steppedRampY(b.deck, target, Math.abs(along) - halfLength);
    }
    return -Infinity;
  };

  const heightAt = (x: number, z: number): number => {
    const y = deckAt(x, z);
    return Number.isFinite(y) ? y : hf.height(x, z);
  };

  return { mesh, bridges, heightAt, deckAt, lights };
}

/**
 * Drop-in voxel replacement for `buildBiwaBridges(env)` returning a `THREE.Group`.
 * Crisp stepped voxel arch profile (strictly horizontal segments), stepped piers,
 * roadway parapet barriers, and glowing night bridge beacons visible across Lake Biwa.
 */
export function buildVoxelBiwaBridges(env: Env, voxelLights: VoxelLightRig): THREE.Group {
  const group = new THREE.Group();
  group.name = 'voxel-biwa-bridges';
  const acc = createBufferAcc();

  const roadCol = VOXEL_PALETTE.asphalt;
  const girderCol = VOXEL_PALETTE.concreteLight;
  const pierCol = VOXEL_PALETTE.concreteMid;
  const footingCol = VOXEL_PALETTE.concreteDark;
  const lampCol = VOXEL_PALETTE.lampLed;

  for (const b of LAKE_BRIDGES) {
    const w = toLocal(b.west[0], b.west[1]);
    const e = toLocal(b.east[0], b.east[1]);
    const dx = e.x - w.x;
    const dz = e.z - w.z;
    const len = Math.hypot(dx, dz);
    const cosA = dx / len;
    const sinA = dz / len;
    const steps = 28;
    const segLen = len / steps;

    const deckY = (t: number) => {
      const endFade =
        Math.sin(Math.min(1, t / 0.12) * Math.PI * 0.5) *
        Math.sin(Math.min(1, (1 - t) / 0.12) * Math.PI * 0.5);
      const u = (t - b.archCenterT) / b.archWidthT;
      const arch = Math.exp(-u * u * 1.45);
      return b.baseY + 1.8 + (b.approachH - 1.8) * endFade + (b.archPeakH - b.approachH) * arch;
    };

    for (let i = 0; i < steps; i++) {
      const tMid = (i + 0.5) / steps;
      const yTop = Math.round(deckY(tMid) * 2) / 2; // crisp 0.5 m stepped voxel arch height
      const cx = (i + 0.5) * segLen;

      // Horizontal voxel roadway deck slab
      pushOrientedVoxelBox(
        acc, w.x, yTop, w.z, cosA, sinA,
        cx, -1.25, 0, segLen + 0.15, 2.5, b.width, roadCol, 2.0,
        0.96, 0.88, 0.68, 0.52,
      );
      // Raised voxel concrete parapet barriers along both sides
      for (const side of [-1, 1]) {
        pushOrientedVoxelBox(
          acc, w.x, yTop, w.z, cosA, sinA,
          cx, 0.65, side * (b.width * 0.5 - 0.65), segLen + 0.15, 1.4, 1.3, girderCol, 2.0,
          1.0, 0.92, 0.74, 0.56,
        );
      }
      // Periodic warm glowing lamp cube beacons atop the barriers
      if (i % 2 === 1) {
        for (const side of [-1, 1]) {
          pushOrientedVoxelBox(
            acc, w.x, yTop, w.z, cosA, sinA,
            cx, 2.15, side * (b.width * 0.5 - 0.65), 1.4, 1.1, 1.2, lampCol, 1.0,
            1.0, 1.0, 1.0, 1.0, 2.2,
          );
        }
      }
    }

    // Stepped concrete piers descending cleanly into Lake Biwa
    for (let i = 1; i < b.pierCount; i++) {
      const t = i / b.pierCount;
      const topY = Math.round(deckY(t) * 2) / 2 - 2.3;
      const cx = t * len;
      const footY = b.baseY - 3.5;
      const h = Math.max(2.0, topY - footY);
      // Main pier column
      pushOrientedVoxelBox(
        acc, w.x, footY, w.z, cosA, sinA,
        cx, h * 0.5, 0, 3.6, h, b.width * 0.70, pierCol, 2.0,
        0.84, 0.86, 0.58, 0.44,
      );
      // Stepped pier cap beam
      pushOrientedVoxelBox(
        acc, w.x, topY, w.z, cosA, sinA,
        cx, -0.7, 0, 5.2, 1.4, b.width * 0.92, girderCol, 2.0,
        0.88, 0.88, 0.66, 0.48,
      );
      // Wider footing collar at lake surface
      pushOrientedVoxelBox(
        acc, w.x, b.baseY - 1.5, w.z, cosA, sinA,
        cx, 1.2, 0, 5.8, 2.6, b.width * 0.84, footingCol, 2.0,
        0.80, 0.80, 0.56, 0.42,
      );
    }
  }

  const geometry = accToBufferGeometry(acc);
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      uVoxelToneAmp: { value: 0.04 },
      uVoxelHueAmp: { value: 0.015 },
      uVoxelSeamStrength: { value: 0.65 },
      uVoxelSnowEnable: { value: 1 },
    },
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -16,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute vec4 aVoxel;
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vColor;
      varying vec4 vVoxel;
      void main(){
        vec3 p = (modelMatrix * vec4(position, 1.)).xyz;
        vWorld = p;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vVoxel = aVoxel;
        vec3 toCam = cameraPosition - p;
        float dist = length(toCam);
        float nearPull = clamp(dist * .0068, 1.4, 11.4);
        float farLake = smoothstep(2600., 14000., dist);
        float pull = mix(nearPull, max(nearPull, min(dist * .0042, 118.)), farLake);
        p += toCam / max(dist, .01) * pull;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vColor;
      varying vec4 vVoxel;
      void main(){
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        vec3 n = normalize(vNormalW);
        float sh = sunShadow(vWorld, n);
        vec3 col = shadeVoxelSurface(vColor, vWorld, n, n, vVoxel.xy, vVoxel.z, vVoxel.w, sh, fw, fwv);
        gl_FragColor = vec4(col, 1.);
      }
    `,
  });
  material.customProgramCacheKey = () => 'voxel-biwa-bridges';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'biwa-bridges';
  group.add(mesh);
  releaseObjectGeometriesOnUpload(group);
  return group;
}

interface SpanSegment {
  x: number;
  z: number;
  ux: number;
  uz: number;
  length: number;
  width: number;
  y: number;
  rise: number;
}

const spanCell = (i: number, j: number) => i * 4096 + j;

function createRoadIndex() {
  const bins = new Map<number, SpanSegment[]>();
  return {
    add(s: SpanSegment) {
      const bx = s.x + s.ux * s.length;
      const bz = s.z + s.uz * s.length;
      const w = s.width / 2;
      for (let i = Math.floor((Math.min(s.x, bx) - w) / 64); i <= Math.floor((Math.max(s.x, bx) + w) / 64); i++) {
        for (let j = Math.floor((Math.min(s.z, bz) - w) / 64); j <= Math.floor((Math.max(s.z, bz) + w) / 64); j++) {
          const key = spanCell(i, j);
          if (!bins.has(key)) bins.set(key, []);
          bins.get(key)!.push(s);
        }
      }
    },
    heightAt(x: number, z: number, dx: number, dz: number) {
      let y = -Infinity;
      const segments = bins.get(spanCell(Math.floor(x / 64), Math.floor(z / 64)));
      if (segments) {
        for (const s of segments) {
          if (Math.abs(dx * s.ux + dz * s.uz) < 0.88) continue;
          const rx = x - s.x;
          const rz = z - s.z;
          const t = rx * s.ux + rz * s.uz;
          if (t < 0 || t > s.length || Math.abs(rx * s.uz - rz * s.ux) > s.width / 2 + 0.3) continue;
          y = Math.max(y, s.y + (s.rise * t) / s.length);
        }
      }
      return y;
    },
  };
}

interface CompactVoxelAcc {
  pos: Float32Array;
  norm: Int8Array;
  col: Uint8Array;
  vox: Float32Array;
  idx: Uint32Array;
  vCount: number;
  iCount: number;
}

function createCompactVoxelAcc(initialVerts = 4096): CompactVoxelAcc {
  return {
    pos: new Float32Array(initialVerts * 3),
    norm: new Int8Array(initialVerts * 3),
    col: new Uint8Array(initialVerts * 3),
    vox: new Float32Array(initialVerts * 4),
    idx: new Uint32Array(Math.ceil(initialVerts * 1.5)),
    vCount: 0,
    iCount: 0,
  };
}

function growCompactVerts(acc: CompactVoxelAcc, addVerts: number): void {
  const need = acc.vCount + addVerts;
  let cap = acc.pos.length / 3;
  if (need <= cap) return;
  while (cap < need) cap = Math.max(4096, cap * 2);
  const nextPos = new Float32Array(cap * 3);
  nextPos.set(acc.pos.subarray(0, acc.vCount * 3));
  acc.pos = nextPos;
  const nextNorm = new Int8Array(cap * 3);
  nextNorm.set(acc.norm.subarray(0, acc.vCount * 3));
  acc.norm = nextNorm;
  const nextCol = new Uint8Array(cap * 3);
  nextCol.set(acc.col.subarray(0, acc.vCount * 3));
  acc.col = nextCol;
  const nextVox = new Float32Array(cap * 4);
  nextVox.set(acc.vox.subarray(0, acc.vCount * 4));
  acc.vox = nextVox;
}

function growCompactIndices(acc: CompactVoxelAcc, addIndices: number): void {
  const need = acc.iCount + addIndices;
  let cap = acc.idx.length;
  if (need <= cap) return;
  while (cap < need) cap = Math.max(6144, cap * 2);
  const nextIdx = new Uint32Array(cap);
  nextIdx.set(acc.idx.subarray(0, acc.iCount));
  acc.idx = nextIdx;
}

function pushCompactOrientedVoxelBox(
  acc: CompactVoxelAcc,
  ox: number,
  oy: number,
  oz: number,
  cosA: number,
  sinA: number,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: LinearRGB,
  voxelScale = BRIDGE_VOXEL_SIZE,
  aoTop = 1.0,
  aoSideTop = 0.94,
  aoSideBot = 0.72,
  aoBottom = 0.56,
  signedEmit = 0,
  skipBottom = false,
): void {
  const faces = skipBottom ? 5 : 6;
  growCompactVerts(acc, faces * 4);
  growCompactIndices(acc, faces * 6);

  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const z0 = cz - hz;
  const z1 = cz + hz;
  const y0 = oy + cy - hy;
  const y1 = oy + cy + hy;

  const x00 = ox + x0 * cosA - z0 * sinA;
  const z00 = oz + x0 * sinA + z0 * cosA;
  const x10 = ox + x1 * cosA - z0 * sinA;
  const z10 = oz + x1 * sinA + z0 * cosA;
  const x11 = ox + x1 * cosA - z1 * sinA;
  const z11 = oz + x1 * sinA + z1 * cosA;
  const x01 = ox + x0 * cosA - z1 * sinA;
  const z01 = oz + x0 * sinA + z1 * cosA;

  const invV = 1 / voxelScale;
  const uLen = sx * invV;
  const vLen = sy * invV;
  const wLen = sz * invV;

  const cr = Math.max(0, Math.min(255, Math.round(color[0] * 255)));
  const cg = Math.max(0, Math.min(255, Math.round(color[1] * 255)));
  const cb = Math.max(0, Math.min(255, Math.round(color[2] * 255)));
  const clampAo = (v: number) => (v < 0.38 ? 0.38 : v > 1.0 ? 1.0 : v);
  const cTop = clampAo(aoTop);
  const cST = clampAo(aoSideTop);
  const cSB = clampAo(aoSideBot);
  const cBot = clampAo(aoBottom);

  const pos = acc.pos;
  const norm = acc.norm;
  const col = acc.col;
  const vox = acc.vox;
  const idx = acc.idx;

  const emitQuad = (
    p0x: number, p0y: number, p0z: number,
    p1x: number, p1y: number, p1z: number,
    p2x: number, p2y: number, p2z: number,
    p3x: number, p3y: number, p3z: number,
    nx: number, ny: number, nz: number,
    u0: number, v0: number,
    u1: number, v1: number,
    u2: number, v2: number,
    u3: number, v3: number,
    a0: number, a1: number, a2: number, a3: number,
  ) => {
    const base = acc.vCount;
    const nxI = Math.max(-127, Math.min(127, Math.round(nx * 127)));
    const nyI = Math.max(-127, Math.min(127, Math.round(ny * 127)));
    const nzI = Math.max(-127, Math.min(127, Math.round(nz * 127)));
    let p3 = base * 3;
    let v4 = base * 4;

    pos[p3] = p0x; pos[p3 + 1] = p0y; pos[p3 + 2] = p0z;
    norm[p3] = nxI; norm[p3 + 1] = nyI; norm[p3 + 2] = nzI;
    col[p3] = cr; col[p3 + 1] = cg; col[p3 + 2] = cb;
    vox[v4] = u0; vox[v4 + 1] = v0; vox[v4 + 2] = a0; vox[v4 + 3] = signedEmit;
    p3 += 3; v4 += 4;

    pos[p3] = p1x; pos[p3 + 1] = p1y; pos[p3 + 2] = p1z;
    norm[p3] = nxI; norm[p3 + 1] = nyI; norm[p3 + 2] = nzI;
    col[p3] = cr; col[p3 + 1] = cg; col[p3 + 2] = cb;
    vox[v4] = u1; vox[v4 + 1] = v1; vox[v4 + 2] = a1; vox[v4 + 3] = signedEmit;
    p3 += 3; v4 += 4;

    pos[p3] = p2x; pos[p3 + 1] = p2y; pos[p3 + 2] = p2z;
    norm[p3] = nxI; norm[p3 + 1] = nyI; norm[p3 + 2] = nzI;
    col[p3] = cr; col[p3 + 1] = cg; col[p3 + 2] = cb;
    vox[v4] = u2; vox[v4 + 1] = v2; vox[v4 + 2] = a2; vox[v4 + 3] = signedEmit;
    p3 += 3; v4 += 4;

    pos[p3] = p3x; pos[p3 + 1] = p3y; pos[p3 + 2] = p3z;
    norm[p3] = nxI; norm[p3 + 1] = nyI; norm[p3 + 2] = nzI;
    col[p3] = cr; col[p3 + 1] = cg; col[p3 + 2] = cb;
    vox[v4] = u3; vox[v4 + 1] = v3; vox[v4 + 2] = a3; vox[v4 + 3] = signedEmit;

    const ii = acc.iCount;
    idx[ii] = base;
    idx[ii + 1] = base + 1;
    idx[ii + 2] = base + 2;
    idx[ii + 3] = base;
    idx[ii + 4] = base + 2;
    idx[ii + 5] = base + 3;
    acc.vCount = base + 4;
    acc.iCount = ii + 6;
  };

  // +Y (top)
  emitQuad(x00, y1, z00, x01, y1, z01, x11, y1, z11, x10, y1, z10, 0, 1, 0, 0, 0, 0, wLen, uLen, wLen, uLen, 0, cTop, cTop, cTop, cTop);
  // -Y (bottom)
  if (!skipBottom) {
    emitQuad(x00, y0, z00, x10, y0, z10, x11, y0, z11, x01, y0, z01, 0, -1, 0, 0, 0, uLen, 0, uLen, wLen, 0, wLen, cBot, cBot, cBot, cBot);
  }
  // +X (east end)
  emitQuad(x10, y0, z10, x10, y1, z10, x11, y1, z11, x11, y0, z11, cosA, 0, sinA, 0, 0, 0, vLen, wLen, vLen, wLen, 0, cSB, cST, cST, cSB);
  // -X (west end)
  emitQuad(x01, y0, z01, x01, y1, z01, x00, y1, z00, x00, y0, z00, -cosA, 0, -sinA, 0, 0, 0, vLen, wLen, vLen, wLen, 0, cSB, cST, cST, cSB);
  // +Z (south side)
  emitQuad(x11, y0, z11, x11, y1, z11, x01, y1, z01, x01, y0, z01, -sinA, 0, cosA, 0, 0, 0, vLen, uLen, vLen, uLen, 0, cSB, cST, cST, cSB);
  // -Z (north side)
  emitQuad(x00, y0, z00, x00, y1, z00, x10, y1, z10, x10, y0, z10, sinA, 0, -cosA, 0, 0, 0, vLen, uLen, vLen, uLen, 0, cSB, cST, cST, cSB);
}

function compactAccToBufferGeometry(acc: CompactVoxelAcc): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const vc = acc.vCount;
  const ic = acc.iCount;
  geo.setAttribute('position', new THREE.BufferAttribute(acc.pos.slice(0, vc * 3), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(acc.norm.slice(0, vc * 3), 3, true));
  geo.setAttribute('aColor', new THREE.BufferAttribute(acc.col.slice(0, vc * 3), 3, true));
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(acc.vox.slice(0, vc * 4), 4));
  if (vc <= 65535) {
    const u16 = new Uint16Array(ic);
    for (let i = 0; i < ic; i++) u16[i] = acc.idx[i];
    geo.setIndex(new THREE.BufferAttribute(u16, 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(acc.idx.slice(0, ic), 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

export interface BuildVoxelTransportSpansOptions {
  /** Target longitudinal deck step size in metres (default 40; ramps subdivide down to 20 m). */
  stepMetres?: number;
  /** Spacing between viaduct support piers in metres (default 45). */
  pierInterval?: number;
}

/**
 * Drop-in voxel replacement for `buildTransportSpans(env, source, ground, custom)`.
 * Uses compact growable TypedArrays (avoiding 1.4+ GB JS Heap spikes across 537 km of Kansai viaducts)
 * and renders orthogonal horizontal voxel concrete decks, parapets, rail ballast, and stepped piers.
 */
export async function buildVoxelTransportSpans(
  env: Env,
  voxelLights: VoxelLightRig,
  source: TransportSpan[],
  ground: (x: number, z: number) => number,
  custom: Bridge[],
  options?: BuildVoxelTransportSpansOptions,
) {
  const group = new THREE.Group();
  group.name = 'mapped-bridges-and-viaducts';
  const roads = createRoadIndex();
  const batches = new Map<number, CompactVoxelAcc>();
  const baseStepM = Math.max(20, options?.stepMetres ?? 40);
  const pierInterval = Math.max(30, options?.pierInterval ?? 45);

  const asphalt = VOXEL_PALETTE.asphalt;
  const concrete = VOXEL_PALETTE.concreteMid;
  const concreteLight = VOXEL_PALETTE.concreteLight;
  const ballast: LinearRGB = [RAIL_BALLAST[0], RAIL_BALLAST[1], RAIL_BALLAST[2]];

  const replacements = [...custom, { x: -7461, z: -1029, angle: 84.2, length: 158, width: 13 }];
  let sliceStart = performance.now();

  for (const path of source) {
    const elapsed = performance.now() - sliceStart;
    if (!hasFrameBudget(elapsed)) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
    const p = path.points;
    const rail = path.kind === 'rail';
    const width = path.width;
    const cum = [0];
    for (let i = 1; i < p.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    }
    const total = cum[cum.length - 1];
    if (total < 4) continue;
    const clearance = (rail ? 6 : 4.2) + Math.min(2, Math.max(0, path.level - 1)) * 2;
    const ends = [ground(...p[0]), ground(...p[p.length - 1])];
    const deck = (x: number, z: number, d: number) => {
      const lift = Math.min(clearance, Math.min(d, total - d) * 0.11);
      const chord = ends[0] + ((ends[1] - ends[0]) * d) / total;
      return Math.max(ground(x, z), total < 220 ? chord : -Infinity) + lift + 0.2;
    };

    for (let i = 1; i < p.length; i++) {
      const [ax, az] = p[i - 1];
      const [bx, bz] = p[i];
      const len = cum[i] - cum[i - 1];
      if (len < 0.01) continue;
      const ux = (bx - ax) / len;
      const uz = (bz - az) / len;
      // Use coarser steps on flat viaduct spans and refine to 20 m where elevation ramps steeply.
      const hSegStart = deck(ax, az, cum[i - 1]);
      const hSegEnd = deck(bx, bz, cum[i]);
      const slopeStep = Math.abs(hSegEnd - hSegStart) > 1.2 ? 20 : baseStepM;
      const steps = Math.max(1, Math.ceil(len / slopeStep));
      for (let j = 0; j < steps; j++) {
        const off = (len * j) / steps;
        const length = len / steps;
        const x = ax + ux * off;
        const z = az + uz * off;
        const d = cum[i - 1] + off;
        const cx = x + ux * length * 0.5;
        const cz = z + uz * length * 0.5;
        if (!rail && replacements.some((b) => {
          if (Math.abs(cx - b.x) > 220 || Math.abs(cz - b.z) > 220) return false;
          const q = bridgeFrame(b, cx, cz);
          return Math.abs(q.along) < b.length / 2 + 5 && Math.abs(q.across) < b.width / 2 + 2;
        })) continue;

        const key = spanCell(Math.floor(cx / 5500), Math.floor(cz / 5500));
        let acc = batches.get(key);
        if (!acc) {
          acc = createCompactVoxelAcc();
          batches.set(key, acc);
        }

        const h0 = deck(x, z, d);
        const h1 = deck(x + ux * length, z + uz * length, d + length);
        const yStep = Math.round(((h0 + h1) * 0.5) * 4) / 4; // flat horizontal voxel deck step (0.25 m grid)
        if (!rail) roads.add({ x, z, ux, uz, length, width, y: yStep, rise: 0 });

        // Main concrete box deck (strictly horizontal!)
        pushCompactOrientedVoxelBox(
          acc, cx, yStep, cz, ux, uz,
          0, -0.46, 0, length + 0.08, 0.92, width,
          rail ? ballast : asphalt, 0.5, 0.96, 0.88, 0.64, 0.48,
        );
        // Combined parapet walls (1 clean box per side, skip buried bottom face)
        for (const side of [-1, 1]) {
          const pz = side * (width * 0.5 - 0.20);
          pushCompactOrientedVoxelBox(
            acc, cx, yStep, cz, ux, uz,
            0, 0.22, pz, length + 0.08, 1.32, 0.40,
            concrete, 0.5, 1.0, 0.91, 0.68, 0.52, 0, true,
          );
        }

        // Stepped orthogonal piers (column + cap beam) spaced along viaduct
        const pier = Math.ceil((d - total / 2) / pierInterval) * pierInterval + total / 2;
        if (pier >= d && pier < d + length && Math.min(pier, total - pier) > 6) {
          const px = x + ux * (pier - d);
          const pz = z + uz * (pier - d);
          const top = yStep - 0.92;
          const base = ground(px, pz) - 0.45;
          const ph = top - base;
          if (ph > 0.45) {
            pushCompactOrientedVoxelBox(
              acc, px, base, pz, ux, uz,
              0, ph * 0.5, 0, 1.6, ph, width * 0.54,
              concrete, 0.5, 0.82, 0.86, 0.56, 0.42, 0, true,
            );
            pushCompactOrientedVoxelBox(
              acc, px, top, pz, ux, uz,
              0, -0.32, 0, 2.2, 0.64, width * 0.84,
              concreteLight, 0.5, 0.84, 0.88, 0.64, 0.48,
            );
          }
        }
      }
    }
  }

  const material = createVoxelMaterial(env, voxelLights, {
    toneAmp: 0.04,
    hueAmp: 0.015,
    seamStrength: 0.85,
    snow: true,
    cacheKey: 'voxel-transport-spans',
  });

  for (const acc of batches.values()) {
    if (acc.iCount === 0) continue;
    const mesh = new THREE.Mesh(compactAccToBufferGeometry(acc), material);
    group.add(mesh);
  }
  batches.clear();

  releaseObjectGeometriesOnUpload(group);
  return { group, heightAt: roads.heightAt };
}

export { voxelMeshToGeometry };
