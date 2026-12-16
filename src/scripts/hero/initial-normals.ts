import type { GridMeta } from './data';
import type { Heightfield } from './heightfield';
import { normalMaps } from './normal-map';
import { terrainPositions } from './terrain-grid';

export interface InitialGridSpec {
  center: { x: number; z: number };
  segments: number;
  anchored?: boolean;
}

export async function initialNormals(terrain: Heightfield, grids: GridMeta[]) {
  if (typeof Worker !== 'undefined') {
    let worker: Worker | undefined;
    try {
      worker = new Worker(new URL('./normal-map.worker.ts', import.meta.url), { type: 'module' });
      const active = worker;
      return await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
        active.onmessage = event => event.data ? resolve(event.data) : reject(new Error('Terrain worker failed'));
        active.onerror = reject;
        active.onmessageerror = reject;
        active.postMessage({ terrain: terrain.snapshot(), grids });
      });
    } catch (error) {
      console.warn('Preparing terrain normals on the main thread', error);
    } finally {
      worker?.terminate();
    }
  }
  return normalMaps(terrain, grids);
}

/**
 * Compute initial terrain normal maps and the opening warped vertex lattice together
 * in one background worker, avoiding ~150-300 ms of main-thread terrain mesh work before first draw.
 */
export async function initialTerrainSetup(
  terrain: Heightfield,
  grids: GridMeta[],
  initialGrid: InitialGridSpec,
): Promise<{ maps: Record<string, Uint8Array>; positions: Float32Array }> {
  if (typeof Worker !== 'undefined') {
    let worker: Worker | undefined;
    try {
      worker = new Worker(new URL('./normal-map.worker.ts', import.meta.url), { type: 'module' });
      const active = worker;
      return await new Promise<{ maps: Record<string, Uint8Array>; positions: Float32Array }>((resolve, reject) => {
        active.onmessage = event => event.data?.maps && event.data?.positions
          ? resolve(event.data)
          : reject(new Error('Terrain setup worker failed'));
        active.onerror = reject;
        active.onmessageerror = reject;
        active.postMessage({ terrain: terrain.snapshot(), grids, initialGrid });
      });
    } catch (error) {
      console.warn('Preparing terrain setup on the main thread', error);
    } finally {
      worker?.terminate();
    }
  }
  const maps = await normalMaps(terrain, grids);
  const positions = terrainPositions(terrain, initialGrid.center, initialGrid.segments, undefined, initialGrid.anchored ?? false);
  return { maps, positions };
}
