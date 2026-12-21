import { Heightfield } from './heightfield.ts';
import {
  collectBoxGridResultTransferables,
  packBoxGridSource,
  type BuildingColliderWorkerRequest,
  type BuildingColliderWorkerResponse,
} from './building-collider-pack.ts';

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<BuildingColliderWorkerRequest>) => void) | null;
  postMessage: (message: BuildingColliderWorkerResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = ({ data }: MessageEvent<BuildingColliderWorkerRequest>) => {
  try {
    const hf = data.heightfieldSnapshot ? Heightfield.fromSnapshot(data.heightfieldSnapshot) : null;
    const result = packBoxGridSource(data, hf ? (x, z) => hf.height(x, z) : () => 0);
    const transfer = collectBoxGridResultTransferables(result);
    if (transfer.length > 0) scope.postMessage({ ok: true, result }, transfer);
    else scope.postMessage({ ok: true, result });
  } catch (error) {
    scope.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
