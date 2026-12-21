import { Heightfield } from '../heightfield.ts';
import {
  collectPackedResultTransferables,
  packVoxelCityBuffers,
  type VoxelCityWorkerRequest,
  type VoxelCityWorkerResponse,
} from './voxel-city-pack.ts';

const post = (msg: VoxelCityWorkerResponse, transfer?: Transferable[]) => {
  const scope = self as unknown as {
    postMessage: (message: VoxelCityWorkerResponse, options?: { transfer?: Transferable[] }) => void;
  };
  if (transfer && transfer.length > 0) scope.postMessage(msg, { transfer });
  else scope.postMessage(msg);
};

self.onmessage = ({ data }: MessageEvent<VoxelCityWorkerRequest>) => {
  try {
    const hf = Heightfield.fromSnapshot(data.heightfieldSnapshot);
    let lastReported = 0;
    const result = packVoxelCityBuffers(
      hf,
      data.input,
      {
        panoramaEye: data.panoramaEye,
        emitBeacons: data.emitBeacons,
      },
      (fraction) => {
        const clamped = Math.max(lastReported, Math.min(1, fraction));
        if (clamped >= 1 ? lastReported < 1 : clamped - lastReported >= 0.05) {
          lastReported = clamped;
          post({ type: 'progress', fraction: clamped });
        }
      },
    );
    const transfer = collectPackedResultTransferables(result);
    post({ type: 'result', result }, transfer);
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
