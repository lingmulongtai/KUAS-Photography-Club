import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { depthOf } from '../src/lib/thumbs.ts';
import { createPhoto3d } from '../src/scripts/photo-3d.ts';

class FakeEl extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.style = { opacity: '', touchAction: '', pointerEvents: '' };
    this.children = [];
    this.parentNode = null;
    this.textContent = '';
    this.ops = [];
    this.pointerCalls = [];
    this.rect = { left: 100, top: 50, width: 200, height: 100 };
    this.dataset = new Proxy({}, {
      get: (_, key) => this.attrs.get(`data-${String(key)}`),
      set: (_, key, val) => { this.attrs.set(`data-${String(key)}`, String(val)); return true; },
      deleteProperty: (_, key) => { this.attrs.delete(`data-${String(key)}`); return true; },
    });
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    this.ops.push(['set', name, String(value)]);
  }
  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }
  removeAttribute(name) {
    this.attrs.delete(name);
    this.ops.push(['remove', name]);
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  setPointer(x, y) {
    this.pointerCalls.push(x === null ? [null] : [x, y]);
  }
}

function createHarness(options = {}) {
  const created = [];
  const ownerDocument = {
    createElement(tag) {
      const node = new FakeEl(tag);
      created.push(node);
      return node;
    },
  };
  const stage = new FakeEl('div');
  stage.ownerDocument = ownerDocument;
  const img = new FakeEl('img');
  const button = new FakeEl('button');
  const status = new FakeEl('span');
  const text = { loading: '3Dを準備中…', failed: 'この端末ではこの写真を3Dで表示できません' };

  let lastConfig = null;
  let defineCount = 0;
  let loadCalls = 0;
  const defaultMod = {
    configure(cfg) { lastConfig = cfg; },
    defineImgAutoParallax() { defineCount++; },
  };
  const load = options.load ?? (async () => {
    loadCalls++;
    return defaultMod;
  });

  const api = createPhoto3d({ stage, img, button, status, text, load });
  return {
    api, stage, img, button, status, text, created,
    get lastConfig() { return lastConfig; },
    get defineCount() { return defineCount; },
    get loadCalls() { return loadCalls; },
    defaultMod,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('depthOf resolves generated maps and returns empty string on misses or samples', () => {
  assert.equal(depthOf('/images/logo.png'), '');
  assert.equal(depthOf('/photos/samples/01.jpg'), '');
  assert.equal(depthOf('/photos/nonexistent-roll/01.jpg'), '');

  const depthRoot = join(process.cwd(), 'public', 'depth');
  if (existsSync(depthRoot)) {
    for (const slug of readdirSync(depthRoot).sort()) {
      const dir = join(depthRoot, slug);
      if (!statSync(dir).isDirectory()) continue;
      const png = readdirSync(dir).find((f) => f.endsWith('.png'));
      if (png) {
        const base = png.slice(0, -4);
        assert.equal(depthOf(`/photos/${slug}/${base}.jpg`), `/depth/${slug}/${base}.png`);
        break;
      }
    }
  }
});

test('every file in public/depth corresponds to a non-sample source photo', () => {
  const depthRoot = join(process.cwd(), 'public', 'depth');
  const photosRoot = join(process.cwd(), 'public', 'photos');
  if (!existsSync(depthRoot)) return;
  for (const slug of readdirSync(depthRoot)) {
    assert.notEqual(slug, 'samples', 'samples must not have depth maps');
    const dir = join(depthRoot, slug);
    assert.ok(statSync(dir).isDirectory(), `unexpected file in public/depth: ${slug}`);
    for (const file of readdirSync(dir)) {
      assert.ok(file.endsWith('.png'), `unexpected non-PNG in public/depth/${slug}: ${file}`);
      const photo = join(photosRoot, slug, `${file.slice(0, -4)}.jpg`);
      assert.ok(existsSync(photo), `orphan depth map without source photo: public/depth/${slug}/${file}`);
    }
  }
});

test('createPhoto3d loads lazily, requests gyro permission in click tick, and reveals only on ready', async () => {
  const gate = deferred();
  let permissionCalled = false;
  const prevGyro = globalThis.DeviceOrientationEvent;
  globalThis.DeviceOrientationEvent = {
    requestPermission() {
      permissionCalled = true;
      return Promise.reject(new Error('denied'));
    },
  };
  try {
    let modRef;
    const h = createHarness({
      load: async () => {
        await gate.promise;
        return modRef;
      },
    });
    modRef = h.defaultMod;

    // Navigation while off must not load the library.
    h.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
    assert.equal(h.button.getAttribute('aria-pressed'), 'false');
    assert.equal(h.stage.children.length, 0);

    // Click triggers gyro permission synchronously before load resolves.
    h.button.dispatchEvent(new Event('click'));
    assert.equal(permissionCalled, true, 'DeviceOrientationEvent.requestPermission must run in click tick');
    assert.equal(h.button.getAttribute('aria-pressed'), 'true');
    assert.equal(h.stage.style.touchAction, 'pan-y');
    assert.equal(h.status.textContent, h.text.loading);
    assert.equal(h.img.style.opacity, '');

    gate.resolve();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(h.defineCount, 1);
    assert.equal(h.lastConfig.cacheModel, 'cache-api');
    assert.equal(h.lastConfig.cacheDepthMap, 'indexeddb');
    assert.equal(h.stage.children.length, 1);

    const el = h.stage.children[0];
    assert.equal(el.tagName, 'IMG-AUTO-PARALLAX');
    assert.equal(el.getAttribute('alt'), '');
    assert.equal(el.getAttribute('aria-hidden'), 'true');
    assert.equal(el.getAttribute('strength'), '0.04');
    assert.equal(el.getAttribute('focus-blur'), '0.35');
    assert.equal(el.getAttribute('trigger'), 'hover gyro');
    assert.equal(el.getAttribute('src'), '/photos/roll/01.jpg');
    assert.equal(el.getAttribute('src-depth'), '/depth/roll/01.png');
    assert.equal(el.style.objectFit, 'contain');
    // Original image stays visible until parallax-ready fires.
    assert.equal(h.img.style.opacity, '');

    el.dataset.state = 'ready';
    el.dispatchEvent(new Event('parallax-ready'));
    assert.equal(h.img.style.opacity, '0');
    assert.equal(el.style.opacity, '1');
    assert.equal(h.status.textContent, '');
  } finally {
    if (prevGyro === undefined) delete globalThis.DeviceOrientationEvent;
    else globalThis.DeviceOrientationEvent = prevGyro;
  }
});

test('createPhoto3d sets src before src-depth, reuses one element, and scopes progress to no-map photos', async () => {
  const h = createHarness();
  h.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  h.button.dispatchEvent(new Event('click'));
  await new Promise((r) => setTimeout(r, 0));

  const el = h.stage.children[0];
  el.dataset.state = 'ready';
  el.dispatchEvent(new Event('parallax-ready'));

  // Navigate to a second photo with a map.
  el.ops.length = 0;
  h.api.show('/photos/roll/02.jpg', '/depth/roll/02.png');
  assert.equal(h.stage.children.length, 1, 'must reuse the single element');
  assert.deepEqual(el.ops, [
    ['set', 'src', '/photos/roll/02.jpg'],
    ['set', 'src-depth', '/depth/roll/02.png'],
  ]);
  assert.equal(h.img.style.opacity, '', 'plain photo must be visible while next photo loads');
  assert.equal(h.status.textContent, h.text.loading);

  // Progress percent is ignored when the current photo has a precompiled map.
  h.lastConfig.onProgress({ url: 'model.onnx', loaded: 50, total: 100 });
  assert.equal(h.status.textContent, h.text.loading);

  // Navigate to a photo without a depth map.
  el.ops.length = 0;
  h.api.show('/photos/roll/03.jpg', '');
  assert.deepEqual(el.ops, [
    ['set', 'src', '/photos/roll/03.jpg'],
    ['remove', 'src-depth'],
  ]);
  h.lastConfig.onProgress({ url: 'model.onnx', loaded: 42, total: 100 });
  assert.equal(h.status.textContent, '3Dを準備中… 42%');

  el.dataset.state = 'ready';
  el.dispatchEvent(new Event('parallax-ready'));
  assert.equal(h.status.textContent, '');
  assert.equal(h.img.style.opacity, '0');
});

test('createPhoto3d handles errors, already-unsupported navigation, and recovery', async () => {
  const h = createHarness();
  h.api.show('/photos/roll/01.jpg', '');
  h.button.dispatchEvent(new Event('click'));
  await new Promise((r) => setTimeout(r, 0));

  const el = h.stage.children[0];
  el.dataset.state = 'unsupported';
  el.dispatchEvent(new Event('parallax-error'));
  assert.equal(h.img.style.opacity, '');
  assert.equal(h.status.textContent, h.text.failed);
  assert.equal(h.api.showing, false); // swiping must still change photos

  // Moving to another no-map photo while state stays 'unsupported' must not stay stuck on loading.
  h.api.show('/photos/roll/02.jpg', '');
  assert.equal(h.status.textContent, h.text.failed);
  assert.equal(h.img.style.opacity, '');

  // Moving to a photo with a depth map recovers.
  el.dataset.state = 'loading';
  h.api.show('/photos/roll/03.jpg', '/depth/roll/03.png');
  assert.equal(h.status.textContent, h.text.loading);
  el.dataset.state = 'ready';
  el.dispatchEvent(new Event('parallax-ready'));
  assert.equal(h.status.textContent, '');
  assert.equal(h.img.style.opacity, '0');
});

test('createPhoto3d handles import rejection and async races on stop/toggle/navigate', async () => {
  // 1. Import rejection shows failure and keeps plain photo visible.
  const failing = createHarness({ load: async () => { throw new Error('offline'); } });
  failing.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  failing.button.dispatchEvent(new Event('click'));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(failing.status.textContent, failing.text.failed);
  assert.equal(failing.img.style.opacity, '');

  // 2. Closing while import is pending must never mount an orphan element.
  const gate1 = deferred();
  const h = createHarness({ load: () => gate1.promise });
  h.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  h.button.dispatchEvent(new Event('click'));
  h.api.stop();
  gate1.resolve(h.defaultMod);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.button.getAttribute('aria-pressed'), 'false');
  assert.equal(h.stage.children.length, 0);
  assert.equal(h.status.textContent, '');

  // 3. Navigating while import is pending mounts the latest photo.
  const gate2 = deferred();
  const h2 = createHarness({ load: () => gate2.promise });
  h2.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  h2.button.dispatchEvent(new Event('click'));
  h2.api.show('/photos/roll/02.jpg', '/depth/roll/02.png');
  gate2.resolve(h2.defaultMod);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h2.stage.children.length, 1);
  assert.equal(h2.stage.children[0].getAttribute('src'), '/photos/roll/02.jpg');
  assert.equal(h2.stage.children[0].getAttribute('src-depth'), '/depth/roll/02.png');

  // 4. Rapid on/off/on mounts only one element.
  const gates = [deferred(), deferred()];
  let n = 0;
  const h3 = createHarness({ load: () => gates[n++].promise });
  h3.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  h3.button.dispatchEvent(new Event('click')); // on #1
  h3.button.dispatchEvent(new Event('click')); // off
  h3.button.dispatchEvent(new Event('click')); // on #2
  gates[0].resolve(h3.defaultMod);
  gates[1].resolve(h3.defaultMod);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h3.stage.children.length, 1);
  h3.api.stop();
  assert.equal(h3.stage.children.length, 0);
  assert.equal(h3.stage.style.touchAction, '');
});

test('createPhoto3d steers touch drags via setPointer and releases on pointerup/cancel', async () => {
  const h = createHarness();
  h.api.show('/photos/roll/01.jpg', '/depth/roll/01.png');
  h.button.dispatchEvent(new Event('click'));
  await new Promise((r) => setTimeout(r, 0));
  const el = h.stage.children[0];

  const ptr = (type, props) => Object.assign(new Event(type), props);
  // Mouse events are ignored by manual touch steering.
  h.stage.dispatchEvent(ptr('pointerdown', { pointerType: 'mouse', pointerId: 1, clientX: 200, clientY: 100 }));
  assert.equal(el.pointerCalls.length, 0);

  // Touch drag steers (-1..1) and releases with null.
  h.stage.dispatchEvent(ptr('pointerdown', { pointerType: 'touch', pointerId: 2, clientX: 100, clientY: 50 }));
  h.stage.dispatchEvent(ptr('pointermove', { pointerType: 'touch', pointerId: 2, clientX: 300, clientY: 150 }));
  assert.equal(el.getAttribute('trigger'), 'hover'); // tilt must not fight the finger
  h.stage.dispatchEvent(ptr('pointerup', { pointerType: 'touch', pointerId: 2 }));
  assert.equal(el.getAttribute('trigger'), 'hover gyro');
  assert.deepEqual(el.pointerCalls, [
    [-1, -1],
    [1, 1],
    [null],
  ]);
});
