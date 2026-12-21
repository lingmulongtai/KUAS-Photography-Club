import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { buildSync } from 'esbuild';
import { CLOUD_NOISE_SIZE, generateCloudNoiseData } from '../src/scripts/hero/cloud-noise-data.ts';
import {
  cloudNoiseTexture,
  generateCloudNoiseData as reexportedGenerateCloudNoiseData,
  getCachedCloudNoiseTexture,
  loadCloudNoiseTextureAsync,
} from '../src/scripts/hero/cloud-noise.ts';

function loadFreshCloudModules() {
  const cloudNoiseUrl = pathToFileURL(path.resolve('src/scripts/hero/cloud-noise.ts')).href;
  const compiled = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { createEnv } from './src/scripts/hero/env.ts';
        export { buildClouds } from './src/scripts/hero/clouds.ts';
        export {
          CLOUD_NOISE_SIZE,
          generateCloudNoiseData,
          cloudNoiseTexture,
          getCachedCloudNoiseTexture,
          loadCloudNoiseTextureAsync,
        } from './src/scripts/hero/cloud-noise.ts';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['three'],
    define: {
      'import.meta.url': JSON.stringify(cloudNoiseUrl),
    },
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', compiled)(
    (id) => (id === 'three' ? THREE : require(id)),
    mod,
    mod.exports,
  );
  return mod.exports;
}

function makeMockRenderer() {
  const originalTarget = { id: 'default' };
  let activeTarget = originalTarget;
  const gl = {
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    checkFramebufferStatus: () => 0x8cd5,
    framebufferTextureLayer() {},
  };
  return {
    debug: { onShaderError: null, checkShaderErrors: true },
    getContext: () => gl,
    getRenderTarget: () => activeTarget,
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    setRenderTarget(target) {
      activeTarget = target;
    },
    render() {},
  };
}

function withMockWorker(WorkerImpl, fn) {
  const prevWorker = globalThis.Worker;
  if (WorkerImpl === undefined) delete globalThis.Worker;
  else globalThis.Worker = WorkerImpl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevWorker === undefined) delete globalThis.Worker;
      else globalThis.Worker = prevWorker;
    });
}

test('cloud-noise-data.ts has zero Three.js/DOM imports and matches cloudNoiseTexture() bit-for-bit', () => {
  const source = readFileSync(path.resolve('src/scripts/hero/cloud-noise-data.ts'), 'utf8');
  assert.doesNotMatch(source, /\bfrom\s+['"]three['"]/);
  assert.doesNotMatch(source, /\b(?:window|document|THREE)\b/);

  assert.equal(CLOUD_NOISE_SIZE, 48);
  assert.equal(reexportedGenerateCloudNoiseData, generateCloudNoiseData);

  const expectedBytes = 48 * 48 * 48 * 4;
  assert.equal(expectedBytes, 442368);

  const dataA = generateCloudNoiseData(48);
  const dataB = generateCloudNoiseData();
  const tex = cloudNoiseTexture();
  const texData = tex.image.data;

  assert.equal(dataA.length, expectedBytes);
  assert.equal(dataB.length, expectedBytes);
  assert.equal(texData.length, expectedBytes);
  assert.equal(Buffer.compare(Buffer.from(dataA), Buffer.from(dataB)), 0);
  assert.equal(Buffer.compare(Buffer.from(dataA), Buffer.from(texData)), 0);
  assert.equal(getCachedCloudNoiseTexture(), tex);
});

test('cloud-noise.worker.ts generates deterministic RGBA volume and transfers rgba.buffer zero-copy', async () => {
  const prevSelf = globalThis.self;
  const posted = [];
  const mockSelf = {
    onmessage: null,
    postMessage(msg, transfer) {
      posted.push({ msg, transfer });
    },
  };
  globalThis.self = mockSelf;
  try {
    await import(`../src/scripts/hero/cloud-noise.worker.ts?test=${Date.now()}`);
    assert.equal(typeof mockSelf.onmessage, 'function');

    mockSelf.onmessage({ data: { size: 48 } });
    assert.equal(posted.length, 1);
    const { msg, transfer } = posted[0];
    assert.equal(msg.size, 48);
    assert.ok(msg.rgba instanceof Uint8Array);
    assert.equal(msg.rgba.length, 442368);
    assert.deepEqual(transfer, [msg.rgba.buffer]);

    const expected = generateCloudNoiseData(48);
    assert.equal(Buffer.compare(Buffer.from(msg.rgba), Buffer.from(expected)), 0);

    // Default size when omitted
    mockSelf.onmessage({ data: {} });
    assert.equal(posted.length, 2);
    assert.equal(posted[1].msg.size, 48);
    assert.equal(Buffer.compare(Buffer.from(posted[1].msg.rgba), Buffer.from(expected)), 0);
  } finally {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
});

test('loadCloudNoiseTextureAsync() uses Worker, deduplicates concurrent calls, populates cache, and terminates worker', async () => {
  const expected = generateCloudNoiseData(48);
  const mod = await import(`../src/scripts/hero/cloud-noise.ts?worker-ok=${Date.now()}`);
  assert.equal(mod.getCachedCloudNoiseTexture(), undefined);

  let constructs = 0;
  let terminates = 0;
  let pendingDeliver = null;

  class MockCloudNoiseWorker {
    constructor(url, options) {
      constructs++;
      assert.match(String(url), /cloud-noise\.worker\.ts$/);
      assert.deepEqual(options, { type: 'module' });
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage(req) {
      assert.equal(req.size, 48);
      pendingDeliver = () => {
        if (this.terminated) return;
        const rgba = generateCloudNoiseData(req.size);
        this.onmessage?.({ data: { rgba, size: req.size } });
      };
    }
    terminate() {
      if (!this.terminated) {
        this.terminated = true;
        terminates++;
      }
    }
  }

  await withMockWorker(MockCloudNoiseWorker, async () => {
    const p1 = mod.loadCloudNoiseTextureAsync();
    const p2 = mod.loadCloudNoiseTextureAsync();
    assert.equal(p1, p2, 'concurrent calls must share the same in-flight promise');
    assert.equal(constructs, 1, 'should spawn exactly one worker');
    assert.equal(mod.getCachedCloudNoiseTexture(), undefined, 'cache stays empty until worker completes');

    assert.equal(typeof pendingDeliver, 'function');
    pendingDeliver();

    const [tex1, tex2] = await Promise.all([p1, p2]);
    assert.equal(tex1, tex2);
    assert.equal(terminates, 1, 'worker must terminate immediately after completion');
    assert.equal(mod.getCachedCloudNoiseTexture(), tex1);
    assert.equal(mod.cloudNoiseTexture(), tex1);
    assert.ok(tex1 instanceof THREE.Data3DTexture);
    assert.equal(tex1.format, THREE.RGBAFormat);
    assert.equal(tex1.type, THREE.UnsignedByteType);
    assert.equal(tex1.minFilter, THREE.LinearFilter);
    assert.equal(tex1.magFilter, THREE.LinearFilter);
    assert.equal(tex1.wrapS, THREE.RepeatWrapping);
    assert.equal(tex1.wrapT, THREE.RepeatWrapping);
    assert.equal(tex1.wrapR, THREE.RepeatWrapping);
    assert.equal(tex1.generateMipmaps, false);
    assert.equal(Buffer.compare(Buffer.from(tex1.image.data), Buffer.from(expected)), 0);

    // Subsequent calls resolve immediately from cache without spawning another worker.
    const tex3 = await mod.loadCloudNoiseTextureAsync();
    assert.equal(tex3, tex1);
    assert.equal(constructs, 1);
  });
});

test('loadCloudNoiseTextureAsync() falls back cleanly when Worker is unavailable, throws, or errors', async () => {
  const expected = generateCloudNoiseData(48);

  // 1. No Worker global (Node environment)
  const modNoWorker = await import(`../src/scripts/hero/cloud-noise.ts?no-worker=${Date.now()}`);
  await withMockWorker(undefined, async () => {
    assert.equal(modNoWorker.getCachedCloudNoiseTexture(), undefined);
    const tex = await modNoWorker.loadCloudNoiseTextureAsync();
    assert.equal(modNoWorker.getCachedCloudNoiseTexture(), tex);
    assert.equal(Buffer.compare(Buffer.from(tex.image.data), Buffer.from(expected)), 0);
  });

  // 2. Worker constructor throws (e.g., CSP restriction)
  const modCsp = await import(`../src/scripts/hero/cloud-noise.ts?csp=${Date.now()}`);
  class ThrowingWorker {
    constructor() {
      throw new Error('CSP blocked worker');
    }
  }
  await withMockWorker(ThrowingWorker, async () => {
    const tex = await modCsp.loadCloudNoiseTextureAsync();
    assert.equal(modCsp.getCachedCloudNoiseTexture(), tex);
    assert.equal(Buffer.compare(Buffer.from(tex.image.data), Buffer.from(expected)), 0);
  });

  // 3. Worker emits runtime error -> terminates worker and resolves with fallback
  const modErr = await import(`../src/scripts/hero/cloud-noise.ts?err=${Date.now()}`);
  let errTerminated = 0;
  class ErroringWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage() {
      queueMicrotask(() => this.onerror?.(new Error('worker crashed')));
    }
    terminate() {
      errTerminated++;
    }
  }
  await withMockWorker(ErroringWorker, async () => {
    const tex = await modErr.loadCloudNoiseTextureAsync();
    assert.equal(errTerminated, 1, 'errored worker must be terminated in finally');
    assert.equal(modErr.getCachedCloudNoiseTexture(), tex);
    assert.equal(Buffer.compare(Buffer.from(tex.image.data), Buffer.from(expected)), 0);
  });
});

test('clouds.ts tier 0-1 avoids main-thread noise generation when Worker exists, swaps on resolve, and guards dispose()', async () => {
  const { createEnv, buildClouds, getCachedCloudNoiseTexture } = loadFreshCloudModules();
  assert.equal(getCachedCloudNoiseTexture(), undefined);

  let constructs = 0;
  let terminates = 0;
  let finishWorker = null;

  class DeferredCloudWorker {
    constructor() {
      constructs++;
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
    }
    postMessage(req) {
      finishWorker = () => {
        if (this.terminated) return;
        const rgba = generateCloudNoiseData(req.size);
        this.onmessage?.({ data: { rgba, size: req.size } });
      };
    }
    terminate() {
      if (!this.terminated) {
        this.terminated = true;
        terminates++;
      }
    }
  }

  const origInfo = console.info;
  console.info = () => {};
  try {
    await withMockWorker(DeferredCloudWorker, async () => {
      const clouds = buildClouds(createEnv(), 777, 1, 'spring', true);
      const placeholder = clouds.uniforms.uCloudNoise.value;
      assert.equal(placeholder.image.width, 2, 'v2 clouds start on lightweight 2^3 placeholder');

      // Tier 1 (phone) selects legacy-48-tier without blocking main thread.
      clouds.setQualityTier(1);
      assert.equal(clouds.uniforms.uCloudNoise.value, placeholder, 'keeps placeholder while worker runs');
      assert.equal(constructs, 1, 'spawns worker off-thread');
      assert.equal(getCachedCloudNoiseTexture(), undefined, 'has not generated synchronously on main thread');

      const revBeforeResolve = clouds.noiseRevision;
      const mockRenderer = makeMockRenderer();
      clouds.prepareField(mockRenderer, new THREE.Vector3());
      clouds.prepareField(mockRenderer, new THREE.Vector3());
      assert.equal(constructs, 1, 'repeated frames deduplicate in-flight worker load');
      assert.equal(clouds.noiseRevision, revBeforeResolve);

      // Complete worker -> binds 48^3 texture and bumps noiseRevision once.
      finishWorker();
      await new Promise((r) => setTimeout(r, 0));

      const cached = getCachedCloudNoiseTexture();
      assert.ok(cached instanceof THREE.Data3DTexture);
      assert.equal(terminates, 1);
      assert.equal(clouds.uniforms.uCloudNoise.value, cached);
      assert.equal(clouds.noiseRevision, revBeforeResolve + 1);

      // Second clouds instance binds cached texture immediately without spawning another worker.
      const clouds2 = buildClouds(createEnv(), 777, 1, 'spring', true);
      clouds2.setQualityTier(0);
      assert.equal(clouds2.uniforms.uCloudNoise.value, cached);
      assert.equal(constructs, 1);

      clouds.dispose();
      clouds2.dispose();
    });

    // Separate fresh module to verify dispose() cancels post-resolve uniform mutation.
    const fresh = loadFreshCloudModules();
    let finishDisposedWorker = null;
    class DisposedTestWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        this.onmessageerror = null;
      }
      postMessage(req) {
        finishDisposedWorker = () => {
          const rgba = generateCloudNoiseData(req.size);
          this.onmessage?.({ data: { rgba, size: req.size } });
        };
      }
      terminate() {}
    }
    await withMockWorker(DisposedTestWorker, async () => {
      const clouds = fresh.buildClouds(fresh.createEnv(), 777, 1, 'spring', true);
      const placeholder = clouds.uniforms.uCloudNoise.value;
      clouds.setQualityTier(1);
      const revBeforeDispose = clouds.noiseRevision;
      clouds.dispose();

      finishDisposedWorker();
      await new Promise((r) => setTimeout(r, 0));

      assert.equal(clouds.uniforms.uCloudNoise.value, placeholder, 'disposed clouds must not mutate uniforms');
      assert.equal(clouds.noiseRevision, revBeforeDispose, 'disposed clouds must not bump noiseRevision');
    });
  } finally {
    console.info = origInfo;
  }
});

test('loadCloudNoiseTextureAsync() works via top-level export and returns cached texture', async () => {
  const tex = await loadCloudNoiseTextureAsync();
  assert.equal(tex, cloudNoiseTexture());
  assert.equal(getCachedCloudNoiseTexture(), tex);
});
