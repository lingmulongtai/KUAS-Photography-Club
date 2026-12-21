import * as THREE from 'three';
import { CLOUD_NOISE_SIZE, generateCloudNoiseData } from './cloud-noise-data.ts';

export { CLOUD_NOISE_SIZE, generateCloudNoiseData } from './cloud-noise-data.ts';

let sharedTexture: THREE.Data3DTexture | undefined;
let pendingLoad: Promise<THREE.Data3DTexture> | null = null;

function buildCloudNoiseTexture(rgba: Uint8Array, size = CLOUD_NOISE_SIZE): THREE.Data3DTexture {
  const texture = new THREE.Data3DTexture(rgba, size, size, size);
  texture.format = THREE.RGBAFormat;
  texture.type = THREE.UnsignedByteType;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.wrapR = THREE.RepeatWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

export function getCachedCloudNoiseTexture(): THREE.Data3DTexture | undefined {
  return sharedTexture;
}

export function cloudNoiseTexture(): THREE.Data3DTexture {
  if (!sharedTexture) {
    sharedTexture = buildCloudNoiseTexture(generateCloudNoiseData(CLOUD_NOISE_SIZE), CLOUD_NOISE_SIZE);
  }
  return sharedTexture;
}

async function loadCloudNoiseViaWorker(): Promise<THREE.Data3DTexture> {
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('./cloud-noise.worker.ts', import.meta.url), { type: 'module' });
    const activeWorker = worker;
    const payload = await new Promise<{ rgba: Uint8Array; size: number }>((resolve, reject) => {
      activeWorker.onmessage = ({ data }: MessageEvent<{ rgba?: Uint8Array; size?: number; error?: string }>) => {
        const size = typeof data?.size === 'number' && Number.isInteger(data.size) && data.size > 0
          ? data.size
          : CLOUD_NOISE_SIZE;
        if (data?.rgba instanceof Uint8Array && data.rgba.length === size * size * size * 4) {
          resolve({ rgba: data.rgba, size });
        } else {
          reject(new Error(data?.error ?? 'Invalid cloud noise worker payload'));
        }
      };
      activeWorker.onerror = () => reject(new Error('Cloud noise worker error'));
      activeWorker.onmessageerror = () => reject(new Error('Cloud noise worker message error'));
      activeWorker.postMessage({ size: CLOUD_NOISE_SIZE });
    });
    if (!sharedTexture) {
      sharedTexture = buildCloudNoiseTexture(payload.rgba, payload.size);
    }
    return sharedTexture;
  } catch {
    return cloudNoiseTexture();
  } finally {
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      worker = null;
    }
  }
}

export function loadCloudNoiseTextureAsync(): Promise<THREE.Data3DTexture> {
  if (sharedTexture) return Promise.resolve(sharedTexture);
  if (!pendingLoad) {
    pendingLoad = (typeof Worker === 'function' ? loadCloudNoiseViaWorker() : Promise.resolve(cloudNoiseTexture()))
      .finally(() => {
        pendingLoad = null;
      });
  }
  return pendingLoad;
}
