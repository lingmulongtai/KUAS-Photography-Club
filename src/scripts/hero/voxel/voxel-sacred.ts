import * as THREE from 'three';
import type { QualityTier } from '../adaptive-quality.ts';
import {
  DEFAULT_FOCAL_PIXELS,
  buildingLodBudgetForTier,
  selectSacredFarLod,
} from '../building-lod.ts';
import type { Env } from '../env.ts';
import {
  SACRED,
  type SacredBuilding,
  type SacredDetail,
  type SacredLodOptions,
} from '../../kansai/sacred-models.ts';
import {
  DenseVoxelGrid,
  VoxelPalette,
  mergeRawVoxelMeshes,
  meshVoxelGrid,
  voxelMeshToGeometry,
} from './voxel-mesher.ts';
import { VOXEL_PALETTE } from './voxel-palette.ts';
import { createVoxelMaterial, type VoxelLightRig } from './voxel-shader.ts';
import type { RawVoxelMesh } from './voxel-types.ts';

/** Below-ground stone/pillar skirt so hillside shrines and temples never float above sloped DEM. */
const SKIRT_M = 3.2;

export interface VoxelSacredLodController {
  group: THREE.Group;
  updateLod(eye: { x: number; y: number; z: number }, options?: SacredLodOptions): boolean;
  dispose(): void;
}

/** Shared material table for all procedural voxelized sacred architecture. */
const SACRED_PALETTE = new VoxelPalette();
const MAT = {
  woodDark: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.woodAged }),
  woodHinoki: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.woodCedar }),
  plaster: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.plaster }),
  plasterWarm: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.plasterAged }),
  stone: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.cobble[1] }),
  stonePale: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.cobble[0] }),
  shutter: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.woodCharred }),
  vermilion: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.vermilion }),
  kawaraDark: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.tileBase }),
  kawaraSlate: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.tileHighlight }),
  kawaraRidge: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.tileRidge }),
  barkRoof: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.barkRoof }),
  copperGreen: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.copperGreen }),
  bronze: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.tileRidge }),
  // Keep gold non-emissive so daylight metallic gold leaf stays golden under voxel-shader.ts.
  gold: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.goldLeaf }),
  lantern: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.2 }),
  // Subtle warm nocturnal sanctuary doorway/window glow (reads dark recessed glass by day, warm amber at night).
  sanctuaryGlow: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.48 }),
} as const;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Place a strictly orthogonal stepped hipped/pyramidal voxel roof (zero sloped triangles)
 * with graceful horizontal corner kick-outs and crisp ridge beam.
 */
function fillSteppedHipRoof(
  grid: DenseVoxelGrid,
  cx: number,
  cz: number,
  yBase: number,
  halfW: number,
  halfD: number,
  heightV: number,
  roofMat: number,
  ridgeMat: number,
  pyramidal: boolean,
  detailed: boolean,
  skipRidge = false,
): void {
  const layers = Math.max(1, Math.round(heightV));
  for (let l = 0; l < layers; l++) {
    const t = layers > 1 ? l / (layers - 1) : 0;
    const maxShrink = skipRidge ? 0.42 : (pyramidal ? 0.92 : 0.9);
    const shrink = 1 - Math.pow(t, 0.88) * maxShrink;
    const rx = Math.max(
      pyramidal ? 0 : Math.max(1, Math.round(halfW * 0.34)),
      Math.round(halfW * (pyramidal || skipRidge ? shrink : Math.max(0.34, shrink))),
    );
    const rz = Math.max(0, Math.round(halfD * shrink));
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    if (detailed && l > 0 && x1 > x0 && z1 > z0) {
      grid.set(x0, y, z0, ridgeMat);
      grid.set(x1, y, z0, ridgeMat);
      grid.set(x0, y, z1, ridgeMat);
      grid.set(x1, y, z1, ridgeMat);
    }

    // Graceful horizontal corner kick-out on the lowest eave course (no isolated vertical pegs)
    if (detailed && l === 0 && halfW >= 3 && halfD >= 3) {
      for (const [sx, dx] of [[x0, -1], [x1, 1]] as const) {
        for (const [sz, dz] of [[z0, -1], [z1, 1]] as const) {
          grid.set(sx + dx, y, sz, roofMat);
          grid.set(sx, y, sz + dz, roofMat);
          grid.set(sx + dx, y, sz + dz, ridgeMat);
        }
      }
    }
  }
  if (skipRidge) return;
  const topY = yBase + layers;
  const ridgeHalf = pyramidal ? 0 : Math.max(1, Math.round(halfW * 0.35));
  const rx0 = Math.round(cx - ridgeHalf);
  const rx1 = Math.round(cx + ridgeHalf);
  const rzc = Math.round(cz);
  grid.fillBox(rx0, topY, rzc, rx1, topY, rzc, ridgeMat);
  if (detailed && !pyramidal && ridgeHalf >= 1) {
    grid.set(rx0, topY + 1, rzc, ridgeMat);
    grid.set(rx1, topY + 1, rzc, ridgeMat);
  }
}

/**
 * Place a strictly orthogonal stepped gabled shrine roof (nagare-zukuri / shinmei-zukuri)
 * with visible outer gable trim, voxel katsuogi billets, and face-connected chigi finials.
 */
function fillSteppedShrineRoof(
  grid: DenseVoxelGrid,
  cx: number,
  cz: number,
  yBase: number,
  halfW: number,
  halfD: number,
  heightV: number,
  roofMat: number,
  trimMat: number,
  detailed: boolean,
): void {
  const layers = Math.max(2, Math.round(heightV));
  const x0 = Math.round(cx - halfW);
  const x1 = Math.round(cx + halfW);
  for (let l = 0; l < layers; l++) {
    const t = l / Math.max(1, layers - 1);
    const rz = Math.max(0, Math.round(halfD * (1 - t)));
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);
    // Visible gable end bargeboard & tympanum trim on outer x0 / x1 faces (not buried inside roofMat)
    if (detailed && l < layers - 1 && rz >= 1) {
      grid.fillBox(x0, y, z0 + 1, x0, y, z1 - 1, trimMat);
      grid.fillBox(x1, y, z0 + 1, x1, y, z1 - 1, trimMat);
    }
  }
  // Prominent ridge beam (munagi)
  const ridgeY = yBase + layers;
  const rzc = Math.round(cz);
  grid.fillBox(x0, ridgeY, rzc, x1, ridgeY, rzc, trimMat);

  if (detailed && halfW >= 3 && halfD >= 2) {
    // Katsuogi horizontal billets spaced along the ridge
    const span = x1 - x0;
    const billetStep = Math.max(2, Math.floor(span / 4));
    for (let x = x0 + 2; x <= x1 - 2; x += billetStep) {
      grid.fillBox(x, ridgeY + 1, rzc - 1, x, ridgeY + 1, rzc + 1, trimMat);
    }
    // Face-connected crossed chigi finials proportionate to shrine roof width
    const tallChigi = halfD >= 4 && halfW >= 4;
    for (const gx of [x0 + 1, x1 - 1]) {
      grid.fillBox(gx, ridgeY + 1, rzc - 1, gx, ridgeY + 1, rzc + 1, trimMat);
      if (tallChigi) {
        grid.set(gx, ridgeY + 2, rzc - 1, trimMat);
        grid.set(gx, ridgeY + 2, rzc + 1, trimMat);
      }
    }
  }
}

/** Transform a local-space `RawVoxelMesh` into world `(ox, oy, oz)` with `SacredBuilder` Y-angle convention. */
function placeRawMesh(
  raw: RawVoxelMesh,
  ox: number,
  oy: number,
  oz: number,
  angle: number,
): RawVoxelMesh {
  if (raw.quadCount === 0) return raw;
  const positions = new Float32Array(raw.positions.length);
  const normals = new Float32Array(raw.normals.length);
  const hasRot = Math.abs(angle) > 1e-6;
  const cs = hasRot ? Math.cos(angle) : 1;
  const sn = hasRot ? Math.sin(angle) : 0;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (let i = 0; i < raw.positions.length; i += 3) {
    const ax = raw.positions[i];
    const ay = raw.positions[i + 1];
    const az = raw.positions[i + 2];
    const wx = ox + (hasRot ? cs * ax - sn * az : ax);
    const wy = oy + ay;
    const wz = oz + (hasRot ? sn * ax + cs * az : az);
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
    normals[i] = hasRot ? cs * nx - sn * nz : nx;
    normals[i + 1] = ny;
    normals[i + 2] = hasRot ? sn * nx + cs * nz : nz;
  }

  return {
    positions,
    normals,
    colors: raw.colors,
    voxels: raw.voxels,
    indices: raw.indices,
    voxelCount: raw.voxelCount,
    quadCount: raw.quadCount,
    triangleCount: raw.triangleCount,
    bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
  };
}

/** Build a single sacred building as an orthogonal Greedy-Meshed `RawVoxelMesh` in local space. */
export function buildVoxelSacredLocal(b: SacredBuilding, detail: SacredDetail = 'full'): RawVoxelMesh {
  const isNear = detail === 'full';
  const seed = b.seed ?? 0.5;

  if (b.kind === SACRED.torii || b.kind === SACRED.toriiStone) {
    return buildVoxelTorii(b, b.kind === SACRED.toriiStone, isNear);
  }
  if (b.kind === SACRED.pagoda) {
    return buildVoxelSacredPagoda(b, isNear, seed);
  }
  if (b.kind === SACRED.gate) {
    return buildVoxelSacredGate(b, isNear, seed);
  }
  if (b.kind === SACRED.shrine || b.kind === SACRED.shrineVermilion) {
    return buildVoxelSacredShrine(b, b.kind === SACRED.shrineVermilion, isNear, seed);
  }
  return buildVoxelSacredTemple(b, isNear, seed);
}

/** Adaptive odd-bay column check (3/5/7 bays) preserving clean plaster walls and an open central entrance. */
function isBayColumn(idx: number, span: number): boolean {
  if (idx === 0 || idx === span) return true;
  if (span < 7) return false;
  let bays = Math.max(3, Math.min(7, Math.floor(span / 3)));
  if ((bays & 1) === 0) bays = Math.max(3, bays - 1);
  const step = span / bays;
  for (let b = 1; b < bays; b++) {
    const col = Math.round(b * step);
    if (col > 1 && col < span - 1 && idx === col) return true;
  }
  return false;
}

function buildVoxelSacredTemple(b: SacredBuilding, isNear: boolean, seed: number): RawVoxelMesh {
  const w = Math.max(4.5, b.w);
  const d = Math.max(4.0, b.d);
  const h = Math.max(4.5, b.h);
  const doubleRoof = h >= 13 && w * d >= 300;
  const roofMat = seed < 0.7 ? MAT.kawaraDark : MAT.kawaraSlate;

  // Derive voxel size adaptively from both footprint and height so far LOD never explodes height.
  const nearS = clamp(Math.min(Math.max(w * 1.15, d * 1.15, h) / 22, h / (doubleRoof ? 10 : 7.5)), 0.45, 1.35);
  const farMaxS = Math.min(2.0, Math.max(0.75, h / (doubleRoof ? 7.5 : 5.5)));
  const s = isNear ? nearS : clamp(Math.max(nearS * 1.4, Math.max(w * 1.15, d * 1.15, h) / 9), 0.75, farMaxS);

  const targetTotalV = Math.max(doubleRoof ? 7 : 5, Math.round(h / s));
  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.24) / s) + 4);
  const nz = Math.max(7, Math.ceil((d * 1.24) / s) + 4);
  const ny = skirtV + targetTotalV + 4;
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const pyr = !doubleRoof && w / d < 1.15 && w < 10;
  const topCapV = isNear && !pyr ? 2 : 1;
  const baseH = Math.max(1, Math.min(2, Math.round(Math.min(1.4, Math.max(0.55, h * 0.08)) / s)));
  const hw = Math.max(2, Math.round((w * 0.44) / s));
  const hd = Math.max(2, Math.round((d * 0.44) / s));
  const bodyW = Math.max(1, Math.round((w * 0.36) / s));
  const bodyD = Math.max(1, Math.round((d * 0.34) / s));
  const x0 = Math.round(cx - bodyW), x1 = Math.round(cx + bodyW);
  const z0 = Math.round(cz - bodyD), z1 = Math.round(cz + bodyD);
  const icx = Math.round(cx);
  const spanX = x1 - x0;
  const spanZ = z1 - z0;

  let wallTopY: number;
  let r1H = 0, upH = 0, r2H = 0, singleRoofH = 0;
  if (doubleRoof) {
    r1H = Math.max(1, Math.round(targetTotalV * 0.16));
    upH = Math.max(1, Math.round(targetTotalV * 0.14));
    r2H = Math.max(2, Math.round(targetTotalV * 0.24));
    const wallV = Math.max(baseH + 1, targetTotalV - r1H - upH - r2H - topCapV);
    wallTopY = skirtV + wallV;
  } else {
    singleRoofH = Math.max(2, Math.min(targetTotalV - baseH - 1 - topCapV, Math.round((targetTotalV - topCapV) * 0.42)));
    const wallV = Math.max(baseH + 1, targetTotalV - singleRoofH - topCapV);
    wallTopY = skirtV + wallV;
  }

  // Stone kidan plinth + below-ground slope skirt
  grid.fillBox(Math.round(cx - hw), 0, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH - 1, Math.round(cz + hd), MAT.stone);

  // Sanctuary walls
  grid.fillBox(x0, skirtV + baseH, z0, x1, wallTopY - 1, z1, isNear ? MAT.plasterWarm : MAT.plasterWarm);

  if (isNear) {
    // Timber veranda deck + adaptive bay colonnade + clean plaster walls + central glowing sanctuary doorway
    grid.fillBox(Math.round(cx - hw), skirtV + baseH, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH, Math.round(cz + hd), MAT.woodDark);
    const doorHalf = Math.max(1, Math.floor(bodyW * 0.42));
    const wallSpanY = wallTopY - (skirtV + baseH);
    for (let y = skirtV + baseH; y < wallTopY; y++) {
      const isFrieze = wallSpanY > 2 && y === wallTopY - 1;
      const isWarmBand = wallSpanY <= 2 ? y === skirtV + baseH : (y >= skirtV + baseH + 1 && y < wallTopY - 1);
      for (let x = x0; x <= x1; x++) {
        const isCol = isBayColumn(x - x0, spanX);
        const inCenter = Math.abs(x - icx) <= doorHalf;
        let m: number = MAT.plasterWarm;
        if (isCol) {
          m = MAT.woodDark;
        } else if (!isFrieze && inCenter) {
          m = isWarmBand && Math.abs(x - icx) <= Math.max(0, doorHalf - 1) ? MAT.sanctuaryGlow : MAT.shutter;
        }
        grid.set(x, y, z0, m);
        grid.set(x, y, z1, m);
      }
      for (let z = z0; z <= z1; z++) {
        if (isBayColumn(z - z0, spanZ)) {
          grid.set(x0, y, z, MAT.woodDark);
          grid.set(x1, y, z, MAT.woodDark);
        }
      }
    }
    // Front stone entrance stairs
    const stHalf = Math.max(1, Math.min(Math.round((w * 0.14) / s), Math.round(3.5 / s)));
    grid.fillBox(Math.round(cx - stHalf), skirtV, Math.round(cz + hd), Math.round(cx + stHalf), skirtV + Math.max(0, baseH - 1), Math.min(nz - 1, Math.round(cz + hd + 1)), MAT.stonePale);
  } else if (wallTopY > skirtV + baseH) {
    // Far LOD warm doorway presence at night
    const doorY = Math.min(wallTopY - 1, skirtV + baseH + Math.floor((wallTopY - skirtV - baseH) * 0.4));
    grid.set(icx, doorY, z0, MAT.sanctuaryGlow);
    grid.set(icx, doorY, z1, MAT.sanctuaryGlow);
  }

  // Stepped orthogonal kawara roof (single or double-tiered)
  const eaveW = Math.max(bodyW + 1, Math.round((w * 0.54) / s));
  const eaveD = Math.max(bodyD + 1, Math.round((d * 0.54) / s));
  if (doubleRoof) {
    fillSteppedHipRoof(grid, cx, cz, wallTopY, eaveW, eaveD, r1H, roofMat, MAT.kawaraRidge, false, isNear, true);
    const upY0 = wallTopY + r1H;
    const upW = Math.max(1, Math.round((w * 0.28) / s));
    const upD = Math.max(1, Math.round((d * 0.24) / s));
    grid.fillBox(Math.round(cx - upW), upY0, Math.round(cz - upD), Math.round(cx + upW), upY0 + upH - 1, Math.round(cz + upD), MAT.plasterWarm);
    fillSteppedHipRoof(grid, cx, cz, upY0 + upH, Math.round(eaveW * 0.78), Math.round(eaveD * 0.78), r2H, roofMat, MAT.kawaraRidge, false, isNear, false);
  } else {
    fillSteppedHipRoof(grid, cx, cz, wallTopY, eaveW, eaveD, singleRoofH, roofMat, MAT.kawaraRidge, pyr, isNear, false);
  }

  grid.hollow();
  return meshVoxelGrid(grid, SACRED_PALETTE, {
    voxelSize: s,
    origin: [-(cx + 0.5) * s, -skirtV * s, -(cz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

function buildVoxelSacredShrine(
  b: SacredBuilding,
  vermilion: boolean,
  isNear: boolean,
  seed: number,
): RawVoxelMesh {
  const w = Math.max(3.6, b.w);
  const d = Math.max(3.2, b.d);
  const h = Math.max(4.2, b.h);
  const pillar = vermilion ? MAT.vermilion : MAT.woodHinoki;
  const wall = vermilion ? MAT.plaster : (seed < 0.5 ? MAT.plasterWarm : MAT.woodHinoki);
  const roofMat = vermilion
    ? (seed < 0.45 ? MAT.copperGreen : MAT.kawaraDark)
    : (seed < 0.55 ? MAT.barkRoof : MAT.copperGreen);

  const nearS = clamp(Math.min(Math.max(w * 1.15, d * 1.15, h) / 22, h / 7.5), 0.42, 1.25);
  const farMaxS = Math.min(2.0, Math.max(0.75, h / 5.5));
  const s = isNear ? nearS : clamp(Math.max(nearS * 1.4, Math.max(w * 1.15, d * 1.15, h) / 8.5), 0.75, farMaxS);

  const targetTotalV = Math.max(5, Math.round(h / s));
  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.24) / s) + 4);
  const nz = Math.max(7, Math.ceil((d * 1.25) / s) + 4);
  const ny = skirtV + targetTotalV + 4;
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const baseH = Math.max(1, Math.min(2, Math.round(Math.min(1.2, Math.max(0.5, h * 0.1)) / s)));
  const hw = Math.max(2, Math.round((w * 0.44) / s));
  const hd = Math.max(2, Math.round((d * 0.43) / s));
  const bodyW = Math.max(1, Math.round((w * 0.34) / s));
  const bodyD = Math.max(1, Math.round((d * 0.31) / s));
  const eaveW = Math.max(bodyW + 1, Math.round((w * 0.55) / s));
  const eaveD = Math.max(bodyD + 1, Math.round((d * 0.56) / s));
  const hasChigi = isNear && eaveW >= 3 && eaveD >= 2;
  const topCapV = hasChigi ? (eaveD >= 4 && eaveW >= 4 ? 3 : 2) : 1;

  const roofH = Math.max(2, Math.min(targetTotalV - baseH - 1 - topCapV, Math.round((targetTotalV - topCapV) * 0.42)));
  const wallTopY = skirtV + Math.max(baseH + 1, targetTotalV - roofH - topCapV);
  const x0 = Math.round(cx - bodyW), x1 = Math.round(cx + bodyW);
  const z0 = Math.round(cz - bodyD), z1 = Math.round(cz + bodyD);
  const icx = Math.round(cx);
  const spanX = x1 - x0;

  // Stone foundation skirt
  grid.fillBox(Math.round(cx - hw), 0, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH - 1, Math.round(cz + hd), MAT.stone);

  // Inner shrine sanctuary
  grid.fillBox(x0, skirtV + baseH, z0, x1, wallTopY - 1, z1, isNear ? wall : (vermilion ? MAT.vermilion : wall));

  if (isNear) {
    // Veranda deck & balustrade (kouran)
    grid.fillBox(Math.round(cx - hw), skirtV + baseH, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH, Math.round(cz + hd), pillar);
    // Adaptive bay pillars + clean plaster walls + central glowing sanctuary opening
    const doorHalf = Math.max(1, Math.floor(bodyW * 0.4));
    const wallSpanY = wallTopY - (skirtV + baseH);
    for (let y = skirtV + baseH; y < wallTopY; y++) {
      const isFrieze = wallSpanY > 2 && y === wallTopY - 1;
      const isWarmBand = wallSpanY <= 2 ? y === skirtV + baseH : (y >= skirtV + baseH + 1 && y < wallTopY - 1);
      for (let x = x0; x <= x1; x++) {
        const isCol = isBayColumn(x - x0, spanX);
        const inCenter = Math.abs(x - icx) <= doorHalf;
        let m: number = wall;
        if (isCol) {
          m = pillar;
        } else if (!isFrieze && inCenter) {
          m = isWarmBand && Math.abs(x - icx) <= Math.max(0, doorHalf - 1) ? MAT.sanctuaryGlow : MAT.shutter;
        }
        grid.set(x, y, z0, m);
        grid.set(x, y, z1, m);
      }
      grid.set(x0, y, z0, pillar);
      grid.set(x1, y, z0, pillar);
      grid.set(x0, y, z1, pillar);
      grid.set(x1, y, z1, pillar);
    }
    // Gold shrine crest at center front lintel & warm nocturnal lanterns
    grid.set(icx, wallTopY - 1, Math.min(nz - 1, z1 + 1), MAT.gold);
    if (vermilion && bodyW >= 2 && wallTopY - 2 >= skirtV + baseH) {
      grid.set(icx - 1, wallTopY - 2, Math.min(nz - 1, z1 + 1), MAT.lantern);
      grid.set(icx + 1, wallTopY - 2, Math.min(nz - 1, z1 + 1), MAT.lantern);
    }
  } else if (wallTopY > skirtV + baseH) {
    const doorY = Math.min(wallTopY - 1, skirtV + baseH + Math.floor((wallTopY - skirtV - baseH) * 0.4));
    grid.set(icx, doorY, z0, MAT.sanctuaryGlow);
    grid.set(icx, doorY, z1, MAT.sanctuaryGlow);
  }

  // Stepped orthogonal gabled shrine roof with visible gable trim, katsuogi & connected chigi
  fillSteppedShrineRoof(grid, cx, cz, wallTopY, eaveW, eaveD, roofH, roofMat, pillar, isNear);

  grid.hollow();
  return meshVoxelGrid(grid, SACRED_PALETTE, {
    voxelSize: s,
    origin: [-(cx + 0.5) * s, -skirtV * s, -(cz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

function buildVoxelSacredPagoda(b: SacredBuilding, isNear: boolean, seed: number): RawVoxelMesh {
  const side = Math.max(4.5, Math.min(16, (b.w + b.d) * 0.5));
  const h = Math.max(14, b.h);
  const storeys = h >= 24 ? 5 : 3;
  const baseM = 1.1;
  const bodyMat = seed > 0.55 ? MAT.vermilion : MAT.woodDark;
  const panelMat = bodyMat === MAT.vermilion ? MAT.plaster : MAT.plasterWarm;

  const nearS = clamp(Math.min(Math.max(side * 1.4, h * 0.55) / 26, h / (storeys * 4 + 4)), 0.52, 1.15);
  const farMaxS = Math.min(2.0, Math.max(0.85, h / (storeys * 2.4 + 3.2)));
  const s = isNear ? nearS : clamp(Math.max(nearS * 1.5, Math.max(side * 1.4, h * 0.55) / 10), 0.85, farMaxS);

  const targetTotalV = Math.max(storeys * 2 + 3, Math.round(h / s));
  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const maxSpan = side * 1.55;
  let nx = Math.max(7, Math.ceil(maxSpan / s) + 4);
  if ((nx & 1) === 0) nx++;
  const nz = nx;
  const ny = skirtV + targetTotalV + 2;
  const icx = Math.floor(nx / 2);
  const icz = Math.floor(nz / 2);
  const cx = icx;
  const cz = icz;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const baseH = Math.max(1, Math.min(2, Math.round(baseM / s)));
  const spireV = Math.max(2, Math.round(targetTotalV * 0.23));
  const bodyTotalV = Math.max(storeys * 2, targetTotalV - spireV - baseH);
  const plinthHalf = Math.max(2, Math.round((side * 0.56) / s));
  grid.fillBox(icx - plinthHalf, 0, icz - plinthHalf, icx + plinthHalf, skirtV + baseH - 1, icz + plinthHalf, MAT.stone);

  let y = skirtV + baseH;
  for (let i = 0; i < storeys; i++) {
    const t = i / Math.max(1, storeys - 1);
    const wM = side * (0.64 - 0.18 * t);
    const bodyHalf = Math.max(1, Math.round((wM * 0.5) / s));
    const yNext = skirtV + baseH + Math.round(((i + 1) * bodyTotalV) / storeys);
    const stepV = Math.max(2, yNext - y);
    const bodyH = Math.max(1, Math.floor(stepV * 0.5));
    const roofH = Math.max(1, stepV - bodyH);

    const x0 = icx - bodyHalf, x1 = icx + bodyHalf;
    const z0 = icz - bodyHalf, z1 = icz + bodyHalf;
    grid.fillBox(x0, y, z0, x1, y + bodyH - 1, z1, isNear ? panelMat : bodyMat);
    if (isNear) {
      for (let by = y; by < y + bodyH; by++) {
        grid.set(x0, by, z0, bodyMat);
        grid.set(x1, by, z0, bodyMat);
        grid.set(x0, by, z1, bodyMat);
        grid.set(x1, by, z1, bodyMat);
      }
      // Subtle nocturnal sanctuary doorway light on ground & upper central bays
      const glowY = Math.min(y + bodyH - 1, y + (bodyH > 2 ? 1 : 0));
      if (i === 0 || (i % 2 === 0 && bodyHalf >= 2)) {
        grid.set(icx, glowY, z0, MAT.sanctuaryGlow);
        grid.set(icx, glowY, z1, MAT.sanctuaryGlow);
        grid.set(x0, glowY, icz, MAT.sanctuaryGlow);
        grid.set(x1, glowY, icz, MAT.sanctuaryGlow);
      }
    } else if (i === 0) {
      grid.set(icx, y, z0, MAT.sanctuaryGlow);
      grid.set(icx, y, z1, MAT.sanctuaryGlow);
    }

    const eaveHalf = Math.max(bodyHalf + 1, Math.round((wM * 0.96) / s));
    fillSteppedHipRoof(grid, cx, cz, y + bodyH, eaveHalf, eaveHalf, roofH, MAT.kawaraDark, MAT.kawaraRidge, true, isNear, true);
    y = y + bodyH + roofH;
  }

  // Bronze voxel sorin spire guaranteed to rise strictly above the top roof to target height
  const topY = Math.min(ny - 1, Math.max(y + 1, skirtV + targetTotalV - 1));
  grid.fillBox(icx, y, icz, icx, topY, icz, MAT.bronze);
  if (isNear && topY - y >= 4) {
    for (let k = 0; k < 4; k++) {
      const ry = y + Math.round((topY - y) * (0.28 + k * 0.15));
      if (ry < topY) {
        grid.set(icx - 1, ry, icz, MAT.bronze);
        grid.set(icx + 1, ry, icz, MAT.bronze);
        grid.set(icx, ry, icz - 1, MAT.bronze);
        grid.set(icx, ry, icz + 1, MAT.bronze);
      }
    }
    grid.set(icx, topY, icz, MAT.gold);
  }

  grid.hollow();
  return meshVoxelGrid(grid, SACRED_PALETTE, {
    voxelSize: s,
    origin: [-(icx + 0.5) * s, -skirtV * s, -(icz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

function buildVoxelSacredGate(b: SacredBuilding, isNear: boolean, seed: number): RawVoxelMesh {
  const w = Math.max(4.5, b.w);
  const d = Math.max(3.2, b.d);
  const h = Math.max(5.0, b.h);
  const vermilion = seed > 0.62;
  const twoStorey = h >= 8.5;
  const pillar = vermilion ? MAT.vermilion : MAT.woodDark;
  const wallMat = vermilion ? MAT.plaster : MAT.plasterWarm;

  const nearS = clamp(Math.min(Math.max(w * 1.15, d * 1.15, h) / 20, h / (twoStorey ? 10 : 7.5)), 0.45, 1.2);
  const farMaxS = Math.min(2.0, Math.max(0.75, h / (twoStorey ? 7.5 : 5.5)));
  const s = isNear ? nearS : clamp(Math.max(nearS * 1.4, Math.max(w * 1.15, d * 1.15, h) / 8.5), 0.75, farMaxS);

  const targetTotalV = Math.max(twoStorey ? 7 : 5, Math.round(h / s));
  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.24) / s) + 4);
  const nz = Math.max(7, Math.ceil((d * 1.24) / s) + 4);
  const ny = skirtV + targetTotalV + 4;
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const icx = Math.round(cx);
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const topCapV = isNear ? 2 : 1;
  let deckY: number;
  let lowerRoofH = 0, upH = 0, topRoofH = 0, singleRoofH = 0;
  if (twoStorey) {
    lowerRoofH = Math.max(1, Math.round(targetTotalV * 0.14));
    upH = Math.max(1, Math.round(targetTotalV * 0.2));
    topRoofH = Math.max(2, Math.round(targetTotalV * 0.24));
    deckY = skirtV + Math.max(2, targetTotalV - lowerRoofH - upH - topRoofH - topCapV);
  } else {
    singleRoofH = Math.max(2, Math.min(targetTotalV - 2 - topCapV, Math.round((targetTotalV - topCapV) * 0.42)));
    deckY = skirtV + Math.max(2, targetTotalV - singleRoofH - topCapV);
  }

  const hw = Math.max(2, Math.round((w * 0.44) / s));
  const hd = Math.max(1, Math.round((d * 0.38) / s));

  if (isNear) {
    // Side walls + stone skirts flanking an open central passage
    const sideW = Math.max(1, Math.round((w * 0.14) / s));
    for (const end of [-1, 1]) {
      const sx = Math.round(cx + end * (w * 0.34) / s);
      grid.fillBox(sx - sideW, 0, Math.round(cz - hd), sx + sideW, skirtV, Math.round(cz + hd), MAT.stone);
      grid.fillBox(sx - sideW, skirtV + 1, Math.round(cz - hd * 0.7), sx + sideW, deckY - 1, Math.round(cz + hd * 0.7), wallMat);
    }
    // Four front + four rear pillars framing open central archway
    for (const sz of [-1, 1]) {
      const pz = Math.round(cz + sz * hd);
      for (const fx of [-0.42, -0.15, 0.15, 0.42]) {
        const px = Math.round(cx + (fx * w) / s);
        grid.fillBox(px, skirtV, pz, px, deckY - 1, pz, pillar);
      }
      grid.fillBox(Math.round(cx - hw), deckY - 1, pz, Math.round(cx + hw), deckY - 1, pz, pillar);
    }
  } else {
    // Far LOD compact gate massing with stone skirt
    grid.fillBox(Math.round(cx - hw), 0, Math.round(cz - hd), Math.round(cx + hw), deckY - 1, Math.round(cz + hd), pillar);
  }

  const eaveW = Math.max(hw + 1, Math.round((w * 0.56) / s));
  const eaveD = Math.max(hd + 1, Math.round((d * 0.56) / s));

  if (twoStorey) {
    fillSteppedHipRoof(grid, cx, cz, deckY, eaveW, eaveD, lowerRoofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear, true);
    const upY0 = deckY + lowerRoofH;
    const upW = Math.max(1, Math.round((w * 0.36) / s));
    const upD = Math.max(1, Math.round((d * 0.28) / s));
    const uz0 = Math.round(cz - upD), uz1 = Math.round(cz + upD);
    grid.fillBox(Math.round(cx - upW), upY0, uz0, Math.round(cx + upW), upY0 + upH - 1, uz1, wallMat);
    // Warm upper-story lantern window at night
    grid.set(icx, upY0, uz0, MAT.sanctuaryGlow);
    grid.set(icx, upY0, uz1, MAT.sanctuaryGlow);
    fillSteppedHipRoof(grid, cx, cz, upY0 + upH, Math.round(eaveW * 0.94), Math.round(eaveD * 0.94), topRoofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear, false);
  } else {
    fillSteppedHipRoof(grid, cx, cz, deckY, eaveW, eaveD, singleRoofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear, false);
  }

  grid.hollow();
  return meshVoxelGrid(grid, SACRED_PALETTE, {
    voxelSize: s,
    origin: [-(cx + 0.5) * s, -skirtV * s, -(cz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

function buildVoxelTorii(b: SacredBuilding, stone: boolean, isNear: boolean): RawVoxelMesh {
  const w = Math.max(2.6, Math.min(26, b.w));
  const h = Math.max(3.0, Math.min(24, b.h || w * 0.95));
  const main = stone ? MAT.stonePale : MAT.vermilion;
  const cap = stone ? MAT.stone : MAT.kawaraDark;

  const nearS = clamp(Math.min(Math.max(w * 1.15, h) / 18, h / 7.5), 0.32, 0.95);
  const farMaxS = Math.min(1.8, Math.max(0.65, h / 4.8));
  const s = isNear ? nearS : clamp(Math.max(nearS * 1.5, Math.max(w * 1.15, h) / 8), 0.65, farMaxS);

  const targetTotalV = Math.max(4, Math.round(h / s));
  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.25) / s) + 2);
  const nz = Math.max(3, Math.ceil(Math.max(1.5, w * 0.2) / s) + 2);
  const ny = skirtV + targetTotalV + 3;
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const spanV = Math.max(2, Math.round((w * 0.34) / s));
  const colR = isNear ? Math.max(0, Math.floor(Math.min(0.85, Math.max(0.14, w * 0.055)) / s)) : 0;
  // Budget exact total height so near & far torii match target height cleanly
  const kasY = skirtV + Math.max(3, targetTotalV - (isNear ? 2 : 1));
  const topColY = isNear ? kasY - 1 : kasY - 1;
  const icz = Math.round(cz);

  // Twin vertical voxel columns + below-ground slope skirt + stone bases
  for (const side of [-1, 1]) {
    const px = Math.round(cx + side * spanV);
    grid.fillBox(px - colR, 0, icz - colR, px + colR, topColY, icz + colR, main);
    if (isNear) {
      const baseH = Math.max(1, Math.round(Math.min(1.1, h * 0.12) / s));
      grid.fillBox(px - colR - 1, skirtV, icz - colR - 1, px + colR + 1, skirtV + baseH - 1, icz + colR + 1, cap);
    }
  }

  if (isNear) {
    // Lower nuki tie-beam + central plaque (gakuzuka) + shimaki + wider upturned kasagi cap
    const nukiY = skirtV + Math.max(2, Math.round((targetTotalV - 2) * 0.72));
    const nukiHalf = Math.max(spanV + 1, Math.round((w * 0.46) / s));
    grid.fillBox(Math.round(cx - nukiHalf), nukiY, icz, Math.round(cx + nukiHalf), nukiY, icz, main);
    if (topColY - nukiY >= 2) {
      grid.fillBox(Math.round(cx), nukiY + 1, icz, Math.round(cx), topColY - 1, icz, stone ? MAT.stone : MAT.shutter);
    }
    const shimHalf = Math.max(spanV + 1, Math.round((w * 0.51) / s));
    grid.fillBox(Math.round(cx - shimHalf), topColY, icz - colR, Math.round(cx + shimHalf), topColY, icz + colR, main);

    const kasHalf = Math.max(shimHalf + 1, Math.round((w * 0.56) / s));
    grid.fillBox(Math.round(cx - kasHalf), kasY, icz - colR, Math.round(cx + kasHalf), kasY, icz + colR, cap);
    // Upturned kasagi voxel tips
    grid.fillBox(Math.round(cx - kasHalf), kasY + 1, icz - colR, Math.round(cx - kasHalf) + 1, kasY + 1, icz + colR, cap);
    grid.fillBox(Math.round(cx + kasHalf) - 1, kasY + 1, icz - colR, Math.round(cx + kasHalf), kasY + 1, icz + colR, cap);
  } else {
    // Slim far-LOD torii: single crisp horizontal kasagi bar (no fat 2-voxel T-block)
    const kasHalf = Math.max(spanV + 1, Math.round((w * 0.52) / s));
    grid.fillBox(Math.round(cx - kasHalf), kasY, icz, Math.round(cx + kasHalf), kasY, icz, cap);
  }

  grid.hollow();
  return meshVoxelGrid(grid, SACRED_PALETTE, {
    voxelSize: s,
    origin: [-(cx + 0.5) * s, -skirtV * s, -(cz + 0.5) * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

function* buildBlockVoxelGeometrySteps(
  records: readonly SacredBuilding[],
  ground: (x: number, z: number) => number,
  detail: SacredDetail,
): Generator<void, THREE.BufferGeometry | null> {
  const meshes: RawVoxelMesh[] = [];
  let completed = 0;
  for (const b of records) {
    const y = ground(b.x, b.z);
    const local = buildVoxelSacredLocal(b, detail);
    if (local.quadCount > 0) {
      meshes.push(placeRawMesh(local, b.x, y, b.z, b.angle));
    }
    if (++completed % 6 === 0) yield;
  }
  if (meshes.length === 0) return null;
  const merged = mergeRawVoxelMeshes(meshes);
  if (merged.quadCount === 0) return null;
  return voxelMeshToGeometry(merged);
}

/** Spatial clustering span (m) for sacred architecture LOD blocks (matches ~2.5 km landmark clustering). */
const SACRED_CLUSTER_M = 2200;

/**
 * Cooperative drop-in generator replacing `buildSacredLodSteps` for the MagicaVoxel world.
 * Builds spatially clustered 2.2 km sacred blocks with paired near-detail and far-silhouette
 * orthogonal voxel meshes sharing a single `createVoxelMaterial(env, voxelLights)` shader.
 */
export function* buildVoxelSacredLodSteps(
  sites: readonly SacredBuilding[],
  ground: (x: number, z: number) => number,
  env: Env,
  voxelLights: VoxelLightRig,
): Generator<void, VoxelSacredLodController> {
  const blocks = new Map<string, SacredBuilding[]>();
  for (const building of sites) {
    const key = `${Math.floor(building.x / SACRED_CLUSTER_M)},${Math.floor(building.z / SACRED_CLUSTER_M)}`;
    const block = blocks.get(key);
    if (block) block.push(building);
    else blocks.set(key, [building]);
  }

  const material = createVoxelMaterial(env, voxelLights, { cacheKey: 'voxel-sacred' });
  const group = new THREE.Group();
  group.name = 'voxel-sacred-lod';

  const pairs: {
    near: THREE.Mesh;
    far: THREE.Mesh;
    x: number;
    y: number;
    z: number;
    isFar: boolean;
  }[] = [];

  for (const [key, block] of blocks) {
    const nearGeo = yield* buildBlockVoxelGeometrySteps(block, ground, 'full');
    if (!nearGeo) continue;
    yield;
    const farGeo = yield* buildBlockVoxelGeometrySteps(block, ground, 'far');
    if (!farGeo) {
      const only = new THREE.Mesh(nearGeo, material);
      only.name = `voxel-sacred-near-${key}`;
      group.add(only);
      continue;
    }
    const near = new THREE.Mesh(nearGeo, material);
    const far = new THREE.Mesh(farGeo, material);
    near.name = `voxel-sacred-near-${key}`;
    far.name = `voxel-sacred-far-${key}`;
    near.visible = false;
    far.visible = true;
    const c = nearGeo.boundingSphere!.center;
    group.add(near, far);
    pairs.push({ near, far, x: c.x, y: c.y, z: c.z, isFar: true });
    yield;
  }

  let lastCellX = NaN, lastCellY = NaN, lastCellZ = NaN;
  let lastTier = -1, lastFocal = -1;
  return {
    group,
    updateLod(eye: { x: number; y: number; z: number }, options?: SacredLodOptions): boolean {
      const tier: QualityTier = options?.tier ?? 4;
      const focalPixels = options?.focalPixels ?? DEFAULT_FOCAL_PIXELS;
      const cx = Math.round(eye.x / 12);
      const cy = Math.round(eye.y / 12);
      const cz = Math.round(eye.z / 12);
      const rf = Math.round(focalPixels / 16);
      if (cx === lastCellX && cy === lastCellY && cz === lastCellZ && tier === lastTier && rf === lastFocal) return false;
      lastCellX = cx;
      lastCellY = cy;
      lastCellZ = cz;
      lastTier = tier;
      lastFocal = rf;
      const budget = buildingLodBudgetForTier(tier);
      const groundY = options?.groundY ?? ground(eye.x, eye.z);
      const alt = Math.max(0, eye.y - groundY);
      let changed = false;
      for (let i = 0; i < pairs.length; i++) {
        const p = pairs[i];
        const dist3d = Math.hypot(p.x - eye.x, p.y - eye.y, p.z - eye.z);
        const nextFar = selectSacredFarLod(p.isFar, dist3d, alt, focalPixels, budget);
        if (nextFar === p.isFar) continue;
        p.isFar = nextFar;
        p.near.visible = !nextFar;
        p.far.visible = nextFar;
        changed = true;
      }
      return changed;
    },
    dispose(): void {
      for (const child of group.children) {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
        }
      }
      group.clear();
      pairs.length = 0;
      material.dispose();
    },
  };
}
