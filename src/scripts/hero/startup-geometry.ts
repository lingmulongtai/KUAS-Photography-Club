import type { Heightfield } from './heightfield';
import type { LineFeature } from './lines-data';
import type { Bridge } from './bridges';
import type { WaterGeometryBuffers } from './water';
import type { TransportSpansBuffers } from './transport-spans';
import type { LampsBuffers } from './lights';
import type { SacredBuilding, SacredBlockBuffersResult } from '../kansai/sacred-models';

type PendingJob = { resolve: (value: unknown) => void; reject: (err: Error) => void };

/**
 * Offloads heavy static procedural geometry generation (sacred blocks, water triangulation,
 * elevated transport spans, street lamps) off the main thread during startup & post-open streaming.
 */
export function createStartupGeometryWorker(hf: Heightfield) {
  let worker: Worker | null = null;
  let nextId = 0;
  const pending = new Map<number, PendingJob>();

  const failAll = (reason: string) => {
    worker?.terminate();
    worker = null;
    for (const job of pending.values()) job.reject(new Error(reason));
    pending.clear();
  };

  if (typeof window !== 'undefined' && typeof Worker === 'function') {
    try {
      worker = new Worker(new URL('./startup-geometry.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<{ id: number; result?: unknown; ok?: boolean; error?: string }>) => {
        const job = pending.get(data.id);
        if (!job) return;
        pending.delete(data.id);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data.result ?? data.ok);
      };
      worker.onerror = () => failAll('Startup geometry worker error');
      worker.onmessageerror = () => failAll('Startup geometry worker message error');
      const initId = ++nextId;
      pending.set(initId, { resolve: () => {}, reject: () => {} });
      worker.postMessage({ id: initId, kind: 'init', terrain: hf.snapshot() });
    } catch {
      worker = null;
    }
  }

  const call = <T>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> => {
    if (!worker) return Promise.reject(new Error('Startup geometry worker unavailable'));
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        worker!.postMessage({ ...payload, id }, transfer ?? []);
      } catch (err) {
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  return {
    get available() { return worker !== null; },
    syncHeightfield(nextHf: Heightfield) {
      if (!worker) return;
      void call({ kind: 'init', terrain: nextHf.snapshot() }).catch(() => {});
    },
    buildSacred(records: SacredBuilding[]) {
      return call<SacredBlockBuffersResult>({ kind: 'sacred', records });
    },
    buildWater(lines: LineFeature[], regionalEdge: number, withChannel: boolean, regionalSurface: boolean) {
      // Send only water + waterHole features to keep structured cloning lightweight.
      const waterLines = lines.filter((f) => f.kind === 2 || f.kind === 3);
      return call<WaterGeometryBuffers>({ kind: 'water', lines: waterLines, regionalEdge, withChannel, regionalSurface });
    },
    buildSpans(bytes: Uint8Array, custom: Pick<Bridge, 'x' | 'z' | 'angle' | 'length' | 'width'>[]) {
      const compactBridges = custom.map(({ x, z, angle, length, width }) => ({ x, z, angle, length, width }));
      return call<TransportSpansBuffers>({ kind: 'spans', bytes, custom: compactBridges });
    },
    buildLamps(lines: LineFeature[], quality: number, bridges?: Bridge[]) {
      const roadLines = lines.filter((f) => f.kind === 0 && (f.attr & 15) >= 1);
      const compactBridges = bridges?.map(({ x, z, angle, length, width, deck, ramps }) => ({ x, z, angle, length, width, deck, ramps }));
      return call<LampsBuffers>({ kind: 'lamps', lines: roadLines, quality, bridges: compactBridges });
    },
    dispose() {
      failAll('Startup geometry worker disposed');
    },
  };
}
