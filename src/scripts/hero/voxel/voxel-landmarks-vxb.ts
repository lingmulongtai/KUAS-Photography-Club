import * as THREE from 'three';
import type { Env } from '../env.ts';
import type { Heightfield } from '../heightfield.ts';
import { voxelMeshToGeometry } from './voxel-mesher.ts';
import {
  createVoxelMaterial,
  type VoxelLightRig,
  type VoxelPointLight,
} from './voxel-shader.ts';
import { decodeVxb, decompressGzipBrowser, type VxbBundleMeta } from './vxm-codec.ts';

export interface VoxelLandmarkBakeOptions {
  loadBinary?: (file: string, priority?: RequestPriority) => Promise<Uint8Array>;
  /** Ignore a pre-baked `'voxel-landmarks-deferred-extra'` mesh in the bundle and voxelize `extraParts` live. */
  skipBakedExtra?: boolean;
}

export interface VoxelOpeningLandmarksResult {
  mesh: THREE.Group;
  positions: Record<string, THREE.Vector3>;
  lights: VoxelPointLight[];
}

export function verifyBakedHeightCheck(meta: VxbBundleMeta, hf: Pick<Heightfield, 'height'>): void {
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

export function deserializeVxbPositions(
  raw: Record<string, [number, number, number]>,
): Record<string, THREE.Vector3> {
  const out: Record<string, THREE.Vector3> = {};
  for (const [name, coords] of Object.entries(raw)) {
    out[name] = new THREE.Vector3(coords[0], coords[1], coords[2]);
  }
  return out;
}

export function cloneVxbPointLights(lights: readonly VoxelPointLight[]): VoxelPointLight[] {
  return lights.map((l) => ({
    x: l.x,
    y: l.y,
    z: l.z,
    radius: l.radius,
    color: [l.color[0], l.color[1], l.color[2]],
    r0: l.r0,
  }));
}

/**
 * Fast opening-path loader for pre-baked Kyoto skyline landmarks (`voxel-landmarks-opening.vxb.gz`).
 * Strictly imports only `vxm-codec`, `voxelMeshToGeometry`, and `createVoxelMaterial` so cold
 * opening startup never bundles procedural landmark builders or `landmark-kit`.
 */
export async function loadOpeningLandmarksFromVxb(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Pick<Heightfield, 'height'>,
  loadBinary: (file: string, priority?: RequestPriority) => Promise<Uint8Array>,
): Promise<VoxelOpeningLandmarksResult> {
  const payload = await loadBinary('voxel-landmarks-opening.vxb.gz', 'high');
  const rawBytes = await decompressGzipBrowser(payload);
  const bundle = decodeVxb(rawBytes);
  verifyBakedHeightCheck(bundle.meta, hf);

  const positions = deserializeVxbPositions(bundle.meta.positions);
  const lights = cloneVxbPointLights(bundle.meta.lights);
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
}

/**
 * Load opening skyline Kyoto landmarks from pre-baked `voxel-landmarks-opening.vxb.gz`,
 * lazily falling back to the full procedural voxel builders in `voxel-landmarks.ts` only if
 * `loadBinary` is omitted or `.vxb.gz` fetch/decode/heightCheck fails.
 */
export async function buildVoxelOpeningLandmarksAsync(
  env: Env,
  voxelLights: VoxelLightRig,
  hf: Heightfield,
  options?: VoxelLandmarkBakeOptions,
): Promise<VoxelOpeningLandmarksResult> {
  if (options?.loadBinary) {
    try {
      return await loadOpeningLandmarksFromVxb(env, voxelLights, hf, options.loadBinary);
    } catch (err) {
      console.warn('Pre-baked opening voxel landmarks unavailable; falling back to procedural build:', err);
    }
  }
  const mod = await import('./voxel-landmarks.ts');
  return mod.buildOpeningLandmarksProcedural(env, voxelLights, hf);
}
