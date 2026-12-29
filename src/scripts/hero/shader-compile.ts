import * as THREE from 'three';
import { isLiveScene, nextAnimationFrame, yieldTask } from './task-yield.ts';

/**
 * Bound Three.js compileAsync() so a lost WebGL context (or a startup timeout)
 * never leaves scene readiness hanging indefinitely.
 * Pass `timeoutMs <= 0` when the live scene is already running so callers wait
 * until every program is truly ready (exiting early only on context loss) instead
 * of adding an unlinked object that would stall the next draw frame.
 */
// Live scene: wait for the real link, but never forever if a driver's completion poll stalls.
export const LIVE_COMPILE_SAFETY_MS = 60000;

/** Budgets for time-sliced shader compilation on devices without KHR_parallel_shader_compile. */
export const WARMUP_BUDGETS = {
  /** Max wall time per task slice behind the loading screen before yielding to paint/network. */
  startupSliceMs: 16,
  /** Max unique programs linked in one startup slice even when driver cache hits are fast. */
  startupMaxPerSlice: 3,
  /** Max wall time between animation-frame yields during startup warmup so the loading UI paints smoothly. */
  startupPaintIntervalMs: 64,
  /** If a live-scene single-program link exceeds this, yield an extra frame before the next one. */
  liveCooldownMs: 28,
} as const;

export type WarmupPriority = 'high' | 'normal' | 'idle';

export type WarmupProgressListener = (done: number, total: number) => void;

export interface SlicedWarmupProgress {
  done: number;
  total: number;
  pending: number;
}

export interface SlicedShaderWarmup {
  /** Reset finalized program tracking (e.g. after WebGL context loss/restore). */
  reset(): void;
  /** Enqueue all unique renderable programs in `object` for sliced force-link warm-up. */
  enqueue(object: THREE.Object3D, opts: SlicedWarmupEnqueueOptions): Promise<void>;
  /** Subscribe to aggregate per-program progress across all callers sharing this warmup scheduler. */
  onProgress(listener: WarmupProgressListener): () => void;
  /** Snapshot of the current aggregate warmup wave progress. */
  getProgress(): SlicedWarmupProgress;
  dispose(): void;
}

const PRIORITY_RANK: Record<WarmupPriority, number> = {
  high: 0,
  normal: 1,
  idle: 2,
};

export interface WarmupEntry {
  object: THREE.Object3D;
  material: THREE.Material;
  geometry: THREE.BufferGeometry | null;
  kind: 'mesh' | 'instanced' | 'points' | 'line' | 'lineSegments' | 'lineLoop' | 'sprite';
  variantKey: string;
  groupStart: number | null;
  groupCount: number | null;
}

export interface SlicedWarmupTarget {
  /** Stable tag separating program cache domains (e.g. 'hdr', 'hdr-post', 'screen', 'depth'). */
  tag: string;
  /** Persistent 1x1 offscreen target (or null for default canvas framebuffer). */
  getRenderTarget: () => THREE.WebGLRenderTarget | null;
  /** Optional hook invoked after binding the render target (e.g. gl.drawBuffers([gl.NONE]) for depth). */
  beforeRender?: (gl: WebGL2RenderingContext | WebGLRenderingContext) => void;
}

export interface SlicedWarmupOptions {
  isLive?: () => boolean;
  yieldStartup?: () => Promise<void>;
  yieldLiveFrame?: () => Promise<void>;
  yieldAfterFrame?: () => Promise<void>;
  now?: () => number;
  startupSliceMs?: number;
  startupMaxPerSlice?: number;
  startupPaintIntervalMs?: number;
  liveCooldownMs?: number;
  /** Force the offscreen 1x1 render path even on mock renderers (for unit tests). */
  forceRender?: boolean;
  /** Optional aggregate progress listener invoked after each finalized program across all callers. */
  onProgress?: WarmupProgressListener;
}

export interface SlicedWarmupEnqueueOptions {
  camera: THREE.Camera;
  targetScene: THREE.Scene;
  target: SlicedWarmupTarget;
  priority?: WarmupPriority;
  /** Optional progress callback invoked after each finalized program in this enqueue batch. */
  onProgress?: WarmupProgressListener;
}

function classifyRenderable(object: THREE.Object3D): WarmupEntry['kind'] | null {
  const anyObj = object as THREE.Object3D & {
    isMesh?: boolean;
    isInstancedMesh?: boolean;
    isPoints?: boolean;
    isLine?: boolean;
    isLineSegments?: boolean;
    isLineLoop?: boolean;
    isSprite?: boolean;
  };
  if (anyObj.isInstancedMesh) return 'instanced';
  if (anyObj.isMesh) return 'mesh';
  if (anyObj.isPoints) return 'points';
  if (anyObj.isLineSegments) return 'lineSegments';
  if (anyObj.isLineLoop) return 'lineLoop';
  if (anyObj.isLine) return 'line';
  if (anyObj.isSprite) return 'sprite';
  return null;
}

function buildVariantKey(
  object: THREE.Object3D,
  material: THREE.Material,
  geometry: THREE.BufferGeometry | null,
  kind: WarmupEntry['kind'],
): string {
  const attrs = geometry?.attributes;
  const hasPos = attrs?.position ? 1 : 0;
  const hasNormal = attrs?.normal ? 1 : 0;
  const hasUv = attrs?.uv ? 1 : 0;
  const hasColor = attrs?.color ? 1 : 0;
  const hasTangent = attrs?.tangent ? 1 : 0;
  const hasInstColor = kind === 'instanced' && Boolean((object as THREE.InstancedMesh).instanceColor) ? 1 : 0;
  const hasMorph = geometry?.morphAttributes?.position?.length ? 1 : 0;
  return `${kind}:${hasPos}${hasNormal}${hasUv}${hasColor}${hasTangent}${hasInstColor}${hasMorph}:v${material.version}`;
}

/**
 * Traverse an Object3D subtree (including invisible objects) and return one representative
 * entry per unique (material, geometry/object variant) so every reachable WebGL program is
 * compiled and force-linked without repeating work across identical chunks.
 */
export function collectWarmupEntries(root: THREE.Object3D): WarmupEntry[] {
  const entries: WarmupEntry[] = [];
  const seen = new Map<THREE.Material, Set<string>>();

  const add = (
    object: THREE.Object3D,
    material: THREE.Material,
    geometry: THREE.BufferGeometry | null,
    kind: WarmupEntry['kind'],
    groupStart: number | null,
    groupCount: number | null,
  ) => {
    const variantKey = buildVariantKey(object, material, geometry, kind);
    let variants = seen.get(material);
    if (!variants) {
      variants = new Set();
      seen.set(material, variants);
    }
    if (variants.has(variantKey)) return;
    variants.add(variantKey);
    entries.push({ object, material, geometry, kind, variantKey, groupStart, groupCount });
  };

  root.traverse((object) => {
    const kind = classifyRenderable(object);
    if (!kind) return;
    const renderable = object as THREE.Mesh;
    const mat = renderable.material;
    if (!mat) return;
    const geometry = (renderable.geometry as THREE.BufferGeometry | undefined) ?? null;
    if (Array.isArray(mat)) {
      const groups = geometry?.groups ?? [];
      for (let i = 0; i < mat.length; i++) {
        const sub = mat[i];
        if (!sub) continue;
        const grp = groups.find((g) => g.materialIndex === i);
        add(object, sub, geometry, kind, grp ? grp.start : null, grp ? grp.count : null);
      }
    } else {
      add(object, mat, geometry, kind, null, null);
    }
  });

  return entries;
}

function syncScratchLights(scratch: THREE.Scene, source: THREE.Scene, pool: {
  dir: THREE.DirectionalLight[];
  hemi: THREE.HemisphereLight[];
  ambient: THREE.AmbientLight[];
  point: THREE.PointLight[];
}): void {
  // Remove previously attached scratch children (lights + previous proxy).
  while (scratch.children.length) scratch.remove(scratch.children[scratch.children.length - 1]);
  scratch.fog = source.fog;
  scratch.environment = source.environment;

  let dirCount = 0;
  let hemiCount = 0;
  let ambientCount = 0;
  let pointCount = 0;
  source.traverseVisible((obj) => {
    const light = obj as THREE.Light & {
      isDirectionalLight?: boolean;
      isHemisphereLight?: boolean;
      isAmbientLight?: boolean;
      isPointLight?: boolean;
    };
    if (!light.isLight) return;
    if (light.isDirectionalLight) dirCount++;
    else if (light.isHemisphereLight) hemiCount++;
    else if (light.isAmbientLight) ambientCount++;
    else if (light.isPointLight) pointCount++;
  });

  while (pool.dir.length < dirCount) pool.dir.push(new THREE.DirectionalLight(0, 0));
  while (pool.hemi.length < hemiCount) pool.hemi.push(new THREE.HemisphereLight(0, 0, 0));
  while (pool.ambient.length < ambientCount) pool.ambient.push(new THREE.AmbientLight(0, 0));
  while (pool.point.length < pointCount) pool.point.push(new THREE.PointLight(0, 0));

  for (let i = 0; i < dirCount; i++) scratch.add(pool.dir[i]);
  for (let i = 0; i < hemiCount; i++) scratch.add(pool.hemi[i]);
  for (let i = 0; i < ambientCount; i++) scratch.add(pool.ambient[i]);
  for (let i = 0; i < pointCount; i++) scratch.add(pool.point[i]);
}

function createWarmupProxy(entry: WarmupEntry, camera: THREE.Camera): {
  proxy: THREE.Object3D;
  dispose: () => void;
} {
  const { material, geometry, kind, object } = entry;
  let proxy: THREE.Object3D;
  let dispose = () => {};

  if (kind === 'sprite') {
    proxy = new THREE.Sprite(material as THREE.SpriteMaterial);
  } else {
    const geo = geometry ?? new THREE.BufferGeometry();
    if (kind === 'instanced') {
      const inst = new THREE.InstancedMesh(geo, material, 1);
      if ((object as THREE.InstancedMesh).instanceColor) {
        inst.setColorAt(0, new THREE.Color(1, 1, 1));
      }
      inst.count = 1;
      proxy = inst;
      dispose = () => inst.dispose();
    } else if (kind === 'points') {
      proxy = new THREE.Points(geo, material);
    } else if (kind === 'lineSegments') {
      proxy = new THREE.LineSegments(geo, material);
    } else if (kind === 'lineLoop') {
      proxy = new THREE.LineLoop(geo, material);
    } else if (kind === 'line') {
      proxy = new THREE.Line(geo, material);
    } else {
      proxy = new THREE.Mesh(geo, material);
    }
  }

  proxy.frustumCulled = false;
  proxy.layers.mask = camera.layers.mask;
  return { proxy, dispose };
}

function minimalDrawCount(entry: WarmupEntry): number {
  const geo = entry.geometry;
  if (!geo) return 0;
  const rawMax = geo.index
    ? geo.index.count
    : geo.attributes?.position
      ? geo.attributes.position.count
      : 0;
  const cap = entry.groupCount !== null ? Math.min(rawMax, entry.groupCount) : rawMax;
  if (cap <= 0) return 0;
  if (entry.kind === 'points') return 1;
  if (entry.kind === 'line' || entry.kind === 'lineSegments' || entry.kind === 'lineLoop') {
    return Math.min(cap, 2);
  }
  return Math.min(cap, 3);
}

/**
 * Time-sliced, force-linking shader warm-up scheduler for devices without
 * KHR_parallel_shader_compile (e.g. almost all Android phones, Firefox, Safari).
 *
 * Without KHR_parallel_shader_compile, Three.js `compile()` / `compileAsync()` only queues
 * `gl.linkProgram()` and never calls `onFirstUse()` (`getProgramParameter(LINK_STATUS)` /
 * uniform reflection / PSO creation), so every queued shader stalls synchronously on the
 * first live frame that draws it. Rendering 1 primitive per unique program into a persistent
 * matching 1x1 offscreen FBO finalizes the link and pipeline state immediately, while slicing
 * keeps each main-thread chunk bounded so loading stays responsive and live frames stay smooth.
 */
export function createSlicedShaderWarmup(
  renderer: THREE.WebGLRenderer,
  options: SlicedWarmupOptions = {},
): SlicedShaderWarmup {
  const checkLive = options.isLive ?? isLiveScene;
  const yieldStartup = options.yieldStartup ?? yieldTask;
  const yieldLiveFrame = options.yieldLiveFrame ?? nextAnimationFrame;
  const yieldAfterFrame = options.yieldAfterFrame ?? yieldTask;
  const now = options.now ?? (() => performance.now());
  const startupSliceMs = options.startupSliceMs ?? WARMUP_BUDGETS.startupSliceMs;
  const startupMaxPerSlice = options.startupMaxPerSlice ?? WARMUP_BUDGETS.startupMaxPerSlice;
  const startupPaintIntervalMs = options.startupPaintIntervalMs ?? WARMUP_BUDGETS.startupPaintIntervalMs;
  const liveCooldownMs = options.liveCooldownMs ?? WARMUP_BUDGETS.liveCooldownMs;

  let finalized = new WeakMap<THREE.Material, Set<string>>();
  const scratchScene = new THREE.Scene();
  const lightPool = {
    dir: [] as THREE.DirectionalLight[],
    hemi: [] as THREE.HemisphereLight[],
    ambient: [] as THREE.AmbientLight[],
    point: [] as THREE.PointLight[],
  };
  const savedViewport = new THREE.Vector4();
  const savedScissor = new THREE.Vector4();

  interface QueuedJob {
    entries: WarmupEntry[];
    index: number;
    done: number;
    total: number;
    camera: THREE.Camera;
    targetScene: THREE.Scene;
    target: SlicedWarmupTarget;
    priority: number;
    order: number;
    onProgress?: WarmupProgressListener;
    resolve: () => void;
  }

  const queue: QueuedJob[] = [];
  const progressListeners = new Set<WarmupProgressListener>();
  if (options.onProgress) progressListeners.add(options.onProgress);
  let batchDone = 0;
  let batchTotal = 0;
  let nextOrder = 0;
  let running = false;

  const notifyAggregateProgress = () => {
    if (!progressListeners.size) return;
    for (const listener of Array.from(progressListeners)) {
      listener(batchDone, batchTotal);
    }
  };

  const isContextLost = (): boolean => {
    try {
      return Boolean(renderer.getContext?.()?.isContextLost?.());
    } catch {
      return false;
    }
  };

  const canForceRender = (): boolean => {
    if (options.forceRender) return typeof renderer.render === 'function';
    if (typeof renderer.render !== 'function') return false;
    const gl = renderer.getContext?.();
    return Boolean(gl && typeof (gl as WebGLRenderingContext).getParameter === 'function');
  };

  const isAlreadyFinalized = (material: THREE.Material, cacheKey: string): boolean => {
    return Boolean(finalized.get(material)?.has(cacheKey));
  };

  const markFinalized = (material: THREE.Material, cacheKey: string): void => {
    let set = finalized.get(material);
    if (!set) {
      set = new Set();
      finalized.set(material, set);
    }
    set.add(cacheKey);
  };

  const forceLinkEntry = (
    entry: WarmupEntry,
    camera: THREE.Camera,
    targetScene: THREE.Scene,
    target: SlicedWarmupTarget,
  ): void => {
    const { proxy, dispose } = createWarmupProxy(entry, camera);
    const rt = target.getRenderTarget();
    const prevTarget = renderer.getRenderTarget?.() ?? null;
    const geo = entry.geometry;
    const origStart = geo ? geo.drawRange.start : 0;
    const origCount = geo ? geo.drawRange.count : Infinity;
    const instGeo = geo instanceof THREE.InstancedBufferGeometry ? geo : null;
    const origInstances = instGeo ? instGeo.instanceCount : 0;
    const mat = entry.material;
    const origColorWrite = mat.colorWrite;
    const origDepthWrite = mat.depthWrite;
    const origAutoClear = renderer.autoClear;
    const hasViewportApi =
      typeof renderer.getViewport === 'function' &&
      typeof renderer.setViewport === 'function' &&
      typeof renderer.getScissor === 'function' &&
      typeof renderer.setScissor === 'function' &&
      typeof renderer.getScissorTest === 'function' &&
      typeof renderer.setScissorTest === 'function';
    let savedScissorTest = false;

    try {
      if (canForceRender()) {
        syncScratchLights(scratchScene, targetScene, lightPool);
        scratchScene.add(proxy);
        if (geo) {
          const start = entry.groupStart ?? 0;
          geo.setDrawRange(start, minimalDrawCount(entry));
        }
        if (instGeo) {
          let maxCap = origInstances;
          if (maxCap <= 0) {
            for (const attr of Object.values(instGeo.attributes)) {
              if (attr instanceof THREE.InstancedBufferAttribute && attr.count > 0) {
                maxCap = maxCap > 0 ? Math.min(maxCap, attr.count) : attr.count;
              }
            }
          }
          instGeo.instanceCount = maxCap > 0 ? 1 : 0;
        }
        renderer.autoClear = false;
        renderer.setRenderTarget(rt);
        if (rt === null) {
          // Never write pixels or depth to the live canvas when warming screen-bound passes.
          mat.colorWrite = false;
          mat.depthWrite = false;
          if (hasViewportApi) {
            renderer.getViewport(savedViewport);
            renderer.getScissor(savedScissor);
            savedScissorTest = renderer.getScissorTest();
            renderer.setViewport(0, 0, 1, 1);
            renderer.setScissor(0, 0, 1, 1);
            renderer.setScissorTest(true);
          }
        }
        if (target.beforeRender) {
          const gl = renderer.getContext?.();
          if (gl) target.beforeRender(gl);
        }
        renderer.render(scratchScene, camera);
      } else if (typeof renderer.compile === 'function') {
        renderer.setRenderTarget?.(rt);
        renderer.compile(proxy, camera, targetScene);
      }
    } finally {
      scratchScene.remove(proxy);
      mat.colorWrite = origColorWrite;
      mat.depthWrite = origDepthWrite;
      if (geo) geo.setDrawRange(origStart, origCount);
      if (instGeo) instGeo.instanceCount = origInstances;
      if (rt === null && hasViewportApi) {
        renderer.setViewport(savedViewport);
        renderer.setScissor(savedScissor);
        renderer.setScissorTest(savedScissorTest);
      }
      renderer.autoClear = origAutoClear;
      renderer.setRenderTarget?.(prevTarget);
      dispose();
    }
  };

  const pickNextJob = (): QueuedJob | null => {
    if (!queue.length) return null;
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      const a = queue[i];
      const b = queue[bestIdx];
      if (a.priority < b.priority || (a.priority === b.priority && a.order < b.order)) {
        bestIdx = i;
      }
    }
    return queue[bestIdx];
  };

  const finishJob = (job: QueuedJob) => {
    const idx = queue.indexOf(job);
    if (idx >= 0) queue.splice(idx, 1);
    job.resolve();
  };

  const drain = async () => {
    if (running) return;
    running = true;
    try {
      let cooldownFrames = 0;
      let lastStartupPaintAt = now();
      while (queue.length) {
        if (isContextLost()) {
          while (queue.length) queue.shift()!.resolve();
          batchDone = 0;
          batchTotal = 0;
          return;
        }
        const live = checkLive();
        if (live) {
          await yieldLiveFrame();
          for (let c = 0; c < cooldownFrames; c++) {
            if (!checkLive() || isContextLost()) break;
            await yieldLiveFrame();
          }
          cooldownFrames = 0;
          lastStartupPaintAt = now();
          if (checkLive()) await yieldAfterFrame();
        } else if (now() - lastStartupPaintAt >= startupPaintIntervalMs && yieldLiveFrame) {
          await yieldLiveFrame();
          lastStartupPaintAt = now();
        } else {
          await yieldStartup();
        }
        if (isContextLost()) {
          while (queue.length) queue.shift()!.resolve();
          batchDone = 0;
          batchTotal = 0;
          return;
        }

        const sliceStart = now();
        let processed = 0;
        const maxItems = checkLive() ? 1 : startupMaxPerSlice;

        while (queue.length && processed < maxItems) {
          const job = pickNextJob();
          if (!job) break;
          while (job.index < job.entries.length) {
            const entry = job.entries[job.index++];
            const cacheKey = `${job.target.tag}:${entry.variantKey}`;
            if (isAlreadyFinalized(entry.material, cacheKey)) {
              job.done++;
              batchDone++;
              job.onProgress?.(job.done, job.total);
              notifyAggregateProgress();
              continue;
            }
            const t0 = now();
            forceLinkEntry(entry, job.camera, job.targetScene, job.target);
            markFinalized(entry.material, cacheKey);
            job.done++;
            batchDone++;
            job.onProgress?.(job.done, job.total);
            notifyAggregateProgress();
            const elapsed = now() - t0;
            processed++;
            if (checkLive()) {
              if (elapsed > liveCooldownMs) cooldownFrames = 1;
              break;
            }
            if (processed >= maxItems || now() - sliceStart >= startupSliceMs) break;
          }
          if (job.index >= job.entries.length) {
            finishJob(job);
          }
          if ((checkLive() && processed > 0) || now() - sliceStart >= startupSliceMs) break;
        }
      }
    } finally {
      running = false;
      if (queue.length) void drain();
    }
  };

  const onContextRestored = () => {
    finalized = new WeakMap<THREE.Material, Set<string>>();
    if (!running && queue.length === 0) {
      batchDone = 0;
      batchTotal = 0;
    }
  };
  renderer.domElement?.addEventListener?.('webglcontextrestored', onContextRestored);

  return {
    /** Reset finalized program tracking (e.g. after WebGL context loss/restore). */
    reset() {
      finalized = new WeakMap<THREE.Material, Set<string>>();
      if (!running && queue.length === 0) {
        batchDone = 0;
        batchTotal = 0;
      }
    },
    /** Enqueue all unique renderable programs in `object` for sliced force-link warm-up. */
    enqueue(object: THREE.Object3D, opts: SlicedWarmupEnqueueOptions): Promise<void> {
      if (isContextLost()) return Promise.resolve();
      const entries = collectWarmupEntries(object).filter(
        (entry) => !isAlreadyFinalized(entry.material, `${opts.target.tag}:${entry.variantKey}`),
      );
      if (!entries.length) return Promise.resolve();
      if (!running && queue.length === 0) {
        batchDone = 0;
        batchTotal = 0;
      }
      batchTotal += entries.length;
      return new Promise<void>((resolve) => {
        queue.push({
          entries,
          index: 0,
          done: 0,
          total: entries.length,
          camera: opts.camera,
          targetScene: opts.targetScene,
          target: opts.target,
          priority: PRIORITY_RANK[opts.priority ?? 'normal'],
          order: nextOrder++,
          onProgress: opts.onProgress,
          resolve,
        });
        void drain();
      });
    },
    onProgress(listener: WarmupProgressListener): () => void {
      progressListeners.add(listener);
      return () => {
        progressListeners.delete(listener);
      };
    },
    getProgress(): SlicedWarmupProgress {
      return {
        done: batchDone,
        total: batchTotal,
        pending: Math.max(0, batchTotal - batchDone),
      };
    },
    dispose() {
      renderer.domElement?.removeEventListener?.('webglcontextrestored', onContextRestored);
      progressListeners.clear();
      batchDone = 0;
      batchTotal = 0;
      while (queue.length) queue.shift()!.resolve();
    },
  };
}

export async function compileWithTimeout(
  runAsync: () => Promise<unknown>,
  gl?: { isContextLost?: () => boolean } | null,
  timeoutMs = 12000,
): Promise<void> {
  if (gl?.isContextLost?.()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lostPoll: ReturnType<typeof setInterval> | undefined;
  try {
    const compilePromise = Promise.resolve().then(runAsync).then(() => undefined);
    const guards: Promise<void>[] = [compilePromise];
    if (timeoutMs > 0) {
      guards.push(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      );
    }
    if (gl?.isContextLost) {
      guards.push(
        new Promise<void>((resolve) => {
          lostPoll = setInterval(() => {
            if (gl.isContextLost?.()) resolve();
          }, 250);
        }),
      );
    }
    await Promise.race(guards);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (lostPoll !== undefined) clearInterval(lostPoll);
  }
}

const guardedContexts = new WeakSet<object>();

/**
 * Dev-only guard: warn when a WebGL program links lazily inside Three's renderBufferDirect
 * after the scene is already live, which risks multi-second D3D11 stalls on first draw.
 */
export function installDevLazyLinkGuard(
  gl: Pick<WebGLRenderingContext, 'linkProgram'> | null | undefined,
  isLive: () => boolean,
  warn: (...args: unknown[]) => void = console.warn,
): void {
  if (!gl || typeof gl.linkProgram !== 'function' || guardedContexts.has(gl)) return;
  guardedContexts.add(gl);
  const original = gl.linkProgram;
  gl.linkProgram = function (program: WebGLProgram) {
    if (isLive()) {
      const stack = new Error().stack ?? '';
      if (/renderBufferDirect/.test(stack)) {
        warn(
          '[hero] WebGL program linked lazily inside renderBufferDirect while scene is live; precompile via prepare() before adding to the scene.',
          stack.split('\n').slice(1, 8).join('\n'),
        );
      }
    }
    return original.call(this, program);
  };
}
