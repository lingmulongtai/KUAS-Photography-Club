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
  gold: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.goldLeaf, emit: 0.25 }),
  lantern: SACRED_PALETTE.add({ rgb: VOXEL_PALETTE.lanternCore, emit: 2.2 }),
} as const;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Place a strictly orthogonal stepped hipped/pyramidal voxel roof (zero sloped triangles)
 * with upturned corner tips and ridge beam.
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
): void {
  const layers = Math.max(2, Math.round(heightV));
  for (let l = 0; l < layers; l++) {
    const t = l / Math.max(1, layers - 1);
    const shrink = 1 - Math.pow(t, 0.88) * (pyramidal ? 0.92 : 0.9);
    const rx = Math.max(
      pyramidal ? 0 : Math.max(1, Math.round(halfW * 0.34)),
      Math.round(halfW * (pyramidal ? shrink : Math.max(0.34, shrink))),
    );
    const rz = Math.max(0, Math.round(halfD * shrink));
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    if (detailed && l === 0 && halfW >= 3 && halfD >= 3) {
      // Flared corner tips on lower eave course
      grid.set(x0, y + 1, z0, ridgeMat);
      grid.set(x1, y + 1, z0, ridgeMat);
      grid.set(x0, y + 1, z1, ridgeMat);
      grid.set(x1, y + 1, z1, ridgeMat);
    }
  }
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
 * with voxel katsuogi billets and stepped chigi finials.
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
    // Gable end trim at both x ends
    if (detailed && l < layers - 1 && rz >= 1) {
      grid.fillBox(x0 + 1, y, z0 + 1, x0 + 1, y, z1 - 1, trimMat);
      grid.fillBox(x1 - 1, y, z0 + 1, x1 - 1, y, z1 - 1, trimMat);
    }
  }
  // Prominent ridge beam (munagi)
  const ridgeY = yBase + layers;
  const rzc = Math.round(cz);
  grid.fillBox(x0, ridgeY, rzc, x1, ridgeY, rzc, trimMat);

  if (detailed) {
    // Katsuogi horizontal billets spaced along the ridge
    const span = x1 - x0;
    const billetStep = Math.max(2, Math.floor(span / 4));
    for (let x = x0 + 2; x <= x1 - 2; x += billetStep) {
      grid.fillBox(x, ridgeY + 1, rzc - 1, x, ridgeY + 1, rzc + 1, trimMat);
    }
    // Crossed stepped chigi finials at both gable ends
    for (const gx of [x0 + 1, x1 - 1]) {
      grid.set(gx, ridgeY + 1, rzc - 1, trimMat);
      grid.set(gx, ridgeY + 1, rzc + 1, trimMat);
      grid.set(gx, ridgeY + 2, rzc - 2, trimMat);
      grid.set(gx, ridgeY + 2, rzc + 2, trimMat);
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

function buildVoxelSacredTemple(b: SacredBuilding, isNear: boolean, seed: number): RawVoxelMesh {
  const w = Math.max(4.5, b.w);
  const d = Math.max(4.0, b.d);
  const h = Math.max(4.5, b.h);
  const doubleRoof = h >= 13 && w * d >= 300;
  const roofMat = seed < 0.7 ? MAT.kawaraDark : MAT.kawaraSlate;

  const s = isNear
    ? clamp(Math.max(w * 1.15, d * 1.15, h) / 24, 0.55, 1.35)
    : clamp(Math.max(w * 1.15, d * 1.15, h) / 9, 1.25, 3.0);

  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.18) / s) + 2);
  const nz = Math.max(7, Math.ceil((d * 1.18) / s) + 2);
  const ny = skirtV + Math.max(6, Math.ceil((h + 2.0) / s) + 2);
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const baseH = Math.max(1, Math.round(Math.min(1.4, Math.max(0.55, h * 0.08)) / s));
  const wallTopY = skirtV + Math.max(3, Math.round((h * (doubleRoof ? 0.52 : 0.56)) / s));
  const hw = Math.max(2, Math.round((w * 0.44) / s));
  const hd = Math.max(2, Math.round((d * 0.44) / s));

  // Stone kidan plinth + below-ground slope skirt
  grid.fillBox(Math.round(cx - hw), 0, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH - 1, Math.round(cz + hd), MAT.stone);

  // Sanctuary walls
  const bodyW = Math.max(1, Math.round((w * 0.36) / s));
  const bodyD = Math.max(1, Math.round((d * 0.34) / s));
  const x0 = Math.round(cx - bodyW), x1 = Math.round(cx + bodyW);
  const z0 = Math.round(cz - bodyD), z1 = Math.round(cz + bodyD);
  grid.fillBox(x0, skirtV + baseH, z0, x1, wallTopY - 1, z1, isNear ? MAT.plasterWarm : MAT.woodHinoki);

  if (isNear) {
    // Timber veranda deck + bay colonnade + recessed lattice shutters + front steps
    grid.fillBox(Math.round(cx - hw), skirtV + baseH, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH, Math.round(cz + hd), MAT.woodDark);
    for (let y = skirtV + baseH; y < wallTopY; y++) {
      for (let x = x0; x <= x1; x++) {
        const isCol = x === x0 || x === x1 || (x - x0) % 3 === 0;
        const m = isCol ? MAT.woodDark : (y < wallTopY - 1 ? MAT.shutter : MAT.plasterWarm);
        grid.set(x, y, z0, m);
        grid.set(x, y, z1, m);
      }
      for (let z = z0; z <= z1; z++) {
        const isCol = z === z0 || z === z1 || (z - z0) % 3 === 0;
        if (isCol) {
          grid.set(x0, y, z, MAT.woodDark);
          grid.set(x1, y, z, MAT.woodDark);
        }
      }
    }
    // Front stone entrance stairs
    const stHalf = Math.max(1, Math.min(Math.round((w * 0.14) / s), Math.round(3.5 / s)));
    grid.fillBox(Math.round(cx - stHalf), skirtV, Math.round(cz + hd), Math.round(cx + stHalf), skirtV + Math.max(0, baseH - 1), Math.min(nz - 1, Math.round(cz + hd + 1)), MAT.stonePale);
  }

  // Stepped orthogonal kawara roof (single or double-tiered)
  const eaveW = Math.max(bodyW + 1, Math.round((w * 0.54) / s));
  const eaveD = Math.max(bodyD + 1, Math.round((d * 0.54) / s));
  if (doubleRoof) {
    const r1H = Math.max(2, Math.round((h * 0.17) / s));
    fillSteppedHipRoof(grid, cx, cz, wallTopY, eaveW, eaveD, r1H, roofMat, MAT.kawaraRidge, false, isNear);
    const upY0 = wallTopY + r1H;
    const upH = Math.max(2, Math.round((h * 0.14) / s));
    const upW = Math.max(1, Math.round((w * 0.28) / s));
    const upD = Math.max(1, Math.round((d * 0.24) / s));
    grid.fillBox(Math.round(cx - upW), upY0, Math.round(cz - upD), Math.round(cx + upW), upY0 + upH - 1, Math.round(cz + upD), MAT.plasterWarm);
    const r2H = Math.max(2, Math.round((h * 0.22) / s));
    fillSteppedHipRoof(grid, cx, cz, upY0 + upH, Math.round(eaveW * 0.78), Math.round(eaveD * 0.78), r2H, roofMat, MAT.kawaraRidge, false, isNear);
  } else {
    const roofH = Math.max(2, Math.round(Math.max(1.6, h - (wallTopY - skirtV) * s) / s));
    const pyr = w / d < 1.15 && w < 10;
    fillSteppedHipRoof(grid, cx, cz, wallTopY, eaveW, eaveD, roofH, roofMat, MAT.kawaraRidge, pyr, isNear);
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

  const s = isNear
    ? clamp(Math.max(w * 1.15, d * 1.15, h) / 22, 0.5, 1.25)
    : clamp(Math.max(w * 1.15, d * 1.15, h) / 8.5, 1.2, 2.8);

  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.2) / s) + 2);
  const nz = Math.max(7, Math.ceil((d * 1.25) / s) + 2);
  const ny = skirtV + Math.max(6, Math.ceil((h + 2.5) / s) + 3);
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const baseH = Math.max(1, Math.round(Math.min(1.2, Math.max(0.5, h * 0.1)) / s));
  const wallTopY = skirtV + Math.max(3, Math.round((h * 0.53) / s));
  const hw = Math.max(2, Math.round((w * 0.44) / s));
  const hd = Math.max(2, Math.round((d * 0.43) / s));

  // Stone foundation skirt
  grid.fillBox(Math.round(cx - hw), 0, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH - 1, Math.round(cz + hd), MAT.stone);

  // Inner shrine sanctuary
  const bodyW = Math.max(1, Math.round((w * 0.34) / s));
  const bodyD = Math.max(1, Math.round((d * 0.31) / s));
  const x0 = Math.round(cx - bodyW), x1 = Math.round(cx + bodyW);
  const z0 = Math.round(cz - bodyD), z1 = Math.round(cz + bodyD);
  grid.fillBox(x0, skirtV + baseH, z0, x1, wallTopY - 1, z1, isNear ? wall : (vermilion ? MAT.vermilion : wall));

  if (isNear) {
    // Veranda deck & balustrade (kouran)
    grid.fillBox(Math.round(cx - hw), skirtV + baseH, Math.round(cz - hd), Math.round(cx + hw), skirtV + baseH, Math.round(cz + hd), pillar);
    // Bay pillars + dark openings + gold crest + hanging front lantern
    for (let y = skirtV + baseH; y < wallTopY; y++) {
      for (let x = x0; x <= x1; x++) {
        const isCol = x === x0 || x === x1 || (x - x0) % 3 === 0;
        const m = isCol ? pillar : (y < wallTopY - 1 ? MAT.shutter : wall);
        grid.set(x, y, z0, m);
        grid.set(x, y, z1, m);
      }
      grid.set(x0, y, z0, pillar);
      grid.set(x1, y, z0, pillar);
      grid.set(x0, y, z1, pillar);
      grid.set(x1, y, z1, pillar);
    }
    // Gold shrine crest at center front lintel & warm nocturnal lantern
    grid.set(Math.round(cx), wallTopY - 1, Math.min(nz - 1, z1 + 1), MAT.gold);
    if (vermilion && bodyW >= 2) {
      grid.set(Math.round(cx - 1), wallTopY - 2, Math.min(nz - 1, z1 + 1), MAT.lantern);
      grid.set(Math.round(cx + 1), wallTopY - 2, Math.min(nz - 1, z1 + 1), MAT.lantern);
    }
  }

  // Stepped orthogonal gabled shrine roof with katsuogi & chigi finials
  const roofH = Math.max(2, Math.round(Math.max(1.6, h - (wallTopY - skirtV) * s) / s));
  const eaveW = Math.max(bodyW + 1, Math.round((w * 0.55) / s));
  const eaveD = Math.max(bodyD + 1, Math.round((d * 0.56) / s));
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
  const spireM = h * 0.23;
  const baseM = 1.1;
  const bodyMat = seed > 0.55 ? MAT.vermilion : MAT.woodDark;
  const panelMat = bodyMat === MAT.vermilion ? MAT.plaster : MAT.plasterWarm;

  const s = isNear
    ? clamp(Math.max(side * 1.4, h * 0.55) / 26, 0.55, 1.15)
    : clamp(Math.max(side * 1.4, h * 0.55) / 10, 1.35, 2.8);

  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const maxSpan = side * 1.45;
  const nx = Math.max(7, Math.ceil(maxSpan / s) + 2);
  const nz = nx;
  const ny = skirtV + Math.max(10, Math.ceil((h + 1.5) / s) + 2);
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const baseH = Math.max(1, Math.round(baseM / s));
  const plinthHalf = Math.max(2, Math.round((side * 0.56) / s));
  grid.fillBox(Math.round(cx - plinthHalf), 0, Math.round(cz - plinthHalf), Math.round(cx + plinthHalf), skirtV + baseH - 1, Math.round(cz + plinthHalf), MAT.stone);

  const stepM = (h - spireM - baseM) / storeys;
  let y = skirtV + baseH;
  for (let i = 0; i < storeys; i++) {
    const t = i / Math.max(1, storeys - 1);
    const wM = side * (0.64 - 0.18 * t);
    const bodyHalf = Math.max(1, Math.round((wM * 0.5) / s));
    const stepV = Math.max(3, Math.round(stepM / s));
    const bodyH = Math.max(1, Math.round(stepV * 0.52));
    const roofH = Math.max(2, stepV - bodyH);

    const x0 = Math.round(cx - bodyHalf), x1 = Math.round(cx + bodyHalf);
    const z0 = Math.round(cz - bodyHalf), z1 = Math.round(cz + bodyHalf);
    grid.fillBox(x0, y, z0, x1, y + bodyH - 1, z1, isNear ? panelMat : bodyMat);
    if (isNear) {
      for (let by = y; by < y + bodyH; by++) {
        grid.set(x0, by, z0, bodyMat);
        grid.set(x1, by, z0, bodyMat);
        grid.set(x0, by, z1, bodyMat);
        grid.set(x1, by, z1, bodyMat);
      }
    }

    const eaveHalf = Math.max(bodyHalf + 1, Math.round((wM * 0.96) / s));
    fillSteppedHipRoof(grid, cx, cz, y + bodyH, eaveHalf, eaveHalf, roofH, MAT.kawaraDark, MAT.kawaraRidge, true, isNear);
    y += stepV;
  }

  // Bronze voxel sorin spire reaching target height
  const icx = Math.round(cx);
  const icz = Math.round(cz);
  const topY = Math.min(ny - 1, skirtV + Math.round(h / s) - 1);
  grid.fillBox(icx, Math.min(y, topY), icz, icx, topY, icz, MAT.bronze);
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
    origin: [-(cx + 0.5) * s, -skirtV * s, -(cz + 0.5) * s],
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

  const s = isNear
    ? clamp(Math.max(w * 1.15, d * 1.15, h) / 20, 0.5, 1.2)
    : clamp(Math.max(w * 1.15, d * 1.15, h) / 8.5, 1.15, 2.6);

  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.2) / s) + 2);
  const nz = Math.max(7, Math.ceil((d * 1.2) / s) + 2);
  const ny = skirtV + Math.max(6, Math.ceil((h + 2.0) / s) + 2);
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const deckY = skirtV + Math.max(3, Math.round((h * (twoStorey ? 0.44 : 0.56)) / s));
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
    const lowerRoofH = Math.max(2, Math.round((h * 0.14) / s));
    fillSteppedHipRoof(grid, cx, cz, deckY, eaveW, eaveD, lowerRoofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear);
    const upY0 = deckY + lowerRoofH;
    const upH = Math.max(2, Math.round((h * 0.2) / s));
    const upW = Math.max(1, Math.round((w * 0.36) / s));
    const upD = Math.max(1, Math.round((d * 0.28) / s));
    grid.fillBox(Math.round(cx - upW), upY0, Math.round(cz - upD), Math.round(cx + upW), upY0 + upH - 1, Math.round(cz + upD), wallMat);
    const topRoofH = Math.max(2, Math.round(Math.max(1.5, h - (upY0 + upH - skirtV) * s) / s));
    fillSteppedHipRoof(grid, cx, cz, upY0 + upH, Math.round(eaveW * 0.94), Math.round(eaveD * 0.94), topRoofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear);
  } else {
    const roofH = Math.max(2, Math.round(Math.max(1.5, h - (deckY - skirtV) * s) / s));
    fillSteppedHipRoof(grid, cx, cz, deckY, eaveW, eaveD, roofH, MAT.kawaraDark, MAT.kawaraRidge, false, isNear);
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

  const s = isNear
    ? clamp(Math.max(w * 1.15, h) / 18, 0.32, 0.95)
    : clamp(Math.max(w * 1.15, h) / 8, 0.75, 2.0);

  const skirtV = Math.max(2, Math.ceil(SKIRT_M / s));
  const nx = Math.max(7, Math.ceil((w * 1.25) / s) + 2);
  const nz = Math.max(3, Math.ceil(Math.max(1.5, w * 0.2) / s) + 2);
  const ny = skirtV + Math.max(6, Math.ceil((h * 1.12) / s) + 2);
  const cx = (nx - 1) * 0.5;
  const cz = (nz - 1) * 0.5;
  const grid = new DenseVoxelGrid(nx, ny, nz);

  const spanV = Math.max(2, Math.round((w * 0.34) / s));
  const colR = Math.max(0, Math.floor(Math.min(0.85, Math.max(0.14, w * 0.055)) / s));
  const topColY = skirtV + Math.max(3, Math.round((h * 0.9) / s));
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

  // Lower nuki tie-beam (near LOD)
  const nukiY = skirtV + Math.max(2, Math.round((h * 0.68) / s));
  if (isNear) {
    const nukiHalf = Math.max(spanV + 1, Math.round((w * 0.46) / s));
    grid.fillBox(Math.round(cx - nukiHalf), nukiY, icz, Math.round(cx + nukiHalf), nukiY, icz, main);
    // Central plaque (gakuzuka) between nuki and shimaki
    if (topColY - nukiY >= 2) {
      grid.fillBox(Math.round(cx), nukiY + 1, icz, Math.round(cx), topColY - 1, icz, stone ? MAT.stone : MAT.shutter);
    }
  }

  // Upper shimaki + wider stepped upturned kasagi cap
  const shimHalf = Math.max(spanV + 1, Math.round((w * 0.51) / s));
  grid.fillBox(Math.round(cx - shimHalf), topColY, icz - colR, Math.round(cx + shimHalf), topColY, icz + colR, main);

  const kasHalf = Math.max(shimHalf + 1, Math.round((w * 0.56) / s));
  const kasY = Math.min(ny - 2, topColY + 1);
  grid.fillBox(Math.round(cx - kasHalf), kasY, icz - colR, Math.round(cx + kasHalf), kasY, icz + colR, cap);
  if (isNear) {
    // Upturned kasagi voxel tips
    grid.fillBox(Math.round(cx - kasHalf), kasY + 1, icz - colR, Math.round(cx - kasHalf) + 1, kasY + 1, icz + colR, cap);
    grid.fillBox(Math.round(cx + kasHalf) - 1, kasY + 1, icz - colR, Math.round(cx + kasHalf), kasY + 1, icz + colR, cap);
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

/**
 * Cooperative drop-in generator replacing `buildSacredLodSteps` for the MagicaVoxel world.
 * Builds spatially clustered 1 km sacred blocks with paired near-detail and far-silhouette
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
    const key = `${Math.floor(building.x / 1000)},${Math.floor(building.z / 1000)}`;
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

  let lastKey = '';
  return {
    group,
    updateLod(eye: { x: number; y: number; z: number }, options?: SacredLodOptions): boolean {
      const tier: QualityTier = options?.tier ?? 4;
      const focalPixels = options?.focalPixels ?? DEFAULT_FOCAL_PIXELS;
      const key = `${Math.round(eye.x / 12)},${Math.round(eye.y / 12)},${Math.round(eye.z / 12)},${tier},${Math.round(focalPixels / 16)}`;
      if (key === lastKey) return false;
      lastKey = key;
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
