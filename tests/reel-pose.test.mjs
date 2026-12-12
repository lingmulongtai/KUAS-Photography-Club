import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as poseModule from '../src/scripts/reel/pose.ts';
import {
  AUTO_SPIN,
  TAU,
  cardPose,
  horizonAngle,
  layoutFor,
  photoFor,
  pxToSpin,
  stepSpinVelocity,
  wrapAngle,
} from '../src/scripts/reel/pose.ts';

const desktop = layoutFor(1440);
const laptop = layoutFor(1280);
const phone = layoutFor(390);

test('layout sizes cards for desktop and phone with clean spacing around the drum', () => {
  assert.equal(desktop.count, 16);
  assert.ok(desktop.width >= 300 && desktop.width <= 340, `desktop width ${desktop.width}`);
  assert.equal(phone.count, 12);
  assert.ok(phone.width >= 200 && phone.width <= 230, `phone width ${phone.width}`);
  for (const l of [desktop, laptop, phone]) {
    const gap = (TAU * l.radius) / l.count - l.width;
    assert.ok(gap > 0 && gap < l.width * 0.15, `gap ${gap}`);
  }
});

test('no entrance state or helpers remain on pose module', () => {
  assert.equal('dealProgress' in poseModule, false);
  assert.equal('ringPose' in poseModule, false);
  assert.equal(cardPose.length, 3, 'cardPose takes only (i, layout, spin)');
});

test('convex drum places front card (a=0) nearest and largest compared to ±30°', () => {
  const thirtyDeg = Math.PI / 6;
  for (const layout of [desktop, phone]) {
    const front = cardPose(0, layout, 0);
    const right30 = cardPose(0, layout, thirtyDeg);
    const left30 = cardPose(0, layout, -thirtyDeg);

    assert.equal(front.angle, 0);
    assert.equal(front.visible, true);
    assert.equal(front.opacity, 1);
    assert.equal(front.scale, 1);
    assert.ok(Math.abs(front.depth - layout.radius) < 1e-6);

    assert.ok(front.depth > right30.depth, 'front card is nearer than +30°');
    assert.ok(front.depth > left30.depth, 'front card is nearer than -30°');
    assert.ok(front.scale > right30.scale, 'front card is larger than +30°');
    assert.ok(front.scale > left30.scale, 'front card is larger than -30°');
    assert.ok(Math.abs(right30.scale - left30.scale) < 1e-9, 'symmetric scale at ±30°');
    assert.ok(right30.visible && left30.visible);
    assert.match(front.transform, /^translateZ\(-\d+\.\dpx\) rotateY\(0\.0000rad\) translateZ\(\d+\.\dpx\)$/);
  }
});

test('cards fade out before the drum horizon and back-half cards are invisible', () => {
  for (const layout of [desktop, phone]) {
    const horizon = horizonAngle(layout);
    const behind = cardPose(layout.count / 2, layout, 0);
    assert.equal(behind.visible, false);
    assert.equal(behind.opacity, 0);
    assert.ok(Math.abs(wrapAngle(behind.angle)) > 3);

    // Every angle at or beyond the horizon (including the entire back half) must be hidden.
    for (let deg = Math.ceil((horizon * 180) / Math.PI); deg <= 180; deg += 5) {
      for (const sign of [-1, 1]) {
        const pose = cardPose(0, layout, (sign * deg * Math.PI) / 180);
        assert.equal(pose.visible, false, `deg=${sign * deg} should be invisible`);
        assert.equal(pose.opacity, 0, `deg=${sign * deg} opacity should be 0`);
      }
    }

    // Opacity decreases monotonically toward the side horizon.
    let prevOp = 1;
    for (let deg = 0; deg <= 90; deg += 2) {
      const pose = cardPose(0, layout, (deg * Math.PI) / 180);
      assert.ok(pose.opacity <= prevOp + 1e-9, `monotonic fade at ${deg}deg`);
      prevOp = pose.opacity;
    }
  }
});

test('desktop 1440 displays roughly 5 to 7 cards across the stage', () => {
  const step = TAU / desktop.count;
  for (const offset of [0, step * 0.25, step * 0.5]) {
    let visible = 0;
    for (let i = 0; i < desktop.count; i++) {
      if (cardPose(i, desktop, offset).visible) visible++;
    }
    assert.ok(visible >= 5 && visible <= 7, `expected 5-7 visible cards, got ${visible}`);
  }
});

test('photos change only while a card is out of sight, and every photo comes round', () => {
  const photos = 30;
  const seen = new Set();
  for (let step = 0; step < 4000; step++) {
    const spin = step * 0.01;
    for (let i = 0; i < desktop.count; i++) {
      const now = cardPose(i, desktop, spin);
      const next = cardPose(i, desktop, spin + 0.01);
      if (next.cycle !== now.cycle) assert.ok(!now.visible && !next.visible, `slot ${i} swapped in view`);
      if (now.visible) seen.add(photoFor(i, now.cycle, desktop.count, photos));
    }
  }
  assert.equal(seen.size, photos);
  assert.equal(photoFor(3, 0, 16, 0), -1);
});

test('turning the reel visits the photo catalogue in order across ring boundaries', () => {
  for (const layout of [phone, desktop]) {
    for (const photos of [5, layout.count, 21, 30]) {
      for (let step = -2 * photos; step <= 2 * photos; step++) {
        const slot = ((step % layout.count) + layout.count) % layout.count;
        const pose = cardPose(slot, layout, (-step * TAU) / layout.count);
        const expected = ((step % photos) + photos) % photos;
        assert.equal(photoFor(slot, pose.cycle, layout.count, photos), expected);
      }
    }
  }
});

test('poses stay finite for any spin', () => {
  for (const spin of [-1e4, -3.2, 0, Math.PI, 1e4]) {
    for (let i = 0; i < phone.count; i++) {
      const p = cardPose(i, phone, spin);
      assert.ok(
        Number.isFinite(p.depth) &&
          Number.isFinite(p.scale) &&
          Number.isFinite(p.opacity) &&
          !p.transform.includes('NaN'),
      );
    }
  }
});

test('phone swipes turn at least one card within 105px, drag right moves cards right, and flick velocity eases continuously to auto-spin', () => {
  const cardStep = TAU / phone.count;
  assert.ok(pxToSpin(105, phone, true) >= cardStep, 'dragging right advances positive angle by at least one card');
  assert.ok(Math.abs(pxToSpin(105, phone, true)) > Math.abs(pxToSpin(105, phone, false)));

  for (const startVel of [-4.0, 3.0]) {
    let vel = startVel;
    let maxStep = 0;
    let prev = vel;
    for (let i = 0; i < 180; i++) {
      vel = stepSpinVelocity(vel, 1 / 60);
      maxStep = Math.max(maxStep, Math.abs(vel - prev));
      if (startVel < 0) assert.ok(vel >= prev && vel <= -AUTO_SPIN + 1e-6);
      else assert.ok(vel <= prev && vel >= -AUTO_SPIN - 1e-6);
      prev = vel;
    }
    assert.ok(maxStep < 0.25, `smooth velocity change ${maxStep}`);
    assert.ok(Math.abs(vel - -AUTO_SPIN) < 0.02, `settled near auto-spin: ${vel}`);
  }
});
