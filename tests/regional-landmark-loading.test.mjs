import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {runInNewContext} from 'node:vm';
import {buildSync} from 'esbuild';
import {ORIGIN, toLocal} from '../src/scripts/hero/geo.ts';

const script = buildSync({
  entryPoints: ['src/scripts/hero/regional-landmarks.ts'],
  platform: 'node', format: 'cjs', bundle: true, external: ['three', 'three/*'], write: false,
}).outputFiles[0].text;
const tick = () => new Promise(resolve => setImmediate(resolve));

function site(id, lon) {
  return {id, lon, lat: ORIGIN.lat, file: '/models/' + id + '.glb', rings: []};
}

async function fixture(sites, prepare = async () => {}) {
  const requests = [], decodes = [], warnings = [];
  const scene = new THREE.Scene();
  class Loader {
    setMeshoptDecoder() { return this; }
    parseAsync(bytes, base) {
      assert.equal(base, '/models/');
      const result = Promise.withResolvers();
      decodes.push({bytes, result});
      return result.promise;
    }
  }
  const module = {exports: {}};
  runInNewContext(script, {
    module, exports: module.exports, AbortController, performance,
    console: {warn: (...parts) => warnings.push(parts)},
    require(id) {
      if (id === 'three/addons/loaders/GLTFLoader.js') return {GLTFLoader: Loader};
      if (id === 'three/addons/libs/meshopt_decoder.module.js') return {MeshoptDecoder: {}};
      assert.equal(id, 'three');
      return THREE;
    },
    async fetch(url, options) {
      if (url === '/kansai/landmarks/index.json') return {ok: true, json: async () => sites};
      const body = Promise.withResolvers();
      requests.push({url, signal: options.signal, body});
      return {ok: true, arrayBuffer: () => body.promise};
    },
  });
  const layer = await module.exports.regionalLandmarks(scene, {}, {}, () => 0, prepare);
  function visit(row, time) {
    const {x, z} = toLocal(row.lat, row.lon);
    layer.update(x, z, time);
  }
  return {requests, decodes, warnings, scene, layer, visit};
}

test('leaving a region releases both download slots and returning starts fresh requests', async () => {
  const near = [site('a', ORIGIN.lon), site('b', ORIGIN.lon + .001)];
  const far = [site('c', ORIGIN.lon + 1), site('d', ORIGIN.lon + 1.001)];
  const {requests, decodes, warnings, scene, visit} = await fixture([...near, ...far]);
  visit(near[0], 0);
  visit(far[0], 1);
  assert.deepEqual(requests.map(r => r.url), [...near, ...far].map(r => r.file));
  assert.deepEqual(requests.map(r => r.signal.aborted), [true, true, false, false]);
  visit(near[0], 2);
  requests.slice(0, 4).forEach(r => r.body.resolve(new ArrayBuffer(0)));
  await tick();
  assert.equal(decodes.length, 0);
  visit(near[0], 3);
  assert.deepEqual(requests.map(r => r.url), [...near, ...far, ...near].map(r => r.file));
  requests.slice(4).forEach(r => r.body.resolve(new ArrayBuffer(0)));
  await tick();
  for (const decode of decodes) decode.result.resolve({scene: new THREE.Group()});
  await tick();
  assert.deepEqual(scene.children.map(model => model.name), ['a', 'b']);
  assert.equal(warnings.length, 0);
});

test('a model that finishes decoding or preparing after departure is released once', async () => {
  const near = site('a', ORIGIN.lon), far = site('b', ORIGIN.lon + 1);
  const prepared = [], gate = Promise.withResolvers();
  const {requests, decodes, scene, warnings, visit} = await fixture([near, far], model => {
    prepared.push(model);
    return gate.promise;
  });
  let disposals = 0;
  function model() {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.geometry.addEventListener('dispose', () => disposals++);
    return mesh;
  }
  visit(near, 0);
  requests[0].body.resolve(new ArrayBuffer(0));
  await tick();
  visit(far, 1);
  decodes[0].result.resolve({scene: model()});
  requests[1].body.resolve(new ArrayBuffer(0));
  await tick();
  assert.equal(disposals, 1);
  assert.equal(prepared.length, 0);
  const second = model();
  decodes[1].result.resolve({scene: second});
  await tick();
  assert.deepEqual(prepared, [second]);
  visit(near, 2);
  gate.resolve();
  await tick();
  assert.equal(disposals, 2);
  assert.equal(scene.children.length, 0);
  assert.equal(warnings.length, 0);
});
