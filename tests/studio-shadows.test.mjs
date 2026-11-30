import test from 'node:test';
import assert from 'node:assert/strict';
import { DirectionalLight, SpotLight, WebGLRenderTarget } from 'three';
import { setShadowActive } from '../src/scripts/studio/shadows.ts';

test('inactive lights keep a valid PCF sampler without updating a full-sized shadow map', () => {
  for (const light of [new SpotLight(), new DirectionalLight()]) {
    light.castShadow = true;
    const { shadow } = light;
    setShadowActive(light, false, 1024);
    assert.deepEqual(shadow.mapSize.toArray(), [1, 1]);
    assert.equal(shadow.needsUpdate, true);
    assert.equal(shadow.autoUpdate, false);
    assert.equal(shadow.intensity, 0);

    shadow.map = new WebGLRenderTarget(1, 1);
    shadow.needsUpdate = false;
    setShadowActive(light, true, 1024);
    assert.deepEqual(shadow.mapSize.toArray(), [1024, 1024]);
    assert.equal(shadow.autoUpdate, true);
    assert.equal(shadow.intensity, 1);

    setShadowActive(light, false, 1024);
    assert.equal(shadow.autoUpdate, false);
    assert.equal(shadow.intensity, 0);
    assert.equal(shadow.needsUpdate, false);
    assert.equal(light.castShadow, true);
    shadow.dispose();
  }
});
