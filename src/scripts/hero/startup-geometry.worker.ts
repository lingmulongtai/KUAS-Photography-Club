import { Heightfield } from './heightfield';
import { createKamoChannel } from './kamo-channel';
import { buildWaterBuffers } from './water';
import { buildTransportSpansBuffers, type TransportSpan } from './transport-spans';
import { buildLampsBuffers } from './lights';
import { buildSacredBlockBuffers, type SacredBuilding } from '../kansai/sacred-models';
import type { LineFeature } from './lines-data';
import type { Bridge } from './bridges';

type HeightfieldSnapshot = ReturnType<Heightfield['snapshot']>;

type WorkerReq =
  | { id: number; kind: 'init'; terrain: HeightfieldSnapshot }
  | { id: number; kind: 'sacred'; records: SacredBuilding[] }
  | { id: number; kind: 'water'; lines: LineFeature[]; regionalEdge: number; withChannel: boolean; regionalSurface: boolean }
  | { id: number; kind: 'spans'; bytes: Uint8Array; custom: Pick<Bridge, 'x' | 'z' | 'angle' | 'length' | 'width'>[] }
  | { id: number; kind: 'lamps'; lines: LineFeature[]; quality: number; bridges?: Pick<Bridge, 'x' | 'z' | 'angle' | 'length' | 'width' | 'deck' | 'ramps'>[] };

let terrain: Heightfield | null = null;

function bridgeHeight(
  bridges: Pick<Bridge, 'x' | 'z' | 'angle' | 'length' | 'width' | 'deck' | 'ramps'>[] | undefined,
  hf: Heightfield,
): (x: number, z: number) => number {
  if (!bridges?.length) return (x, z) => hf.height(x, z);
  type Span = { bridge: (typeof bridges)[number]; cos: number; sin: number; halfLength: number; halfWidth: number };
  const cells = new Map<number, Map<number, Span[]>>();
  let minCellX = Infinity, maxCellX = -Infinity, minCellZ = Infinity, maxCellZ = -Infinity;
  for (const b of bridges) {
    const angle = (b.angle * Math.PI) / 180;
    const span = { bridge: b, cos: Math.cos(angle), sin: Math.sin(angle), halfLength: b.length / 2, halfWidth: b.width / 2 };
    const r = (b.length + b.width) / 2 + 10;
    for (let x = Math.floor((b.x - r) / 100); x <= Math.floor((b.x + r) / 100); x++) {
      for (let z = Math.floor((b.z - r) / 100); z <= Math.floor((b.z + r) / 100); z++) {
        let row = cells.get(x);
        if (!row) { row = new Map(); cells.set(x, row); }
        const list = row.get(z) ?? [];
        list.push(span);
        row.set(z, list);
        if (x < minCellX) minCellX = x;
        if (x > maxCellX) maxCellX = x;
        if (z < minCellZ) minCellZ = z;
        if (z > maxCellZ) maxCellZ = z;
      }
    }
  }
  const minX = minCellX * 100, maxX = (maxCellX + 1) * 100, minZ = minCellZ * 100, maxZ = (maxCellZ + 1) * 100;
  return (x, z) => {
    if (x >= minX && x < maxX && z >= minZ && z < maxZ) {
      const list = cells.get(Math.floor(x / 100))?.get(Math.floor(z / 100));
      if (list) {
        for (const { bridge: b, cos, sin, halfLength, halfWidth } of list) {
          const dx = x - b.x, dz = z - b.z;
          const along = dx * cos + dz * sin;
          const across = -dx * sin + dz * cos;
          if (Math.abs(across) > halfWidth || Math.abs(along) > halfLength + 8) continue;
          const t = Math.max(0, Math.min(1, (Math.abs(along) - halfLength) / 8));
          return b.deck + (b.ramps[along < 0 ? 0 : 1] - b.deck) * t;
        }
      }
    }
    return hf.height(x, z);
  };
}

self.onmessage = ({ data }: MessageEvent<WorkerReq>) => {
  try {
    if (data.kind === 'init') {
      terrain = Heightfield.fromSnapshot(data.terrain);
      self.postMessage({ id: data.id, ok: true });
      return;
    }
    if (!terrain) throw new Error('Startup geometry worker uninitialized');
    if (data.kind === 'sacred') {
      const result = buildSacredBlockBuffers(data.records, (x, z) => terrain!.height(x, z));
      const transfers: Transferable[] = [result.palette.buffer];
      for (const b of result.blocks) transfers.push(b.pos.buffer, b.nrm.buffer, b.surfaces.buffer);
      self.postMessage({ id: data.id, result }, { transfer: transfers });
      return;
    }
    if (data.kind === 'water') {
      const channel = data.withChannel ? createKamoChannel(data.lines, (x, z) => terrain!.height(x, z)) : undefined;
      const result = buildWaterBuffers(terrain, data.lines, data.regionalEdge, channel, data.regionalSurface);
      self.postMessage(
        { id: data.id, result },
        { transfer: [result.pos.buffer, result.stable.buffer, result.profiles.buffer] },
      );
      return;
    }
    if (data.kind === 'spans') {
      const { paths } = JSON.parse(new TextDecoder().decode(data.bytes)) as { paths: TransportSpan[] };
      const result = buildTransportSpansBuffers(paths, (x, z) => terrain!.height(x, z), data.custom);
      const transfers: Transferable[] = [result.segments.buffer];
      for (const b of result.batches) transfers.push(b.position.buffer, b.color.buffer, b.index.buffer);
      self.postMessage({ id: data.id, result }, { transfer: transfers });
      return;
    }
    if (data.kind === 'lamps') {
      const height = bridgeHeight(data.bridges, terrain);
      const result = buildLampsBuffers({ height }, data.lines, data.quality);
      self.postMessage({ id: data.id, result }, { transfer: [result.pos.buffer, result.tint.buffer] });
      return;
    }
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) });
  }
};
