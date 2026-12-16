import { Heightfield } from './heightfield';
import { normalMaps } from './normal-map';
import { terrainPositions } from './terrain-grid';
import type { GridMeta } from './data';

type WorkerRequest = {
  terrain: ReturnType<Heightfield['snapshot']>;
  grids: GridMeta[];
  initialGrid?: { center: { x: number; z: number }; segments: number; anchored?: boolean };
};

self.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
  try {
    const terrain = Heightfield.fromSnapshot(data.terrain);
    const maps = await normalMaps(terrain, data.grids, async () => {});
    const transfers: Transferable[] = Object.values(maps).map(map => map.buffer);
    if (data.initialGrid) {
      const positions = terrainPositions(
        terrain,
        data.initialGrid.center,
        data.initialGrid.segments,
        undefined,
        data.initialGrid.anchored ?? false,
      );
      transfers.push(positions.buffer);
      self.postMessage({ maps, positions }, { transfer: transfers });
      return;
    }
    self.postMessage(maps, { transfer: transfers });
  } catch {
    self.postMessage(null);
  }
};
