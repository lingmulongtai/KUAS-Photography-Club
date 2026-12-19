import * as THREE from 'three';
import { KYOTO_TOWER_LOCATION, SPOTS } from '../../../data/spots.ts';
import { byodoinParts } from '../byodoin.ts';
import { campusArchitectureSteps, CM } from '../campus-architecture.ts';
import { templeHall } from '../compound-models.ts';
import { ENV_GLSL, SHADOW_GLSL, type Env } from '../env.ts';
import { fushimiInari } from '../fushimi-inari.ts';
import { CAMPUS_OUTLINE, toLocal } from '../geo.ts';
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
 * Sculpt a stepped traditional Japanese hipped/pyramidal voxel roof with upturned flared corners
 * and crisp ridge lines (ZERO sloped triangles — strictly orthogonal voxel steps).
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
  opts?: { pyramidal?: boolean; cornerFlare?: number; ridgeLenRatio?: number },
): void {
  const pyramidal = opts?.pyramidal ?? false;
  const flare = opts?.cornerFlare ?? 1;
  const ridgeLenRatio = opts?.ridgeLenRatio ?? 0.38;
  const count = Math.max(2, Math.round(layers));

  for (let l = 0; l < count; l++) {
    const t = l / Math.max(1, count - 1);
    // Concave pagoda/temple curve: shrinks faster near the eaves, steeper near the ridge
    const shrink = 1 - Math.pow(t, 0.85) * (pyramidal ? 0.94 : 0.92);
    const rx = Math.max(
      pyramidal ? 0.6 : Math.max(1, halfW * ridgeLenRatio),
      halfW * (pyramidal ? shrink : Math.max(ridgeLenRatio, shrink)),
    );
    const rz = Math.max(0.6, halfD * shrink);
    const x0 = Math.round(cx - rx);
    const x1 = Math.round(cx + rx);
    const z0 = Math.round(cz - rz);
    const z1 = Math.round(cz + rz);
    const y = yBase + l;
    grid.fillBox(x0, y, z0, x1, y, z1, roofMat);

    // Highlight hip ridges along the four corners on every step
    if (l > 0) {
      grid.set(x0, y, z0, ridgeMat);
      grid.set(x1, y, z0, ridgeMat);
      grid.set(x0, y, z1, ridgeMat);
      grid.set(x1, y, z1, ridgeMat);
    }

    // Upturned flared eave corner tips on lower eave courses
    if (flare > 0 && l === 0) {
      for (let f = 1; f <= flare; f++) {
        for (const sx of [x0, x1]) {
          for (const sz of [z0, z1]) {
            grid.set(sx, y + f, sz, ridgeMat);
          }
        }
      }
    }
  }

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
  const nx = Math.ceil(54 / s) + 2;
  const nz = Math.ceil(40 / s) + 2;
  const ny = Math.ceil(132 / s) + 1;
  const cx = nx * 0.5;
  const cz = nz * 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const ivory = pal.add({ rgb: VOXEL_PALETTE.carWhite });
  const ivorySeam = pal.add({ rgb: VOXEL_PALETTE.plasterAged });
  const red = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const facadeBrown = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const facadeDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const concrete = pal.add({ rgb: VOXEL_PALETTE.concreteMid });
  const concreteLight = pal.add({ rgb: VOXEL_PALETTE.concreteLight });
  const glassDay = pal.add({ rgb: VOXEL_PALETTE.windowGlassDay });
  const bronze = pal.add({ rgb: VOXEL_PALETTE.woodPale });
  const winWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.15 });
  const winCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 0.9 });
  const deckWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 1.7 });
  const deckCool = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.45 });
  const loungeGlow = pal.add({ rgb: VOXEL_PALETTE.vendingGlow, emit: 1.25 });
  const beaconRed = pal.add({ rgb: VOXEL_PALETTE.navRed, emit: 3.4, alwaysLit: true });

  const toY = (m: number) => Math.round(m / s);

  // 1. Hotel podium (0..30 m, 49 m x 36 m rounded corners)
  const podHalfX = Math.round(24.5 / s);
  const podHalfZ = Math.round(18.0 / s);
  const podTop = toY(30.0);
  const cornerCut = Math.max(3, Math.round(3.0 / s));
  const px0 = Math.round(cx - podHalfX);
  const px1 = Math.round(cx + podHalfX);
  const pz0 = Math.round(cz - podHalfZ);
  const pz1 = Math.round(cz + podHalfZ);

  for (let y = 0; y <= podTop; y++) {
    const isRoof = y === podTop;
    const isLobby = y <= toY(3.2);
    const localInFloor = (y - toY(3.2)) % Math.max(4, Math.round(3.0 / s));
    const isBand = !isLobby && !isRoof && localInFloor === 0;
    const floorIdx = Math.floor(y / Math.max(4, Math.round(3.0 / s)));

    for (let z = pz0; z <= pz1; z++) {
      for (let x = px0; x <= px1; x++) {
        // Chamfered corners for Kyoto Tower Hotel silhouette
        const dxEdge = Math.min(x - px0, px1 - x);
        const dzEdge = Math.min(z - pz0, pz1 - z);
        if (dxEdge + dzEdge < cornerCut) continue;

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
          grid.set(x, y, z, isPillar ? facadeDark : (y >= 1 && y <= 3 ? winWarm : facadeDark));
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
    const mx = Math.round(cx + side * (19 / s));
    const mz = Math.round(cz - 11 / s);
    grid.fillBox(mx - 3, podTop + 1, mz - 4, mx + 3, podTop + pentH, mz + 4, concreteLight);
  }

  // 2. Flared rooftop lounge bowl (30.6..39.3 m)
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

  // 3. Cylindrical white monocoque candle shaft (39..96 m)
  const shaftY0 = toY(39.0);
  const shaftY1 = toY(95.6);
  for (let y = shaftY0; y <= shaftY1; y++) {
    const t = (y - shaftY0) / Math.max(1, shaftY1 - shaftY0);
    const radM = 6.8 - 2.7 * Math.pow(t, 0.78);
    const radV = radM / s;
    const isSeam = (y - shaftY0) % 6 === 0 && y > shaftY0 + 2;
    grid.fillCylinderY(cx, y, y, cz, radV, radV, isSeam ? ivorySeam : ivory);
  }

  // 4. Multi-tiered observation deck (95.4..105.6 m) with bright warm/cool glass ring + vermilion cage
  const obsY0 = toY(95.4);
  const obsMid = toY(100.2);
  const obsY1 = toY(105.4);
  for (let y = obsY0; y <= obsY1; y++) {
    const u = (y - obsMid) / Math.max(1, (obsY1 - obsY0) * 0.5); // -1..+1
    const bulb = Math.sqrt(Math.max(0, 1 - u * u * 0.82));
    const glassRadV = (4.2 + 6.8 * bulb) / s;
    const cageRadV = (4.5 + 8.3 * bulb) / s;

    if (y <= obsY0 + 2) {
      grid.fillCylinderY(cx, y, y, cz, cageRadV, cageRadV, red);
    } else if (y >= obsY1 - 2) {
      grid.fillCylinderY(cx, y, y, cz, cageRadV * 0.94, cageRadV * 0.94, ivory);
    } else {
      // Glazed core with bright warm/cool alternating ring
      const isMidRing = Math.abs(y - obsMid) <= 0;
      const ax = Math.max(0, Math.floor(cx - cageRadV - 1));
      const bx = Math.min(nx - 1, Math.ceil(cx + cageRadV + 1));
      const az = Math.max(0, Math.floor(cz - cageRadV - 1));
      const bz = Math.min(nz - 1, Math.ceil(cz + cageRadV + 1));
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
          } else if (dist <= cageRadV && dist >= cageRadV - 1.15) {
            // Iconic red-orange structural ribs & horizontal cage rings
            const ang = Math.atan2(dz, dx);
            const rib = Math.abs(((ang * 16) / (Math.PI * 2)) - Math.round((ang * 16) / (Math.PI * 2))) < 0.16;
            const ring = y === obsMid - 3 || y === obsMid || y === obsMid + 3;
            if (rib || ring) grid.set(x, y, z, red);
          }
        }
      }
    }
  }

  // 5. Cylindrical white neck (105.4..112.6 m) + red maintenance railing
  const neckY0 = obsY1 + 1;
  const neckY1 = toY(112.6);
  grid.fillCylinderY(cx, neckY0, neckY1, cz, 3.9 / s, 3.9 / s, ivory);
  // Red maintenance rail ring around top of neck
  const railR = 3.9 / s;
  for (let a = 0; a < 24; a++) {
    const ang = (a / 24) * Math.PI * 2;
    grid.set(Math.round(cx + Math.cos(ang) * railR), neckY1 + 1, Math.round(cz + Math.sin(ang) * railR), red);
  }

  // 6. Tapered red-and-white antenna mast + spire + glowing red aviation beacon (112.6..131.0 m)
  const mastRedY1 = toY(117.8);
  const mastWhiteY1 = toY(125.6);
  const spireTopY = Math.min(ny - 1, Math.round(131.0 / s) - 1); // top face hits ~131.0 m
  const icx = Math.floor(cx);
  const icz = Math.floor(cz);

  grid.fillBox(icx - 2, neckY1 + 1, icz - 2, icx + 1, mastRedY1, icz + 1, red);
  grid.fillBox(icx - 2, mastRedY1 + 1, icz - 2, icx + 1, toY(122.0), icz + 1, ivory);
  grid.fillBox(icx - 1, toY(122.0) + 1, icz - 1, icx + 1, mastWhiteY1, icz + 1, ivory);

  // Tapered slender spire needle alternating red & white bands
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
    origin: [-cx * s, 0, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 2. Heian Shrine Great Torii (0.50 m voxels, real 24 m height x 33.9 m kasagi):
 * Vermilion octagonal-voxel columns, dark stone bases, nuki & shimaki beams, stepped upward-curving
 * kasagi top beam, gold-framed central plaque — keeping the central archway completely open and flyable.
 */
export function buildVoxelHeianTorii(voxelSize = 0.5): RawVoxelMesh {
  const s = voxelSize;
  const nx = Math.ceil(36.0 / s) + 2;
  const ny = Math.ceil(25.5 / s) + 2;
  const nz = Math.ceil(6.0 / s) + 2;
  const cx = nx * 0.5;
  const cz = nz * 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const vermilion = pal.add({ rgb: VOXEL_PALETTE.vermilion });
  const stoneBase = pal.add({ rgb: VOXEL_PALETTE.concreteDark });
  const kasagiDark = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const kasagiTop = pal.add({ rgb: VOXEL_PALETTE.tileBase });
  const plaqueDark = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf, emit: 0.22 });

  const toY = (m: number) => Math.round(m / s);
  const pillarOffset = 9.1 / s;
  const baseTopY = toY(1.8);
  const pillarTopY = toY(21.8);

  // Twin octagonal pillars + dark stone pedestals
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

  // Lower tie-beam (nuki): 26 m span at y = 16.5..18.0 m (leaves y = 0..16.5 m wide open!)
  const nukiY0 = toY(16.6);
  const nukiY1 = toY(18.0);
  grid.fillBox(
    Math.round(cx - 13.0 / s), nukiY0, Math.round(cz - 0.85 / s),
    Math.round(cx + 13.0 / s), nukiY1, Math.round(cz + 0.85 / s),
    vermilion,
  );

  // Upper vermilion beam (shimaki): 31 m span at y = 21.0..22.4 m
  const shimY0 = toY(21.2);
  const shimY1 = toY(22.4);
  const shimHalf = Math.round(15.5 / s);
  for (let x = Math.round(cx - shimHalf); x <= Math.round(cx + shimHalf); x++) {
    const u = Math.abs(x + 0.5 - cx) / Math.max(1, shimHalf);
    const lift = Math.round((0.55 / s) * Math.pow(u, 2.5));
    grid.fillBox(x, shimY0 + lift, Math.round(cz - 1.25 / s), x, shimY1 + lift, Math.round(cz + 1.25 / s), vermilion);
  }

  // Stepped upward-curving dark kasagi top beam: 33.9 m span reaching ~24.5 m at tips
  const kasHalf = Math.round(16.95 / s);
  const kasY0 = toY(22.4);
  const kasThick = Math.max(2, Math.round(1.2 / s));
  for (let x = Math.round(cx - kasHalf); x <= Math.round(cx + kasHalf); x++) {
    const u = Math.abs(x + 0.5 - cx) / Math.max(1, kasHalf);
    const lift = Math.round((0.95 / s) * Math.pow(u, 2.35));
    const y0 = kasY0 + lift;
    const y1 = y0 + kasThick - 1;
    const dz = Math.round(1.65 / s);
    grid.fillBox(x, y0, Math.round(cz - dz), x, y1, Math.round(cz + dz), kasagiDark);
    // Subtle dark-slate top ridge step
    grid.fillBox(x, y1, Math.round(cz - dz + 1), x, y1, Math.round(cz + dz - 1), kasagiTop);
  }

  // Central gold-framed plaque (gakuzuka) between nuki and shimaki
  const plX0 = Math.round(cx - 1.4 / s);
  const plX1 = Math.round(cx + 1.4 / s);
  const plY0 = nukiY1 + 1;
  const plY1 = shimY0 - 1;
  const plZ0 = Math.round(cz - 0.65 / s);
  const plZ1 = Math.round(cz + 0.65 / s);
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
    // Vertical gold calligraphy strokes down plaque center
    const midX = Math.round(cx);
    for (let y = plY0 + 1; y <= plY1 - 1; y += 2) {
      grid.set(midX, y, zFace, gold);
    }
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, 0, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 3. Kinkaku-ji (Golden Pavilion, 0.40 m voxels):
 * Pale plaster 1st floor (Housui-in), gleaming goldLeaf 2nd & 3rd floors with golden balustrades,
 * stepped dark shingle roofs with flared corners, and a sculpted golden voxel phoenix finial on top.
 */
export function buildVoxelKinkakuji(voxelSize = 0.4): RawVoxelMesh {
  const s = voxelSize;
  const nx = Math.ceil(20.0 / s) + 2;
  const nz = Math.ceil(18.0 / s) + 2;
  const ny = Math.ceil(16.0 / s) + 2;
  const cx = nx * 0.5;
  const cz = nz * 0.5;

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const pal = new VoxelPalette();
  const stone = pal.add({ rgb: VOXEL_PALETTE.cobble[1] });
  const plaster = pal.add({ rgb: VOXEL_PALETTE.plaster });
  const wood = pal.add({ rgb: VOXEL_PALETTE.woodCedar });
  const woodDark = pal.add({ rgb: VOXEL_PALETTE.woodAged });
  const shutter = pal.add({ rgb: VOXEL_PALETTE.woodCharred });
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf });
  const goldFinial = pal.add({ rgb: VOXEL_PALETTE.goldLeaf, emit: 0.35 });
  const roofBark = pal.add({ rgb: VOXEL_PALETTE.barkRoof });
  const roofRidge = pal.add({ rgb: VOXEL_PALETTE.tileRidge });
  const warmGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.7 });

  const toV = (m: number) => Math.round(m / s);

  // Stone foundation plinth + lakeside sosei deck extension on -X
  const baseH = Math.max(2, toV(0.8));
  grid.fillBox(Math.round(cx - toV(6.6)), 0, Math.round(cz - toV(6.0)), Math.round(cx + toV(6.6)), baseH, Math.round(cz + toV(6.0)), stone);
  grid.fillBox(Math.round(cx - toV(8.2)), baseH, Math.round(cz - toV(2.8)), Math.round(cx - toV(6.4)), baseH, Math.round(cz + toV(2.8)), wood);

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
    const x0 = Math.round(cx - halfW);
    const x1 = Math.round(cx + halfW);
    const z0 = Math.round(cz - halfD);
    const z1 = Math.round(cz + halfD);
    // Floor deck + veranda overhang
    grid.fillBox(x0 - 2, y0, z0 - 2, x1 + 2, y0, z1 + 2, pillarMat);
    // Core walls
    grid.fillBox(x0, y0 + 1, z0, x1, y0 + hV, z1, wallMat);
    // Recessed window bays & timber/gold bay pillars
    for (let y = y0 + 2; y <= y0 + hV - 1; y++) {
      for (let x = x0 + 2; x <= x1 - 2; x++) {
        const isPillar = (x - x0) % 5 === 0;
        const m = isPillar ? pillarMat : (litInterior && y === y0 + 3 && (x - x0) % 5 === 2 ? warmGlow : shutter);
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

  // Floor 1: Pale plaster + wood pillars (Housui-in)
  const f1Y = baseH + 1;
  const f1H = toV(3.2);
  buildStorey(f1Y, f1H, toV(5.5), toV(5.0), plaster, woodDark, null, true);
  fillSteppedRoof(grid, cx, cz, f1Y + f1H, toV(7.8), toV(7.2), 4, roofBark, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.4,
  });

  // Floor 2: Gleaming goldLeaf + golden balustrade (Chouon-dou)
  const f2Y = f1Y + f1H + 2;
  const f2H = toV(2.8);
  buildStorey(f2Y, f2H, toV(5.1), toV(4.6), gold, gold, gold, false);
  fillSteppedRoof(grid, cx, cz, f2Y + f2H, toV(7.3), toV(6.8), 4, roofBark, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.35,
  });

  // Floor 3: Square gleaming goldLeaf sanctuary (Kukkyou-chou)
  const f3Y = f2Y + f2H + 2;
  const f3H = toV(2.8);
  buildStorey(f3Y, f3H, toV(3.8), toV(3.8), gold, gold, gold, true);

  // Pyramidal top shingle roof + golden pedestal
  const roof3Y = f3Y + f3H;
  const roof3Layers = 6;
  fillSteppedRoof(grid, cx, cz, roof3Y, toV(5.8), toV(5.8), roof3Layers, roofBark, roofRidge, {
    pyramidal: true,
    cornerFlare: 1,
  });

  // Sculpted golden voxel Phoenix (Ho-o) finial perched on the apex
  const phY = roof3Y + roof3Layers + 1;
  const icx = Math.round(cx);
  const icz = Math.round(cz);
  grid.fillBox(icx - 1, phY - 1, icz - 1, icx + 1, phY - 1, icz + 1, gold);
  grid.fillBox(icx, phY, icz - 1, icx, phY + 1, icz + 1, goldFinial);
  grid.set(icx, phY + 2, icz + 1, goldFinial); // crest/head
  grid.set(icx, phY + 2, icz - 2, goldFinial); // uplifted tail plume
  // Outstretched phoenix wings
  for (const side of [-1, 1]) {
    grid.set(icx + side, phY + 1, icz, goldFinial);
    grid.set(icx + side * 2, phY + 2, icz, goldFinial);
    grid.set(icx + side * 3, phY + 2, icz, goldFinial);
  }

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, 0, -cz * s],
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
  const maxEaveW = opts.baseWidth * 2.15;
  const nx = Math.ceil(maxEaveW / s) + 4;
  const nz = nx;
  const ny = Math.ceil(opts.height / s) + 2;
  const cx = nx * 0.5;
  const cz = nz * 0.5;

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
  const gold = pal.add({ rgb: VOXEL_PALETTE.goldLeaf, emit: 0.22 });
  const warmGlow = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.75 });

  // Stone kidan foundation plinth + cardinal steps
  const baseH = Math.max(2, Math.round(1.5 / s));
  const plinthHalf = Math.round((opts.baseWidth * 0.78) / s);
  grid.fillBox(
    Math.round(cx - plinthHalf), 0, Math.round(cz - plinthHalf),
    Math.round(cx + plinthHalf), baseH - 1, Math.round(cz + plinthHalf),
    stone,
  );
  const stairHalf = Math.max(2, Math.round(1.4 / s));
  for (const side of [-1, 1]) {
    grid.fillBox(
      Math.round(cx - stairHalf), 0, Math.round(cz + side * (plinthHalf + 1)),
      Math.round(cx + stairHalf), Math.max(0, baseH - 2), Math.round(cz + side * (plinthHalf + 2)),
      stone,
    );
    grid.fillBox(
      Math.round(cx + side * (plinthHalf + 1)), 0, Math.round(cz - stairHalf),
      Math.round(cx + side * (plinthHalf + 2)), Math.max(0, baseH - 2), Math.round(cz + stairHalf),
      stone,
    );
  }

  // Stacked pagoda storeys
  const bodyTotalM = opts.height - opts.spireHeight - baseH * s;
  const storeyM = bodyTotalM / Math.max(1, opts.storeys);
  const storeyV = Math.max(6, Math.round(storeyM / s));
  let y = baseH;

  for (let i = 0; i < opts.storeys; i++) {
    const t = i / Math.max(1, opts.storeys - 1);
    const wM = opts.baseWidth + (opts.topWidth - opts.baseWidth) * t;
    const halfBody = Math.max(2, Math.round((wM * 0.5) / s));
    const bodyH = Math.max(3, Math.round(storeyV * 0.54));
    const roofH = Math.max(3, storeyV - bodyH);

    const x0 = Math.round(cx - halfBody);
    const x1 = Math.round(cx + halfBody);
    const z0 = Math.round(cz - halfBody);
    const z1 = Math.round(cz + halfBody);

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
      const icx = Math.round(cx);
      const icz = Math.round(cz);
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
        const bx = Math.round(cx + sgn * halfBody * 0.45);
        const bz = Math.round(cz + sgn * halfBody * 0.45);
        grid.set(bx, by, z0, body);
        grid.set(bx, by, z1, body);
        grid.set(x0, by, bz, body);
        grid.set(x1, by, bz, body);
      }
    }

    // Alternating wooden & vermilion bracket complex (masugumi) stepping out beneath the eaves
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

    // Encircling balustrade (kouran) on upper storeys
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

    // Broad stepped voxel roof eaves with upturned flared corners
    const eaveHalf = Math.round((wM * 1.02) / s);
    fillSteppedRoof(grid, cx, cz, y + bodyH, eaveHalf, eaveHalf, roofH, roofMat, roofHighlight, {
      pyramidal: true,
      cornerFlare: 1,
    });

    y += storeyV;
  }

  // Rising bronze/gold voxel sorin spire reaching exact target height
  const icx = Math.round(cx);
  const icz = Math.round(cz);
  const spireTopY = Math.min(ny - 1, Math.round(opts.height / s) - 1);
  const spireBaseY = Math.min(y, spireTopY - 4);
  // Dew basin (roban) + inverted bowl
  grid.fillBox(icx - 2, spireBaseY, icz - 2, icx + 2, spireBaseY + 1, icz + 2, bronze);
  grid.fillBox(icx - 1, spireBaseY + 2, icz - 1, icx + 1, spireBaseY + 2, icz + 1, gold);
  // Vertical mast
  grid.fillBox(icx, spireBaseY + 2, icz, icx, spireTopY, icz, bronze);
  // 9 stacked kurin rings + upper suien flame + golden hoju jewel finial
  const spireSpan = Math.max(4, spireTopY - spireBaseY);
  for (let k = 0; k < 9; k++) {
    const ry = spireBaseY + Math.round(spireSpan * (0.2 + k * 0.068));
    if (ry >= spireTopY - 2) break;
    const r = k < 4 ? 1 : 1;
    const ringMat = k % 2 === 0 ? bronze : gold;
    grid.set(icx - r, ry, icz, ringMat);
    grid.set(icx + r, ry, icz, ringMat);
    grid.set(icx, ry, icz - r, ringMat);
    grid.set(icx, ry, icz + r, ringMat);
  }
  grid.set(icx, spireTopY, icz, gold);

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, 0, -cz * s],
    emitBottomAtZero: false,
    greedy: true,
  });
}

/**
 * 5. Kiyomizu-dera Main Hall & Stage (`buildVoxelKiyomizuHall`, 0.45 m voxels):
 * Iconic grid of tall wooden voxel stilts/pillars on the hillside, intersecting cross-beams,
 * cantilevered timber deck balcony with railings, sweeping stepped voxel hipped bark roof,
 * and warm nocturnal lantern glow.
 */
export function buildVoxelKiyomizuHall(voxelSize = 0.45): RawVoxelMesh {
  const s = voxelSize;
  const nx = Math.ceil(44.0 / s) + 2;
  const ny = Math.ceil(27.5 / s) + 2;
  const nz = Math.ceil(39.0 / s) + 2;
  const cx = nx * 0.5;
  // Offset z origin so local world z spans roughly [-26..+13 m], matching temple-models.ts kiyomizuHall()
  const cz = Math.round(26.0 / s);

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
  const lanternEdge = pal.add({ rgb: VOXEL_PALETTE.lanternEdge, emit: 1.25 });
  const sanctuaryWarm = pal.add({ rgb: VOXEL_PALETTE.windowWarm, emit: 0.9 });

  const wx = (m: number) => Math.round(cx + m / s);
  const wy = (m: number) => Math.round(m / s);
  const wz = (m: number) => Math.round(cz + m / s);

  const deckY = wy(13.0);

  // 1. Hillside terraced stone/timber sub-structure under the rear hall (z = -22..-6.5 m)
  grid.fillBox(wx(-16.5), 0, wz(-22.5), wx(16.5), deckY - 1, wz(-7.0), stone);
  grid.fillBox(wx(-16.0), deckY - 2, wz(-22.0), wx(16.0), deckY - 1, wz(-6.5), woodAged);

  // 2. Iconic kakezukuri open timber stilt lattice under the cantilevered stage (6 x 3 pillars)
  const colXs = [-14.0, -8.4, -2.8, 2.8, 8.4, 14.0];
  const colZs = [-5.0, 1.0, 7.0];
  for (const xM of colXs) {
    for (const zM of colZs) {
      const ix = wx(xM);
      const iz = wz(zM);
      // Stone footing pad
      grid.fillBox(ix - 1, 0, iz - 1, ix + 1, 1, iz + 1, stone);
      // Tall 2x2 wooden stilt column rising 13 m to the stage underside
      grid.fillBox(ix, 2, iz, ix + 1, deckY - 1, iz + 1, woodAged);
    }
  }
  // Intersecting horizontal tie-beams (nuki) bracing the stilts at 4 elevations
  for (const braceM of [3.0, 6.4, 9.8, 12.2]) {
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

  // Warm nocturnal hanging lanterns along the front gallery eaves & stage corners
  const lanternY = hallY1 - 2;
  for (let xM = -13.5; xM <= 13.5; xM += 4.5) {
    const lx = wx(xM);
    const lz = hz1 + 2;
    grid.set(lx, lanternY + 1, lz, lanternEdge);
    grid.set(lx, lanternY, lz, lanternCore);
    grid.set(lx, lanternY - 1, lz, lanternEdge);
  }
  // Stage-corner standing stone/wood lanterns
  for (const xM of [-14.2, 14.2]) {
    const lx = wx(xM);
    const lz = dz1 - 1;
    grid.set(lx, deckY + railH + 1, lz, lanternCore);
    grid.set(lx, deckY + railH + 2, lz, lanternEdge);
  }

  // 5. Sweeping stepped hipped cypress-bark roof over the main hall + lower front stage canopy
  const mainRoofLayers = Math.max(8, Math.round(6.6 / s));
  fillSteppedRoof(grid, cx, wz(-13.5), hallY1, Math.round(20.0 / s), Math.round(12.5 / s), mainRoofLayers, barkRoof, roofRidge, {
    pyramidal: false,
    cornerFlare: 2,
    ridgeLenRatio: 0.44,
  });
  // Lower projecting front canopy eave over the stage gallery
  fillSteppedRoof(grid, cx, wz(-3.0), wy(17.8), Math.round(17.5 / s), Math.round(4.2 / s), 4, barkRoof, roofRidge, {
    pyramidal: false,
    cornerFlare: 1,
    ridgeLenRatio: 0.72,
  });

  grid.hollow();
  return meshVoxelGrid(grid, pal, {
    voxelSize: s,
    origin: [-cx * s, 0, -cz * s],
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

function mapPartGlowToEmit(glow: number): number {
  if (glow >= 1.0) return Math.min(2.4, glow * 0.72);
  if (glow >= 0.45) return (glow - 0.35) * 0.28;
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
  options?: { maxDim?: number; chunkSpan?: number; hollow?: boolean; emitBottomAtZero?: boolean },
): RawVoxelMesh {
  const maxDim = options?.maxDim ?? 192;
  const chunkSpan = options?.chunkSpan ?? voxelSize * Math.min(140, maxDim - 16);
  const hollow = options?.hollow ?? true;
  const emitBottomAtZero = options?.emitBottomAtZero ?? false;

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
    });
    return meshVoxelGrid(grid, palette, {
      voxelSize: actualSize,
      origin,
      emitBottomAtZero,
      greedy: true,
    });
  }

  // Spatial-tile path: bin triangles into `(cx, cz)` buckets of size `chunkSpan`
  const buckets = new Map<string, { pos: number[]; col: number[]; emit: number[] }>();
  for (const inp of inputs) {
    const pos = inp.positions;
    const idx = inp.indices;
    const col = inp.colors;
    const em = inp.emits;
    const dc = inp.defaultColor ?? [0.45, 0.45, 0.45];
    const de = inp.defaultEmit ?? 0;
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
      let b = buckets.get(key);
      if (!b) buckets.set(key, (b = { pos: [], col: [], emit: [] }));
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
  for (const b of buckets.values()) {
    const { grid, palette, origin, voxelSize: actualSize } = voxelizeTriangles(
      [
        {
          positions: new Float32Array(b.pos),
          colors: new Float32Array(b.col),
          emits: new Float32Array(b.emit),
        },
      ],
      { voxelSize, maxDim, hollow },
    );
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

/**
 * Convert legacy procedural `Part[]` arrays (Toji halls, Heian compound, Ryoan-ji, Imperial Palace,
 * Nijo Castle, Fushimi Inari, Byodoin, Togetsukyo, Kawaramachi/Gion/Katsura) into a crisp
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
    });
  }

  return voxelizeInputsChunked(inputs, voxelSize, {
    maxDim: opts.maxDim,
    chunkSpan: opts.chunkSpan,
    hollow: opts.hollow,
    emitBottomAtZero: opts.emitBottomAtZero,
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

/**
 * Convert any loaded Three.js `Object3D` hierarchy (e.g. Kyoto Station `stationDetail`/`stationFar`,
 * regional Osaka/Nara landmarks, airports) into crisp Greedy-Meshed voxel meshes sharing a single
 * `createVoxelMaterial(env, voxelLights)` shader (or specialized station facade/atrium shaders
 * when converting Kyoto Station survey models).
 */
export function voxelizeThreeObject(
  root: THREE.Object3D,
  env: Env,
  voxelLights: VoxelLightRig,
  voxelSize = 1.0,
  options?: { maxDim?: number; chunkSpan?: number; name?: string; srgbVertexColors?: boolean },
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

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
    const geo = obj.geometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return;

    const worldPos = new Float32Array(posAttr.count * 3);
    const mw = obj.matrixWorld;
    for (let i = 0; i < posAttr.count; i++) {
      vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(mw);
      worldPos[i * 3] = vTmp.x;
      worldPos[i * 3 + 1] = vTmp.y;
      worldPos[i * 3 + 2] = vTmp.z;
    }

    const colAttr = geo.getAttribute('aColor') ?? geo.getAttribute('color');
    const emitAttr = geo.getAttribute('aEmit') ?? geo.getAttribute('aGlow');
    // landmark-builder.ts stores sRGB in aColor + has aStyle attribute
    const convertSrgb = srgbColors || Boolean(geo.getAttribute('aStyle') && geo.getAttribute('aColor'));

    let vertColors: Float32Array | undefined;
    if (colAttr) {
      vertColors = new Float32Array(posAttr.count * 3);
      for (let i = 0; i < posAttr.count; i++) {
        let r = Math.max(0, Math.min(1, colAttr.getX(i)));
        let g = Math.max(0, Math.min(1, colAttr.getY(i)));
        let b = Math.max(0, Math.min(1, colAttr.getZ(i)));
        if (convertSrgb) {
          r = Math.pow(r, 2.2);
          g = Math.pow(g, 2.2);
          b = Math.pow(b, 2.2);
        }
        vertColors[i * 3] = r;
        vertColors[i * 3 + 1] = g;
        vertColors[i * 3 + 2] = b;
      }
    }

    let vertEmits: Float32Array | undefined;
    if (emitAttr) {
      vertEmits = new Float32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i++) {
        vertEmits[i] = mapPartGlowToEmit(emitAttr.getX(i));
      }
    }

    const idxAttr = geo.getIndex();
    const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
    const hasStationMats = materials.some((m) => isStationDetailMaterial(m));
    let stationGroundY = 26.0;
    if (hasStationMats) {
      for (const m of materials) {
        const gy = (m as THREE.ShaderMaterial | undefined)?.uniforms?.uGroundY?.value;
        if (typeof gy === 'number' && Number.isFinite(gy)) {
          stationGroundY = gy;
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
        let indices: Uint32Array;
        if (idxAttr) {
          indices = new Uint32Array(grp.count);
          for (let k = 0; k < grp.count; k++) indices[k] = idxAttr.getX(grp.start + k);
        } else {
          indices = new Uint32Array(grp.count);
          for (let k = 0; k < grp.count; k++) indices[k] = grp.start + k;
        }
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
      pushByRole(mInfo.role, {
        positions: worldPos,
        indices: idxAttr ? idxAttr.array : undefined,
        colors: vertColors,
        defaultColor: mInfo.rgb,
        emits: vertEmits,
        defaultEmit: mInfo.emit,
      });
    }

    const emitBucket = (
      inputs: VoxelTriangleInput[],
      mat: THREE.ShaderMaterial,
      suffix: string,
      optsBucket: { hollow: boolean; castShadow: boolean },
    ) => {
      if (inputs.length === 0) return;
      const raw = voxelizeInputsChunked(inputs, voxelSize, {
        maxDim: options?.maxDim ?? 192,
        chunkSpan: options?.chunkSpan,
        hollow: optsBucket.hollow,
      });
      if (raw.quadCount === 0) return;
      const vGeo = voxelMeshToGeometry(raw);
      const vMesh = new THREE.Mesh(vGeo, mat);
      vMesh.name = `voxel-${obj.name || 'part'}${suffix}`;
      if (optsBucket.castShadow) vMesh.layers.enable(1); // SHADOW_LAYER
      group.add(vMesh);
    };

    emitBucket(genericInputs, getStdMat(), '', { hollow: true, castShadow: true });
    if (facadeInputs.length > 0) {
      stationFacadeMat ??= createStationBuildingVoxelMaterial(env, voxelLights, stationGroundY);
      emitBucket(facadeInputs, stationFacadeMat, '-facade', { hollow: true, castShadow: true });
    }
    if (atriumInputs.length > 0) {
      stationAtriumMat ??= createStationAtriumVoxelMaterial(env, voxelLights);
      emitBucket(atriumInputs, stationAtriumMat, '-atrium', { hollow: false, castShadow: false });
    }
  });

  return group;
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
    group.add(mesh);
  }
  return group;
}

function disposeParts(parts: readonly Part[]): void {
  for (const p of parts) p.geo.dispose();
}

/**
 * Build opening skyline Kyoto landmarks in MagicaVoxel quality (5 hero sculpted landmarks +
 * voxelized compound halls), registering nocturnal floodlight `VoxelPointLight[]` into `voxelLights`.
 */
export async function buildVoxelOpeningLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
): Promise<{ mesh: THREE.Group; positions: Record<string, THREE.Vector3>; lights: VoxelPointLight[] }> {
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

  const voxelizeFactory = (make: () => Part[], voxelSize: number) => () => {
    const parts = make();
    const raw = voxelizeParts(parts, voxelSize);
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
      const p = placeSite('toji', { x: -984, z: 2632 }, () =>
        buildVoxelPagoda({
          storeys: 5,
          baseWidth: 9.5,
          topWidth: 6.6,
          height: 54.8,
          spireHeight: 12,
          bodyColor: VOXEL_PALETTE.woodAged,
          accentColor: VOXEL_PALETTE.vermilion,
          roofColor: VOXEL_PALETTE.tileBase,
          voxelSize: 0.5,
        }),
      );
      lights.push({ x: p.x, y: p.y + 18, z: p.z + 8, radius: 42, color: [1.7, 0.78, 0.25], r0: 5 });
    },
    () => {
      placeSite('tojiKondo', { x: -1077.32, z: 2578.44 }, voxelizeFactory(() => templeHall(44.56, 29.11, 24.9, true), 0.75));
    },
    () => {
      placeSite('tojiKodo', { x: -1076.97, z: 2534.76 }, voxelizeFactory(() => templeHall(45.72, 26.12, 17.7), 0.75));
    },
    () => {
      placeSite('tojiJikido', { x: -1077.93, z: 2443.75 }, voxelizeFactory(() => templeHall(39.75, 30.42, 18.2), 0.75));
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
      placeSite('kiyomizu', { lat: 34.9950586, lon: 135.7838348 }, () =>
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
    },
    () => {
      const p = placeSite('heianTorii', { lat: 35.0125663, lon: 135.7826821 }, () => buildVoxelHeianTorii(0.5));
      lights.push(
        { x: p.x - 9.1, y: p.y + 8, z: p.z + 3, radius: 34, color: [1.85, 0.52, 0.16], r0: 4 },
        { x: p.x + 9.1, y: p.y + 8, z: p.z + 3, radius: 34, color: [1.85, 0.52, 0.16], r0: 4 },
      );
    },
    () => {
      placeSite('heianShrine', HEIAN_CENTER, voxelizeFactory(() => heianShrine(), 0.8));
    },
    () => {
      const p = placeSite('goldenPavilion', { lat: 35.0395092, lon: 135.7284548 }, () => buildVoxelKinkakuji(0.4));
      lights.push({ x: p.x, y: p.y + 7, z: p.z + 7, radius: 32, color: [1.8, 1.25, 0.35], r0: 4 });
    },
    () => {
      placeSite('shishinden', { lat: gosho.lat, lon: gosho.lon }, voxelizeFactory(() => shishinden(), 0.75));
    },
    () => {
      placeSite('ryoanji', { lat: ryoanjiSpot.lat, lon: ryoanjiSpot.lon }, voxelizeFactory(() => ryoanji(), 0.6));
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
 * Stream deferred Kyoto compounds (Kawaramachi/Gion/Katsura extra parts, Fushimi Inari, Byodoin,
 * Togetsukyo, Imperial Palace, Nijo Castle) as crisp Greedy-Meshed voxel clusters with smooth fade-in.
 */
export async function buildVoxelDeferredLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  extraParts: Part[] = [],
  fadeStart = -10,
): Promise<{
  mesh: THREE.Group;
  positions: Record<string, THREE.Vector3>;
  setFadeStart(t: number): void;
}> {
  const rawMeshes: RawVoxelMesh[] = [];
  const positions: Record<string, THREE.Vector3> = {};
  const sampleH = (x: number, z: number) => hf.height(x, z);

  const tasks: Array<() => void> = [
    () => {
      if (extraParts.length > 0) {
        const raw = voxelizeParts(extraParts, 0.75, { chunkSpan: 110 });
        if (raw.quadCount > 0) rawMeshes.push(raw);
      }
    },
    () => {
      const parts = fushimiInari(sampleH);
      const raw = voxelizeParts(parts, 0.65, { chunkSpan: 95 });
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
    },
    () => {
      const parts = byodoinParts(sampleH);
      const raw = voxelizeParts(parts, 0.6);
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
    },
    () => {
      const p = toLocal(35.01287125, 135.67776225);
      const y = hf.height(p.x, p.z);
      positions.togetsukyo = new THREE.Vector3(p.x, y, p.z);
      const parts = togetsukyo();
      const raw = voxelizeParts(parts, 0.7, {
        rotY: (-5.8 * Math.PI) / 180,
        originOffset: [p.x, y + 2, p.z],
        chunkSpan: 100,
      });
      disposeParts(parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
    },
    ...Object.entries(imperialPalace()).map(([name, l]) => () => {
      const y = hf.height(l.x, l.z);
      positions[name] = new THREE.Vector3(l.x, y, l.z);
      const raw = voxelizeParts(l.parts, 0.75, { originOffset: [l.x, y, l.z], rotY: l.rotY ?? 0 });
      disposeParts(l.parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
    }),
    ...Object.entries(nijoCastle()).map(([name, l]) => () => {
      const y = hf.height(l.x, l.z);
      positions[name] = new THREE.Vector3(l.x, y, l.z);
      const raw = voxelizeParts(l.parts, 0.75, { originOffset: [l.x, y, l.z] });
      disposeParts(l.parts);
      if (raw.quadCount > 0) rawMeshes.push(raw);
    }),
  ];

  for (let i = 0; i < tasks.length; i++) {
    const t0 = performance.now();
    tasks[i]();
    if (i + 1 < tasks.length) await yieldFrameWork(performance.now() - t0);
  }

  const mat = createVoxelMaterial(env, voxelLights, {
    fadeIn: true,
    cacheKey: 'voxel-landmarks-deferred',
  });
  mat.uniforms.uFadeStart.value = fadeStart;
  const mesh = clusterVoxelMeshes(rawMeshes, mat, 'voxel-landmarks-deferred');
  return {
    mesh,
    positions,
    setFadeStart(t: number) {
      mat.uniforms.uFadeStart.value = t;
    },
  };
}

/** Palette mapping for KUAS Uzumasa Campus architectural material codes (`CM.*`). */
const CAMPUS_MATERIAL_MAP: Record<number, { rgb: LinearRGB; emit: number }> = {
  [CM.wall]: { rgb: VOXEL_PALETTE.plasterAged, emit: 0 },
  [CM.glass]: { rgb: VOXEL_PALETTE.windowGlassDay, emit: 0.35 },
  [CM.concrete]: { rgb: VOXEL_PALETTE.concreteLight, emit: 0 },
  [CM.roof]: { rgb: VOXEL_PALETTE.concreteDark, emit: 0 },
  [CM.plant]: { rgb: VOXEL_PALETTE.concreteMid, emit: 0 },
  [CM.metal]: { rgb: VOXEL_PALETTE.concreteLight, emit: 0 },
  [CM.paving]: { rgb: VOXEL_PALETTE.sidewalkTile, emit: 0 },
  [CM.brick]: { rgb: VOXEL_PALETTE.plasterAged, emit: 0 },
  [CM.railing]: { rgb: VOXEL_PALETTE.vendingWhite, emit: 0 },
  [CM.timber]: { rgb: VOXEL_PALETTE.woodCedar, emit: 0 },
  [CM.leaves]: { rgb: VOXEL_PALETTE.cedar[1], emit: 0 },
  [CM.steel]: { rgb: VOXEL_PALETTE.concreteDark, emit: 0 },
  [CM.white]: { rgb: VOXEL_PALETTE.carWhite, emit: 0 },
  [CM.lamp]: { rgb: VOXEL_PALETTE.lampLed, emit: 2.2 },
  [CM.lawn]: { rgb: VOXEL_PALETTE.broadleaf[1], emit: 0 },
  [CM.terracotta]: { rgb: VOXEL_PALETTE.jurakuWall, emit: 0 },
  [CM.sportsGround]: { rgb: VOXEL_PALETTE.riverGravel, emit: 0 },
  [CM.weatheredConcrete]: { rgb: VOXEL_PALETTE.concreteMid, emit: 0 },
};

/**
 * Cooperative generator converting the KUAS Uzumasa Campus architecture + plaza into a crisp
 * Greedy-Meshed voxel mesh matching `buildCampusSteps(env, hf)` return contract (`{ mesh, count }`).
 */
export function* buildVoxelCampusSteps(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
): Generator<void, { mesh: THREE.Mesh; count: number }> {
  // 1. Paved campus plaza
  const plazaPos: number[] = [];
  const plazaCol: number[] = [];
  const plazaEmit: number[] = [];
  const plaza = CAMPUS_OUTLINE.map(([x, z]) => new THREE.Vector2(x, z));
  const pavingColor = VOXEL_PALETTE.sidewalkTile;
  for (const t of THREE.ShapeUtils.triangulateShape(plaza, [])) {
    const [a, b, c] = t.map((k) => plaza[k]);
    const tri = [a, b, c].map((p) => [p.x, hf.height(p.x, p.y) + 0.25, p.y]);
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    for (const v of cross < 0 ? tri : [tri[0], tri[2], tri[1]]) {
      plazaPos.push(v[0], v[1], v[2]);
      plazaCol.push(pavingColor[0], pavingColor[1], pavingColor[2]);
      plazaEmit.push(0);
    }
  }
  yield;

  // 2. Source-backed campus architecture
  const architecture = yield* campusArchitectureSteps(hf.height(-3755, -700) + 0.25);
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
  architecture.dispose();
  yield;

  const raw = voxelizeInputsChunked(
    [
      {
        positions: new Float32Array(plazaPos),
        colors: new Float32Array(plazaCol),
        emits: new Float32Array(plazaEmit),
      },
      {
        positions: archPos,
        colors: archCol,
        emits: archEmit,
      },
    ],
    0.75,
    { maxDim: 160, chunkSpan: 95, hollow: true },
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
 * Kansai builders, then converts every cluster into crisp Greedy-Meshed voxel clusters.
 */
export async function buildVoxelOsakaLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  ground: GroundFn,
  extras: readonly ((b: LandmarkBuilder, ground: GroundFn) => void)[] = [],
): Promise<THREE.Group> {
  const mod = await import('../osaka-landmarks.ts');
  const smoothGroup = await mod.buildOsakaLandmarksAsync(env, ground, extras);
  const voxelGroup = voxelizeThreeObject(smoothGroup, env, voxelLights, 1.5, {
    maxDim: 192,
    chunkSpan: 220,
    name: 'voxel-osaka-landmarks',
    srgbVertexColors: true,
  });

  // Dispose temporary smooth geometries and materials
  smoothGroup.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Points) {
      obj.geometry?.dispose();
      if (Array.isArray(obj.material)) {
        for (const m of obj.material) m.dispose();
      } else {
        obj.material?.dispose();
      }
    }
  });

  return voxelGroup;
}
