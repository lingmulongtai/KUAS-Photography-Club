import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIdleCamera} from '../src/scripts/hero/idle-camera.ts';
import {VIEWS, PANORAMA_VIEWS, spotDestination, EXTRA_LANDMARKS, REGIONAL_PLACES} from '../src/scripts/hero/views.ts';
import {SPOTS} from '../src/data/spots.ts';

test('every panorama sweeps both scenic limits and reverses smoothly over repeated cycles', () => {
  for (const id of PANORAMA_VIEWS) {
    const sweep = VIEWS[id].sweep;
    assert.ok(sweep[0] < 0 && sweep[1] > 0, id);
    const camera = createIdleCamera(), look = {yaw: 0, pitch: 0};
    let previous = 0, left = 0, right = 0, direction = 0;
    for (let tick = 0; tick < 300 * 30; tick++) {
      camera.step(1 / 30, look, sweep);
      const delta = look.yaw - previous;
      assert.ok(Math.abs(delta) <= 2.21 / 30, id + ' continuous speed');
      assert.ok(look.yaw >= sweep[0] && look.yaw <= sweep[1]);
      const next = Math.sign(delta);
      if (next && direction && next !== direction) {
        if (next > 0) { assert.ok(previous < sweep[0] + .02); left++; }
        else { assert.ok(previous > sweep[1] - .02); right++; }
      }
      if (next) direction = next;
      previous = look.yaw;
    }
    assert.ok(left >= 2 && right >= 2, id + ' keeps moving');
  }
});

test('all selectable spots support a full orbit around their subject', () => {
  const spots = [...SPOTS.map(s => spotDestination(s.id)), ...EXTRA_LANDMARKS.map(s => s.id),
    ...REGIONAL_PLACES.map(s => 'region-' + s.id)];
  for (const id of spots) {
    if (id !== 'campus') { assert.ok(VIEWS[id].orbit, id); assert.equal(VIEWS[id].sweep, undefined); }
  }
  const camera = createIdleCamera(), look = {yaw: -23, pitch: 12};
  for (let i = 0; i < 4 * 60; i++) camera.step(1 / 60, look);
  assert.equal(look.yaw, -23);
  for (let i = 0; i < 310 * 60; i++) camera.step(1 / 60, look);
  assert.ok(look.yaw > 720 - 23);
  assert.equal(look.pitch, 12);
});

test('manual look holds its heading before easing back into the nearest equivalent scenic sector', () => {
  const camera = createIdleCamera(), look = {yaw: 0, pitch: 0}, sweep = [-8, 12];
  for (let i = 0; i < 600; i++) camera.step(1 / 60, look, sweep);
  camera.pause();
  look.yaw = 917; look.pitch = 14;
  for (let i = 0; i < 240; i++) camera.step(1 / 60, look, sweep);
  assert.deepEqual(look, {yaw:917, pitch:14});
  for (let i = 0; i < 60 * 60; i++) {
    const previous = look.yaw;
    camera.step(1 / 60, look, sweep);
    assert.ok(Math.abs(look.yaw - previous) <= 4.01 / 60, 'returns gently, not in a rush');
  }
  assert.ok(look.yaw >= 1080 - 8 && look.yaw <= 1080 + 12);
  assert.equal(look.pitch, 0);
  camera.pause();
  const before = {...look};
  for (let i = 0; i < 600; i++) camera.step(0, look, sweep);
  assert.deepEqual(look, before);
});

test('a look outside the sector glides into the sweep without stopping or jerking', () => {
  for (const start of [60, -75, 170]) {
    const camera = createIdleCamera(), sweep = [-18, 18], look = {yaw: start, pitch: 25};
    for (let i = 0; i < 4 * 60; i++) camera.step(1 / 60, look, sweep);
    let yawSpeed = 0, pitchSpeed = 0, reachedFarEdge = false;
    const heading = -Math.sign(start);
    for (let i = 0; i < 90 * 60 && !reachedFarEdge; i++) {
      const before = {...look};
      camera.step(1 / 60, look, sweep);
      const yaw = (look.yaw - before.yaw) * 60, pitch = (look.pitch - before.pitch) * 60;
      // the speed changes gradually: no rush, no sudden stop at the sector's edge
      assert.ok(Math.abs(yaw - yawSpeed) < .06, `${start}: yaw speed jumps from ${yawSpeed} to ${yaw}`);
      if (Math.abs(before.pitch) > .01) assert.ok(Math.abs(pitch - pitchSpeed) < .06, `${start}: pitch speed jumps`);
      // once under way it keeps heading back until it has crossed to the far side of the sweep
      if (i > 60) assert.ok(Math.sign(yaw) === heading && Math.abs(yaw) > .3, `${start}: stalls at ${look.yaw}`);
      yawSpeed = yaw; pitchSpeed = pitch;
      reachedFarEdge = heading * (look.yaw - 360 * Math.round(look.yaw / 360)) > 17;
    }
    assert.ok(reachedFarEdge, `${start}: joins the sweep`);
    assert.equal(look.pitch, 0);
  }
});

test('a slow device follows the same sweep and orbit as a fast display after equal time', () => {
  for (const sweep of [undefined, [-8, 12]]) {
    function afterThirtySeconds(fps) {
      const camera = createIdleCamera(), look = {yaw: 0, pitch: 0};
      for (let frame = 0; frame < 30 * fps; frame++) camera.step(1 / fps, look, sweep);
      return look.yaw;
    }
    const reference = afterThirtySeconds(60);
    assert.ok(Math.abs(reference - afterThirtySeconds(8)) < 1e-8);
    if (!sweep) assert.ok(Math.abs(reference - 60) < 1e-8);
  }
});
