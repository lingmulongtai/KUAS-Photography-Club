import {buffer} from 'node:stream/consumers';
import {packLandmark} from './landmark-glb.mjs';

const source = await buffer(process.stdin);
const jsonLength = source.readUInt32LE(12);
const doc = JSON.parse(source.toString('utf8', 20, 20 + jsonLength));
// The repeating facade seeds and indices compress well. Leave the surveyed coordinates and photos intact.
process.stdout.write(packLandmark(doc, source.subarray(28 + jsonLength), new Set(['_FEATURE'])));
