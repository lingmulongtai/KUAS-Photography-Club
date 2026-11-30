import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';

const bundle = buildSync({
  entryPoints: ['src/scripts/studio/camera.ts'], external: ['three'],
  format: 'cjs', platform: 'node', bundle: true, write: false,
});
const require = createRequire(import.meta.url);
const T = require('three');
const cameraModule = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, cameraModule, cameraModule.exports);
const { StudioCamera } = cameraModule.exports;

function studio() {
  const scene = new T.Scene();
  const camera = new StudioCamera({}, { scene, subject: { focus: new T.Vector3(0, 0, 0) } });
  camera.place.yaw = 0.8;
  camera.look.x = 0.3;
  camera.snap();
  camera.update(0);
  const lens = camera.camera;
  lens.fov = 72;
  lens.updateProjectionMatrix();
  // Two parallel focus planes. Only the left side of the picture sees the near card.
  const card = (depth, x, width) => {
    const mesh = new T.Mesh(new T.PlaneGeometry(width, 20), new T.MeshBasicMaterial());
    mesh.position.set(x, 0, -depth).applyMatrix4(lens.matrixWorld);
    mesh.quaternion.copy(lens.quaternion);
    scene.add(mesh);
  };
  card(5, 0, 30);
  const span = 2 * Math.tan(T.MathUtils.degToRad(lens.fov / 2)) * lens.aspect;
  card(2, -span * 0.55, span * 0.8);
  scene.updateMatrixWorld();
  return camera;
}

test('AF uses the same focal plane across a wide frame', () => {
  const camera = studio();
  for (const [u, v] of [[0.5, 0.5], [0.95, 0.12], [0.95, 0.88]]) {
    assert.ok(Math.abs(camera.pick(u, v) - 5) < 1e-12, `focus at ${u}, ${v}`);
  }
});

test('a new tap refocuses on the selected depth at the next update', () => {
  const camera = studio();
  camera.afPoint = { u: 0.23, v: 0.5 };
  camera.update(0);
  assert.ok(Math.abs(camera.focus - 2) < 1e-12);
  camera.afPoint = { u: 0.85, v: 0.4 };
  camera.update(0);
  assert.ok(Math.abs(camera.focus - 5) < 1e-12);
});
