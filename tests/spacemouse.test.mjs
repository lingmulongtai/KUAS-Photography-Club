import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  capMagnitude,
  createSpaceMouseInput,
  isSpaceMouseGamepad,
  parseHidDescriptorLayout,
  parseHidReport,
  rawAxesToCap,
  readSpaceMouseGamepad,
  selectBestHidDevice,
  shapeAxis,
  shapeCap,
  smoothCap,
  zeroCap,
} from '../src/scripts/hero/spacemouse-input.ts';
import {
  DEFAULT_SPACEMOUSE_SETTINGS,
  WORLD_BOUNDS,
  cameraUpVector,
  findGroundPivot,
  recenterThreshold,
  stepSpaceMouseCamera,
  viewForward,
} from '../src/scripts/hero/spacemouse-camera.ts';

function int16View(values) {
  const buf = new ArrayBuffer(values.length * 2);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setInt16(i * 2, v, true));
  return view;
}

test('parseHidDescriptorLayout parses split, combined, and custom-range descriptors', () => {
  const splitCollections = [
    {
      usagePage: 0x01,
      usage: 0x08,
      inputReports: [
        {
          reportId: 1,
          items: [
            { reportCount: 3, reportSize: 16, logicalMinimum: -350, logicalMaximum: 350, usages: [0x00010030, 0x00010031, 0x00010032] },
          ],
        },
        {
          reportId: 2,
          items: [
            { reportCount: 3, reportSize: 16, logicalMinimum: -350, logicalMaximum: 350, usages: [0x00010033, 0x00010034, 0x00010035] },
          ],
        },
        {
          reportId: 3,
          items: [
            { reportCount: 2, reportSize: 1, usageMinimum: 0x00090001, usageMaximum: 0x00090002 },
            { isConstant: true, reportCount: 6, reportSize: 1 },
          ],
        },
      ],
    },
  ];
  const split = parseHidDescriptorLayout(splitCollections);
  assert.ok(split);
  assert.equal(split.axes.tx?.reportId, 1);
  assert.equal(split.axes.tz?.byteOffset, 4);
  assert.equal(split.axes.rx?.reportId, 2);
  assert.equal(split.axes.rz?.byteOffset, 4);
  assert.equal(split.buttons?.reportId, 3);
  assert.equal(split.buttons?.byteLength, 1);

  const combinedCollections = [
    {
      usagePage: 0x01,
      usage: 0x08,
      inputReports: [
        {
          reportId: 1,
          items: [
            {
              reportCount: 6,
              reportSize: 16,
              logicalMinimum: -500,
              logicalMaximum: 500,
              usageMinimum: 0x00010030,
              usageMaximum: 0x00010035,
            },
          ],
        },
      ],
    },
  ];
  const combined = parseHidDescriptorLayout(combinedCollections);
  assert.ok(combined);
  assert.equal(combined.axes.rz?.reportId, 1);
  assert.equal(combined.axes.rz?.byteOffset, 10);
  assert.equal(combined.axes.tx?.scale, 500);

  const state = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, buttons: 0, hasMotion: false, hasButtons: false };
  parseHidReport(1, int16View([250, -500, 0, 125, -250, 500]), state, combined);
  assert.equal(state.hasMotion, true);
  assert.ok(Math.abs(state.tx - 0.5) < 1e-6);
  assert.ok(Math.abs(state.ty - -1) < 1e-6);
  assert.ok(Math.abs(state.rz - 1) < 1e-6);
});

test('selectBestHidDevice prefers Multi-axis Controller collection over sibling Universal Receiver interfaces', () => {
  const keyboardInterface = {
    opened: false,
    vendorId: 0x256f,
    productId: 0xc652,
    collections: [{ usagePage: 0x01, usage: 0x06, inputReports: [] }],
  };
  const spaceMouseInterface = {
    opened: false,
    vendorId: 0x256f,
    productId: 0xc652,
    collections: [
      {
        usagePage: 0x01,
        usage: 0x08,
        inputReports: [
          {
            reportId: 1,
            items: [{ reportCount: 6, reportSize: 16, usageMinimum: 0x00010030, usageMaximum: 0x00010035 }],
          },
        ],
      },
    ],
  };
  assert.equal(selectBestHidDevice([keyboardInterface, spaceMouseInterface]), spaceMouseInterface);
});

test('parseHidReport fallback handles 6-byte split, 12-byte combined, buttons, and truncated buffers safely', () => {
  const state = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, buttons: 0, hasMotion: false, hasButtons: false };

  parseHidReport(1, int16View([350, -175, 0]), state);
  assert.equal(state.hasMotion, true);
  assert.ok(Math.abs(state.tx - 1) < 1e-6);
  assert.ok(Math.abs(state.ty - -0.5) < 1e-6);
  assert.equal(state.tz, 0);

  parseHidReport(2, int16View([-350, 175, 350]), state);
  assert.equal(state.hasMotion, true);
  assert.ok(Math.abs(state.rx - -1) < 1e-6);
  assert.ok(Math.abs(state.ry - 0.5) < 1e-6);
  assert.ok(Math.abs(state.rz - 1) < 1e-6);
  // Split packet preserves prior translation values
  assert.ok(Math.abs(state.tx - 1) < 1e-6);

  parseHidReport(1, int16View([-350, 350, -175, 175, -350, -175]), state);
  assert.ok(Math.abs(state.tx - -1) < 1e-6);
  assert.ok(Math.abs(state.tz - -0.5) < 1e-6);
  assert.ok(Math.abs(state.rz - -0.5) < 1e-6);

  parseHidReport(3, new DataView(new Uint8Array([0x03]).buffer), state);
  assert.equal(state.hasButtons, true);
  assert.equal(state.buttons, 3);

  // Truncated / unknown packet never throws or produces NaN
  parseHidReport(1, new DataView(new Uint8Array([1, 2]).buffer), state);
  parseHidReport(99, new DataView(new ArrayBuffer(0)), state);
  assert.equal(state.hasMotion, false);
  assert.ok(Number.isFinite(state.tx) && Number.isFinite(state.rz));
});

test('rawAxesToCap sign conventions, shaping curve, dominant filter, and smoothing', () => {
  const cap = rawAxesToCap({ tx: 0.4, ty: -0.6, tz: -0.8, rx: 0.5, ry: -0.3, rz: 0.9 });
  assert.deepEqual(cap, {
    right: 0.4,
    forward: 0.6,
    up: 0.8,
    tiltUp: 0.5,
    rollRight: 0.3,
    twistRight: 0.9,
  });

  assert.equal(shapeAxis(0.05), 0);
  assert.equal(shapeAxis(-0.05), 0);
  assert.equal(shapeAxis(NaN), 0);
  assert.ok(Math.abs(shapeAxis(-0.5) + shapeAxis(0.5)) < 1e-12);
  assert.ok(shapeAxis(1) <= 1 && shapeAxis(1) > 0.99);

  const dom = shapeCap(
    { right: 0.2, forward: 0.9, up: 0.1, tiltUp: 0, rollRight: 0, twistRight: -0.25 },
    { dominant: true },
  );
  assert.ok(dom.forward > 0.7);
  assert.equal(dom.right, 0);
  assert.equal(dom.up, 0);
  assert.equal(dom.twistRight, 0);

  // Smoothing: attack reaches higher fraction in dt than release decays
  const target = { ...zeroCap(), forward: 1 };
  const attacked = smoothCap(zeroCap(), target, 0.05, false);
  const released = smoothCap(target, zeroCap(), 0.05, false);
  assert.ok(attacked.forward > 1 - released.forward);

  // Reduced motion snaps immediately with zero coasting
  assert.deepEqual(smoothCap(target, zeroCap(), 0.016, true), zeroCap());

  // Very tiny residual snaps to exact 0 on release
  const tiny = smoothCap({ ...zeroCap(), right: 1e-5 }, zeroCap(), 0.05, false);
  assert.equal(tiny.right, 0);
  assert.equal(capMagnitude(tiny), 0);
});

test('Gamepad API filters 3Dconnexion devices and WebHID suppresses Gamepad double-reading', async (t) => {
  assert.equal(isSpaceMouseGamepad({ id: '3Dconnexion SpaceMouse Compact (STANDARD GAMEPAD Vendor: 256f Product: c635)', axes: [0, 0, 0, 0, 0, 0] }), true);
  assert.equal(isSpaceMouseGamepad({ id: 'SpaceNavigator (Vendor: 046d Product: c626)', axes: [0, 0, 0, 0, 0, 0] }), true);
  assert.equal(isSpaceMouseGamepad({ id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', axes: [0, 0, 0, 0] }), false);
  assert.equal(isSpaceMouseGamepad({ id: 'Sony DualSense Controller', axes: [0, 0, 0, 0, 0, 0] }), false);

  const rawGp = readSpaceMouseGamepad({
    id: '3Dconnexion SpaceMouse',
    axes: [175, -350, 0, 0, 0, 70],
    buttons: [{ pressed: false }, { pressed: true }],
  });
  assert.ok(Math.abs(rawGp.axes.tx - 0.5) < 1e-6);
  assert.ok(Math.abs(rawGp.axes.ty - -1) < 1e-6);
  assert.ok(Math.abs(rawGp.axes.rz - 0.2) < 1e-6);
  assert.equal(rawGp.buttons, 2);

  const oldNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldWin = globalThis.window;
  const oldDoc = globalThis.document;
  const winListeners = new Map();
  const docListeners = new Map();
  const docObj = { hidden: false, addEventListener: (k, cb) => docListeners.set(k, cb), removeEventListener: (k) => docListeners.delete(k) };
  globalThis.window = { addEventListener: (k, cb) => winListeners.set(k, cb), removeEventListener: (k) => winListeners.delete(k) };
  globalThis.document = docObj;

  const devListeners = new Map();
  const fakeDevice = {
    opened: false,
    vendorId: 0x256f,
    productId: 0xc635,
    productName: 'SpaceMouse Compact',
    collections: [{ usagePage: 0x01, usage: 0x08, inputReports: [] }],
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    addEventListener(type, cb) { devListeners.set(type, cb); },
    removeEventListener(type) { devListeners.delete(type); },
  };
  let gpState = {
    id: '3Dconnexion SpaceMouse Compact',
    axes: [1, 0, 0, 0, 0, 0],
    buttons: [{ pressed: false }],
    connected: true,
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      hid: {
        async getDevices() { return []; },
        async requestDevice() { return [fakeDevice]; },
        addEventListener() {},
        removeEventListener() {},
      },
      getGamepads: () => [gpState],
    },
  });
  t.after(() => {
    if (oldNavDesc) Object.defineProperty(globalThis, 'navigator', oldNavDesc);
    globalThis.window = oldWin;
    globalThis.document = oldDoc;
  });

  const pressedButtons = [];
  const input = createSpaceMouseInput({ onButton: (b) => pressedButtons.push(b) });

  // Before WebHID connect, Gamepad fallback reads +X
  let res = input.poll(0.05, { now: 100, reducedMotion: true });
  assert.equal(input.getStatus().transport, 'gamepad');
  assert.ok(res.cap.right > 0.9);

  // Connect WebHID -> takes priority over Gamepad (no +1 from gamepad!)
  const ok = await input.connect();
  assert.equal(ok, true);
  assert.equal(input.getStatus().transport, 'webhid');
  res = input.poll(0.05, { now: 150, reducedMotion: true });
  assert.equal(res.cap.right, 0);

  // Button rising edge fires once per press
  devListeners.get('inputreport')({ reportId: 3, data: new DataView(new Uint8Array([0x01]).buffer) });
  input.poll(0.016, { now: 200, reducedMotion: true });
  input.poll(0.016, { now: 220, reducedMotion: true });
  assert.deepEqual(pressedButtons, [0]);

  // Motion via WebHID, then watchdog zeroes after > 350ms without reports
  const reportTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
  devListeners.get('inputreport')({ reportId: 1, data: int16View([0, -350, 0, 0, 0, 0]) });
  res = input.poll(0.016, { now: reportTime + 10, reducedMotion: true });
  assert.ok(res.cap.forward > 0.9);
  res = input.poll(0.016, { now: reportTime + 500, reducedMotion: true });
  assert.equal(res.cap.forward, 0);

  // Blur immediately zeroes motion
  devListeners.get('inputreport')({ reportId: 1, data: int16View([350, 0, 0, 0, 0, 0]) });
  input.poll(0.016, { now: reportTime + 520, reducedMotion: true });
  winListeners.get('blur')();
  assert.equal(input.getStatus().active, false);

  // Visibility hidden immediately zeroes motion
  devListeners.get('inputreport')({ reportId: 1, data: int16View([350, 0, 0, 0, 0, 0]) });
  docObj.hidden = true;
  docListeners.get('visibilitychange')();
  assert.equal(input.getStatus().active, false);
  input.destroy();
});

test('findGroundPivot locates flat and sloped terrain intersections and handles level/upward pitch', () => {
  const flatGround = () => 50;
  const hit = findGroundPivot({ x: 0, y: 250, z: 0 }, 0, -30, flatGround);
  assert.equal(hit.hit, true);
  // Distance along -30 deg ray from y=250 to y=50 is (250 - 50) / sin(30°) = 400m
  assert.ok(Math.abs(hit.dist - 400) < 0.5);
  assert.ok(Math.abs(hit.y - 50) < 0.5);

  const slopedGround = (_x, z) => 40 + Math.max(0, -z) * 0.25;
  const hillHit = findGroundPivot({ x: 0, y: 300, z: 0 }, 0, -25, slopedGround);
  assert.equal(hillHit.hit, true);
  assert.ok(Math.abs(hillHit.y - slopedGround(hillHit.x, hillHit.z)) < 1);

  const upView = findGroundPivot({ x: 0, y: 300, z: 0 }, 45, 10, flatGround);
  assert.equal(upView.hit, false);
  assert.ok(Number.isFinite(upView.dist) && upView.dist > 0);
});

test('stepSpaceMouseCamera implements Google Earth Pro Earth pivot vs Drone flight, direction, altitude speed, and horizon lock', () => {
  const flatGround = () => 40;

  // 1. Earth mode horizontal pan maintains altitude parallel to ground
  const panPose = { x: 0, y: 340, z: 0, yaw: 0, pitch: -35, roll: 0 };
  stepSpaceMouseCamera(panPose, { ...zeroCap(), forward: 1, right: 0.5 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  assert.equal(panPose.y, 340);
  assert.ok(panPose.z < 0);
  assert.ok(panPose.x > 0);

  // 2. Earth mode zoom moves along view ray keeping pivot target aligned
  const zoomPose = { x: 0, y: 440, z: 500, yaw: 30, pitch: -35, roll: 0 };
  const pivotBefore = findGroundPivot(zoomPose, zoomPose.yaw, zoomPose.pitch, flatGround);
  stepSpaceMouseCamera(zoomPose, { ...zeroCap(), up: -0.7 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  const pivotAfterZoom = findGroundPivot(zoomPose, zoomPose.yaw, zoomPose.pitch, flatGround);
  assert.ok(pivotAfterZoom.dist < pivotBefore.dist);
  assert.ok(Math.hypot(pivotAfterZoom.x - pivotBefore.x, pivotAfterZoom.z - pivotBefore.z) < 0.5);

  // 3. Earth mode twist orbits around ground pivot without drifting the ground target
  const orbitPose = { x: 100, y: 440, z: 200, yaw: 10, pitch: -40, roll: 0 };
  const orbitTargetBefore = findGroundPivot(orbitPose, orbitPose.yaw, orbitPose.pitch, flatGround);
  stepSpaceMouseCamera(orbitPose, { ...zeroCap(), twistRight: 0.8 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  const orbitTargetAfter = findGroundPivot(orbitPose, orbitPose.yaw, orbitPose.pitch, flatGround);
  assert.ok(orbitPose.yaw > 10);
  assert.ok(Math.hypot(orbitPose.x - 100, orbitPose.z - 200) > 1);
  assert.ok(Math.hypot(orbitTargetAfter.x - orbitTargetBefore.x, orbitTargetAfter.z - orbitTargetBefore.z) < 0.75);

  // 4. Earth mode tilt clears ground + 25m even when pitching down/up steeply
  const lowTiltPose = { x: 0, y: 70, z: 0, yaw: 0, pitch: -15, roll: 0 };
  stepSpaceMouseCamera(lowTiltPose, { ...zeroCap(), tiltUp: 1 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  assert.ok(lowTiltPose.y >= flatGround() + WORLD_BOUNDS.minAgl);

  // 5. Drone mode rotates in place without moving position, and adjusts vertical altitude on up
  const droneSettings = { ...DEFAULT_SPACEMOUSE_SETTINGS, mode: 'drone' };
  const dronePose = { x: 100, y: 440, z: 200, yaw: 10, pitch: -40, roll: 0 };
  stepSpaceMouseCamera(dronePose, { ...zeroCap(), twistRight: 0.8, tiltUp: 0.5 }, 0.1, droneSettings, flatGround);
  assert.equal(dronePose.x, 100);
  assert.equal(dronePose.y, 440);
  assert.equal(dronePose.z, 200);
  assert.ok(dronePose.yaw > 10 && dronePose.pitch > -40);
  stepSpaceMouseCamera(dronePose, { ...zeroCap(), up: 1 }, 0.1, droneSettings, flatGround);
  assert.ok(dronePose.y > 440);

  // 6. Altitude-scaled speed: high altitude travels significantly faster than low altitude
  const lowPos = { x: 0, y: 70, z: 0, yaw: 0, pitch: -30, roll: 0 };
  const highPos = { x: 0, y: 2040, z: 0, yaw: 0, pitch: -30, roll: 0 };
  stepSpaceMouseCamera(lowPos, { ...zeroCap(), forward: 1 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  stepSpaceMouseCamera(highPos, { ...zeroCap(), forward: 1 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  assert.ok(Math.abs(highPos.z) > Math.abs(lowPos.z) * 10);

  // 7. Grab direction cleanly reverses Camera direction
  const camPose = { x: 0, y: 340, z: 0, yaw: 0, pitch: -30, roll: 0 };
  const grabPose = { ...camPose };
  stepSpaceMouseCamera(camPose, { ...zeroCap(), forward: 1, up: -0.5, twistRight: 0.6 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  stepSpaceMouseCamera(grabPose, { ...zeroCap(), forward: 1, up: -0.5, twistRight: 0.6 }, 0.1, { ...DEFAULT_SPACEMOUSE_SETTINGS, direction: 'grab' }, flatGround);
  assert.ok(camPose.z < 0 && grabPose.z > 0);
  assert.ok(camPose.yaw > 0 && grabPose.yaw < 0);
  assert.ok(camPose.y < 340 && grabPose.y > 340);

  // 8. Horizon lock decays roll to 0; unlocked roll stays bounded and up vector stays orthogonal & unit-length
  const locked = { x: 0, y: 340, z: 0, yaw: 25, pitch: -20, roll: 12 };
  stepSpaceMouseCamera(locked, { ...zeroCap(), rollRight: 1 }, 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround);
  assert.ok(locked.roll < 12);
  stepSpaceMouseCamera(locked, zeroCap(), 0.1, DEFAULT_SPACEMOUSE_SETTINGS, flatGround, true);
  assert.equal(locked.roll, 0);

  const unlocked = { x: 0, y: 340, z: 0, yaw: 25, pitch: -20, roll: 0 };
  for (let i = 0; i < 30; i++) {
    stepSpaceMouseCamera(unlocked, { ...zeroCap(), rollRight: 1 }, 0.1, { ...DEFAULT_SPACEMOUSE_SETTINGS, horizonLock: false }, flatGround);
  }
  assert.equal(unlocked.roll, 35);
  const f = viewForward(unlocked.yaw, unlocked.pitch);
  const u = cameraUpVector(unlocked.yaw, unlocked.pitch, unlocked.roll);
  const len = Math.hypot(u.x, u.y, u.z);
  const dot = f.x * u.x + f.y * u.y + f.z * u.z;
  assert.ok(Math.abs(len - 1) < 1e-10);
  assert.ok(Math.abs(dot) < 1e-10);

  // 9. World bounds & finite guarantees under extreme deltas, plus custom expanded Kansai bounds
  const edge = { x: 12490, y: 2990, z: 19490, yaw: 0, pitch: -45, roll: 0 };
  stepSpaceMouseCamera(edge, { right: 1, forward: -1, up: 1, tiltUp: -1, rollRight: 1, twistRight: 1 }, 999, { ...DEFAULT_SPACEMOUSE_SETTINGS, speed: 99, horizonLock: false }, () => 500);
  assert.ok(edge.x <= WORLD_BOUNDS.maxX && edge.x >= WORLD_BOUNDS.minX);
  assert.ok(edge.z <= WORLD_BOUNDS.maxZ && edge.z >= WORLD_BOUNDS.minZ);
  assert.ok(edge.y <= WORLD_BOUNDS.maxY && edge.y >= 500 + WORLD_BOUNDS.minAgl);
  assert.ok(Number.isFinite(edge.yaw) && Number.isFinite(edge.pitch) && Number.isFinite(edge.roll));
  assert.ok(recenterThreshold(2000) >= 2400 && recenterThreshold(50) === 600);

  const kansaiBounds = [-50000, -40000, 50000, 40000];
  const kansaiPose = { x: 48000, y: 1200, z: 38000, yaw: 90, pitch: -30, roll: 0 };
  stepSpaceMouseCamera(kansaiPose, { ...zeroCap(), forward: 1, right: 1 }, 5, { ...DEFAULT_SPACEMOUSE_SETTINGS, speed: 3 }, () => 20, false, kansaiBounds);
  assert.ok(kansaiPose.x > WORLD_BOUNDS.maxX && kansaiPose.x <= kansaiBounds[2] - 500);
  assert.ok(kansaiPose.z > WORLD_BOUNDS.maxZ && kansaiPose.z <= kansaiBounds[3] - 500);
});
