import assert from 'node:assert/strict';
import test from 'node:test';
import { createMinimalFullscreenSync } from '../src/scripts/hero/minimal-fullscreen.ts';

function createMockFullscreenDoc(opts = {}) {
  const listeners = new Map();
  let fullscreenElement = opts.initialFullscreenElement ?? null;
  let requestCalls = 0;
  let exitCalls = 0;

  const doc = {
    get fullscreenElement() {
      return fullscreenElement;
    },
    documentElement: opts.noRequestFullscreen
      ? {}
      : {
          requestFullscreen() {
            requestCalls++;
            if (opts.rejectRequest) {
              return Promise.reject(new Error('NotAllowedError'));
            }
            fullscreenElement = doc.documentElement;
            doc.dispatch('fullscreenchange');
            return Promise.resolve();
          },
        },
    exitFullscreen() {
      exitCalls++;
      fullscreenElement = null;
      doc.dispatch('fullscreenchange');
      return Promise.resolve();
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
    simulateExternalExit() {
      fullscreenElement = null;
      doc.dispatch('fullscreenchange');
    },
    get counts() {
      return { requestCalls, exitCalls };
    },
  };

  return doc;
}

test('entering minimal mode via user gesture requests fullscreen and leaving exits it', () => {
  const doc = createMockFullscreenDoc();
  let minimal = false;
  let externalExits = 0;
  const sync = createMinimalFullscreenSync({
    doc,
    isMinimalActive: () => minimal,
    onExternalExit: () => {
      externalExits++;
      minimal = false;
    },
  });

  minimal = true;
  sync.sync(true, true);
  assert.equal(doc.counts.requestCalls, 1);
  assert.equal(sync.isFullscreenOwned(), true);
  assert.equal(externalExits, 0);

  minimal = false;
  sync.sync(false);
  assert.equal(doc.counts.exitCalls, 1);
  assert.equal(sync.isFullscreenOwned(), false);
  assert.equal(externalExits, 0);
  sync.destroy();
});

test('requestFullscreen is never called outside a user gesture', () => {
  const doc = createMockFullscreenDoc();
  let minimal = true;
  const sync = createMinimalFullscreenSync({
    doc,
    isMinimalActive: () => minimal,
    onExternalExit: () => { minimal = false; },
  });

  sync.sync(true, false);
  assert.equal(doc.counts.requestCalls, 0);
  assert.equal(sync.isFullscreenOwned(), false);
  sync.destroy();
});

test('external fullscreen exit (Esc / system UI) leaves minimal mode cleanly', () => {
  const doc = createMockFullscreenDoc();
  let minimal = false;
  let externalExits = 0;
  const sync = createMinimalFullscreenSync({
    doc,
    isMinimalActive: () => minimal,
    onExternalExit: () => {
      externalExits++;
      minimal = false;
      sync.sync(false);
    },
  });

  minimal = true;
  sync.sync(true, true);
  assert.equal(doc.counts.requestCalls, 1);

  doc.simulateExternalExit();
  assert.equal(externalExits, 1);
  assert.equal(minimal, false);
  assert.equal(doc.counts.exitCalls, 0);
  assert.equal(sync.isFullscreenOwned(), false);
  sync.destroy();
});

test('missing or rejected requestFullscreen (e.g. iPhone Safari) degrades to minimal mode without errors', async () => {
  const unsupportedDoc = createMockFullscreenDoc({ noRequestFullscreen: true });
  let minimal = true;
  const syncUnsupported = createMinimalFullscreenSync({
    doc: unsupportedDoc,
    isMinimalActive: () => minimal,
    onExternalExit: () => { minimal = false; },
  });
  syncUnsupported.sync(true, true);
  assert.equal(syncUnsupported.isFullscreenOwned(), false);
  minimal = false;
  syncUnsupported.sync(false);
  assert.equal(unsupportedDoc.counts.exitCalls, 0);
  syncUnsupported.destroy();

  const rejectedDoc = createMockFullscreenDoc({ rejectRequest: true });
  minimal = true;
  const syncRejected = createMinimalFullscreenSync({
    doc: rejectedDoc,
    isMinimalActive: () => minimal,
    onExternalExit: () => { minimal = false; },
  });
  syncRejected.sync(true, true);
  await Promise.resolve();
  assert.equal(rejectedDoc.counts.requestCalls, 1);
  assert.equal(syncRejected.isFullscreenOwned(), false);
  minimal = false;
  syncRejected.sync(false);
  assert.equal(rejectedDoc.counts.exitCalls, 0);
  syncRejected.destroy();
});

test('leaving minimal mode does not exit pre-existing fullscreen owned outside minimal mode', () => {
  const preExisting = {};
  const doc = createMockFullscreenDoc({ initialFullscreenElement: preExisting });
  let minimal = true;
  const sync = createMinimalFullscreenSync({
    doc,
    isMinimalActive: () => minimal,
    onExternalExit: () => { minimal = false; },
  });

  sync.sync(true, true);
  assert.equal(doc.counts.requestCalls, 0);
  assert.equal(sync.isFullscreenOwned(), false);

  minimal = false;
  sync.sync(false);
  assert.equal(doc.counts.exitCalls, 0);
  sync.destroy();
});
