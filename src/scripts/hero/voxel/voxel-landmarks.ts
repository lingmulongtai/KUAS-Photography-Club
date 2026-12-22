import * as THREE from 'three';
import { KYOTO_TOWER_LOCATION, SPOTS } from '../../../data/spots.ts';
import { byodoinParts, BYODOIN_CENTER } from '../byodoin.ts';
import { campusArchitectureSteps, CM } from '../campus-architecture.ts';
import { templeHall } from '../compound-models.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { fushimiInari, INARI_BUILDINGS } from '../fushimi-inari.ts';
import { toLocal } from '../geo.ts';
import { heianShrine, HEIAN_CENTER } from '../heian-shrine.ts';
import type { Heightfield } from '../heightfield.ts';
import { imperialPalace } from '../imperial-palace.ts';
import type { GroundFn, LandmarkBuilder } from '../landmark-builder.ts';
import type { Part } from '../landmarks.ts';
import { nijoCastle } from '../nijo-castle.ts';
import { yieldFrameWork } from '../task-yield.ts';
import { ryoanji, shishinden, togetsukyo } from '../temple-models.ts';
import {
  DenseVoxelGrid,
  VoxelPalette,
  mergeRawVoxelMeshes,
  meshVoxelGrid,
  voxelMeshToGeometry,
  voxelizeTriangles,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import {
  VOXEL_SHADE_GLSL,
  createVoxelMaterial,
  type VoxelLightRig,
  type VoxelPointLight,
} from './voxel-shader.ts';
import type { LinearRGB, RawVoxelMesh, VoxelTriangleInput } from './voxel-types.ts';
import { decodeVxb, decompressGzipBrowser, type VxbBundleMeta } from './vxm-codec.ts';

export interface VoxelLandmarkBakeOptions {
  loadBinary?: (file: string, priority?: RequestPriority) => Promise<Uint8Array>;
  /** Ignore a pre-baked `'voxel-landmarks-deferred-extra'` mesh in the bundle and voxelize `extraParts` live. */
  skipBakedExtra?: boolean;
}

// ---------------------------------------------------------------------------
// Internal helpers for MagicaVoxel sculpting & world transforms
// ---------------------------------------------------------------------------

function hash2i(a: number, b: number): number {
  let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Draw an octagonal vertical voxel column centered at `(cx, cz)` across `[y0..y1]`. */
function fillOctagonY(
  grid: DenseVoxelGrid,
  cx: number,
  y0: number,
  y1: number,
  cz: number,
  r: number,
  matId: number,
): void {
  const ay = Math.max(0, Math.floor(Math.min(y0, y1)));
  const by = Math.min(grid.ny - 1, Math.floor(Math.max(y0, y1)));
  const ax = Math.max(0, Math.floor(cx - r));
  const bx = Math.min(grid.nx - 1, Math.ceil(cx + r));
  const az = Math.max(0, Math.floor(cz - r));
  const bz = Math.min(grid.nz - 1, Math.ceil(cz + r));
  const diagLim = r * 1.42;
  for (let z = az; z <= bz; z++) {
    const dz = Math.abs(z + 0.5 - cz);
    if (dz > r) continue;
    for (let x = ax; x <= bx; x++) {
      const dx = Math.abs(x + 0.5 - cx);
      if (dx > r || dx + dz > diagLim) continue;
      for (let y = ay; y <= by; y++) {
        grid.set(x, y, z, matId);
      }
    }
  }
}

/**
 * Sculpt a stepped traditional Japanese hipped/pyramidal voxel roof with graceful horizontal
 * corner kick-outs and crisp ridge lines (ZERO sloped triangles, ZERO isolated vertical pegs).
 */
function fillSteppedRoof(
  grid: DenseVoxelGrid,
  cx: number,
  cz: number,
  yBase: number,
  halfW: number,
  halfD: number,
  layers: number,
  roofMat: number,
  ridgeMat: number,
  opts?: { pyramidal?: boolean; cornerFlare?: number; ridgeLenRatio?: number; skipRidge?: boolean },
): void {
  const pyramidal = opts?.pyramidal ?? false;
  const flare = opts?.cornerFlare ?? 1;
  const ridgeLenRatio = opts?.ridgeLenRatio ?? 0.38;
  const skipRidge = opts?.skipRidge ?? false;
  const count = Math.max(2, Math.round(layers));

  for (let l = 0; l < count; l++) {
    const t = l / Math.max(1, count - 1);
    // Concave pagoda/temple curve: top roofs close to a ridge/apex; intermediate skirt roofs meet the next storey deck
    const maxShrink = skipRidge ? 0.42 : (pyramidal ? 0.94 : 0.92);
    const shrink = 1 - Math.pow(t, 0.85) * maxShrink;
    const rx = Math.max(
      pyramidal ? 0.6 : Math.max(1, halfW * ridgeLenRatio),
      halfW * (pyramidal || skipRidge ? shrink : Math.max(ridgeLenRatio, shrink)),
    );
    const rz = Math.max(0.6, halfD * shrink);
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    // Highlight hip ridges along the four corners on every upper step
    if (l > 0) {
      grid.set(x0, y, z0, ridgeMat);
      grid.set(x1, y, z0, ridgeMat);
      grid.set(x0, y, z1, ridgeMat);
      grid.set(x1, y, z1, ridgeMat);
    }

    // Graceful face-connected horizontal eave corner kick-outs (no isolated vertical pegs)
    if (flare > 0 && l === 0) {
      for (const [sx, dx] of [[x0, -1], [x1, 1]] as const) {
        for (const [sz, dz] of [[z0, -1], [z1, 1]] as const) {
          grid.set(sx + dx, y, sz, roofMat);
          grid.set(sx, y, sz + dz, roofMat);
          grid.set(sx + dx, y, sz + dz, ridgeMat);
          if (flare >= 2) {
            grid.set(sx + dx, y, sz - dz, roofMat);
            grid.set(sx - dx, y, sz + dz, roofMat);
          }
        }
      }
    }
  }

  if (skipRidge) return;

  // Main horizontal ridge beam (mune) + onigawara end caps
  const topY = yBase + count;
  const ridgeHalfX = pyramidal ? 0 : Math.max(1, Math.round(halfW * ridgeLenRatio));
  const rx0 = Math.round(cx - ridgeHalfX);
  const rx1 = Math.round(cx + ridgeHalfX);
  const rzc = Math.round(cz);
  grid.fillBox(rx0, topY, rzc, rx1, topY, rzc, ridgeMat);
  if (!pyramidal && ridgeHalfX >= 1) {
    grid.set(rx0, topY + 1, rzc, ridgeMat);
    grid.set(rx1, topY + 1, rzc, ridgeMat);
  }
}

/** Translate (and optionally Y-rotate) a `RawVoxelMesh` into world space. */
export function transformRawVoxelMesh(
  raw: RawVoxelMesh,
  tx: number,
  ty: number,
  tz: number,
  rotY = 0,
): RawVoxelMesh {
  if (raw.quadCount === 0) return raw;
  const positions = new Float32Array(raw.positions.length);
  const normals = new Float32Array(raw.normals.length);
  const hasRot = Math.abs(rotY) > 1e-6;
  const c = hasRot ? Math.cos(rotY) : 1;
  const s = hasRot ? Math.sin(rotY) : 0;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < raw.positions.length; i += 3) {
    const px = raw.positions[i];
    const py = raw.positions[i + 1];
    const pz = raw.positions[i + 2];
    const wx = (hasRot ? px * c + pz * s : px) + tx;
    const wy = py + ty;
    const wz = (hasRot ? -px * s + pz * c : pz) + tz;
    positions[i] = wx;
    positions[i + 1] = wy;
    positions[i + 2] = wz;
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wz < minZ) minZ = wz;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
    if (wz > maxZ) maxZ = wz;

    const nx = raw.normals[i];
    const ny = raw.normals[i + 1];
    const nz = raw.normals[i + 2];
    normals[i] = hasRot ? nx * c + nz * s : nx;
    normals[i + 1] = ny;
    normals[i + 2] = hasRot ? -nx * s + nz * c : nz;
  }

  return {
    positions,
    normals,
    colors: raw.colors.slice(),
    voxels: raw.voxels.slice(),
    indices: raw.indices.slice(),
    voxelCount: raw.voxelCount,
    quadCount: raw.quadCount,
    triangleCount: raw.triangleCount,
    bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
  };
}

// ---------------------------------------------------------------------------
// TASK B.2 — 5 Signature MagicaVoxel-Sculpted Kyoto Hero Landmarks
// ---------------------------------------------------------------------------

/**
 * 1. Kyoto Tower (0.60 m voxels, real 131 m height):
 * Stepped hotel podium with glowing voxel windows, flared blue rooftop lounge bowl,
 * crisp cylindrical-voxel ivory shaft, multi-tiered observation deck with bright warm/cool glass
 * voxel ring & red-orange structural cage, tapered red-and-white antenna spire + always-lit red
 * aviation beacon at 131 m.
 */
export function buildVoxelKyotoTower(voxelSize = 0.6): RawVoxelMesh {
  const s = voxelSize;
  const skirtV = Math.max(2, Math.ceil(3.0 / s));
  let nx = Math.ceil(54 / s) + 2;
  let nz = Math.ceil(40 / s) + 2;
  // Odd grid dimensions guarantee exact concentric alignment from podium through the 1-voxel spire
  if ((nx & 1) === 0) nx++;
  if ((nz & 1) === 0) nz++;
  const ny = skirtV + Math.ceil(132 / s) + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const ivory = pal.add({ rgb: VOXEL_PALETTE.carWhite });
  const ivorySeam = pal.add({ rgb: VOXEL_PALETTE.plasterAged });
  const red = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const facadeBrown = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const facadeDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteLight = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const concreteDark = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const glassDay = pal.add({ rgb: VOXEL_PALETTE.windowGlassDay });
  const bronze = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.15 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 0.9 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.7 });
  const deckCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.45 });
  const loungeGlow = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.25 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => skirtV + Math.round(m / s);

  // 1. Hotel podium (y = -3..30 m including below-ground foundation skirt, 49 m x 36 m chamfered)
  const podHalfX = Math.round(24.5 / s);
  const podHalfZ = Math.round(18.0 / s);
  const podTop = toY(30.0);
  const cornerCut = Math.max(3, Math.round(3.0 / s));
  const px0 = icx - podHalfX;
  const px1 = icx + podHalfX;
  const pz0 = icz - podHalfZ;
  const pz1 = icz + podHalfZ;

  for (let y = 0; y <= podTop; y++) {
    const isSkirt = y < skirtV;
    const isRoof = y === podTop;
    const localY = y - skirtV;
    const lobbyTopV = Math.round(3.2 / s);
    const isLobby = !isSkirt && localY <= lobbyTopV;
    const floorStep = Math.max(4, Math.round(3.0 / s));
    const localInFloor = (localY - lobbyTopV) % floorStep;
    const isBand = !isSkirt && !isLobby && !isRoof && localInFloor === 0;
    const floorIdx = Math.floor(Math.max(0, localY) / floorStep);

    for (let z = pz0; z <= pz1; z++) {
      for (let x = px0; x <= px1; x++) {
        // Chamfered corners for Kyoto Tower Hotel silhouette
        const dxEdge = Math.min(x - px0, px1 - x);
        const dzEdge = Math.min(z - pz0, pz1 - z);
        if (dxEdge + dzEdge < cornerCut) continue;

        if (isSkirt) {
          grid.set(x, y, z, concreteDark);
          continue;
        }

        const onBoundary =
          x === px0 || x === px1 || z === pz0 || z === pz1 || dxEdge + dzEdge === cornerCut;

        if (isRoof) {
          grid.set(x, y, z, onBoundary ? ivory : concrete);
          continue;
        }
        if (!onBoundary) {
          // Solid core so hollow() removes interior cleanly without leaving shell gaps
          grid.set(x, y, z, facadeDark);
          continue;
        }
        if (isBand) {
          grid.set(x, y, z, facadeBrown);
          continue;
        }
        if (isLobby) {
          const isPillar = ((x - px0) % 4 === 0 && (z === pz0 || z === pz1)) ||
            ((z - pz0) % 4 === 0 && (x === px0 || x === px1));
          grid.set(x, y, z, isPillar ? facadeDark : (localY >= 1 && localY <= 3 ? winWarm : facadeDark));
          continue;
        }

        // Glazed hotel storeys with vertical mullions + warm/cool glowing room windows
        const along = z === pz0 || z === pz1 ? x - px0 : z - pz0;
        if (along % 4 === 0) {
          grid.set(x, y, z, facadeBrown);
        } else {
          const roomIdx = Math.floor(along / 4) + (z === pz0 ? 11 : z === pz1 ? 37 : x === px0 ? 73 : 109);
          const r = hash2i(roomIdx, floorIdx);
          grid.set(x, y, z, r < 0.44 ? winWarm : r < 0.52 ? winCool : glassDay);
        }
      }
    }
  }

  // Rooftop parapet + twin mechanical penthouses
  const paraY = podTop + 1;
  for (let z = pz0; z <= pz1; z++) {
    for (let x = px0; x <= px1; x++) {
      const dxEdge = Math.min(x - px0, px1 - x);
      const dzEdge = Math.min(z - pz0, pz1 - z);
      if (dxEdge + dzEdge === cornerCut || ((x === px0 || x === px1 || z === pz0 || z === pz1) && dxEdge + dzEdge >= cornerCut)) {
        grid.set(x, paraY, z, ivory);
      }
    }
  }
  const pentH = Math.max(2, Math.round(2.4 / s));
  for (const side of [-1, 1]) {
    const mx = icx + side * Math.round(19 / s);
    const mz = icz - Math.round(11 / s);
    grid.fillBox(mx - 3, podTop + 1, mz - 4, mx + 3, podTop + pentH, mz + 4, concreteLight);
  }

  // 2. Flared rooftop lounge bowl (30.6..39.0 m)
  const bowlY0 = toY(30.6);
  const bowlY1 = toY(39.0);
  for (let y = bowlY0; y <= bowlY1; y++) {
    const t = (y - bowlY0) / Math.max(1, bowlY1 - bowlY0);
    const radM = 9.7 + (17.0 - 9.7) * Math.pow(t, 0.88);
    const radV = radM / s;
    const isGlowRing = y === bowlY0 + 2 || y === Math.round((bowlY0 + bowlY1) * 0.5) || y === bowlY1;
    const ax = Math.max(0, Math.floor(cx - radV - 1));
    const bx = Math.min(nx - 1, Math.ceil(cx + radV + 1));
    const az = Math.max(0, Math.floor(cz - radV - 1));
    const bz = Math.min(nz - 1, Math.ceil(cz + radV + 1));
    for (let z = az; z <= bz; z++) {
      const dz = z + 0.5 - cz;
      for (let x = ax; x <= bx; x++) {
        const dx = x + 0.5 - cx;
        const dist = Math.hypot(dx, dz);
        if (dist > radV) continue;
        if (dist < radV - 1.35) {
          grid.set(x, y, z, glassDay);
        } else {
          const ang = Math.atan2(dz, dx);
          const rib = Math.abs(((ang * 16) / (Math.PI * 2)) - Math.round((ang * 16) / (Math.PI * 2))) < 0.14;
          grid.set(x, y, z, isGlowRing ? loungeGlow : rib ? bronze : glassDay);
        }
      }
    }
  }
  grid.fillCylinderY(cx, bowlY1 + 1, bowlY1 + 1, cz, 17.0 / s, 17.0 / s, ivory);

  // 3. Cylindrical white monocoque candle shaft (39..95.6 m)
  const shaftY0 = toY(39.0);
  const shaftY1 = toY(95.6);
  for (let y = shaftY0; y <= shaftY1; y++) {
    const t = (y - shaftY0) / Math.max(1, shaftY1 - shaftY0);
    const radM = 6.8 - 2.7 * Math.pow(t, 0.78);
    const radV = radM / s;
    const isSeam = (y - shaftY0) % 6 === 0 && y > shaftY0 + 2;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, isSeam ? ivorySeam : ivory);
  }

  // 4. Multi-tiered observation dish (95.4..105.4 m) with tightly attached red structural cage ribs
  const obsY0 = toY(95.4);
  const obsMid = toY(100.2);
  const obsY1 = toY(105.4);
  for (let y = obsY0; y <= obsY1; y++) {
    const u = (y - obsMid) / Math.max(1, (obsY1 - obsY0) * 0.5); // -1..+1
    const bulb = Math.sqrt(Math.max(0, 1 - u * u * 0.80));
    const glassRadV = (4.2 + 7.2 * bulb) / s;
    const ribOuterV = glassRadV + 0.95;

    if (y <= obsY0 + 3) {
      // Flared vermilion lower truss saucer transitioning seamlessly from shaft
      const tLow = (y - obsY0) / 3;
      const saucerR = (4.2 + 7.9 * Math.pow(tLow, 0.7)) / s;
      grid.fillCylinderY(cx, y, y, cz, saucerR, saucerR, red);
    } else if (y >= obsY1 - 2) {
      // Crisp stepped ivory upper crown dish tapering cleanly into white neck
      const tTop = (obsY1 - y) / 2;
      const capR = (4.5 + 6.9 * Math.pow(tTop, 0.72)) / s;
      grid.fillCylinderY(cx, y, y, cz, capR, capR, ivory);
    } else {
      // Glazed drum with directly attached (face-connected) red structural ribs & horizontal deck rings
      const isMidRing = y === obsMid;
      const isCageRing = y === obsY0 + 4 || y === obsMid || y === obsY1 - 3;
      const ax = Math.max(0, Math.floor(cx - ribOuterV - 1));
      const bx = Math.min(nx - 1, Math.ceil(cx + ribOuterV + 1));
      const az = Math.max(0, Math.floor(cz - ribOuterV - 1));
      const bz = Math.min(nz - 1, Math.ceil(cz + ribOuterV + 1));
      for (let z = az; z <= bz; z++) {
        const dz = z + 0.5 - cz;
        for (let x = ax; x <= bx; x++) {
          const dx = x + 0.5 - cx;
          const dist = Math.hypot(dx, dz);
          if (dist <= glassRadV) {
            if (isMidRing) {
              grid.set(x, y, z, ivory);
            } else if (dist >= glassRadV - 1.5) {
              const seg = Math.floor(((Math.atan2(dz, dx) + Math.PI) / (Math.PI * 2)) * 24);
              const isWarm = (seg + y) % 3 !== 0;
              grid.set(x, y, z, isWarm ? deckWarm : deckCool);
            } else {
              grid.set(x, y, z, glassDay);
            }
          } else if (dist <= ribOuterV) {
            // 12 vertical structural mullions & solid perimeter rings attached directly to glass drum (zero floating voxels)
            const ang = Math.atan2(dz, dx);
            const rib = Math.abs(((ang * 12) / (Math.PI * 2)) - Math.round((ang * 12) / (Math.PI * 2))) < 0.19;
            if (rib || isCageRing) grid.set(x, y, z, red);
          }
        }
      }
    }
  }

  // 5. Cylindrical white neck (105.4..112.6 m) + continuous face-connected red handrail ring
  const neckY0 = obsY1 + 1;
  const neckY1 = toY(112.6);
  const neckR = 3.9 / s;
  grid.fillCylinderY(cx, neckY0, neckY1, cz, neckR, neckR, ivory);
  for (let z = Math.floor(cz - neckR - 1); z <= Math.ceil(cz + neckR + 1); z++) {
    const dz = z + 0.5 - cz;
    for (let x = Math.floor(cx - neckR - 1); x <= Math.ceil(cx + neckR + 1); x++) {
      const dx = x + 0.5 - cx;
      const dist = Math.hypot(dx, dz);
      if (dist <= neckR && dist >= neckR - 1.05) {
        grid.set(x, neckY1 + 1, z, red);
      }
    }
  }

  // 6. Strictly centered red-and-white antenna mast + spire + always-lit red beacon (112.6..131.0 m)
  const mastRedY1 = toY(117.8);
  const mastMidY1 = toY(122.0);
  const mastWhiteY1 = toY(125.6);
  const spireTopY = Math.min(ny - 1, toY(131.0) - 1); // top face hits ~131.0 m above ground

  // Concentric 5x5 -> 3x3 -> 1x1 mast centered strictly on (icx, icz)
  grid.fillCylinderY(cx, neckY1 + 1, mastRedY1, cz, 2.4, 2.4, red);
  grid.fillBox(icx - 1, mastRedY1 + 1, icz - 1, icx + 1, mastMidY1, icz + 1, ivory);
  grid.fillBox(icx - 1, mastMidY1 + 1, icz - 1, icx + 1, mastWhiteY1, icz + 1, ivory);
  // Subtle red collar band mid-mast
  grid.fillBox(icx - 1, mastMidY1, icz - 1, icx + 1, mastMidY1, icz + 1, red);

  // Tapered slender 1x1 spire needle alternating red & white bands strictly along (icx, icz)
  for (let y = mastWhiteY1 + 1; y <= spireTopY - 2; y++) {
    const isRedBand = ((y - mastWhiteY1) % 3) === 0;
    grid.set(icx, y, icz, isRedBand ? red : ivory);
  }
  // Always-lit glowing red aviation beacon at 131 m summit
  grid.set(icx, spireTopY - 1, icz, beaconRed);
  grid.set(icx, spireTopY, icz, beaconRed);

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 2. Heian Shrine Great Torii (0.50 m voxels, real 24 m height x 33.9 m kasagi):
 * Vermilion octagonal-voxel columns with -3 m below-ground stone skirt, dark stone bases,
 * nuki & seamlessly connected upturned shimaki + kasagi beams, gold-framed central plaque —
 * keeping the central archway completely open and flyable.
 */
export function buildVoxelHeianTorii(voxelSize = 0.5): RawVoxelMesh {
  const s = voxelSize;
  const skirtV = Math.max(2, Math.ceil(3.0 / s));
  let nx = Math.ceil(36.0 / s) + 2;
  let nz = Math.ceil(6.0 / s) + 2;
  if ((nx & 1) === 0) nx++;
  if ((nz & 1) === 0) nz++;
  const ny = skirtV + Math.ceil(26.0 / s) + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx + 0.5;
  const cz = icz + 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const stoneBase = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const kasagiDark = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const kasagiTop = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const plaqueDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  // Keep gold non-emissive so the central plaque frame stays rich gold in daylight
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });

  const toY = (m: number) => skirtV + Math.round(m / s);
  const pillarOffset = 9.1 / s;
  const baseTopY = toY(1.8);
  const pillarTopY = toY(21.8);

  // Twin octagonal pillars + dark stone pedestals extending -3 m below ground
  for (const side of [-1, 1]) {
    const px = cx + side * pillarOffset;
    fillOctagonY(grid, px, 0, baseTopY, cz, 2.25 / s, stoneBase);
    for (let y = baseTopY + 1; y <= pillarTopY; y++) {
      const t = (y - baseTopY) / Math.max(1, pillarTopY - baseTopY);
      const r = (1.85 - 0.25 * t) / s;
      fillOctagonY(grid, px, y, y, cz, r, vermilion);
    }
    // Decorative wedge collar (daiwa / kusabi) at nuki & top joints
    const nukiJointY = toY(17.5);
    grid.fillBox(
      Math.round(px - 1.8 / s), nukiJointY, Math.round(cz - 1.3 / s),
      Math.round(px + 1.8 / s), nukiJointY + 1, Math.round(cz + 1.3 / s),
      vermilion,
    );
    grid.fillBox(
      Math.round(px - 2.0 / s), pillarTopY - 1, Math.round(cz - 1.7 / s),
      Math.round(px + 2.0 / s), pillarTopY, Math.round(cz + 1.7 / s),
      kasagiDark,
    );
  }

  // Lower tie-beam (nuki): 26 m span at y = 16.6..18.0 m (leaves y = 0..16.5 m wide open!)
  const nukiY0 = toY(16.6);
  const nukiY1 = toY(18.0);
  grid.fillBox(
    icx - Math.round(13.0 / s), nukiY0, icz - Math.round(0.85 / s),
    icx + Math.round(13.0 / s), nukiY1, icz + Math.round(0.85 / s),
    vermilion,
  );

  // Shared upward curve so shimaki and kasagi tips stay 100% face-connected with zero 1-voxel air gaps
  const kasHalf = Math.round(16.95 / s);
  const shimHalf = Math.round(15.5 / s);
  const kasY0 = toY(22.4);
  const kasThick = Math.max(3, Math.round(1.35 / s));
  const shimThick = Math.max(2, Math.round(1.2 / s));
  const liftAtX = (x: number) => {
    const u = Math.min(1, Math.abs(x + 0.5 - cx) / Math.max(1, kasHalf));
    return Math.round((0.95 / s) * Math.pow(u, 2.35));
  };

  // Upper vermilion beam (shimaki): tightly locked directly underneath kasagi across full 31 m span
  const shimDz = Math.round(1.25 / s);
  for (let x = icx - shimHalf; x <= icx + shimHalf; x++) {
    const lift = liftAtX(x);
    const sy1 = kasY0 + lift - 1;
    const sy0 = sy1 - shimThick + 1;
    grid.fillBox(x, sy0, icz - shimDz, x, sy1, icz + shimDz, vermilion);
  }

  // Stepped upward-curving dark kasagi top beam: 33.9 m span reaching ~24.5 m at tips
  const kasDz = Math.round(1.65 / s);
  for (let x = icx - kasHalf; x <= icx + kasHalf; x++) {
    const lift = liftAtX(x);
    const y0 = kasY0 + lift;
    const y1 = y0 + kasThick - 1;
    grid.fillBox(x, y0, icz - kasDz, x, y1, icz + kasDz, kasagiDark);
    grid.fillBox(x, y1, icz - kasDz + 1, x, y1, icz + kasDz - 1, kasagiTop);
  }

  // Central gold-framed plaque (gakuzuka) between nuki and shimaki
  const plX0 = icx - Math.round(1.4 / s);
  const plX1 = icx + Math.round(1.4 / s);
  const plY0 = nukiY1 + 1;
  const plY1 = kasY0 - shimThick - 1;
  const plZ0 = icz - Math.round(0.65 / s);
  const plZ1 = icz + Math.round(0.65 / s);
  grid.fillBox(plX0, plY0, plZ0, plX1, plY1, plZ1, plaqueDark);
  // Gold perimeter border on front & back faces of the plaque
  for (const zFace of [plZ0, plZ1]) {
    for (let x = plX0; x <= plX1; x++) {
      grid.set(x, plY0, zFace, gold);
      grid.set(x, plY1, zFace, gold);
    }
    for (let y = plY0; y <= plY1; y++) {
      grid.set(plX0, y, zFace, gold);
      grid.set(plX1, y, zFace, gold);
    }
    for (let y = plY0 + 1; y <= plY1 - 1; y += 2) {
      grid.set(icx, y, zFace, gold);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 3. Kinkaku-ji (Golden Pavilion, 0.40 m voxels, ~13.6 m above pond + -2.5 m pond footing skirt):
 * Pale plaster 1st floor (Housui-in), gleaming goldLeaf 2nd & 3rd floors with cleanly separated
 * golden balustrades, stepped dark shingle roofs with horizontal corner flares, and a sculpted
 * golden voxel phoenix finial on top.
 */
export function buildVoxelKinkakuji(voxelSize = 0.4): RawVoxelMesh {
  const s = voxelSize;
  const skirtV = Math.max(2, Math.ceil(2.5 / s));
  let nx = Math.ceil(20.0 / s) + 4;
  let nz = Math.ceil(18.0 / s) + 4;
  if ((nx & 1) === 0) nx++;
  if ((nz & 1) === 0) nz++;
  const ny = skirtV + Math.ceil(15.5 / s) + 3;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx;
  const cz = icz;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const wood = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const shutter = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  // Keep phoenix finial non-emissive so it gleams gold in daylight (night floodlight illuminates it)
  const goldFinial = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const roofBark = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const warmGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.7 });

  const toV = (m: number) => Math.round(m / s);

  // Stone pond footing skirt (-2.5..+0.8 m) + lakeside sosei deck extension on -X
  const baseH = Math.max(2, toV(0.8));
  const baseTopY = skirtV + baseH - 1;
  grid.fillBox(icx - toV(6.6), 0, icz - toV(6.0), icx + toV(6.6), baseTopY, icz + toV(6.0), stone);
  grid.fillBox(icx - toV(8.2), baseTopY, icz - toV(2.8), icx - toV(6.4), baseTopY, icz + toV(2.8), wood);

  // Helper to build one pavilion storey with bay pillars, dark recessed openings, and optional rail
  const buildStorey = (
    y0: number,
    hV: number,
    halfW: number,
    halfD: number,
    wallMat: number,
    pillarMat: number,
    railMat: number | null,
    litInterior: boolean,
  ) => {
    const x0 = icx - halfW;
    const x1 = icx + halfW;
    const z0 = icz - halfD;
    const z1 = icz + halfD;
    // Floor deck + veranda overhang
    grid.fillBox(x0 - 2, y0, z0 - 2, x1 + 2, y0, z1 + 2, pillarMat);
    // Core walls
    grid.fillBox(x0, y0 + 1, z0, x1, y0 + hV, z1, wallMat);
    // Recessed window bays & timber/gold bay pillars
    for (let y = y0 + 2; y <= y0 + hV - 1; y++) {
      for (let x = x0 + 2; x <= x1 - 2; x++) {
        const isPillar = (x - x0) % 5 === 0;
        const m = isPillar ? pillarMat : (litInterior && y === y0 + 2 && (x - x0) % 5 === 2 ? warmGlow : shutter);
        grid.set(x, y, z0, m);
        grid.set(x, y, z1, m);
      }
      for (let z = z0 + 2; z <= z1 - 2; z++) {
        const isPillar = (z - z0) % 5 === 0;
        const m = isPillar ? pillarMat : shutter;
        grid.set(x0, y, z, m);
        grid.set(x1, y, z, m);
      }
    }
    // Corner columns & upper tie lintel
    for (const px of [x0, x1]) {
      for (const pz of [z0, z1]) {
        grid.fillBox(px, y0 + 1, pz, px, y0 + hV, pz, pillarMat);
      }
    }
    grid.fillBox(x0, y0 + hV, z0, x1, y0 + hV, z0, pillarMat);
    grid.fillBox(x0, y0 + hV, z1, x1, y0 + hV, z1, pillarMat);
    grid.fillBox(x0, y0 + hV, z0, x0, y0 + hV, z1, pillarMat);
    grid.fillBox(x1, y0 + hV, z0, x1, y0 + hV, z1, pillarMat);

    // Encircling veranda balustrade (kouran)
    if (railMat !== null) {
      const rx0 = x0 - 2, rx1 = x1 + 2, rz0 = z0 - 2, rz1 = z1 + 2;
      const ry = y0 + 2;
      grid.fillBox(rx0, ry, rz0, rx1, ry, rz0, railMat);
      grid.fillBox(rx0, ry, rz1, rx1, ry, rz1, railMat);
      grid.fillBox(rx0, ry, rz0, rx0, ry, rz1, railMat);
      grid.fillBox(rx1, ry, rz0, rx1, ry, rz1, railMat);
      for (let x = rx0; x <= rx1; x += 3) {
        grid.set(x, y0 + 1, rz0, railMat);
        grid.set(x, y0 + 1, rz1, railMat);
      }
      for (let z = rz0; z <= rz1; z += 3) {
        grid.set(rx0, y0 + 1, z, railMat);
        grid.set(rx1, y0 + 1, z, railMat);
      }
    }
  };

  // Floor 1: Pale plaster + wood pillars (Housui-in, y = 0.8..3.6 m)
  const f1Y = baseTopY + 1;
  const f1H = Math.max(5, toV(2.8));
  const r1Layers = 3;
  buildStorey(f1Y, f1H, toV(5.5), toV(5.0), plaster, woodDark, null, true);
  fillSteppedRoof(grid, cx, cz, f1Y + f1H, toV(7.8), toV(7.2), r1Layers, roofBark, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.4,
    skipRidge: true,
  });

  // Floor 2: Gleaming goldLeaf + golden balustrade sitting cleanly ABOVE Roof 1 (zero collision!)
  const f2Y = f1Y + f1H + r1Layers;
  const f2H = Math.max(5, toV(2.4));
  const r2Layers = 3;
  buildStorey(f2Y, f2H, toV(5.1), toV(4.6), gold, gold, gold, false);
  fillSteppedRoof(grid, cx, cz, f2Y + f2H, toV(7.2), toV(6.7), r2Layers, roofBark, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.35,
    skipRidge: true,
  });

  // Floor 3: Square gleaming goldLeaf sanctuary sitting cleanly ABOVE Roof 2 (zero collision!)
  const f3Y = f2Y + f2H + r2Layers;
  const f3H = Math.max(5, toV(2.4));
  buildStorey(f3Y, f3H, toV(3.8), toV(3.8), gold, gold, gold, true);

  // Pyramidal top shingle roof + golden pedestal
  const roof3Y = f3Y + f3H;
  const roof3Layers = 5;
  fillSteppedRoof(grid, cx, cz, roof3Y, toV(5.8), toV(5.8), roof3Layers, roofBark, roofRidge, {
    pyramidal: true,
    cornerFlare: 1,
  });

  // Sculpted golden voxel Phoenix (Ho-o) finial perched cleanly on the apex (~13.6 m total above ground)
  const phY = roof3Y + roof3Layers + 1;
  grid.fillBox(icx - 1, phY - 1, icz - 1, icx + 1, phY - 1, icz + 1, gold);
  grid.fillBox(icx, phY, icz - 1, icx, phY + 1, icz + 1, goldFinial);
  grid.set(icx, phY + 2, icz + 1, goldFinial); // crest/head
  grid.set(icx, phY + 2, icz - 1, goldFinial); // face-connected uplifted tail base
  grid.set(icx, phY + 2, icz - 2, goldFinial); // uplifted tail plume
  // Face-connected outstretched phoenix wings
  for (const side of [-1, 1]) {
    grid.set(icx + side, phY + 1, icz, goldFinial);
    grid.set(icx + side * 2, phY + 1, icz, goldFinial);
    grid.set(icx + side * 2, phY + 2, icz, goldFinial);
    grid.set(icx + side * 3, phY + 2, icz, goldFinial);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-(icx + 0.5) * s, -skirtV * s, -(icz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

export interface VoxelPagodaOptions {
  storeys: number;
  baseWidth: number;
  topWidth: number;
  height: number;
  spireHeight: number;
  bodyColor?: LinearRGB;
  accentColor?: LinearRGB;
  roofColor?: LinearRGB;
  voxelSize?: number;
}

/**
 * 4. Five-Story / Three-Story Voxel Pagoda (`buildVoxelPagoda`, 0.50 m voxels):
 * Used for Toji (54.8 m, 5-storey), Yasaka (46 m, 5-storey), and Kiyomizu (31 m, 3-storey).
 * Stacked stepped voxel eaves with alternating wooden brackets, vermilion accents,
 * encircling upper balustrades, and a rising bronze/gold voxel sorin spire.
 */
export function buildVoxelPagoda(opts: VoxelPagodaOptions): RawVoxelMesh {
  const s = opts.voxelSize ?? 0.5;
  const skirtV = Math.max(2, Math.ceil(6.0 / s));
  const maxEaveW = opts.baseWidth * 2.15;
  let nx = Math.ceil(maxEaveW / s) + 6;
  if ((nx & 1) === 0) nx++;
  const nz = nx;
  const ny = skirtV + Math.ceil(opts.height / s) + 3;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx;
  const cz = icz;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const body = pal.add({ rgb: opts.bodyColor ?? VOXEL_PALETTE.woodAged });
  const accent = pal.add({ rgb: opts.accentColor ?? VOXEL_PALETTE.vermilion });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const darkDoor = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const roofMat = pal.add({ rgb: opts.roofColor ?? VOXEL_PALETTE.tileBase });
  const roofHighlight = pal.add({ rgb: VOXEL_PALETTE.tileHighlight });
  const bronze = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  // Keep gold finial non-emissive so it gleams gold in daylight
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const warmGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.75 });

  // Stone kidan foundation plinth + -6 m below-ground slope skirt + cardinal steps
  const baseH = Math.max(2, Math.round(1.5 / s));
  const plinthHalf = Math.round((opts.baseWidth * 0.78) / s);
  grid.fillBox(
    icx - plinthHalf, 0, icz - plinthHalf,
    icx + plinthHalf, skirtV + baseH - 1, icz + plinthHalf,
    stone,
  );
  const stairHalf = Math.max(2, Math.round(1.4 / s));
  for (const side of [-1, 1]) {
    grid.fillBox(
      icx - stairHalf, 0, icz + side * (plinthHalf + 1),
      icx + stairHalf, skirtV + Math.max(0, baseH - 2), icz + side * (plinthHalf + 2),
      stone,
    );
    grid.fillBox(
      icx + side * (plinthHalf + 1), 0, icz - stairHalf,
      icx + side * (plinthHalf + 2), skirtV + Math.max(0, baseH - 2), icz + stairHalf,
      stone,
    );
  }

  // Stacked pagoda storeys with clean roof-to-balustrade vertical clearance (no ridge collisions)
  const bodyTotalM = opts.height - opts.spireHeight - baseH * s;
  const storeyM = bodyTotalM / Math.max(1, opts.storeys);
  const storeyV = Math.max(6, Math.round(storeyM / s));
  let y = skirtV + baseH;

  for (let i = 0; i < opts.storeys; i++) {
    const t = i / Math.max(1, opts.storeys - 1);
    const wM = opts.baseWidth + (opts.topWidth - opts.baseWidth) * t;
    const halfBody = Math.max(2, Math.round((wM * 0.5) / s));
    const bodyH = Math.max(3, Math.round(storeyV * 0.54));
    const roofH = Math.max(3, storeyV - bodyH);

    const x0 = icx - halfBody;
    const x1 = icx + halfBody;
    const z0 = icz - halfBody;
    const z1 = icz + halfBody;

    // Core plaster/body walls + dark central door + corner/bay pillars
    grid.fillBox(x0, y, z0, x1, y + bodyH - 1, z1, plaster);
    for (let by = y; by < y + bodyH; by++) {
      // Corner columns
      for (const px of [x0, x1]) {
        for (const pz of [z0, z1]) {
          grid.set(px, by, pz, body);
        }
      }
      // Mid-face bay columns & dark central doorway
      const doorHalf = Math.max(1, Math.floor(halfBody * 0.28));
      const isDoorY = by >= y && by <= y + Math.max(1, Math.floor(bodyH * 0.65));
      for (let d = -doorHalf; d <= doorHalf; d++) {
        const doorMat = i === 0 && d === 0 && by === y + 1 ? warmGlow : darkDoor;
        if (isDoorY) {
          grid.set(icx + d, by, z0, doorMat);
          grid.set(icx + d, by, z1, doorMat);
          grid.set(x0, by, icz + d, doorMat);
          grid.set(x1, by, icz + d, doorMat);
        }
      }
      for (const sgn of [-1, 1]) {
        const bx = icx + Math.round(sgn * halfBody * 0.45);
        const bz = icz + Math.round(sgn * halfBody * 0.45);
        grid.set(bx, by, z0, body);
        grid.set(bx, by, z1, body);
        grid.set(x0, by, bz, body);
        grid.set(x1, by, bz, body);
      }
    }

    // Alternating wooden bracket complex (masugumi) stepping out beneath the eaves
    const brY = y + bodyH - 1;
    for (let x = x0 - 1; x <= x1 + 1; x++) {
      const m = (x - x0) % 2 === 0 ? accent : body;
      grid.set(x, brY, z0 - 1, m);
      grid.set(x, brY, z1 + 1, m);
    }
    for (let z = z0 - 1; z <= z1 + 1; z++) {
      const m = (z - z0) % 2 === 0 ? accent : body;
      grid.set(x0 - 1, brY, z, m);
      grid.set(x1 + 1, brY, z, m);
    }

    // Encircling balustrade (kouran) on upper storeys sitting cleanly above previous storey's roof
    if (i > 0) {
      const rx0 = x0 - 2, rx1 = x1 + 2, rz0 = z0 - 2, rz1 = z1 + 2;
      grid.fillBox(rx0, y, rz0, rx1, y, rz1, body);
      for (let x = rx0; x <= rx1; x += 2) {
        grid.set(x, y + 1, rz0, accent);
        grid.set(x, y + 1, rz1, accent);
      }
      for (let z = rz0; z <= rz1; z += 2) {
        grid.set(rx0, y + 1, z, accent);
        grid.set(rx1, y + 1, z, accent);
      }
    }

    // Broad stepped voxel roof eaves with horizontal corner kick-outs (skip apex ridge on lower tiers)
    const eaveHalf = Math.round((wM * 1.02) / s);
    fillSteppedRoof(grid, cx, cz, y + bodyH, eaveHalf, eaveHalf, roofH, roofMat, roofHighlight, {
      pyramidal: true,
      cornerFlare: 1,
      skipRidge: i < opts.storeys - 1,
    });

    y = y + bodyH + roofH;
  }

  // Rising bronze/gold voxel sorin spire centered strictly on (icx, icz) reaching exact target height
  const spireTopY = Math.min(ny - 1, skirtV + Math.round(opts.height / s) - 1);
  const spireBaseY = Math.min(y, spireTopY - 4);
  // Dew basin (roban) + inverted bowl
  grid.fillBox(icx - 2, spireBaseY, icz - 2, icx + 2, spireBaseY + 1, icz + 2, bronze);
  grid.fillBox(icx - 1, spireBaseY + 2, icz - 1, icx + 1, spireBaseY + 2, icz + 1, gold);
  // Vertical mast
  grid.fillBox(icx, spireBaseY + 2, icz, icx, spireTopY, icz, bronze);
  // 9 stacked kurin rings + golden hoju jewel finial
  const spireSpan = Math.max(4, spireTopY - spireBaseY);
  for (let k = 0; k < 9; k++) {
    const ry = spireBaseY + Math.round(spireSpan * (0.2 + k * 0.068));
    if (ry >= spireTopY - 2) break;
    const ringMat = k % 2 === 0 ? bronze : gold;
    grid.set(icx - 1, ry, icz, ringMat);
    grid.set(icx + 1, ry, icz, ringMat);
    grid.set(icx, ry, icz - 1, ringMat);
    grid.set(icx, ry, icz + 1, ringMat);
  }
  grid.set(icx, spireTopY, icz, gold);

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-(icx + 0.5) * s, -skirtV * s, -(icz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 5. Kiyomizu-dera Main Hall & Stage (`buildVoxelKiyomizuHall`, 0.45 m voxels):
 * Iconic grid of tall wooden voxel stilts/pillars anchored -10 m into Mt. Otowa's cliff,
 * intersecting cross-beams, cantilevered timber deck balcony with railings, sweeping stepped
 * voxel hipped bark roof, and hanging lanterns directly attached under the veranda eaves.
 */
export function buildVoxelKiyomizuHall(voxelSize = 0.45): RawVoxelMesh {
  const s = voxelSize;
  const skirtV = Math.max(4, Math.ceil(10.0 / s));
  let nx = Math.ceil(44.0 / s) + 4;
  if ((nx & 1) === 0) nx++;
  const ny = skirtV + Math.ceil(27.5 / s) + 2;
  const nz = Math.ceil(40.0 / s) + 4;
  const icx = Math.floor(nx / 2);
  const cx = icx;
  // Offset z origin so local world z spans roughly [-26..+13 m], matching temple-models.ts kiyomizuHall()
  const cz = Math.round(27.0 / s);

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const woodAged = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const woodCedar = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodPlank = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const darkDoor = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plasterAged });
  const barkRoof = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const lanternCore = pal.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.6 });
  // Keep lanternEdge emit >= 1.85 so both edge & core read as warm washi paper in daylight
  const lanternEdge = pal.add({ rgb: VOXEL_PALETTE.lanternEdge, emit: 1.85 });
  const sanctuaryWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.9 });

  const wx = (m: number) => Math.round(cx + m / s);
  const wy = (m: number) => skirtV + Math.round(m / s);
  const wz = (m: number) => Math.round(cz + m / s);

  const deckY = wy(13.0);

  // 1. Hillside terraced stone/timber sub-structure under the rear hall anchored down to -10 m
  grid.fillBox(wx(-16.5), 0, wz(-22.5), wx(16.5), deckY - 1, wz(-7.0), stone);
  grid.fillBox(wx(-16.0), deckY - 2, wz(-22.0), wx(16.0), deckY - 1, wz(-6.5), woodAged);

  // 2. Iconic kakezukuri open timber stilt lattice anchored -10 m into the cliff slope (6 x 3 pillars)
  const colXs = [-14.0, -8.4, -2.8, 2.8, 8.4, 14.0];
  const colZs = [-5.0, 1.0, 7.0];
  for (const xM of colXs) {
    for (const zM of colZs) {
      const ix = wx(xM);
      const iz = wz(zM);
      // Deep cliff stone footing pad at bottom of -10 m skirt
      grid.fillBox(ix - 1, 0, iz - 1, ix + 1, 2, iz + 1, stone);
      // Continuous tall 2x2 wooden stilt column rising from cliff footing (-10 m) to stage underside (+13 m)
      grid.fillBox(ix, 3, iz, ix + 1, deckY - 1, iz + 1, woodAged);
    }
  }
  // Intersecting horizontal tie-beams (nuki) bracing the stilts both above ground and along the cliff drop
  for (const braceM of [-6.8, -3.2, 0.2, 3.4, 6.6, 9.8, 12.2]) {
    const by = wy(braceM);
    for (const zM of colZs) {
      grid.fillBox(wx(-14.5), by, wz(zM), wx(14.5), by, wz(zM) + 1, woodCedar);
    }
    for (const xM of colXs) {
      grid.fillBox(wx(xM), by, wz(-6.5), wx(xM) + 1, by, wz(8.2), woodCedar);
    }
  }

  // 3. Cantilevered timber stage deck (butai: 31 m x 18 m at y = 13.0 m)
  const dx0 = wx(-15.5), dx1 = wx(15.5);
  const dz0 = wz(-8.0), dz1 = wz(10.0);
  for (let x = dx0; x <= dx1; x++) {
    const plankMat = ((x - dx0) % 3 === 0) ? woodCedar : woodPlank;
    grid.fillBox(x, deckY, dz0, x, deckY, dz1, plankMat);
  }
  // Timber balustrade railing around stage front (+Z) & left/right sides
  const railH = Math.max(2, Math.round(1.3 / s));
  for (let x = dx0; x <= dx1; x++) {
    grid.set(x, deckY + railH, dz1, woodAged);
    if ((x - dx0) % 5 === 0 || x === dx0 || x === dx1) {
      grid.fillBox(x, deckY + 1, dz1, x, deckY + railH, dz1, woodAged);
    }
  }
  for (const xSide of [dx0, dx1]) {
    for (let z = dz0; z <= dz1; z++) {
      grid.set(xSide, deckY + railH, z, woodAged);
      if ((z - dz0) % 5 === 0 || z === dz0 || z === dz1) {
        grid.fillBox(xSide, deckY + 1, z, xSide, deckY + railH, z, woodAged);
      }
    }
  }

  // 4. Main Sanctuary Hall (hondo) behind stage (y = 13.0..19.0 m, z = -22..-6 m)
  const hallY0 = deckY + 1;
  const hallY1 = wy(19.0);
  const hx0 = wx(-16.0), hx1 = wx(16.0);
  const hz0 = wz(-22.0), hz1 = wz(-6.0);
  grid.fillBox(hx0, hallY0, hz0, hx1, hallY1, hz1, woodAged);
  // Upper plaster frieze & recessed dark sanctuary openings facing the stage
  grid.fillBox(hx0 + 1, hallY1 - 2, hz0 + 1, hx1 - 1, hallY1 - 1, hz1, plaster);
  for (let x = hx0 + 2; x <= hx1 - 2; x++) {
    const isCol = (x - hx0) % 6 === 0;
    for (let y = hallY0; y <= hallY1 - 2; y++) {
      if (isCol) {
        grid.set(x, y, hz1, woodAged);
      } else {
        const isWarm = y >= hallY0 + 1 && y <= hallY0 + 4 && (x - hx0) % 6 === 3;
        grid.set(x, y, hz1, isWarm ? sanctuaryWarm : darkDoor);
      }
    }
  }

  // 5. Sweeping stepped hipped cypress-bark roof over the main hall + lower front stage canopy
  const mainRoofLayers = Math.max(8, Math.round(6.6 / s));
  fillSteppedRoof(grid, cx, wz(-13.5), hallY1, Math.round(20.0 / s), Math.round(12.5 / s), mainRoofLayers, barkRoof, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.44,
  });
  // Lower projecting front canopy eave over the stage gallery
  const canopyBaseY = wy(17.8);
  fillSteppedRoof(grid, cx, wz(-3.5), canopyBaseY, Math.round(17.5 / s), Math.round(4.0 / s), 4, barkRoof, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.72,
  });

  // 6. Warm nocturnal hanging lanterns attached directly beneath the veranda canopy eaves (no mid-air float!)
  for (let xM = -13.5; xM <= 13.5; xM += 4.5) {
    const lx = wx(xM);
    const lz = hz1 + 1;
    // Timber bracket/cord connecting directly up to the canopy eave underside and back to the gallery lintel
    grid.set(lx, canopyBaseY - 1, lz, woodAged);
    grid.set(lx, canopyBaseY - 2, lz, lanternEdge);
    grid.set(lx, canopyBaseY - 3, lz, lanternCore);
    grid.set(lx, canopyBaseY - 4, lz, lanternEdge);
  }
  // Stage-corner standing lanterns anchored directly onto the deck railing corner posts
  for (const xM of [-14.2, 14.2]) {
    const lx = wx(xM);
    const lz = dz1;
    grid.fillBox(lx, deckY + 1, lz, lx, deckY + railH, lz, woodAged);
    grid.set(lx, deckY + railH + 1, lz, lanternCore);
    grid.set(lx, deckY + railH + 2, lz, lanternEdge);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-(icx + 0.5) * s, -skirtV * s, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

// ---------------------------------------------------------------------------
// TASK B.3 — Fast Spatial-Chunked Triangle-to-Voxel Converters
// ---------------------------------------------------------------------------

export interface VoxelizePartsOptions {
  originOffset?: readonly [number, number, number];
  rotY?: number;
  maxDim?: number;
  /** Split wide compounds into spatial tiles of this span (m) so voxelSize never coarsens. */
  chunkSpan?: number;
  hollow?: boolean;
  emitBottomAtZero?: boolean;
}

/**
 * Map legacy landmark `glow` to voxel `emit`.
 * Legacy Kyoto compound parts use `glow` in `0..0.8` for spotlight night-bounce (not self-luminous glass),
 * so keep `< 1.0` non-emissive to preserve true vermilion/gold/plaster albedos under daylight shader logic.
 */
function mapPartGlowToEmit(glow: number): number {
  if (glow >= 1.0) return Math.min(2.4, glow * 0.72);
  return 0;
}

/**
 * Assign rasterization priority to legacy procedural `Part` geometry so roofs, exterior vermilion/wood
 * pillars, shutters, and gilded crests cleanly overwrite backing walls — and low-glow beams never
 * overwrite dark kawara/bark/copper roofs.
 */
function classifyPartPriority(part: Part): number {
  const [r, g, b] = part.color;
  const maxC = Math.max(r, g, b);
  const emit = mapPartGlowToEmit(part.glow ?? 0);

  // 3: Self-luminous light fixtures or gilded roof crests / phoenixes
  if (emit >= 0.8 || (r >= 0.42 && g >= 0.28 && b <= 0.14 && r > b * 3.0)) {
    return 3;
  }

  // 2: Curved/stepped roofs (kawara grey tile, Heian copper-green, Imperial cypress bark)
  const isCurvedRoofGeo = part.geo.type === 'BufferGeometry';
  if (isCurvedRoofGeo && maxC <= 0.22) return 2;
  const isCopperGreenRoof = g > r * 1.4 && g <= 0.22 && r <= 0.12;
  const isKawaraTile = maxC <= 0.13 && g >= r - 0.005;
  if (isCopperGreenRoof || isKawaraTile) return 2;
  if (maxC <= 0.14) {
    part.geo.computeBoundingBox();
    const bb = part.geo.boundingBox;
    if (bb) {
      const sx = bb.max.x - bb.min.x;
      const sy = bb.max.y - bb.min.y;
      const sz = bb.max.z - bb.min.z;
      // Flat roof fascia / ridge beam slabs
      if (sy <= 0.65 && Math.max(sx, sz) >= 1.2) return 2;
    }
  }

  // 1: Exterior vermilion columns/beams, dark timber posts/brackets, lattice shutters, dark doors, moss/stones
  const isVermilion = r >= 0.30 && r > g * 2.2 && g < 0.16;
  const isDarkWoodOrShutter = maxC <= 0.22 && r >= b;
  const isMoss = g > r * 1.2 && g > b * 1.5;
  if (isVermilion || isDarkWoodOrShutter || isMoss) return 1;

  // 0: Base backing walls, plaster cores, stone plinths, terraces, gravel courts
  return 0;
}

/**
 * Voxelize an arbitrary set of triangle inputs with automatic spatial tiling whenever horizontal
 * span exceeds `chunkSpan` so sprawling compounds (Fushimi Inari, Kyoto Station, Campus, USJ)
 * keep their crisp target `voxelSize` without exceeding `maxDim`.
 */
function voxelizeInputsChunked(
  inputs: readonly VoxelTriangleInput[],
  voxelSize: number,
  options?: { maxDim?: number; chunkSpan?: number; hollow?: boolean; emitBottomAtZero?: boolean; preferLater?: boolean },
): RawVoxelMesh {
  const maxDim = options?.maxDim ?? 192;
  const chunkSpan = options?.chunkSpan ?? voxelSize * Math.min(140, maxDim - 16);
  const hollow = options?.hollow ?? true;
  const emitBottomAtZero = options?.emitBottomAtZero ?? false;
  const preferLater = options?.preferLater ?? true;

  // Measure overall bounds first
  let minX = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxZ = -Infinity;
  let totalTris = 0;
  for (const inp of inputs) {
    const pos = inp.positions;
    const count = inp.indices ? Math.floor(inp.indices.length / 3) : Math.floor(pos.length / 9);
    totalTris += count;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], z = pos[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (totalTris === 0 || !Number.isFinite(minX)) {
    return mergeRawVoxelMeshes([]);
  }

  // Fast path: fits comfortably inside one DenseVoxelGrid
  if (maxX - minX <= chunkSpan && maxZ - minZ <= chunkSpan) {
    const { grid, palette, origin, voxelSize: actualSize } = voxelizeTriangles(inputs, {
      voxelSize,
      maxDim,
      hollow,
      preferLater,
    });
    return meshVoxelGrid(grid, palette, {
      voxelSize: actualSize,
      origin,
      emitBottomAtZero,
      greedy: true,
    });
  }

  // Spatial-tile path: bin triangles into `(cx, cz)` tiles while preserving per-priority input order
  type SubBucket = { pos: number[]; col: number[]; emit: number[]; priority: number; alwaysLit: boolean };
  const buckets = new Map<string, Map<string, SubBucket>>();
  for (const inp of inputs) {
    const pos = inp.positions;
    const idx = inp.indices;
    const col = inp.colors;
    const em = inp.emits;
    const dc = inp.defaultColor ?? [0.45, 0.45, 0.45];
    const de = inp.defaultEmit ?? 0;
    const pri = inp.priority ?? 0;
    const alwaysLit = inp.alwaysLit ?? false;
    const subKey = `${pri}:${alwaysLit ? 1 : 0}`;
    const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);

    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      const ax = pos[i0 * 3], ay = pos[i0 * 3 + 1], az = pos[i0 * 3 + 2];
      const bx = pos[i1 * 3], by = pos[i1 * 3 + 1], bz = pos[i1 * 3 + 2];
      const cxp = pos[i2 * 3], cyp = pos[i2 * 3 + 1], czp = pos[i2 * 3 + 2];
      const mx = (ax + bx + cxp) / 3;
      const mz = (az + bz + czp) / 3;
      const key = `${Math.floor(mx / chunkSpan)},${Math.floor(mz / chunkSpan)}`;
      let tile = buckets.get(key);
      if (!tile) buckets.set(key, (tile = new Map()));
      let b = tile.get(subKey);
      if (!b) tile.set(subKey, (b = { pos: [], col: [], emit: [], priority: pri, alwaysLit }));
      b.pos.push(ax, ay, az, bx, by, bz, cxp, cyp, czp);
      if (col) {
        b.col.push(
          col[i0 * 3], col[i0 * 3 + 1], col[i0 * 3 + 2],
          col[i1 * 3], col[i1 * 3 + 1], col[i1 * 3 + 2],
          col[i2 * 3], col[i2 * 3 + 1], col[i2 * 3 + 2],
        );
      } else {
        b.col.push(dc[0], dc[1], dc[2], dc[0], dc[1], dc[2], dc[0], dc[1], dc[2]);
      }
      if (em) {
        b.emit.push(em[i0], em[i1], em[i2]);
      } else {
        b.emit.push(de, de, de);
      }
    }
  }

  const meshes: RawVoxelMesh[] = [];
  for (const tile of buckets.values()) {
    const subInputs: VoxelTriangleInput[] = [];
    for (const b of tile.values()) {
      subInputs.push({
        positions: new Float32Array(b.pos),
        colors: new Float32Array(b.col),
        emits: new Float32Array(b.emit),
        priority: b.priority,
        alwaysLit: b.alwaysLit,
      });
    }
    const { grid, palette, origin, voxelSize: actualSize } = voxelizeTriangles(subInputs, {
      voxelSize,
      maxDim,
      hollow,
      preferLater,
    });
    const m = meshVoxelGrid(grid, palette, {
      voxelSize: actualSize,
      origin,
      emitBottomAtZero,
      greedy: true,
    });
    if (m.quadCount > 0) meshes.push(m);
  }
  return mergeRawVoxelMeshes(meshes);
}

function collectPartsTriangleInputs(
  parts: readonly Part[],
  opts: VoxelizePartsOptions,
): VoxelTriangleInput[] {
  const offset = opts.originOffset ?? [0, 0, 0];
  const rotY = opts.rotY ?? 0;
  const hasRot = Math.abs(rotY) > 1e-6;
  const hasOff = offset[0] !== 0 || offset[1] !== 0 || offset[2] !== 0;
  const cos = hasRot ? Math.cos(rotY) : 1;
  const sin = hasRot ? Math.sin(rotY) : 0;

  const inputs: VoxelTriangleInput[] = [];
  for (const part of parts) {
    const posAttr = part.geo.getAttribute('position');
    if (!posAttr || posAttr.count < 3) continue;
    let positions: Float32Array;
    if (hasRot || hasOff) {
      positions = new Float32Array(posAttr.count * 3);
      for (let i = 0; i < posAttr.count; i++) {
        const px = posAttr.getX(i);
        const py = posAttr.getY(i);
        const pz = posAttr.getZ(i);
        positions[i * 3] = (hasRot ? px * cos + pz * sin : px) + offset[0];
        positions[i * 3 + 1] = py + offset[1];
        positions[i * 3 + 2] = (hasRot ? -px * sin + pz * cos : pz) + offset[2];
      }
    } else if (posAttr.array instanceof Float32Array) {
      positions = posAttr.array;
    } else {
      positions = Float32Array.from(posAttr.array as ArrayLike<number>);
    }

    const idxAttr = part.geo.getIndex();
    inputs.push({
      positions,
      indices: idxAttr ? idxAttr.array : undefined,
      defaultColor: [
        Math.max(0, Math.min(1, part.color[0])),
        Math.max(0, Math.min(1, part.color[1])),
        Math.max(0, Math.min(1, part.color[2])),
      ],
      defaultEmit: mapPartGlowToEmit(part.glow ?? 0),
      priority: classifyPartPriority(part),
    });
  }
  return inputs;
}

/**
 * Cooperatively time-sliced variant of `voxelizeParts` used only for unbaked fallback `extraParts`:
 * yields between spatial chunk tiles so live fallback voxelization never blocks the main thread.
 */
async function voxelizePartsAsync(
  parts: readonly Part[],
  voxelSize: number,
  opts: VoxelizePartsOptions = {},
): Promise<RawVoxelMesh> {
  const inputs = collectPartsTriangleInputs(parts, opts);
  const maxDim = opts.maxDim ?? 256;
  const chunkSpan = opts.chunkSpan ?? 0;
  const hollow = opts.hollow ?? true;
  const emitBottomAtZero = opts.emitBottomAtZero ?? false;

  if (inputs.length === 0) {
    return voxelizeInputsChunked(inputs, voxelSize, {
      maxDim,
      chunkSpan,
      hollow,
      emitBottomAtZero,
      preferLater: true,
    });
  }

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const inp of inputs) {
    const pos = inp.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], z = pos[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  if (chunkSpan <= 0 || (spanX <= chunkSpan && spanZ <= chunkSpan)) {
    return voxelizeInputsChunked(inputs, voxelSize, {
      maxDim,
      chunkSpan,
      hollow,
      emitBottomAtZero,
      preferLater: true,
    });
  }

  type SubBucket = { pos: number[]; col: number[]; emit: number[]; priority: number; alwaysLit: boolean };
  const buckets = new Map<string, Map<string, SubBucket>>();
  for (const inp of inputs) {
    const pos = inp.positions;
    const idx = inp.indices;
    const col = inp.colors;
    const em = inp.emits;
    const dc = inp.defaultColor ?? [0.45, 0.45, 0.45];
    const de = inp.defaultEmit ?? 0;
    const pri = inp.priority ?? 0;
    const alwaysLit = inp.alwaysLit ?? false;
    const subKey = `${pri}:${alwaysLit ? 1 : 0}`;
    const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(pos.length / 9);

    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      const ax = pos[i0 * 3], ay = pos[i0 * 3 + 1], az = pos[i0 * 3 + 2];
      const bx = pos[i1 * 3], by = pos[i1 * 3 + 1], bz = pos[i1 * 3 + 2];
      const cxp = pos[i2 * 3], cyp = pos[i2 * 3 + 1], czp = pos[i2 * 3 + 2];
      const mx = (ax + bx + cxp) / 3;
      const mz = (az + bz + czp) / 3;
      const key = `${Math.floor(mx / chunkSpan)},${Math.floor(mz / chunkSpan)}`;
      let tile = buckets.get(key);
      if (!tile) buckets.set(key, (tile = new Map()));
      let b = tile.get(subKey);
      if (!b) tile.set(subKey, (b = { pos: [], col: [], emit: [], priority: pri, alwaysLit }));
      b.pos.push(ax, ay, az, bx, by, bz, cxp, cyp, czp);
      if (col) {
        b.col.push(
          col[i0 * 3], col[i0 * 3 + 1], col[i0 * 3 + 2],
          col[i1 * 3], col[i1 * 3 + 1], col[i1 * 3 + 2],
          col[i2 * 3], col[i2 * 3 + 1], col[i2 * 3 + 2],
        );
      } else {
        b.col.push(dc[0], dc[1], dc[2], dc[0], dc[1], dc[2], dc[0], dc[1], dc[2]);
      }
      if (em) {
        b.emit.push(em[i0], em[i1], em[i2]);
      } else {
        b.emit.push(de, de, de);
      }
    }
  }

  const meshes: RawVoxelMesh[] = [];
  const tiles = [...buckets.values()];
  let sliceStart = performance.now();
  for (let ti = 0; ti < tiles.length; ti++) {
    const tile = tiles[ti];
    const subInputs: VoxelTriangleInput[] = [];
    for (const b of tile.values()) {
      subInputs.push({
        positions: new Float32Array(b.pos),
        colors: new Float32Array(b.col),
        emits: new Float32Array(b.emit),
        priority: b.priority,
        alwaysLit: b.alwaysLit,
      });
    }
    const { grid, palette, origin, voxelSize: actualSize } = voxelizeTriangles(subInputs, {
      voxelSize,
      maxDim,
      hollow,
      preferLater: true,
    });
    const m = meshVoxelGrid(grid, palette, {
      voxelSize: actualSize,
      origin,
      emitBottomAtZero,
      greedy: true,
    });
    if (m.quadCount > 0) meshes.push(m);
    const elapsed = performance.now() - sliceStart;
    if (ti + 1 < tiles.length && elapsed >= 8) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
  }
  return mergeRawVoxelMeshes(meshes);
}

/**
 * Convert legacy procedural `Part[]` arrays (Toji halls, Heian compound, Ryoan-ji, Imperial Palace,
 * Nijo Castle, Fushimi Inari, Byodoin, Togetsukyo, Katsura) into a crisp
 * Greedy-Meshed, AO-baked `RawVoxelMesh` with ZERO smooth/sloped surfaces left.
 */
export function voxelizeParts(
  parts: readonly Part[],
  voxelSize: number,
  originOffsetOrOptions?: readonly [number, number, number] | VoxelizePartsOptions,
): RawVoxelMesh {
  const opts: VoxelizePartsOptions = Array.isArray(originOffsetOrOptions)
    ? { originOffset: originOffsetOrOptions as readonly [number, number, number] }
    : ((originOffsetOrOptions as VoxelizePartsOptions | undefined) ?? {});

  const inputs = collectPartsTriangleInputs(parts, opts);

  return voxelizeInputsChunked(inputs, voxelSize, {
    maxDim: opts.maxDim,
    chunkSpan: opts.chunkSpan,
    hollow: opts.hollow,
    emitBottomAtZero: opts.emitBottomAtZero,
    preferLater: true,
  });
}

// ---------------------------------------------------------------------------
// TASK B.4 — Runtime Three.js Object3D / glTF Voxelizer
// ---------------------------------------------------------------------------

/** Curated MagicaVoxel architectural tones for Kyoto Station District commercial blocks. */
const STATION_DISTRICT_PALETTE: readonly LinearRGB[] = [
  [0.42, 0.37, 0.30], // Warm limestone beige (hotels / Avanti / north blocks)
  [0.33, 0.33, 0.32], // Brushed architectural concrete
  [0.47, 0.43, 0.36], // Warm ivory stone plaster
  [0.39, 0.25, 0.18], // Warm Kyoto terracotta-tan brick facade
  [0.21, 0.25, 0.31], // Sleek slate-blue glass office tower
  [0.37, 0.31, 0.26], // Warm taupe granite commercial block
];

const STATION_MAIN_PALETTE: readonly LinearRGB[] = [
  [0.32, 0.35, 0.39], // Kyoto Station titanium-granite concrete structural wings
  [0.22, 0.26, 0.31], // Brushed steel-and-glass curtain wall bays
  [0.38, 0.37, 0.34], // Warm architectural limestone concourse walls
];

/**
 * Dedicated MagicaVoxel facade shader for Kyoto Station & surrounding Station District blocks:
 * adds authentic per-block color variety, distinct darker roofs, crisp recessed 2×3 architectural
 * windows (dark slate glass by day, warm amber & office-white lit rooms by night), and bright
 * street-level commercial storefronts matching `voxel-buildings.ts`.
 */
function createStationBuildingVoxelMaterial(
  env: Env,
  voxelLights: VoxelLightRig,
  groundY: number,
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      uVoxelToneAmp: { value: 0.045 },
      uVoxelHueAmp: { value: 0.018 },
      uVoxelSeam: { value: 0.95 },
      uVoxelSnow: { value: 1.0 },
      uStationGroundY: { value: groundY },
    },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute vec4 aVoxel;
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;
      void main() {
        vNormalL = normal;
        vVoxel = aVoxel;
        vColor = aColor;
        vec4 worldPos = modelMatrix * vec4(position, 1.);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vWorld = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      uniform float uStationGroundY;
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;

      void main() {
        // Uniform control flow for derivatives and sunShadow before any branch.
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        vec3 n = normalize(vNormalW);
        float sh = sunShadow(vWorld, n);
        float dist = length(vWorld - cameraPosition);

        // Use authentic per-material architectural color from vColor (no artificial mid-wall seams),
        // and reserve spatial hashing for hotel/office suite window occupancy & light warmth.
        vec2 suite = floor(vWorld.xz / 14.0);
        float bh0 = hash12(suite + vec2(3.1, 17.7));
        vec3 base = vColor;
        float signedEmit = vVoxel.w;

        if (abs(n.y) > .5) {
          // Architectural concrete/gravel roof deck with subtle slab variation (no roof windows)
          float roofTile = hash12(floor(vWorld.xz * .25));
          base = mix(base * .54, vec3(.17, .18, .20), .48) * (.90 + .16 * roofTile);
        } else {
          // Vertical facade: crisp MagicaVoxel 2.6 m bay × 3.6 m floor recessed windows
          float along = abs(n.z) >= abs(n.x) ? vWorld.x : vWorld.z;
          float h = max(0., vWorld.y - uStationGroundY);
          vec2 room = vec2(along / 2.6, h / 3.6);
          vec2 cell = floor(room);
          vec2 uv = fract(room);
          float detailFade = 1. - smoothstep(650., 1450., dist);

          // Floor cornice / spandrel band between storeys
          float spandrel = step(uv.y, .14);
          base *= mix(1., .84, spandrel * detailFade);

          // Recessed window aperture
          bool inWin = (h > 1.2) && (uv.x > .16 && uv.x < .84) && (uv.y > .22 && uv.y < .78);
          bool isShopfront = (h >= .45 && h <= 4.0) && (uv.x > .08 && uv.x < .92);

          if (isShopfront) {
            float shopHash = hash12(vec2(cell.x, floor(vWorld.z * .05) + 19.0));
            float shopLit = step(shopHash, .75);
            vec3 glassDay = vec3(.055, .075, .105);
            vec3 shopGlow = mix(vec3(1.0, .68, .30), vec3(1.0, .84, .60), hash12(cell + vec2(7.0, 2.0)));
            base = mix(base, mix(glassDay, shopGlow, uCity * shopLit), detailFade);
            signedEmit = max(signedEmit, shopLit * 1.05 * detailFade);
          } else if (inWin) {
            float floorId = cell.y;
            float groupId = floor(cell.x * .34);
            float blkSeed = bh0 * 37.0;
            float occ = .16 + .30 * uLit;
            float grpRoll = hash12(vec2(groupId + blkSeed, floorId * 1.37));
            float roomRoll = hash12(cell + vec2(blkSeed * 2.1, 11.4));
            float lit = step(mix(roomRoll, grpRoll, .58), occ);

            // Warm MagicaVoxel amber interior mixed with ~25% crisp hotel/office neutral white
            float toneRoll = hash12(cell + vec2(53.0, 29.0));
            vec3 winGlow = toneRoll > .75 ? vec3(.94, .92, .88) : mix(vec3(1.0, .60, .22), vec3(1.0, .78, .42), toneRoll * 1.30);
            vec3 glassDay = vec3(.052, .072, .102);

            base = mix(base, mix(glassDay, winGlow, uCity * lit), detailFade);
            signedEmit = max(signedEmit, lit * mix(.74, 1.14, hash12(cell + vec2(5.0, 81.0))) * detailFade);
          }
        }

        vec3 col = shadeVoxelSurface(
          base,
          vWorld,
          n,
          vNormalL,
          vVoxel.xy,
          vVoxel.z,
          signedEmit,
          sh,
          fw,
          fwv
        );
        gl_FragColor = vec4(col, 1.);
      }
    `,
    side: THREE.FrontSide,
  });
  mat.customProgramCacheKey = () => 'voxel-station-facade';
  return mat;
}

/**
 * Translucent steel-matrix glass voxel shader for Kyoto Station's iconic Hiroshi Hara atrium canopy.
 * Renders crisp 3.2 m dark graphite steel truss ribs with semi-transparent slate glass panes and
 * a gentle warm concourse interior glow at night (never blowing out into a white billboard).
 */
function createStationAtriumVoxelMaterial(
  env: Env,
  voxelLights: VoxelLightRig,
): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      ...voxelLights.uniforms,
      uVoxelToneAmp: { value: 0.02 },
      uVoxelHueAmp: { value: 0.01 },
      uVoxelSeam: { value: 0.85 },
      uVoxelSnow: { value: 0.3 },
    },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute vec4 aVoxel;
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;
      void main() {
        vNormalL = normal;
        vVoxel = aVoxel;
        vColor = aColor;
        vec4 worldPos = modelMatrix * vec4(position, 1.);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vWorld = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${VOXEL_SHADE_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormalW;
      varying vec3 vNormalL;
      varying vec3 vColor;
      varying vec4 vVoxel;

      void main() {
        vec2 fwv = fwidth(vVoxel.xy);
        float fw = max(fwv.x, fwv.y);
        vec3 n = normalize(vNormalW) * (gl_FrontFacing ? 1. : -1.);
        float sh = sunShadow(vWorld, n);

        // 3.2 m Kyoto Station steel space-frame matrix grid
        vec3 g = abs(fract(vWorld / 3.2 + .5) - .5);
        float barX = step(g.x, .11);
        float barY = step(g.y, .11);
        float barZ = step(g.z, .11);
        // Pick the two axes lying in the voxel face plane
        float bars = abs(n.y) > .5
          ? max(barX, barZ)
          : (abs(n.x) > .5 ? max(barY, barZ) : max(barX, barY));

        vec3 steelCol = vec3(.13, .15, .18);
        vec3 glassCol = vec3(.14, .21, .28);
        vec3 base = mix(glassCol, steelCol, bars);

        // Subtle warm architectural concourse glow through glass panes at night (no bloom blowout)
        float signedEmit = mix(.14, 0., bars);
        vec3 emitTint = mix(vec3(.55, .40, .24), base, bars);
        vec3 shaded = shadeVoxelSurface(
          mix(base, emitTint, uCity * (1. - bars) * .45),
          vWorld,
          n,
          vNormalL,
          vVoxel.xy,
          vVoxel.z,
          signedEmit,
          sh,
          fw,
          fwv
        );

        vec3 viewDir = normalize(cameraPosition - vWorld);
        float grazing = pow(max(0., 1. - abs(dot(viewDir, n))), 2.5);
        float alpha = mix(.28 + .26 * grazing, .92, bars);
        gl_FragColor = vec4(shaded, alpha);
      }
    `,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
  });
  mat.customProgramCacheKey = () => 'voxel-station-atrium';
  return mat;
}

/** Palette mapping for KUAS Uzumasa & Kameoka Campus architectural material codes (`CM.*`). */
const CAMPUS_MATERIAL_MAP: Record<number, { rgb: LinearRGB; emit: number }> = {
  [CM.wall]: { rgb: VOXEL_PALETTE.plasterAged, emit: 0 },
  [CM.glass]: { rgb: VOXEL_PALETTE.windowGlassDay, emit: 0.35 },
  [CM.concrete]: { rgb: VOXEL_PALETTE.concreteLight, emit: 0 },
  [CM.roof]: { rgb: VOXEL_PALETTE.concreteDark, emit: 0 },
  [CM.plant]: { rgb: VOXEL_PALETTE.concreteMid, emit: 0 },
  [CM.metal]: { rgb: VOXEL_PALETTE.concreteLight, emit: 0 },
  [CM.paving]: { rgb: VOXEL_PALETTE.sidewalkTile, emit: 0 },
  // Warm Kyoto brick facade tone (distinct from pale plaster walls)
  [CM.brick]: { rgb: [0.36, 0.16, 0.11], emit: 0 },
  // Slim dark architectural glass/metal railing (never thick white vendingWhite walls)
  [CM.railing]: { rgb: VOXEL_PALETTE.windowGlassDay, emit: 0 },
  [CM.timber]: { rgb: VOXEL_PALETTE.woodCedar, emit: 0 },
  [CM.leaves]: { rgb: VOXEL_PALETTE.cedar[1], emit: 0 },
  [CM.steel]: { rgb: VOXEL_PALETTE.concreteDark, emit: 0 },
  [CM.white]: { rgb: VOXEL_PALETTE.carWhite, emit: 0 },
  [CM.lamp]: { rgb: VOXEL_PALETTE.lampLed, emit: 2.35 },
  [CM.lawn]: { rgb: VOXEL_PALETTE.broadleaf[1], emit: 0 },
  [CM.terracotta]: { rgb: VOXEL_PALETTE.jurakuWall, emit: 0 },
  [CM.sportsGround]: { rgb: VOXEL_PALETTE.riverGravel, emit: 0 },
  [CM.weatheredConcrete]: { rgb: VOXEL_PALETTE.concreteMid, emit: 0 },
};

function isStationDetailMaterial(mat: THREE.Material | undefined): boolean {
  const sm = mat as THREE.ShaderMaterial | undefined;
  return Boolean(
    sm?.uniforms &&
      (sm.uniforms.uStationFlags !== undefined || typeof sm.uniforms.uPlaza?.value === 'number'),
  );
}

function extractMaterialRgbEmit(
  mat: THREE.Material | undefined,
  meshName = '',
  groupIdx = 0,
): { rgb: LinearRGB; emit: number; role: 'generic' | 'plaza' | 'atrium' | 'station-facade' } {
  if (/^Plaza-/i.test(meshName)) {
    return { rgb: VOXEL_PALETTE.sidewalkTile, emit: 0, role: 'plaza' };
  }
  if (!mat) return { rgb: [0.36, 0.36, 0.34], emit: 0, role: 'generic' };

  // Support custom ShaderMaterials such as station-detail.ts (uTint / uStationFlags / uPlaza)
  const sm = mat as THREE.ShaderMaterial;
  if (sm.uniforms) {
    const uFlags = sm.uniforms.uStationFlags?.value as THREE.Vector4 | undefined;
    const uPlaza = sm.uniforms.uPlaza?.value as number | undefined;
    if (uFlags || typeof uPlaza === 'number') {
      if (typeof uPlaza === 'number' && uPlaza > 0.5) {
        if (uPlaza < 1.5) return { rgb: VOXEL_PALETTE.asphalt, emit: 0, role: 'plaza' };
        if (uPlaza < 2.5) return { rgb: VOXEL_PALETTE.sidewalkTile, emit: 0, role: 'plaza' };
        return { rgb: VOXEL_PALETTE.broadleaf[1], emit: 0, role: 'plaza' };
      }
      const isAtriumGlass = Boolean(uFlags && uFlags.y > 0.5) || /glass|atrium|skylight|canopy/i.test(meshName);
      if (isAtriumGlass) {
        return { rgb: [0.14, 0.21, 0.28], emit: 0, role: 'atrium' };
      }
      const isDistrict = Boolean(uFlags && uFlags.w > 0.5);
      const hasPhoto = Boolean(uFlags && uFlags.x > 0.5);
      if (isDistrict) {
        // Untextured District -1 roofs/service blocks stay muted concrete; textured facade clusters
        // receive distinct warm Kyoto commercial tones.
        const pal = hasPhoto
          ? STATION_DISTRICT_PALETTE[Math.abs(groupIdx) % STATION_DISTRICT_PALETTE.length]
          : ([0.24, 0.25, 0.26] as LinearRGB);
        return { rgb: pal, emit: 0, role: 'station-facade' };
      }
      // Kyoto Station main building envelope & installations (KYcb0061_*)
      const mainPal = STATION_MAIN_PALETTE[Math.abs(groupIdx) % STATION_MAIN_PALETTE.length];
      return { rgb: mainPal, emit: 0, role: 'station-facade' };
    }
  }

  const m = mat as THREE.MeshStandardMaterial;
  let r = 0.36, g = 0.36, b = 0.34;
  if (m.color && typeof m.color.r === 'number') {
    r = m.color.r;
    g = m.color.g;
    b = m.color.b;
  }
  let emit = 0;
  if (m.emissive && typeof m.emissive.r === 'number') {
    const strength = m.emissiveIntensity ?? 1;
    const emMax = Math.max(m.emissive.r, m.emissive.g, m.emissive.b) * strength;
    if (emMax > 0.05) {
      emit = Math.min(3.0, emMax);
      if (r + g + b < 0.15) {
        const inv = 1 / Math.max(1e-4, Math.max(m.emissive.r, m.emissive.g, m.emissive.b));
        r = m.emissive.r * inv;
        g = m.emissive.g * inv;
        b = m.emissive.b * inv;
      }
    }
  }
  return {
    rgb: [Math.max(0, Math.min(1, r)), Math.max(0, Math.min(1, g)), Math.max(0, Math.min(1, b))],
    emit,
    role: 'generic',
  };
}

/** Filter triangle indices to skip flat ground sheets (campus grounds) or water polygons (`aStyle === 5`). */
function filterIndicesForVoxelize(
  worldPos: Float32Array,
  rawIndices: ArrayLike<number> | undefined,
  vertCount: number,
  campusMatAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  styleAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
): Uint32Array | ArrayLike<number> | undefined {
  if (!campusMatAttr && !styleAttr) return rawIndices;

  const triCount = rawIndices ? Math.floor(rawIndices.length / 3) : Math.floor(vertCount / 3);
  const kept: number[] = [];

  for (let t = 0; t < triCount; t++) {
    const i0 = rawIndices ? rawIndices[t * 3] : t * 3;
    const i1 = rawIndices ? rawIndices[t * 3 + 1] : t * 3 + 1;
    const i2 = rawIndices ? rawIndices[t * 3 + 2] : t * 3 + 2;

    if (styleAttr && Math.round(styleAttr.getX(i0)) === 5) {
      // Skip water triangles (USJ Lagoon, Heijo Palace ponds) so ponds stay water instead of blue slabs
      continue;
    }

    if (campusMatAttr) {
      const mCode = Math.round(campusMatAttr.getX(i0));
      if (mCode === CM.sportsGround) continue;
      if (mCode === CM.paving || mCode === CM.leaves || mCode === CM.lawn) {
        const ax = worldPos[i0 * 3], ay = worldPos[i0 * 3 + 1], az = worldPos[i0 * 3 + 2];
        const bx = worldPos[i1 * 3], by = worldPos[i1 * 3 + 1], bz = worldPos[i1 * 3 + 2];
        const cx = worldPos[i2 * 3], cy = worldPos[i2 * 3 + 1], cz = worldPos[i2 * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const area2 = Math.hypot(nx, ny, nz);
        const absNy = area2 > 1e-6 ? Math.abs(ny) / area2 : 1;
        const dy = Math.max(ay, by, cy) - Math.min(ay, by, cy);
        const triArea = area2 * 0.5;
        if (mCode === CM.paving && absNy > 0.85 && dy < 0.45) continue;
        if (mCode === CM.leaves && absNy > 0.85 && triArea > 2.5) continue;
        if (mCode === CM.lawn && absNy > 0.85 && triArea > 4.0) continue;
      }
    }

    kept.push(i0, i1, i2);
  }

  return new Uint32Array(kept);
}

/**
 * Convert any loaded Three.js `Object3D` hierarchy (e.g. Kyoto Station `stationDetail`/`stationFar`,
 * Kameoka Campus `aMat` architecture, regional Osaka/Nara landmarks, airports) into crisp
 * Greedy-Meshed voxel meshes sharing a single `createVoxelMaterial(env, voxelLights)` shader
 * (or specialized station facade/atrium shaders when converting Kyoto Station survey models).
 */
export function voxelizeThreeObject(
  root: THREE.Object3D,
  env: Env,
  voxelLights: VoxelLightRig,
  voxelSize = 1.0,
  options?: {
    maxDim?: number;
    chunkSpan?: number;
    name?: string;
    srgbVertexColors?: boolean;
    /** Merge all traversed sub-meshes by shader role (generic/facade/atrium) to minimize draw calls (default true). */
    mergeByRole?: boolean;
  },
): THREE.Group {
  root.updateMatrixWorld(true);
  const group = new THREE.Group();
  group.name = options?.name ?? `voxel-${root.name || 'object'}`;
  let stdMat: THREE.ShaderMaterial | null = null;
  let stationFacadeMat: THREE.ShaderMaterial | null = null;
  let stationAtriumMat: THREE.ShaderMaterial | null = null;
  const getStdMat = () => (stdMat ??= createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-three-obj' }));

  const vTmp = new THREE.Vector3();
  const srgbColors = options?.srgbVertexColors ?? false;
  const mergeByRole = options?.mergeByRole ?? true;

  // Cross-traversal merged role accumulators (cuts Kyoto Station from ~15-30 draw calls to <= 3)
  const mergedGenericInputs: VoxelTriangleInput[] = [];
  const mergedFacadeInputs: VoxelTriangleInput[] = [];
  const mergedAtriumInputs: VoxelTriangleInput[] = [];
  let mergedStationGroundY = 26.0;
  let hasMergedStationGroundY = false;
  let genericMeshCount = 0;
  let facadeMeshCount = 0;
  let atriumMeshCount = 0;
  let firstGenericName = '';
  let firstFacadeName = '';
  let firstAtriumName = '';

  const emitBucket = (
    inputs: VoxelTriangleInput[],
    mat: THREE.ShaderMaterial,
    meshName: string,
    optsBucket: { hollow: boolean; castShadow: boolean },
  ) => {
    if (inputs.length === 0) return;
    const raw = voxelizeInputsChunked(inputs, voxelSize, {
      maxDim: options?.maxDim ?? 192,
      chunkSpan: options?.chunkSpan,
      hollow: optsBucket.hollow,
      preferLater: true,
    });
    if (raw.quadCount === 0) return;
    const vGeo = voxelMeshToGeometry(raw);
    const vMesh = new THREE.Mesh(vGeo, mat);
    vMesh.name = meshName;
    vMesh.userData.voxelCount = raw.voxelCount;
    if (optsBucket.castShadow) vMesh.layers.enable(1); // SHADOW_LAYER
    group.add(vMesh);
  };

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
    const geo = obj.geometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return;

    const worldPos = new Float32Array(posAttr.count * 3);
    const mw = obj.matrixWorld;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < posAttr.count; i++) {
      vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(mw);
      worldPos[i * 3] = vTmp.x;
      worldPos[i * 3 + 1] = vTmp.y;
      worldPos[i * 3 + 2] = vTmp.z;
      if (vTmp.x < minX) minX = vTmp.x;
      if (vTmp.y < minY) minY = vTmp.y;
      if (vTmp.z < minZ) minZ = vTmp.z;
      if (vTmp.x > maxX) maxX = vTmp.x;
      if (vTmp.y > maxY) maxY = vTmp.y;
      if (vTmp.z > maxZ) maxZ = vTmp.z;
    }

    const colAttr = geo.getAttribute('aColor') ?? geo.getAttribute('color');
    const emitAttr = geo.getAttribute('aEmit') ?? geo.getAttribute('aGlow');
    const styleAttr = geo.getAttribute('aStyle');
    const campusMatAttr = geo.getAttribute('aMat');
    const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
    const hasStationMats = materials.some((m) => isStationDetailMaterial(m));

    // Skip thin flat standalone ground sheets (large footprint with height < 0.6 m)
    if (!hasStationMats && !campusMatAttr && !styleAttr && (maxY - minY) < 0.6 && (maxX - minX) * (maxZ - minZ) > 120) {
      return;
    }

    // landmark-builder.ts stores sRGB in aColor + has aStyle attribute
    const convertSrgb = srgbColors || Boolean(styleAttr && geo.getAttribute('aColor'));

    let vertColors: Float32Array | undefined;
    let vertEmits: Float32Array | undefined;

    if (campusMatAttr && !colAttr) {
      // Kameoka / KUAS campus architecture carrying CM.* material codes in `aMat`
      vertColors = new Float32Array(posAttr.count * 3);
      vertEmits = new Float32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) {
        const mCode = Math.round(campusMatAttr.getX(i));
        if (mCode === CM.glass) {
          const x = worldPos[i * 3];
          const y = worldPos[i * 3 + 1];
          const z = worldPos[i * 3 + 2];
          const cellH = hash2i(Math.floor(x / 3.2) + Math.floor(z / 3.2), Math.floor(y / 3.8));
          const lit = cellH < 0.56;
          const warm = hash2i(Math.floor(x / 3.2) + 17, Math.floor(z / 3.2) + 31) < 0.72;
          const c = lit
            ? (warm ? VOXEL_PALETTE.windowWarm : ([1.0, 0.90, 0.72] as LinearRGB))
            : VOXEL_PALETTE.windowGlassDay;
          vertColors[i * 3] = c[0];
          vertColors[i * 3 + 1] = c[1];
          vertColors[i * 3 + 2] = c[2];
          vertEmits[i] = lit ? 2.1 : 0;
        } else {
          const entry = CAMPUS_MATERIAL_MAP[mCode] ?? { rgb: VOXEL_PALETTE.plaster, emit: 0 };
          vertColors[i * 3] = entry.rgb[0];
          vertColors[i * 3 + 1] = entry.rgb[1];
          vertColors[i * 3 + 2] = entry.rgb[2];
          vertEmits[i] = entry.emit;
        }
      }
    } else if (colAttr) {
      vertColors = new Float32Array(posAttr.count * 3);
      if (emitAttr || styleAttr) vertEmits = new Float32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) {
        let r = Math.max(0, Math.min(1, colAttr.getX(i)));
        let g = Math.max(0, Math.min(1, colAttr.getY(i)));
        let b = Math.max(0, Math.min(1, colAttr.getZ(i)));
        if (convertSrgb) {
          r = Math.pow(r, 2.2);
          g = Math.pow(g, 2.2);
          b = Math.pow(b, 2.2);
        }

        if (styleAttr) {
          const st = Math.round(styleAttr.getX(i));
          const rawEmit = emitAttr ? emitAttr.getX(i) : 0;
          if (st === 1) {
            // Skyscraper curtain-wall glass (e.g. Abeno Harukas): dark architectural glass by day, office rooms at night
            const wx = worldPos[i * 3], wy = worldPos[i * 3 + 1], wz = worldPos[i * 3 + 2];
            const cellHash = hash2i(Math.floor((wx + wz) / 4.2), Math.floor(wy / 4.0));
            const lit = cellHash < 0.44;
            if (lit) {
              const warm = hash2i(Math.floor(wx / 4.2) + 19, Math.floor(wy / 4.0) + 7) < 0.62;
              vertColors[i * 3] = warm ? 1.0 : 0.84;
              vertColors[i * 3 + 1] = warm ? 0.68 : 0.91;
              vertColors[i * 3 + 2] = warm ? 0.30 : 1.0;
              vertEmits![i] = 0.95;
            } else {
              vertColors[i * 3] = r * 0.45;
              vertColors[i * 3 + 1] = g * 0.52;
              vertColors[i * 3 + 2] = b * 0.62;
              vertEmits![i] = 0;
            }
          } else if (st === 2) {
            // Luminous sky-atrium / observatory glazing (dark glass by day, warm/cool glow at night)
            vertColors[i * 3] = r;
            vertColors[i * 3 + 1] = g;
            vertColors[i * 3 + 2] = b;
            vertEmits![i] = rawEmit > 0.2 ? Math.min(1.15, rawEmit) : 0;
          } else if (st === 3) {
            // Architectural neon / signage (keep bright neon luminous; keep matte gilded bands non-emissive in daylight)
            vertColors[i * 3] = r;
            vertColors[i * 3 + 1] = g;
            vertColors[i * 3 + 2] = b;
            vertEmits![i] = rawEmit >= 0.75 ? 1.95 : 0;
          } else {
            // Matte stone, steel, Heijo Palace vermilion/white/green/gold, USJ facades: true daylight colors
            vertColors[i * 3] = r;
            vertColors[i * 3 + 1] = g;
            vertColors[i * 3 + 2] = b;
            vertEmits![i] = rawEmit >= 1.1 ? Math.min(2.2, rawEmit) : 0;
          }
        } else {
          vertColors[i * 3] = r;
          vertColors[i * 3 + 1] = g;
          vertColors[i * 3 + 2] = b;
          if (emitAttr) vertEmits![i] = mapPartGlowToEmit(emitAttr.getX(i));
        }
      }
    } else if (emitAttr) {
      vertEmits = new Float32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) {
        vertEmits[i] = mapPartGlowToEmit(emitAttr.getX(i));
      }
    }

    const idxAttr = geo.getIndex();
    let stationGroundY = 26.0;
    if (hasStationMats) {
      for (const m of materials) {
        const gy = (m as THREE.ShaderMaterial | undefined)?.uniforms?.uGroundY?.value;
        if (typeof gy === 'number' && Number.isFinite(gy)) {
          stationGroundY = gy;
          if (!hasMergedStationGroundY) {
            mergedStationGroundY = gy;
            hasMergedStationGroundY = true;
          }
          break;
        }
      }
    }

    const genericInputs: VoxelTriangleInput[] = [];
    const facadeInputs: VoxelTriangleInput[] = [];
    const atriumInputs: VoxelTriangleInput[] = [];

    const pushByRole = (
      role: 'generic' | 'plaza' | 'atrium' | 'station-facade',
      input: VoxelTriangleInput,
    ) => {
      // Skip flat Kyoto Station Plaza-* sheets so roads, crosswalks, vehicles & props show through cleanly
      if (role === 'plaza') return;
      if (role === 'atrium') atriumInputs.push(input);
      else if (role === 'station-facade') facadeInputs.push(input);
      else genericInputs.push(input);
    };

    if (geo.groups.length > 0 && materials.length > 1) {
      for (let gIdx = 0; gIdx < geo.groups.length; gIdx++) {
        const grp = geo.groups[gIdx];
        if (grp.count < 3) continue;
        const mIdx = grp.materialIndex ?? 0;
        const mInfo = extractMaterialRgbEmit(materials[mIdx], obj.name, mIdx);
        if (mInfo.role === 'plaza') continue;
        let rawIndices: Uint32Array;
        if (idxAttr) {
          rawIndices = new Uint32Array(grp.count);
          for (let k = 0; k < grp.count; k++) rawIndices[k] = idxAttr.getX(grp.start + k);
        } else {
          rawIndices = new Uint32Array(grp.count);
          for (let k = 0; k < grp.count; k++) rawIndices[k] = grp.start + k;
        }
        const indices = filterIndicesForVoxelize(worldPos, rawIndices, posAttr.count, campusMatAttr, styleAttr);
        if (indices && indices.length < 3) continue;
        pushByRole(mInfo.role, {
          positions: worldPos,
          indices,
          colors: vertColors,
          defaultColor: mInfo.rgb,
          emits: vertEmits,
          defaultEmit: mInfo.emit,
        });
      }
    } else {
      const mInfo = extractMaterialRgbEmit(materials[0], obj.name, 0);
      if (mInfo.role !== 'plaza') {
        const indices = filterIndicesForVoxelize(
          worldPos,
          idxAttr ? idxAttr.array : undefined,
          posAttr.count,
          campusMatAttr,
          styleAttr,
        );
        if (!indices || indices.length >= 3) {
          pushByRole(mInfo.role, {
            positions: worldPos,
            indices,
            colors: vertColors,
            defaultColor: mInfo.rgb,
            emits: vertEmits,
            defaultEmit: mInfo.emit,
          });
        }
      }
    }

    if (mergeByRole) {
      if (genericInputs.length > 0) {
        if (genericMeshCount === 0) firstGenericName = obj.name || 'part';
        genericMeshCount++;
        for (let k = 0; k < genericInputs.length; k++) mergedGenericInputs.push(genericInputs[k]);
      }
      if (facadeInputs.length > 0) {
        if (facadeMeshCount === 0) firstFacadeName = obj.name || 'part';
        facadeMeshCount++;
        for (let k = 0; k < facadeInputs.length; k++) mergedFacadeInputs.push(facadeInputs[k]);
      }
      if (atriumInputs.length > 0) {
        if (atriumMeshCount === 0) firstAtriumName = obj.name || 'part';
        atriumMeshCount++;
        for (let k = 0; k < atriumInputs.length; k++) mergedAtriumInputs.push(atriumInputs[k]);
      }
    } else {
      const base = `voxel-${obj.name || 'part'}`;
      emitBucket(genericInputs, getStdMat(), base, { hollow: true, castShadow: true });
      if (facadeInputs.length > 0) {
        stationFacadeMat ??= createStationBuildingVoxelMaterial(env, voxelLights, stationGroundY);
        emitBucket(facadeInputs, stationFacadeMat, `${base}-facade`, { hollow: true, castShadow: true });
      }
      if (atriumInputs.length > 0) {
        stationAtriumMat ??= createStationAtriumVoxelMaterial(env, voxelLights);
        emitBucket(atriumInputs, stationAtriumMat, `${base}-atrium`, { hollow: false, castShadow: false });
      }
    }
  });

  if (mergeByRole) {
    if (mergedGenericInputs.length > 0) {
      const name = genericMeshCount === 1 ? `voxel-${firstGenericName}` : group.name;
      emitBucket(mergedGenericInputs, getStdMat(), name, { hollow: true, castShadow: true });
    }
    if (mergedFacadeInputs.length > 0) {
      stationFacadeMat ??= createStationBuildingVoxelMaterial(env, voxelLights, mergedStationGroundY);
      const name = facadeMeshCount === 1 ? `voxel-${firstFacadeName}-facade` : `${group.name}-facade`;
      emitBucket(mergedFacadeInputs, stationFacadeMat, name, { hollow: true, castShadow: true });
    }
    if (mergedAtriumInputs.length > 0) {
      stationAtriumMat ??= createStationAtriumVoxelMaterial(env, voxelLights);
      const name = atriumMeshCount === 1 ? `voxel-${firstAtriumName}-atrium` : `${group.name}-atrium`;
      emitBucket(mergedAtriumInputs, stationAtriumMat, name, { hollow: false, castShadow: false });
    }
  }

  return group;
}

/**
 * Load the pre-baked distant Kyoto Station voxel bundle (`voxel-kyoto-station-far.vxb.gz`).
 * Returns `null` if the asset is missing or fails DEM `heightCheck` validation so `scene.ts`
 * falls back seamlessly to `kyoto-station-district-far.glb` + live voxelization.
 */
export async function loadVoxelStationFarAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  station: THREE.Vector3,
  loadBinary: (file: string, priority?: RequestPriority) => Promise<Uint8Array>,
): Promise<{ group: THREE.Group; dispose(): void } | null> {
  try {
    const payload = await loadBinary('voxel-kyoto-station-far.vxb.gz', 'low');
    const rawBytes = await decompressGzipBrowser(payload);
    const bundle = decodeVxb(rawBytes);
    verifyBakedHeightCheck(bundle.meta, hf);

    const group = new THREE.Group();
    group.name = 'voxel-kyoto-station-far';
    const bakedStationY = bundle.meta.positions?.station?.[1];
    if (typeof bakedStationY === 'number' && Number.isFinite(bakedStationY)) {
      const dy = station.y - bakedStationY;
      if (Math.abs(dy) > 1e-4) group.position.y = dy;
    }

    let stdMat: THREE.ShaderMaterial | null = null;
    let facadeMat: THREE.ShaderMaterial | null = null;
    let atriumMat: THREE.ShaderMaterial | null = null;
    const geometries: THREE.BufferGeometry[] = [];
    const materials = new Set<THREE.Material>();

    for (const entry of bundle.meshes) {
      if (entry.raw.quadCount === 0) continue;
      const geo = voxelMeshToGeometry(entry.raw);
      geometries.push(geo);

      let mat: THREE.ShaderMaterial;
      let castShadow = true;
      if (entry.name.endsWith('-facade')) {
        mat = facadeMat ??= createStationBuildingVoxelMaterial(env, voxelLights, station.y);
      } else if (entry.name.endsWith('-atrium')) {
        mat = atriumMat ??= createStationAtriumVoxelMaterial(env, voxelLights);
        castShadow = false;
      } else {
        mat = stdMat ??= createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-three-obj' });
      }
      materials.add(mat);

      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = entry.name;
      mesh.userData.voxelCount = entry.raw.voxelCount;
      if (castShadow) mesh.layers.enable(1); // SHADOW_LAYER
      group.add(mesh);
    }

    if (group.children.length === 0) {
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
      return null;
    }

    return {
      group,
      dispose() {
        for (const g of geometries) g.dispose();
        for (const m of materials) m.dispose();
      },
    };
  } catch (err) {
    console.warn('Pre-baked distant Kyoto Station unavailable; falling back to glTF:', err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// TASK B.5 — Drop-in Voxel Builders Matching landmarks.ts / campus.ts / osaka-landmarks.ts
// ---------------------------------------------------------------------------

/** Group `RawVoxelMesh[]` into 2.5 km spatial clusters sharing one voxel ShaderMaterial for culling. */
function clusterVoxelMeshes(
  rawMeshes: readonly RawVoxelMesh[],
  material: THREE.Material,
  groupName: string,
): THREE.Group {
  const CLUSTER = 2500;
  const buckets = new Map<string, RawVoxelMesh[]>();
  for (const m of rawMeshes) {
    if (m.quadCount === 0) continue;
    const cx = (m.bounds.min[0] + m.bounds.max[0]) * 0.5;
    const cz = (m.bounds.min[2] + m.bounds.max[2]) * 0.5;
    const key = `${Math.floor(cx / CLUSTER)},${Math.floor(cz / CLUSTER)}`;
    let list = buckets.get(key);
    if (!list) buckets.set(key, (list = []));
    list.push(m);
  }
  const group = new THREE.Group();
  group.name = groupName;
  for (const [key, list] of buckets) {
    const merged = mergeRawVoxelMeshes(list);
    if (merged.quadCount === 0) continue;
    const geo = voxelMeshToGeometry(merged);
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = `${groupName}-${key}`;
    mesh.userData.voxelCount = merged.voxelCount;
    group.add(mesh);
  }
  return group;
}

function disposeParts(parts: readonly Part[]): void {
  for (const p of parts) p.geo.dispose();
}

function verifyBakedHeightCheck(meta: VxbBundleMeta, hf: Pick<Heightfield, 'height'>): void {
  if (!meta.heightCheck || meta.heightCheck.length === 0) {
    throw new Error('Pre-baked landmark bundle missing heightCheck entries');
  }
  for (const c of meta.heightCheck) {
    const actual = hf.height(c.x, c.z);
    if (!Number.isFinite(actual) || Math.abs(actual - c.y) >= 0.25) {
      throw new Error(
        `Heightfield mismatch at (${c.x.toFixed(1)}, ${c.z.toFixed(1)}): expected ${c.y.toFixed(2)} m, got ${actual.toFixed(2)} m`,
      );
    }
  }
}

function deserializePositions(raw: Record<string, [number, number, number]>): Record<string, THREE.Vector3> {
  const out: Record<string, THREE.Vector3> = {};
  for (const [name, coords] of Object.entries(raw)) {
    out[name] = new THREE.Vector3(coords[0], coords[1], coords[2]);
  }
  return out;
}

function clonePointLights(lights: readonly VoxelPointLight[]): VoxelPointLight[] {
  return lights.map((l) => ({
    x: l.x,
    y: l.y,
    z: l.z,
    radius: l.radius,
    color: [l.color[0], l.color[1], l.color[2]],
    r0: l.r0,
  }));
}

function finalizeDeferredLandmarkGroup(
  env: Env,
  voxelLights: VoxelLightRig,
  mesh: THREE.Group,
  positions: Record<string, THREE.Vector3>,
  fadeMat: THREE.ShaderMaterial,
  steadyMat: THREE.ShaderMaterial,
): {
  mesh: THREE.Group;
  positions: Record<string, THREE.Vector3>;
  setFadeStart(t: number): void;
} {
  const attachSteadySwap = (child: THREE.Mesh) => {
    child.onBeforeRender = (_r, _s, _c, _g, activeMat) => {
      if (activeMat !== fadeMat) return;
      const start = fadeMat.uniforms.uFadeStart.value as number;
      if (start < -100 || env.uTime.value - start >= 0.46) {
        child.material = steadyMat;
        delete (child as { onBeforeRender?: unknown }).onBeforeRender;
      }
    };
  };
  for (const child of mesh.children) {
    if (child instanceof THREE.Mesh) attachSteadySwap(child);
  }

  return {
    mesh,
    positions,
    setFadeStart(t: number) {
      fadeMat.uniforms.uFadeStart.value = t;
      const needsFade = t >= -100 && env.uTime.value - t < 0.46;
      for (const child of mesh.children) {
        if (!(child instanceof THREE.Mesh)) continue;
        if (needsFade) {
          child.material = fadeMat;
          attachSteadySwap(child);
        } else {
          child.material = steadyMat;
          delete (child as { onBeforeRender?: unknown }).onBeforeRender;
        }
      }
    },
  };
}

/**
 * Build opening skyline Kyoto landmarks in MagicaVoxel quality (5 hero sculpted landmarks +
 * voxelized compound halls), registering nocturnal floodlight `VoxelPointLight[]` into `voxelLights`.
 */
export async function buildVoxelOpeningLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  options?: VoxelLandmarkBakeOptions,
): Promise<{ mesh: THREE.Group; positions: Record<string, THREE.Vector3>; lights: VoxelPointLight[] }> {
  if (options?.loadBinary) {
    try {
      const payload = await options.loadBinary('voxel-landmarks-opening.vxb.gz', 'high');
      const rawBytes = await decompressGzipBrowser(payload);
      const bundle = decodeVxb(rawBytes);
      verifyBakedHeightCheck(bundle.meta, hf);

      const positions = deserializePositions(bundle.meta.positions);
      const lights = clonePointLights(bundle.meta.lights);
      voxelLights.setSource('landmarks', lights);

      const mat = createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-landmarks-opening' });
      const mesh = new THREE.Group();
      mesh.name = 'voxel-landmarks-opening';
      for (const entry of bundle.meshes) {
        if (entry.raw.quadCount === 0) continue;
        const geo = voxelMeshToGeometry(entry.raw);
        const child = new THREE.Mesh(geo, mat);
        child.name = entry.name;
        child.userData.voxelCount = entry.raw.voxelCount;
        mesh.add(child);
      }
      return { mesh, positions, lights };
    } catch (err) {
      console.warn('Pre-baked opening voxel landmarks unavailable; falling back to procedural build:', err);
    }
  }
  const rawMeshes: RawVoxelMesh[] = [];
  const positions: Record<string, THREE.Vector3> = {};
  const lights: VoxelPointLight[] = [];

  const placeSite = (
    name: string,
    coords: { lat?: number; lon?: number; x?: number; z?: number; rotY?: number },
    buildLocal: () => RawVoxelMesh,
  ) => {
    const p = coords.lat !== undefined ? toLocal(coords.lat, coords.lon!) : { x: coords.x!, z: coords.z! };
    const y = hf.height(p.x, p.z);
    positions[name] = new THREE.Vector3(p.x, y, p.z);
    const localMesh = buildLocal();
    if (localMesh.quadCount > 0) {
      rawMeshes.push(transformRawVoxelMesh(localMesh, p.x, y, p.z, coords.rotY ?? 0));
    }
    return { x: p.x, y, z: p.z };
  };

  const voxelizeFactory = (
    make: () => Part[],
    voxelSize: number,
    opts?: { maxDim?: number; chunkSpan?: number },
  ) => () => {
    const parts = make();
    const raw = voxelizeParts(parts, voxelSize, {
      maxDim: opts?.maxDim ?? 256,
      chunkSpan: opts?.chunkSpan,
    });
    disposeParts(parts);
    return raw;
  };

  const gosho = SPOTS.find((s) => s.id === 'gosho')!;
  const ryoanjiSpot = SPOTS.find((s) => s.id === 'ryoanji')!;

  const tasks: Array<() => void> = [
    () => {
      const p = placeSite('kyotoTower', KYOTO_TOWER_LOCATION, () => buildVoxelKyotoTower(0.6));
      lights.push(
        { x: p.x, y: p.y + 16, z: p.z + 20, radius: 55, color: [1.6, 0.92, 0.42], r0: 6 },
        { x: p.x, y: p.y + 100, z: p.z, radius: 48, color: [1.5, 1.15, 0.72], r0: 8 },
      );
    },
    () => {
      // Toji Pagoda uses authentic weathered dark timber (woodAged/woodCharred, NOT vermilion)
      const p = placeSite('toji', { x: -984, z: 2632 }, () =>
        buildVoxelPagoda({
          storeys: 5,
          baseWidth: 9.5,
          topWidth: 6.6,
          height: 54.8,
          spireHeight: 12,
          bodyColor: VOXEL_PALETTE.woodAged,
          accentColor: VOXEL_PALETTE.woodCharred,
          roofColor: VOXEL_PALETTE.tileBase,
          voxelSize: 0.5,
        }),
      );
      lights.push({ x: p.x, y: p.y + 18, z: p.z + 8, radius: 42, color: [1.7, 0.78, 0.25], r0: 5 });
    },
    () => {
      const p = placeSite('tojiKondo', { x: -1077.32, z: 2578.44 }, voxelizeFactory(() => templeHall(44.56, 29.11, 24.9, true), 0.55));
      lights.push({ x: p.x, y: p.y + 10, z: p.z + 18, radius: 44, color: [1.45, 0.72, 0.26], r0: 5 });
    },
    () => {
      const p = placeSite('tojiKodo', { x: -1076.97, z: 2534.76 }, voxelizeFactory(() => templeHall(45.72, 26.12, 17.7), 0.55));
      lights.push({ x: p.x, y: p.y + 8, z: p.z + 16, radius: 38, color: [1.35, 0.68, 0.24], r0: 4.5 });
    },
    () => {
      placeSite('tojiJikido', { x: -1077.93, z: 2443.75 }, voxelizeFactory(() => templeHall(39.75, 30.42, 18.2), 0.55));
    },
    () => {
      const p = placeSite('yasaka', { x: 1802, z: 560 }, () =>
        buildVoxelPagoda({
          storeys: 5,
          baseWidth: 6.4,
          topWidth: 4.6,
          height: 46,
          spireHeight: 9.5,
          bodyColor: VOXEL_PALETTE.woodAged,
          accentColor: VOXEL_PALETTE.woodCedar,
          roofColor: VOXEL_PALETTE.tileBase,
          voxelSize: 0.5,
        }),
      );
      lights.push({ x: p.x, y: p.y + 14, z: p.z + 7, radius: 36, color: [1.65, 0.75, 0.22], r0: 4.5 });
    },
    () => {
      const p = placeSite('kiyomizu', { lat: 34.9950586, lon: 135.7838348 }, () =>
        buildVoxelPagoda({
          storeys: 3,
          baseWidth: 6.2,
          topWidth: 4.8,
          height: 31,
          spireHeight: 8,
          bodyColor: VOXEL_PALETTE.vermilion,
          accentColor: VOXEL_PALETTE.vermilion,
          roofColor: VOXEL_PALETTE.barkRoof,
          voxelSize: 0.5,
        }),
      );
      lights.push({ x: p.x, y: p.y + 10, z: p.z + 6, radius: 30, color: [1.65, 0.68, 0.22], r0: 4 });
    },
    () => {
      const p = placeSite('heianTorii', { lat: 35.0125663, lon: 135.7826821 }, () => buildVoxelHeianTorii(0.5));
      lights.push(
        { x: p.x - 9.1, y: p.y + 8, z: p.z + 3, radius: 34, color: [1.85, 0.52, 0.16], r0: 4 },
        { x: p.x + 9.1, y: p.y + 8, z: p.z + 3, radius: 34, color: [1.85, 0.52, 0.16], r0: 4 },
      );
    },
    () => {
      const p = placeSite(
        'heianShrine',
        HEIAN_CENTER,
        voxelizeFactory(() => heianShrine(), 0.55, { maxDim: 256, chunkSpan: 95 }),
      );
      // Warm evening floodlights on Daigokuden, Otenmon gate, and east/west corner towers
      lights.push(
        { x: p.x, y: p.y + 10, z: p.z - 36, radius: 52, color: [1.65, 0.68, 0.24], r0: 5.5 },
        { x: p.x, y: p.y + 10, z: p.z + 74, radius: 44, color: [1.65, 0.68, 0.24], r0: 5 },
        { x: p.x - 55, y: p.y + 9, z: p.z - 12, radius: 40, color: [1.5, 0.62, 0.22], r0: 4.5 },
        { x: p.x + 55, y: p.y + 9, z: p.z - 12, radius: 40, color: [1.5, 0.62, 0.22], r0: 4.5 },
      );
    },
    () => {
      const p = placeSite('goldenPavilion', { lat: 35.0395092, lon: 135.7284548 }, () => buildVoxelKinkakuji(0.4));
      lights.push({ x: p.x, y: p.y + 7, z: p.z + 7, radius: 32, color: [1.8, 1.25, 0.35], r0: 4 });
    },
    () => {
      const p = placeSite('shishinden', { lat: gosho.lat, lon: gosho.lon }, voxelizeFactory(() => shishinden(), 0.55));
      lights.push({ x: p.x, y: p.y + 8, z: p.z + 20, radius: 42, color: [1.4, 0.72, 0.28], r0: 5 });
    },
    () => {
      const p = placeSite('ryoanji', { lat: ryoanjiSpot.lat, lon: ryoanjiSpot.lon }, voxelizeFactory(() => ryoanji(), 0.45));
      lights.push({ x: p.x, y: p.y + 6, z: p.z + 12, radius: 28, color: [1.3, 0.75, 0.32], r0: 4 });
    },
    () => {
      const p = placeSite('kiyomizuHall', { lat: 34.9946668, lon: 135.7849382 }, () => buildVoxelKiyomizuHall(0.45));
      lights.push(
        { x: p.x - 8, y: p.y + 15.5, z: p.z - 2, radius: 34, color: [1.95, 0.82, 0.24], r0: 4 },
        { x: p.x + 8, y: p.y + 15.5, z: p.z - 2, radius: 34, color: [1.95, 0.82, 0.24], r0: 4 },
      );
    },
  ];

  let sliceStart = performance.now();
  for (let i = 0; i < tasks.length; i++) {
    tasks[i]();
    const elapsed = performance.now() - sliceStart;
    if (i + 1 < tasks.length && elapsed >= 10) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
  }

  voxelLights.setSource('landmarks', lights);
  const mat = createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-landmarks-opening' });
  const mesh = clusterVoxelMeshes(rawMeshes, mat, 'voxel-landmarks-opening');
  return { mesh, positions, lights };
}

/**
 * Stream deferred Kyoto compounds (Nijo Castle, Fushimi Inari, Byodoin, Togetsukyo,
 * Imperial Palace, and Katsura extra parts) as crisp Greedy-Meshed voxel clusters with smooth fade-in
 * and warm nocturnal `VoxelPointLight` uplighting.
 */
export async function buildVoxelDeferredLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  extraParts: Part[] = [],
  fadeStart = -10,
  options?: VoxelLandmarkBakeOptions,
): Promise<{
  mesh: THREE.Group;
  positions: Record<string, THREE.Vector3>;
  setFadeStart(t: number): void;
}> {
  if (options?.loadBinary) {
    try {
      const payload = await options.loadBinary('voxel-landmarks-deferred.vxb.gz', 'low');
      const rawBytes = await decompressGzipBrowser(payload);
      const bundle = decodeVxb(rawBytes);
      verifyBakedHeightCheck(bundle.meta, hf);

      const positions = deserializePositions(bundle.meta.positions);
      const deferredLights = clonePointLights(bundle.meta.lights);

      // Re-seat Togetsukyo vertically if the 10 m Arashiyama DEM is attached (sole mesh in cluster -3,-1).
      const tp = positions.togetsukyo;
      if (tp) {
        const liveY = hf.height(tp.x, tp.z);
        const dy = liveY - tp.y;
        if (Number.isFinite(liveY) && Math.abs(dy) > 0.01) {
          const togCluster = `voxel-landmarks-deferred-${Math.floor(tp.x / 2500)},${Math.floor(tp.z / 2500)}`;
          for (const entry of bundle.meshes) {
            if (entry.name !== togCluster) continue;
            const pos = entry.raw.positions;
            for (let i = 1; i < pos.length; i += 3) pos[i] += dy;
            entry.raw.bounds.min[1] += dy;
            entry.raw.bounds.max[1] += dy;
          }
          for (const l of deferredLights) {
            if (Math.hypot(l.x - tp.x, l.z - tp.z) < 5) l.y += dy;
          }
          tp.y = liveY;
        }
      }

      voxelLights.setSource('landmarks-deferred', deferredLights);
      const fadeMat = createVoxelMaterial(env, voxelLights, {
        fadeIn: true,
        cacheKey: 'voxel-landmarks-deferred',
      });
      const steadyMat = createVoxelMaterial(env, voxelLights, {
        fadeIn: false,
        cacheKey: 'voxel-landmarks-opening',
      });
      fadeMat.uniforms.uFadeStart.value = fadeStart;

      const mesh = new THREE.Group();
      mesh.name = 'voxel-landmarks-deferred';
      let hasBakedExtra = false;
      for (const entry of bundle.meshes) {
        if (entry.raw.quadCount === 0) continue;
        if (entry.name === 'voxel-landmarks-deferred-extra') {
          if (options?.skipBakedExtra) continue;
          hasBakedExtra = true;
        }
        const geo = voxelMeshToGeometry(entry.raw);
        const child = new THREE.Mesh(geo, fadeMat);
        child.name = entry.name;
        child.userData.voxelCount = entry.raw.voxelCount;
        mesh.add(child);
      }
      if (extraParts.length > 0 && !hasBakedExtra) {
        const extraRaw = await voxelizePartsAsync(extraParts, 0.65, { maxDim: 256, chunkSpan: 100 });
        if (extraRaw.quadCount > 0) {
          const extraGeo = voxelMeshToGeometry(extraRaw);
          const extraMesh = new THREE.Mesh(extraGeo, fadeMat);
          extraMesh.name = 'voxel-landmarks-deferred-extra';
          extraMesh.userData.voxelCount = extraRaw.voxelCount;
          mesh.add(extraMesh);
        }
      }

      return finalizeDeferredLandmarkGroup(env, voxelLights, mesh, positions, fadeMat, steadyMat);
    } catch (err) {
      console.warn('Pre-baked deferred voxel landmarks unavailable; falling back to procedural build:', err);
    }
  }
  const rawMeshes: RawVoxelMesh[] = [];
  const positions: Record<string, THREE.Vector3> = {};
  const deferredLights: VoxelPointLight[] = [];
  const sampleH = (x: number, z: number) => hf.height(x, z);

  // Build Nijo Castle early and batch frame yields by elapsed time (not per tiny wall segment)
  // so every Kyoto compound appears crisply and promptly.
  const nijoEntries = Object.entries(nijoCastle());
  const imperialEntries = Object.entries(imperialPalace());

  const tasks: Array<() => void | Promise<void>> = [
    ...nijoEntries.map(([name, l]) => () => {
      const y = hf.height(l.x, l.z);
      positions[name] = new THREE.Vector3(l.x, y, l.z);
      const raw = voxelizeParts(l.parts, 0.55, { originOffset: [l.x, y, l.z], maxDim: 256, chunkSpan: 95 });
      disposeParts(l.parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
      if (
        name === 'ninomaru-tozamurai' ||
        name === 'ninomaru-ohiroma' ||
        name === 'eastOteGate' ||
        name === 'honmaru-otsune' ||
        name === 'southeastTurret' ||
        name === 'southwestTurret'
      ) {
        deferredLights.push({
          x: l.x,
          y: y + 9,
          z: l.z + 12,
          radius: 44,
          color: [1.45, 0.78, 0.30],
          r0: 5,
        });
      }
    }),
    () => {
      const parts = fushimiInari(sampleH);
      const raw = voxelizeParts(parts, 0.50, { maxDim: 256, chunkSpan: 85 });
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
      for (const b of INARI_BUILDINGS) {
        if (b.id === 'romon' || b.id === 'honden' || b.id === 'okusha') {
          const y = sampleH(b.x, b.z);
          deferredLights.push({
            x: b.x,
            y: y + 7,
            z: b.z + 4,
            radius: 36,
            color: [1.75, 0.58, 0.18],
            r0: 4.5,
          });
        }
      }
    },
    () => {
      const parts = byodoinParts(sampleH);
      const raw = voxelizeParts(parts, 0.50, { maxDim: 256, chunkSpan: 85 });
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
      const by = sampleH(BYODOIN_CENTER.x, BYODOIN_CENTER.z);
      deferredLights.push(
        { x: BYODOIN_CENTER.x + 8, y: by + 8, z: BYODOIN_CENTER.z, radius: 42, color: [1.7, 0.78, 0.26], r0: 4.5 },
        { x: BYODOIN_CENTER.x, y: by + 7, z: BYODOIN_CENTER.z - 16, radius: 32, color: [1.55, 0.68, 0.22], r0: 4 },
        { x: BYODOIN_CENTER.x, y: by + 7, z: BYODOIN_CENTER.z + 16, radius: 32, color: [1.55, 0.68, 0.22], r0: 4 },
      );
    },
    () => {
      const p = toLocal(35.01287125, 135.67776225);
      const y = hf.height(p.x, p.z);
      positions.togetsukyo = new THREE.Vector3(p.x, y, p.z);
      const parts = togetsukyo();
      const raw = voxelizeParts(parts, 0.60, {
        rotY: (-5.8 * Math.PI) / 180,
        originOffset: [p.x, y + 2, p.z],
        maxDim: 256,
        chunkSpan: 95,
      });
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
      deferredLights.push({ x: p.x, y: y + 6, z: p.z, radius: 48, color: [1.35, 0.78, 0.34], r0: 6 });
    },
    ...imperialEntries.map(([name, l]) => () => {
      const y = hf.height(l.x, l.z);
      positions[name] = new THREE.Vector3(l.x, y, l.z);
      const raw = voxelizeParts(l.parts, 0.55, {
        originOffset: [l.x, y, l.z],
        rotY: l.rotY ?? 0,
        maxDim: 256,
        chunkSpan: 95,
      });
      disposeParts(l.parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
      if (name === 'kenreimon' || name === 'jomeimon' || name === 'seiryoden') {
        deferredLights.push({ x: l.x, y: y + 7, z: l.z + 8, radius: 38, color: [1.35, 0.72, 0.28], r0: 4.5 });
      }
    }),
    async () => {
      if (extraParts.length > 0) {
        const raw = await voxelizePartsAsync(extraParts, 0.65, { maxDim: 256, chunkSpan: 100 });
        if (raw.quadCount > 0) rawMeshes.push(raw);
      }
    },
  ];

  let sliceStart = performance.now();
  for (let i = 0; i < tasks.length; i++) {
    await tasks[i]();
    const elapsed = performance.now() - sliceStart;
    if (i + 1 < tasks.length && elapsed >= 10) {
      await yieldFrameWork(elapsed);
      sliceStart = performance.now();
    }
  }

  voxelLights.setSource('landmarks-deferred', deferredLights);
  const fadeMat = createVoxelMaterial(env, voxelLights, {
    fadeIn: true,
    cacheKey: 'voxel-landmarks-deferred',
  });
  // Shares the exact same precompiled Early-Z opaque program as opening landmarks (ZERO discard; zero lazy link!).
  const steadyMat = createVoxelMaterial(env, voxelLights, {
    fadeIn: false,
    cacheKey: 'voxel-landmarks-opening',
  });
  fadeMat.uniforms.uFadeStart.value = fadeStart;
  const mesh = clusterVoxelMeshes(rawMeshes, fadeMat, 'voxel-landmarks-deferred');
  return finalizeDeferredLandmarkGroup(env, voxelLights, mesh, positions, fadeMat, steadyMat);
}

/**
 * Cooperative generator converting the KUAS Uzumasa Campus architecture into a crisp
 * Greedy-Meshed voxel mesh matching `buildCampusSteps(env, hf)` return contract (`{ mesh, count }`).
 * Skips the thin 0.25 m flat plaza slab so the campus sits flush on the terrain without a thick step.
 */
export function* buildVoxelCampusSteps(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
): Generator<void, { mesh: THREE.Mesh; count: number }> {
  const campusGroundY = hf.height(-3755, -700) + 0.25;
  const architecture = yield* campusArchitectureSteps(campusGroundY);
  const posAttr = architecture.getAttribute('position');
  const matAttr = architecture.getAttribute('aMat');
  const count = posAttr.count;
  const archPos = new Float32Array(count * 3);
  const archCol = new Float32Array(count * 3);
  const archEmit = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    archPos[i * 3] = x;
    archPos[i * 3 + 1] = y;
    archPos[i * 3 + 2] = z;
    const mCode = Math.round(matAttr.getX(i));
    const entry = CAMPUS_MATERIAL_MAP[mCode] ?? { rgb: VOXEL_PALETTE.plaster, emit: 0 };
    if (mCode === CM.glass) {
      // Deterministic warm illuminated campus classrooms at night
      const lit = hash2i(Math.floor(x / 3.2) + Math.floor(z / 3.2), Math.floor(y / 3.8)) < 0.42;
      const c = lit ? VOXEL_PALETTE.windowWarm : VOXEL_PALETTE.windowGlassDay;
      archCol[i * 3] = c[0];
      archCol[i * 3 + 1] = c[1];
      archCol[i * 3 + 2] = c[2];
      archEmit[i] = lit ? 0.95 : 0;
    } else {
      archCol[i * 3] = entry.rgb[0];
      archCol[i * 3 + 1] = entry.rgb[1];
      archCol[i * 3 + 2] = entry.rgb[2];
      archEmit[i] = entry.emit;
    }
  }

  // Filter out thin ground-level courtyard paving/lawn/leaves sheets (height <= campusGroundY + 0.15 m)
  // while preserving raised planters, rooftop lawns, and all architectural walls/stairs.
  const triCount = Math.floor(count / 3);
  const keptIndices: number[] = [];
  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    const mCode = Math.round(matAttr.getX(i0));
    if (mCode === CM.paving || mCode === CM.lawn || mCode === CM.leaves || mCode === CM.sportsGround) {
      const maxY = Math.max(archPos[i0 * 3 + 1], archPos[i1 * 3 + 1], archPos[i2 * 3 + 1]);
      if (maxY <= campusGroundY + 0.18) continue;
    }
    keptIndices.push(i0, i1, i2);
  }
  architecture.dispose();
  yield;

  const raw = voxelizeInputsChunked(
    [
      {
        positions: archPos,
        indices: new Uint32Array(keptIndices),
        colors: archCol,
        emits: archEmit,
      },
    ],
    0.65,
    { maxDim: 192, chunkSpan: 95, hollow: true, preferLater: true },
  );
  yield;

  const geo = voxelMeshToGeometry(raw);
  const mat = createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-campus' });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'voxel-kuas-campus';
  mesh.visible = false;
  return { mesh, count: 4 };
}

/**
 * Cooperative drop-in replacement for `buildOsakaLandmarksAsync(env, ground, extras)`:
 * builds Abeno Harukas, Tsutenkaku, USJ, Heijo Palace (and any regional extras) via the shared
 * Kansai builders, converts every cluster into sharp Greedy-Meshed voxel clusters (excluding
 * water triangles `aStyle === 5`), and preserves all `THREE.Points` aviation beacons & lights.
 */
export async function buildVoxelOsakaLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  ground: GroundFn,
  extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
): Promise<THREE.Group> {
  const mod = await import('../osaka-landmarks.ts');
  const smoothGroup = await mod.buildOsakaLandmarksAsync(env, ground, extras);
  smoothGroup.updateMatrixWorld(true);
  const voxelGroup = new THREE.Group();
  voxelGroup.name = 'voxel-osaka-landmarks';

  // Preserve THREE.Points lights & aviation beacons (Tsutenkaku, Abeno Harukas, etc.) instead of disposing them
  const preservedPoints: THREE.Points[] = [];
  smoothGroup.traverse((obj) => {
    if (obj instanceof THREE.Points) preservedPoints.push(obj);
  });
  for (const pts of preservedPoints) {
    pts.parent?.remove(pts);
    voxelGroup.add(pts);
  }

  // Voxelize each top-level landmark child cooperatively across frames so distant Osaka/Nara landmarks
  // never block bird flight or exploration with a 1.5-2.1 s monolithic main-thread freeze.
  const topChildren = smoothGroup.children.slice();
  for (let i = 0; i < topChildren.length; i++) {
    const child = topChildren[i];
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const sub = voxelizeThreeObject(child, env, voxelLights, 1.15, {
      maxDim: 272,
      chunkSpan: 140,
      name: child.name ? `voxel-${child.name}` : `voxel-osaka-${i}`,
      srgbVertexColors: true,
      // Keep Osaka/Nara landmarks as separate named meshes for 40 km frustum culling & USJ/Heijo collider lookup.
      mergeByRole: false,
    });
    const subChildren = sub.children.slice();
    for (let j = 0; j < subChildren.length; j++) {
      voxelGroup.add(subChildren[j]);
    }
    const elapsed = typeof performance !== 'undefined' ? performance.now() - t0 : 0;
    await yieldFrameWork(elapsed);
  }

  // Dispose only the temporary smooth meshes & their materials (keep preserved Points intact)
  const disposedMats = new Set<THREE.Material>();
  smoothGroup.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry?.dispose();
      if (Array.isArray(obj.material)) {
        for (const m of obj.material) {
          if (!disposedMats.has(m)) {
            disposedMats.add(m);
            m.dispose();
          }
        }
      } else if (obj.material && !disposedMats.has(obj.material)) {
        disposedMats.add(obj.material);
        obj.material.dispose();
      }
    }
  });

  return voxelGroup;
}
