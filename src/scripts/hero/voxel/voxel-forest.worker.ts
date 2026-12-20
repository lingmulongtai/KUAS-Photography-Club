import {
  createForestChunkEngine,
  type ForestWorkerRequest,
  type ForestWorkerResponse,
} from './voxel-forest-worker.ts';

let engine: ReturnType<typeof createForestChunkEngine> | null = null;

self.onmessage = ({ data }: MessageEvent<ForestWorkerRequest>) => {
  try {
    if (data.kind === 'init') {
      engine = createForestChunkEngine(data.payload);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (!engine) throw new Error('Voxel forest worker uninitialized');
    if (data.kind === 'syncHeightfield') {
      engine.syncHeightfield(data.snapshot, data.bounds);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncWoodland') {
      engine.syncWoodland(data.woodlandGrid, data.photoFallback, data.buildingsBox);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncBiome') {
      engine.syncBiome(data.biomeGrid);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncPhoto') {
      engine.syncPhoto(data.photo);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncLandmarks') {
      engine.syncLandmarks(data.sites);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncBuildings') {
      engine.syncBuildings(data.csr);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'syncRoadsAndWater') {
      engine.syncRoadsAndWater(data.roadsAndWater);
      self.postMessage({ id: data.id, ok: true } satisfies ForestWorkerResponse);
      return;
    }
    if (data.kind === 'buildChunk') {
      const result = engine.buildChunk(data.level, data.cx, data.cz, data.bounds);
      const transfer: Transferable[] = [];
      for (let i = 0; i < result.lanes.length; i++) {
        const lane = result.lanes[i];
        transfer.push(lane.pos.buffer, lane.size.buffer, lane.meta.buffer);
      }
      self.postMessage({ id: data.id, result } satisfies ForestWorkerResponse, { transfer });
    }
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) } satisfies ForestWorkerResponse);
  }
};
