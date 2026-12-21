import { CLOUD_NOISE_SIZE, generateCloudNoiseData } from './cloud-noise-data.ts';

type CloudNoiseWorkerRequest = {
  size?: number;
};

type CloudNoiseWorkerResponse =
  | { rgba: Uint8Array<ArrayBuffer>; size: number }
  | { error: string };

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<CloudNoiseWorkerRequest>) => void) | null;
  postMessage: (message: CloudNoiseWorkerResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = ({ data }: MessageEvent<CloudNoiseWorkerRequest>) => {
  try {
    const rawSize = data?.size;
    const size = typeof rawSize === 'number' && Number.isInteger(rawSize) && rawSize > 0
      ? rawSize
      : CLOUD_NOISE_SIZE;
    const rgba = generateCloudNoiseData(size);
    scope.postMessage({ rgba, size }, [rgba.buffer]);
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
