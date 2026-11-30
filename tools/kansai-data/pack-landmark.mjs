import {buffer} from 'node:stream/consumers';
import {packLandmark} from './landmark-glb.mjs';

const source = await buffer(process.stdin);
const jsonLength = source.readUInt32LE(12);
const doc = JSON.parse(source.toString('utf8', 20, 20 + jsonLength));
const selected = process.argv[2] === '--attributes' ? new Set(process.argv.slice(3)) : undefined;
process.stdout.write(packLandmark(doc, source.subarray(28 + jsonLength), selected));
