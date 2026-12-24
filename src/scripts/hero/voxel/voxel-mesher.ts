import * as THREE from 'three';
import type {
  LinearRGB,
  RawVoxelMesh,
  VoxelAoCurve,
  VoxelMaterialEntry,
  VoxelMeshOptions,
  VoxelTriangleInput,
  VoxelizeTrianglesOptions,
} from './voxel-types.ts';

/** Default MagicaVoxel-style 4-neighbor corner AO curve: open, 1-side, 2-side, deep pocket. */
export const DEFAULT_VOXEL_AO_CURVE: VoxelAoCurve = [1.0, 0.83, 0.62, 0.38];

/**
 * Compact palette table mapping integer material IDs (`1..65535`; `0` = empty air)
 * to linear RGB + emissive descriptors. Deduplicates quantized colors cleanly.
 */
export class VoxelPalette {
  readonly entries: VoxelMaterialEntry[] = [{ rgb: [0, 0, 0], emit: 0 }];
  private readonly keyToId = new Map<string, number>();

  add(entry: VoxelMaterialEntry): number {
    const id = this.entries.length;
    if (id > 65535) throw new Error('VoxelPalette exceeded Uint16 capacity (65535)');
    this.entries.push({
      rgb: [entry.rgb[0], entry.rgb[1], entry.rgb[2]],
      emit: entry.emit ?? 0,
      alwaysLit: entry.alwaysLit ?? false,
      warmBounce: entry.warmBounce,
    });
    return id;
  }

  /** Intern a color+emit entry with perceptual quantization so dark charcoal colors never shift hue while Greedy Meshing merges adjacent tiles. */
  intern(rgb: LinearRGB, emit = 0, alwaysLit = false, colorSteps = 48, emitSteps = 12): number {
    const q = (c: number) =>
      Math.max(0, Math.min(colorSteps, Math.round(Math.sqrt(Math.max(0, Math.min(1, c))) * colorSteps)));
    const qr = q(rgb[0]);
    const qg = q(rgb[1]);
    const qb = q(rgb[2]);
    const qe = Math.max(0, Math.round(emit * emitSteps));
    const key = `${qr},${qg},${qb},${qe},${alwaysLit ? 1 : 0}`;
    const existing = this.keyToId.get(key);
    if (existing !== undefined) return existing;
    const inv = 1 / colorSteps;
    const r = qr * inv;
    const g = qg * inv;
    const b = qb * inv;
    const id = this.add({
      rgb: [r * r, g * g, b * b],
      emit: qe / emitSteps,
      alwaysLit,
    });
    this.keyToId.set(key, id);
    return id;
  }

  get(id: number): VoxelMaterialEntry {
    return this.entries[id] ?? this.entries[0];
  }
}

/**
 * Dense 3D orthogonal voxel grid backed by `Uint16Array` (`0` = empty, `1..65535` = palette material ID).
 * Axis convention matches Three.js Kyoto local space: `+X` east/right, `+Y` up, `+Z` south/aft.
 */
export class DenseVoxelGrid {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly data: Uint16Array;

  constructor(nx: number, ny: number, nz: number) {
    this.nx = Math.max(1, Math.floor(nx));
    this.ny = Math.max(1, Math.floor(ny));
    this.nz = Math.max(1, Math.floor(nz));
    this.data = new Uint16Array(this.nx * this.ny * this.nz);
  }

  private idx(x: number, y: number, z: number): number {
    return (y * this.nz + z) * this.nx + x;
  }

  inBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && x < this.nx && y >= 0 && y < this.ny && z >= 0 && z < this.nz;
  }

  get(x: number, y: number, z: number): number {
    if (x < 0 || x >= this.nx || y < 0 || y >= this.ny || z < 0 || z >= this.nz) return 0;
    return this.data[(y * this.nz + z) * this.nx + x];
  }

  set(x: number, y: number, z: number, matId: number): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    if (ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny || iz < 0 || iz >= this.nz) return;
    this.data[(iy * this.nz + iz) * this.nx + ix] = matId;
  }

  clear(x: number, y: number, z: number): void {
    this.set(x, y, z, 0);
  }

  /** Inclusive integer box fill `[x0..x1] x [y0..y1] x [z0..z1]`. */
  fillBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, matId: number): void {
    const ax = Math.max(0, Math.floor(Math.min(x0, x1)));
    const bx = Math.min(this.nx - 1, Math.floor(Math.max(x0, x1)));
    const ay = Math.max(0, Math.floor(Math.min(y0, y1)));
    const by = Math.min(this.ny - 1, Math.floor(Math.max(y0, y1)));
    const az = Math.max(0, Math.floor(Math.min(z0, z1)));
    const bz = Math.min(this.nz - 1, Math.floor(Math.max(z0, z1)));
    for (let y = ay; y <= by; y++) {
      const yOff = y * this.nz;
      for (let z = az; z <= bz; z++) {
        const row = (yOff + z) * this.nx;
        for (let x = ax; x <= bx; x++) {
          this.data[row + x] = matId;
        }
      }
    }
  }

  /** Discretized ellipsoid volume fill (great for sakura clusters, treetops, aircraft fuselages). */
  fillEllipsoid(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    matId: number | ((x: number, y: number, z: number, d2: number) => number),
  ): void {
    if (rx <= 0 || ry <= 0 || rz <= 0) return;
    const ax = Math.max(0, Math.floor(cx - rx));
    const bx = Math.min(this.nx - 1, Math.ceil(cx + rx));
    const ay = Math.max(0, Math.floor(cy - ry));
    const by = Math.min(this.ny - 1, Math.ceil(cy + ry));
    const az = Math.max(0, Math.floor(cz - rz));
    const bz = Math.min(this.nz - 1, Math.ceil(cz + rz));
    const irx = 1 / rx;
    const iry = 1 / ry;
    const irz = 1 / rz;
    const fn = typeof matId === 'function' ? matId : null;
    for (let y = ay; y <= by; y++) {
      const dy = (y + 0.5 - cy) * iry;
      const dy2 = dy * dy;
      if (dy2 > 1) continue;
      for (let z = az; z <= bz; z++) {
        const dz = (z + 0.5 - cz) * irz;
        const dyz2 = dy2 + dz * dz;
        if (dyz2 > 1) continue;
        for (let x = ax; x <= bx; x++) {
          const dx = (x + 0.5 - cx) * irx;
          const d2 = dyz2 + dx * dx;
          if (d2 <= 1) {
            const m = fn ? fn(x, y, z, d2) : (matId as number);
            if (m > 0) this.data[this.idx(x, y, z)] = m;
          }
        }
      }
    }
  }

  /** Vertical axis-aligned voxelized cylinder/elliptical column `[y0..y1]`. */
  fillCylinderY(
    cx: number,
    y0: number,
    y1: number,
    cz: number,
    rx: number,
    rz: number,
    matId: number,
  ): void {
    if (rx <= 0 || rz <= 0) return;
    const ay = Math.max(0, Math.floor(Math.min(y0, y1)));
    const by = Math.min(this.ny - 1, Math.floor(Math.max(y0, y1)));
    const ax = Math.max(0, Math.floor(cx - rx));
    const bx = Math.min(this.nx - 1, Math.ceil(cx + rx));
    const az = Math.max(0, Math.floor(cz - rz));
    const bz = Math.min(this.nz - 1, Math.ceil(cz + rz));
    const irx = 1 / rx;
    const irz = 1 / rz;
    for (let z = az; z <= bz; z++) {
      const dz = (z + 0.5 - cz) * irz;
      const dz2 = dz * dz;
      if (dz2 > 1) continue;
      for (let x = ax; x <= bx; x++) {
        const dx = (x + 0.5 - cx) * irx;
        if (dx * dx + dz2 > 1) continue;
        for (let y = ay; y <= by; y++) {
          this.data[this.idx(x, y, z)] = matId;
        }
      }
    }
  }

  /** Voxelized 3D line segment with optional cube radius (great for branches, trusses, wings). */
  fillLine(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    radius: number,
    matId: number,
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) * 2));
    const r = Math.max(0, radius);
    const rCeil = Math.ceil(r);
    const r2 = (r + 0.45) * (r + 0.45);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const px = x0 + dx * t;
      const py = y0 + dy * t;
      const pz = z0 + dz * t;
      if (r <= 0.1) {
        this.set(Math.round(px), Math.round(py), Math.round(pz), matId);
      } else {
        const cx = Math.floor(px);
        const cy = Math.floor(py);
        const cz = Math.floor(pz);
        for (let oy = -rCeil; oy <= rCeil; oy++) {
          for (let oz = -rCeil; oz <= rCeil; oz++) {
            for (let ox = -rCeil; ox <= rCeil; ox++) {
              const vx = cx + ox + 0.5 - px;
              const vy = cy + oy + 0.5 - py;
              const vz = cz + oz + 0.5 - pz;
              if (vx * vx + vy * vy + vz * vz <= r2) {
                this.set(cx + ox, cy + oy, cz + oz, matId);
              }
            }
          }
        }
      }
    }
  }

  /** Mirror populated voxels from `x < pivotX` across `pivotX` (useful for aircraft, eagle, cars, temples). */
  mirrorX(pivotX = this.nx / 2): void {
    const maxSrc = Math.min(this.nx, Math.floor(pivotX));
    for (let y = 0; y < this.ny; y++) {
      const yOff = y * this.nz;
      for (let z = 0; z < this.nz; z++) {
        const row = (yOff + z) * this.nx;
        for (let x = 0; x < maxSrc; x++) {
          const m = this.data[row + x];
          if (!m) continue;
          const mx = Math.round(2 * pivotX - 1 - x);
          if (mx >= 0 && mx < this.nx) this.data[row + mx] = m;
        }
      }
    }
  }

  /** Remove voxels completely surrounded on all 6 cardinal sides by non-empty voxels. */
  hollow(): number {
    const { nx, ny, nz, data } = this;
    const toClear: number[] = [];
    for (let y = 1; y < ny - 1; y++) {
      for (let z = 1; z < nz - 1; z++) {
        const row = (y * nz + z) * nx;
        for (let x = 1; x < nx - 1; x++) {
          const id = row + x;
          if (!data[id]) continue;
          if (
            data[id - 1] &&
            data[id + 1] &&
            data[id - nx] &&
            data[id + nx] &&
            data[id - nx * nz] &&
            data[id + nx * nz]
          ) {
            toClear.push(id);
          }
        }
      }
    }
    for (let i = 0; i < toClear.length; i++) data[toClear[i]] = 0;
    return toClear.length;
  }

  countOccupied(): number {
    let n = 0;
    for (let i = 0; i < this.data.length; i++) if (this.data[i] !== 0) n++;
    return n;
  }
}

/**
 * Sparse 3D voxel builder when exact grid dimensions are unknown beforehand.
 * Converts to a tight `DenseVoxelGrid` + world origin offset via `toDense()`.
 */
export class SparseVoxelGrid {
  private readonly cells = new Map<string, [number, number, number, number]>();
  private minX = Infinity;
  private minY = Infinity;
  private minZ = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;
  private maxZ = -Infinity;

  set(x: number, y: number, z: number, matId: number): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    const key = `${ix},${iy},${iz}`;
    if (matId <= 0) {
      this.cells.delete(key);
      return;
    }
    this.cells.set(key, [ix, iy, iz, matId]);
    if (ix < this.minX) this.minX = ix;
    if (iy < this.minY) this.minY = iy;
    if (iz < this.minZ) this.minZ = iz;
    if (ix > this.maxX) this.maxX = ix;
    if (iy > this.maxY) this.maxY = iy;
    if (iz > this.maxZ) this.maxZ = iz;
  }

  get size(): number {
    return this.cells.size;
  }

  toDense(voxelSize = 1, baseOrigin: readonly [number, number, number] = [0, 0, 0]): {
    grid: DenseVoxelGrid;
    origin: [number, number, number];
  } {
    if (this.cells.size === 0) {
      return {
        grid: new DenseVoxelGrid(1, 1, 1),
        origin: [baseOrigin[0], baseOrigin[1], baseOrigin[2]],
      };
    }
    const nx = this.maxX - this.minX + 1;
    const ny = this.maxY - this.minY + 1;
    const nz = this.maxZ - this.minZ + 1;
    const grid = new DenseVoxelGrid(nx, ny, nz);
    for (const [x, y, z, mat] of this.cells.values()) {
      grid.set(x - this.minX, y - this.minY, z - this.minZ, mat);
    }
    return {
      grid,
      origin: [
        baseOrigin[0] + this.minX * voxelSize,
        baseOrigin[1] + this.minY * voxelSize,
        baseOrigin[2] + this.minZ * voxelSize,
      ],
    };
  }
}

/** Standard 4-neighbor voxel corner ambient occlusion count (0 = fully open, 3 = fully occluded corner). */
export function voxelCornerOcclusion(side1: boolean, side2: boolean, corner: boolean): 0 | 1 | 2 | 3 {
  if (side1 && side2) return 3;
  return ((side1 ? 1 : 0) + (side2 ? 1 : 0) + (corner ? 1 : 0)) as 0 | 1 | 2 | 3;
}

/**
 * Greedy Mesher with baked 4-neighbor vertex Ambient Occlusion and anisotropy-free quad diagonal flip.
 *
 * For each of the 6 cardinal faces (`+X, -X, +Y, -Y, +Z, -Z`):
 * - Emits only faces bordering empty air (eliminating all internal faces).
 * - Computes exact 4-corner AO (`0..3`) per boundary face and merges adjacent coplanar faces
 *   ONLY when material ID AND all 4 corner AO states match (never distorting AO gradients).
 * - Emits face-local voxel-grid coordinates `(u, v)` in `aVoxel.xy` so the fragment shader can
 *   draw anti-aliased voxel micro-bevels and per-voxel shade variation even across greedy quads.
 * - Flips quad triangulation diagonal whenever `ao00 + ao11 < ao10 + ao01` so AO shading across
 *   concave pockets is completely symmetric.
 */
export function meshVoxelGrid(
  grid: DenseVoxelGrid,
  palette: VoxelPalette | readonly VoxelMaterialEntry[],
  options: VoxelMeshOptions = {},
): RawVoxelMesh {
  const voxelSize = options.voxelSize ?? 1;
  const origin = options.origin ?? [0, 0, 0];
  const aoCurve = options.aoCurve ?? DEFAULT_VOXEL_AO_CURVE;
  const emitBottomAtZero = options.emitBottomAtZero ?? false;
  const greedy = options.greedy ?? true;
  const entries = palette instanceof VoxelPalette ? palette.entries : palette;

  const dims = [grid.nx, grid.ny, grid.nz] as const;
  const occ = (x: number, y: number, z: number): boolean => grid.get(x, y, z) !== 0;

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const voxels: number[] = [];
  const indices: number[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let quadCount = 0;

  // Reusable coordinates buffer `[x, y, z]`
  const p = [0, 0, 0];
  const q = [0, 0, 0];

  // Sweep all 3 axes (`d = 0: X, 1: Y, 2: Z`) and both face directions (`dir = +1, -1`).
  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3;
    const v = (d + 2) % 3;
    const dimD = dims[d];
    const dimU = dims[u];
    const dimV = dims[v];
    // Pack `(matId << 8) | (ao00 << 6) | (ao10 << 4) | (ao11 << 2) | ao01` into Int32Array
    const mask = new Int32Array(dimU * dimV);

    for (const dir of [1, -1] as const) {
      const normalX = d === 0 ? dir : 0;
      const normalY = d === 1 ? dir : 0;
      const normalZ = d === 2 ? dir : 0;

      for (let slice = 0; slice < dimD; slice++) {
        // Optionally skip downward ground-contact faces at y === 0
        if (d === 1 && dir === -1 && slice === 0 && !emitBottomAtZero) continue;

        mask.fill(0);
        let anyVisible = false;
        const neighborSlice = slice + dir;

        // 1. Populate 2D slice visibility + AO key mask
        for (let j = 0; j < dimV; j++) {
          const rowOff = j * dimU;
          for (let i = 0; i < dimU; i++) {
            p[d] = slice;
            p[u] = i;
            p[v] = j;
            const matId = grid.get(p[0], p[1], p[2]);
            if (matId === 0) continue;

            q[d] = neighborSlice;
            q[u] = i;
            q[v] = j;
            if (grid.get(q[0], q[1], q[2]) !== 0) continue;

            // Evaluate 8 neighbor occupancies in the air plane `neighborSlice` around `(i, j)`
            const sampleAir = (du: number, dv: number): boolean => {
              q[d] = neighborSlice;
              q[u] = i + du;
              q[v] = j + dv;
              return occ(q[0], q[1], q[2]);
            };
            const sNegU = sampleAir(-1, 0);
            const sPosU = sampleAir(1, 0);
            const sNegV = sampleAir(0, -1);
            const sPosV = sampleAir(0, 1);
            const c00 = sampleAir(-1, -1);
            const c10 = sampleAir(1, -1);
            const c11 = sampleAir(1, 1);
            const c01 = sampleAir(-1, 1);

            const ao00 = voxelCornerOcclusion(sNegU, sNegV, c00);
            const ao10 = voxelCornerOcclusion(sPosU, sNegV, c10);
            const ao11 = voxelCornerOcclusion(sPosU, sPosV, c11);
            const ao01 = voxelCornerOcclusion(sNegU, sPosV, c01);

            mask[rowOff + i] = (matId << 8) | (ao00 << 6) | (ao10 << 4) | (ao11 << 2) | ao01;
            anyVisible = true;
          }
        }

        if (!anyVisible) continue;

        // 2. Greedy rectangle merge across the 2D slice mask
        const planeCoord = slice + (dir === 1 ? 1 : 0);
        for (let j = 0; j < dimV; j++) {
          for (let i = 0; i < dimU; ) {
            const key = mask[j * dimU + i];
            if (key === 0) {
              i++;
              continue;
            }
            let w = 1;
            let h = 1;
            if (greedy) {
              while (i + w < dimU && mask[j * dimU + i + w] === key) w++;
              outer: while (j + h < dimV) {
                const row = (j + h) * dimU + i;
                for (let k = 0; k < w; k++) {
                  if (mask[row + k] !== key) break outer;
                }
                h++;
              }
            }

            // Clear consumed rectangle in mask
            for (let dy = 0; dy < h; dy++) {
              const row = (j + dy) * dimU + i;
              for (let dx = 0; dx < w; dx++) mask[row + dx] = 0;
            }

            const matId = key >>> 8;
            const mat = entries[matId] ?? entries[0];
            const ao00 = aoCurve[(key >>> 6) & 3];
            const ao10 = aoCurve[(key >>> 4) & 3];
            const ao11 = aoCurve[(key >>> 2) & 3];
            const ao01 = aoCurve[key & 3];

            const emitMag = mat.emit ?? 0;
            const signedEmit = emitMag > 0 ? (mat.alwaysLit ? -emitMag : emitMag) : 0;

            // Emit 4 corners in `(u, v)` order: c0=(i,j), c1=(i+w,j), c2=(i+w,j+h), c3=(i,j+h)
            // Note: because `(d, u, v)` is a cyclic permutation of `(0, 1, 2)`, `axis(u) x axis(v) = +axis(d)`.
            // Therefore CCW winding for `dir === +1` is `(0, 1, 2, 3)`, and for `dir === -1` is reversed!
            const baseVertex = positions.length / 3;
            const corners: readonly [number, number, number][] = [
              [i, j, ao00],
              [i + w, j, ao10],
              [i + w, j + h, ao11],
              [i, j + h, ao01],
            ];
            for (let c = 0; c < 4; c++) {
              const [cu, cv, cao] = corners[c];
              p[d] = planeCoord;
              p[u] = cu;
              p[v] = cv;
              const wx = origin[0] + p[0] * voxelSize;
              const wy = origin[1] + p[1] * voxelSize;
              const wz = origin[2] + p[2] * voxelSize;
              positions.push(wx, wy, wz);
              normals.push(normalX, normalY, normalZ);
              colors.push(mat.rgb[0], mat.rgb[1], mat.rgb[2]);
              voxels.push(cu, cv, cao, signedEmit);
              if (wx < minX) minX = wx;
              if (wy < minY) minY = wy;
              if (wz < minZ) minZ = wz;
              if (wx > maxX) maxX = wx;
              if (wy > maxY) maxY = wy;
              if (wz > maxZ) maxZ = wz;
            }

            // Anisotropy-free quad diagonal flip: split along the brighter diagonal
            const flipDiag = ao00 + ao11 < ao10 + ao01;
            if (dir === 1) {
              if (!flipDiag) {
                indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex, baseVertex + 2, baseVertex + 3);
              } else {
                indices.push(baseVertex + 1, baseVertex + 2, baseVertex + 3, baseVertex + 1, baseVertex + 3, baseVertex);
              }
            } else {
              if (!flipDiag) {
                indices.push(baseVertex, baseVertex + 2, baseVertex + 1, baseVertex, baseVertex + 3, baseVertex + 2);
              } else {
                indices.push(baseVertex + 1, baseVertex + 3, baseVertex + 2, baseVertex + 1, baseVertex, baseVertex + 3);
              }
            }
            quadCount++;
            i += w;
          }
        }
      }
    }
  }

  if (quadCount === 0) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    voxels: new Float32Array(voxels),
    indices: new Uint32Array(indices),
    voxelCount: grid.countOccupied(),
    quadCount,
    triangleCount: quadCount * 2,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/**
 * Pack unit normal vectors `[-1..1]` into normalized signed bytes `[-127..127]` (`Int8Array`, 3 B/vert).
 * Matches `THREE.BufferAttribute(arr, 3, true)` so WebGL2 normalizes back to `[-1..1]` with zero shader changes.
 */
export function packVoxelNormals(normals: ArrayLike<number>): Int8Array {
  const len = normals.length;
  const out = new Int8Array(len);
  for (let i = 0; i < len; i++) {
    const v = Math.round(normals[i] * 127);
    out[i] = v < -127 ? -127 : v > 127 ? 127 : v;
  }
  return out;
}

/**
 * Pack linear RGB vertex colors into normalized `Uint8Array` (`[0..255]`, 3 B/vert) whenever every
 * channel stays within `[0, 1.001]` (true for 100% of `VOXEL_PALETTE` entries). If any HDR/out-of-range
 * channel exists, safely preserves `Float32Array` losslessly.
 */
export function packVoxelColors(colors: ArrayLike<number>): Uint8Array | Float32Array {
  const len = colors.length;
  for (let i = 0; i < len; i++) {
    const c = colors[i];
    if (c < -0.001 || c > 1.001 || !Number.isFinite(c)) {
      return colors instanceof Float32Array ? colors : new Float32Array(colors);
    }
  }
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const v = Math.round(colors[i] * 255);
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

/** Convert a `RawVoxelMesh` into a Three.js `BufferGeometry` compatible with `voxel-shader.ts`. */
export function voxelMeshToGeometry(raw: RawVoxelMesh): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(raw.positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(packVoxelNormals(raw.normals), 3, true));
  const packedColors = packVoxelColors(raw.colors);
  geo.setAttribute(
    'aColor',
    new THREE.BufferAttribute(packedColors, 3, packedColors instanceof Uint8Array),
  );
  geo.setAttribute('aVoxel', new THREE.BufferAttribute(raw.voxels, 4));
  if (raw.positions.length / 3 <= 65535) {
    geo.setIndex(new THREE.BufferAttribute(new Uint16Array(raw.indices), 1));
  } else {
    geo.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** Merge multiple `RawVoxelMesh` buffers into a single `RawVoxelMesh` (zero Three.js overhead). */
export function mergeRawVoxelMeshes(meshes: readonly RawVoxelMesh[]): RawVoxelMesh {
  let totalVerts = 0;
  let totalIndices = 0;
  let totalVoxels = 0;
  let totalQuads = 0;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const m of meshes) {
    if (m.quadCount === 0) continue;
    totalVerts += m.positions.length / 3;
    totalIndices += m.indices.length;
    totalVoxels += m.voxelCount;
    totalQuads += m.quadCount;
    if (m.bounds.min[0] < minX) minX = m.bounds.min[0];
    if (m.bounds.min[1] < minY) minY = m.bounds.min[1];
    if (m.bounds.min[2] < minZ) minZ = m.bounds.min[2];
    if (m.bounds.max[0] > maxX) maxX = m.bounds.max[0];
    if (m.bounds.max[1] > maxY) maxY = m.bounds.max[1];
    if (m.bounds.max[2] > maxZ) maxZ = m.bounds.max[2];
  }

  if (totalQuads === 0) {
    return {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Float32Array(0),
      voxels: new Float32Array(0),
      indices: new Uint32Array(0),
      voxelCount: 0,
      quadCount: 0,
      triangleCount: 0,
      bounds: { min: [0, 0, 0], max: [0, 0, 0] },
    };
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  const voxels = new Float32Array(totalVerts * 4);
  const indices = new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const m of meshes) {
    if (m.quadCount === 0) continue;
    positions.set(m.positions, vOff * 3);
    normals.set(m.normals, vOff * 3);
    colors.set(m.colors, vOff * 3);
    voxels.set(m.voxels, vOff * 4);
    for (let k = 0; k < m.indices.length; k++) {
      indices[iOff + k] = m.indices[k] + vOff;
    }
    vOff += m.positions.length / 3;
    iOff += m.indices.length;
  }

  return {
    positions,
    normals,
    colors,
    voxels,
    indices,
    voxelCount: totalVoxels,
    quadCount: totalQuads,
    triangleCount: totalQuads * 2,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

/**
 * Exact AABB-triangle intersection test (Tomas Akenine-Möller Separating Axis Theorem).
 * Guarantees thin roofs, eaves, spires, and torii beams are conservatively voxelized with zero holes.
 */
function triangleIntersectsBox(
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  dx: number,
  dy: number,
  dz: number,
): boolean {
  const v0x = ax - cx, v0y = ay - cy, v0z = az - cz;
  const v1x = bx - cx, v1y = by - cy, v1z = bz - cz;
  const v2x = dx - cx, v2y = dy - cy, v2z = dz - cz;

  // 1. AABB axes
  if (Math.min(v0x, v1x, v2x) > hx || Math.max(v0x, v1x, v2x) < -hx) return false;
  if (Math.min(v0y, v1y, v2y) > hy || Math.max(v0y, v1y, v2y) < -hy) return false;
  if (Math.min(v0z, v1z, v2z) > hz || Math.max(v0z, v1z, v2z) < -hz) return false;

  const e0x = v1x - v0x, e0y = v1y - v0y, e0z = v1z - v0z;
  const e1x = v2x - v1x, e1y = v2y - v1y, e1z = v2z - v1z;
  const e2x = v0x - v2x, e2y = v0y - v2y, e2z = v0z - v2z;

  // 2. Triangle plane vs box
  const nx = e0y * e1z - e0z * e1y;
  const ny = e0z * e1x - e0x * e1z;
  const nz = e0x * e1y - e0y * e1x;
  const planeR = hx * Math.abs(nx) + hy * Math.abs(ny) + hz * Math.abs(nz);
  const planeD = nx * v0x + ny * v0y + nz * v0z;
  if (Math.abs(planeD) > planeR) return false;

  // 3. 9 cross-product separating axes
  const testAxis = (axisX: number, axisY: number, axisZ: number): boolean => {
    const p0 = axisX * v0x + axisY * v0y + axisZ * v0z;
    const p1 = axisX * v1x + axisY * v1y + axisZ * v1z;
    const p2 = axisX * v2x + axisY * v2y + axisZ * v2z;
    const r = hx * Math.abs(axisX) + hy * Math.abs(axisY) + hz * Math.abs(axisZ);
    return !(Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r);
  };

  if (!testAxis(0, -e0z, e0y)) return false;
  if (!testAxis(e0z, 0, -e0x)) return false;
  if (!testAxis(-e0y, e0x, 0)) return false;

  if (!testAxis(0, -e1z, e1y)) return false;
  if (!testAxis(e1z, 0, -e1x)) return false;
  if (!testAxis(-e1y, e1x, 0)) return false;

  if (!testAxis(0, -e2z, e2y)) return false;
  if (!testAxis(e2z, 0, -e2x)) return false;
  if (!testAxis(-e2y, e2x, 0)) return false;

  return true;
}

/**
 * Conservatively voxelizes one or more triangle meshes into a `DenseVoxelGrid` + `VoxelPalette`.
 * Used both by offline `tools/voxelize-landmarks.mjs` and runtime procedural landmark converters.
 */
export function voxelizeTriangles(
  inputs: readonly VoxelTriangleInput[],
  options: VoxelizeTrianglesOptions,
): {
  grid: DenseVoxelGrid;
  palette: VoxelPalette;
  origin: [number, number, number];
  voxelSize: number;
} {
  const maxDim = options.maxDim ?? 256;
  const colorSteps = options.colorSteps ?? 48;
  const emitSteps = options.emitSteps ?? 12;
  const hollow = options.hollow ?? true;
  const preferLater = options.preferLater ?? false;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const inp of inputs) {
    const pos = inp.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
  }

  if (!Number.isFinite(minX)) {
    return {
      grid: new DenseVoxelGrid(1, 1, 1),
      palette: new VoxelPalette(),
      origin: [0, 0, 0],
      voxelSize: options.voxelSize,
    };
  }

  // Auto-adapt voxelSize slightly only if bounds would exceed maxDim
  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const voxelSize = Math.max(options.voxelSize, maxSpan / Math.max(1, maxDim - 2));
  const invStep = 1 / voxelSize;

  const origin: [number, number, number] = options.origin
    ? [options.origin[0], options.origin[1], options.origin[2]]
    : [
        Math.floor(minX * invStep) * voxelSize,
        Math.floor(minY * invStep) * voxelSize,
        Math.floor(minZ * invStep) * voxelSize,
      ];

  const nx = Math.min(maxDim, Math.max(1, Math.ceil((maxX - origin[0]) * invStep) + 1));
  const ny = Math.min(maxDim, Math.max(1, Math.ceil((maxY - origin[1]) * invStep) + 1));
  const nz = Math.min(maxDim, Math.max(1, Math.ceil((maxZ - origin[2]) * invStep) + 1));

  const grid = new DenseVoxelGrid(nx, ny, nz);
  const palette = new VoxelPalette();
  const half = voxelSize * 0.5;
  // Priority array so explicit priority & emissive architectural details win over dark backing blocks
  const bestScore = new Float32Array(nx * ny * nz).fill(-1e9);

  for (const inp of inputs) {
    const pos = inp.positions;
    const idxArr = inp.indices;
    const colArr = inp.colors;
    const emitArr = inp.emits;
    const fallbackCol: LinearRGB = inp.defaultColor ?? [0.4, 0.4, 0.4];
    const fallbackEmit = inp.defaultEmit ?? 0;
    const alwaysLit = inp.alwaysLit ?? false;
    const triCount = idxArr ? Math.floor(idxArr.length / 3) : Math.floor(pos.length / 9);

    for (let t = 0; t < triCount; t++) {
      const i0 = idxArr ? idxArr[t * 3] : t * 3;
      const i1 = idxArr ? idxArr[t * 3 + 1] : t * 3 + 1;
      const i2 = idxArr ? idxArr[t * 3 + 2] : t * 3 + 2;

      const ax = pos[i0 * 3], ay = pos[i0 * 3 + 1], az = pos[i0 * 3 + 2];
      const bx = pos[i1 * 3], by = pos[i1 * 3 + 1], bz = pos[i1 * 3 + 2];
      const cx = pos[i2 * 3], cy = pos[i2 * 3 + 1], cz = pos[i2 * 3 + 2];

      const tMinX = Math.max(0, Math.floor((Math.min(ax, bx, cx) - origin[0]) * invStep));
      const tMaxX = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - origin[0]) * invStep));
      const tMinY = Math.max(0, Math.floor((Math.min(ay, by, cy) - origin[1]) * invStep));
      const tMaxY = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - origin[1]) * invStep));
      const tMinZ = Math.max(0, Math.floor((Math.min(az, bz, cz) - origin[2]) * invStep));
      const tMaxZ = Math.min(nz - 1, Math.floor((Math.max(az, bz, cz) - origin[2]) * invStep));

      if (tMinX > tMaxX || tMinY > tMaxY || tMinZ > tMaxZ) continue;

      const rgb: LinearRGB = colArr
        ? [
            (colArr[i0 * 3] + colArr[i1 * 3] + colArr[i2 * 3]) / 3,
            (colArr[i0 * 3 + 1] + colArr[i1 * 3 + 1] + colArr[i2 * 3 + 1]) / 3,
            (colArr[i0 * 3 + 2] + colArr[i1 * 3 + 2] + colArr[i2 * 3 + 2]) / 3,
          ]
        : fallbackCol;
      const emit = emitArr
        ? (emitArr[i0] + emitArr[i1] + emitArr[i2]) / 3
        : fallbackEmit;
      const score = (inp.priority ?? 0) * 100 + emit;

      const matId = palette.intern(rgb, emit, alwaysLit, colorSteps, emitSteps);

      for (let vy = tMinY; vy <= tMaxY; vy++) {
        const boxY = origin[1] + vy * voxelSize + half;
        for (let vz = tMinZ; vz <= tMaxZ; vz++) {
          const boxZ = origin[2] + vz * voxelSize + half;
          const rowOff = (vy * nz + vz) * nx;
          for (let vx = tMinX; vx <= tMaxX; vx++) {
            const boxX = origin[0] + vx * voxelSize + half;
            if (!triangleIntersectsBox(boxX, boxY, boxZ, half, half, half, ax, ay, az, bx, by, bz, cx, cy, cz)) {
              continue;
            }
            const cellIdx = rowOff + vx;
            const cur = bestScore[cellIdx];
            if (grid.data[cellIdx] === 0 || (preferLater ? score >= cur : score > cur)) {
              grid.data[cellIdx] = matId;
              bestScore[cellIdx] = score;
            }
          }
        }
      }
    }
  }

  if (hollow) grid.hollow();
  return { grid, palette, origin, voxelSize };
}
