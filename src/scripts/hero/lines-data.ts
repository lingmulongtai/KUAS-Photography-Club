import {prepareSteps} from './task-yield.ts';
import { loadBinary } from './data.ts';
import { BUILDINGS_BOX, type Box } from './geo.ts';
import {applyWaterDetails,waterChecksum,type WaterDetail} from './water-detail.ts';

/** Kinds of features in lines.bin (see tools/kyoto-data/build_lines.py). */
export const LINE = { road: 0, rail: 1, water: 2, waterHole: 3 } as const;
export const RAIL = { elevated:1, multiple:2, siding:4, individual:8, standardGauge:16 } as const;

export interface LineFeature {
  kind: number;
  /** Road: width rank 0..4 | category << 4. Rail: flags from RAIL. */
  attr: number;
  /** x0, z0, x1, z1 … metres */
  pts: Float32Array;
}

export async function loadLines(waterFile?:string|string[],file='lines.bin',box:Box=BUILDINGS_BOX,q=.5,priority?:RequestPriority) {
  const bytes = await loadBinary(file, priority);
  const out=await prepareSteps(decodeLines(bytes,box,q));
  if(!waterFile) return out;
  try {
    const details=await Promise.all((Array.isArray(waterFile)?waterFile:[waterFile]).map(async file=>
      JSON.parse(new TextDecoder().decode(await loadBinary(file, priority))) as WaterDetail));
    return applyWaterDetails(out,details,waterChecksum(bytes));
  } catch(error) {
    console.warn('Regional water unavailable; retaining base water',error);
    return out;
  }
}

function* decodeLines(bytes:Uint8Array,box:Box,q:number){
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(0, true);
  let o = 4;
  const kinds = bytes.subarray(o, o + count);
  o += count;
  const attrs = bytes.subarray(o, o + count);
  o += count;
  const ns = new Uint16Array(count);
  for (let i = 0; i < count; i++) ns[i] = dv.getUint16(o + i * 2, true);
  o += count * 2;
  let total = 0;
  for (let i = 0; i < count; i++) total += ns[i];
  const read = (off: number, i: number) => ((bytes[off + i] | (bytes[off + total + i] << 8)) << 16) >> 16;
  const ox = o;
  const oz = o + total * 2;
  const [minX, minZ] = box;
  const out: LineFeature[] = new Array(count);
  let x = 0;
  let z = 0;
  let k = 0;
  for (let i = 0; i < count; i++) {
    if((i&255)===255)yield;
    const pts = new Float32Array(ns[i] * 2);
    for (let j = 0; j < ns[i]; j++, k++) {
      x += read(ox, k);
      z += read(oz, k);
      pts[j * 2] = minX + x * q;
      pts[j * 2 + 1] = minZ + z * q;
    }
    out[i] = { kind: kinds[i], attr: attrs[i], pts };
  }
  return out;
}
