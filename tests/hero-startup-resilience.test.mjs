import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canRenderWebGL } from '../src/scripts/gl/capability.ts';
import { compileWithTimeout, installDevLazyLinkGuard } from '../src/scripts/hero/shader-compile.ts';
import { fetchWithRetry } from '../src/scripts/hero/data.ts';

test('canRenderWebGL falls back to default powerPreference when high-performance returns null', () => {
  const prev = globalThis.WebGL2RenderingContext;
  globalThis.WebGL2RenderingContext = class {};
  try {
    const calls = [];
    const fakeCanvas = {
      getContext(type, attrs) {
        assert.equal(type, 'webgl2');
        calls.push(attrs);
        if (attrs?.powerPreference === 'high-performance') return null;
        return { isContextLost: () => false };
      },
    };
    assert.equal(canRenderWebGL(fakeCanvas, false), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].powerPreference, 'high-performance');
    assert.equal(calls[1].powerPreference, undefined);

    const unavailableCanvas = { getContext: () => null };
    assert.equal(canRenderWebGL(unavailableCanvas, false), false);
    assert.equal(canRenderWebGL(null, false), false);
  } finally {
    if (prev === undefined) delete globalThis.WebGL2RenderingContext;
    else globalThis.WebGL2RenderingContext = prev;
  }
});

test('compileWithTimeout resolves promptly when context is lost or compileAsync hangs', async () => {
  let invoked = false;
  await compileWithTimeout(() => {
    invoked = true;
    return new Promise(() => {});
  }, { isContextLost: () => true }, 5000);
  assert.equal(invoked, false, 'lost WebGL contexts skip compileAsync');

  const startHang = Date.now();
  await compileWithTimeout(() => new Promise(() => {}), { isContextLost: () => false }, 35);
  assert.ok(Date.now() - startHang < 1000, 'timed out hanging compileAsync quickly');

  const startFast = Date.now();
  await compileWithTimeout(async () => 'ok', { isContextLost: () => false }, 5000);
  assert.ok(Date.now() - startFast < 500, 'completed without waiting for timeout');
});

test('compileWithTimeout with timeoutMs=0 waits for live compiles and exits promptly on context loss', async () => {
  let finished = false;
  await compileWithTimeout(
    () => new Promise((resolve) => setTimeout(() => { finished = true; resolve(undefined); }, 60)),
    { isContextLost: () => false },
    0,
  );
  assert.equal(finished, true, 'live compile does not resolve early before compileAsync completes');

  let lost = false;
  setTimeout(() => { lost = true; }, 40);
  const startLost = Date.now();
  await compileWithTimeout(() => new Promise(() => {}), { isContextLost: () => lost }, 0);
  assert.ok(Date.now() - startLost < 1500, 'live compile exits once WebGL context is lost');
});

test('installDevLazyLinkGuard warns only on live renderBufferDirect links', () => {
  const warnings = [];
  let live = false;
  let linkCalls = 0;
  const fakeGl = {
    linkProgram() {
      linkCalls++;
    },
  };
  installDevLazyLinkGuard(fakeGl, () => live, (...args) => warnings.push(args.join(' ')));
  installDevLazyLinkGuard(fakeGl, () => live, (...args) => warnings.push(args.join(' ')));

  function renderBufferDirect() {
    fakeGl.linkProgram({});
  }
  function compileAsync() {
    fakeGl.linkProgram({});
  }

  renderBufferDirect();
  assert.equal(warnings.length, 0, 'silent before scene is live');
  live = true;
  compileAsync();
  assert.equal(warnings.length, 0, 'silent for precompiled compileAsync path');
  renderBufferDirect();
  assert.equal(warnings.length, 1, 'warns once when linking lazily in renderBufferDirect while live');
  assert.equal(linkCalls, 3, 'forwards every linkProgram call without double-wrapping');
});

test('fetchWithRetry retries transient network/503 failures and stops immediately on 404', async () => {
  let attempts = 0;
  const okRes = await fetchWithRetry('/kyoto/terrain.json', undefined, 3, async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('network reset');
    if (attempts === 2) return new Response('busy', { status: 503 });
    return new Response('ok', { status: 200 });
  }, async () => {});
  assert.equal(attempts, 3);
  assert.equal(okRes.status, 200);

  let notFoundAttempts = 0;
  const missingRes = await fetchWithRetry('/kyoto/missing.json', undefined, 3, async () => {
    notFoundAttempts++;
    return new Response('missing', { status: 404 });
  }, async () => {});
  assert.equal(notFoundAttempts, 1);
  assert.equal(missingRes.status, 404);
});

test('scene startup yields quickly when KHR_parallel_shader_compile is absent and guards optional sacred loads', () => {
  const post = readFileSync(new URL('../src/scripts/hero/post.ts', import.meta.url), 'utf8');
  const shadow = readFileSync(new URL('../src/scripts/hero/shadow.ts', import.meta.url), 'utf8');
  const shaderCompile = readFileSync(new URL('../src/scripts/hero/shader-compile.ts', import.meta.url), 'utf8');
  const scene = readFileSync(new URL('../src/scripts/hero/scene.ts', import.meta.url), 'utf8');
  const expo = readFileSync(new URL('../src/scripts/hero/regional-expo.ts', import.meta.url), 'utf8');
  assert.match(post, /createSlicedShaderWarmup\(/);
  assert.match(shadow, /createSlicedShaderWarmup\(/);
  assert.match(shaderCompile, /yieldStartup\s*=\s*options\.yieldStartup\s*\?\?\s*yieldTask/);
  assert.match(shaderCompile, /yieldLiveFrame\s*=\s*options\.yieldLiveFrame\s*\?\?\s*nextAnimationFrame/);
  assert.match(post, /isLiveScene\(\)\s*\?\s*LIVE_COMPILE_SAFETY_MS\s*:\s*12000/);
  assert.match(shadow, /isLiveScene\(\)\s*\?\s*LIVE_COMPILE_SAFETY_MS\s*:\s*12000/);
  assert.match(scene, /if\s*\(!loading\.canDraw\)\s*return\s*Promise\.resolve\(\)/);
  assert.match(scene, /sacredForBox\(BUILDINGS_BOX\)\.catch/);
  assert.match(scene, /sacredForBox\(r\.box\)\.catch/);
  // Regression guards: post-open dynamic additions must compile via prepare() before attaching to the scene.
  assert.match(scene, /await prepare\(railways\.group\);\s*basinLod\.detail\.add\(railways\.group\)/);
  assert.match(scene, /void prepare\(item\.mesh\)\.then\(\(\)=>\{if\(!removed\)(?:parent\.add\(item\.mesh\)|addFrozen\(parent, item\.mesh\));\}\)/);
  assert.match(scene, /void prepare\(skyline\.mesh\)\.then\(\(\)=>\{if\(!removed\)(?:(?:scene|kansaiRoot)\.add\(skyline\.mesh\)|addFrozen\(kansaiRoot, skyline\.mesh\));\}\)/);
  assert.match(scene, /birdRigReady\s*=\s*(?:Promise\.all\(\[\s*)?(?:post\.)?prepare(?:WithPriority)?\(rig\.group(?:\s*,\s*priority)?\)(?:,\s*post\.prepareBirdOverlay\(\),?\s*\]\))?\.then/);
  assert.match(expo, /void prepare\(ringTimber\)\.then\(\(\)=>\{if\(!disposed\)scene\.add\(ringTimber\);\}\)/);
});
