import * as THREE from 'three';

/**
 * A WebGL demo that lives inside a `.stage` element.
 * The stage runtime owns the renderer, sizing, visibility and the animation clock;
 * a demo only knows how to resize and draw one frame.
 */
export interface Demo {
  /** Clock value (seconds) to start from, so the first still frame looks good. */
  t0?: number;
  /** In reduced motion, redraw only after resize, visibility changes or an explicit invalidation. */
  stillOnDemand?: boolean;
  /** Suppress frames while covered. Call invalidate when the stage can draw again. */
  readonly paused?: boolean;
  resize(width: number, height: number, dpr: number): void;
  /** `dt` is 0 for still frames (first paint, resize, reduced motion). */
  render(t: number, dt: number): void;
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

export type DemoFactory = (renderer: THREE.WebGLRenderer, el: HTMLElement, invalidate: () => void) => Demo;

export interface StageOptions {
  maxDpr?: number;
  maxPixels?: number;
  antialias?: boolean;
  /** Keep animating while scrolled out of view (default false). */
  alwaysOn?: boolean;
}

export const MAX_RENDER_PIXELS = 6_220_800;

export function capDprForPixels(
  width: number,
  height: number,
  dpr: number,
  maxPixels = MAX_RENDER_PIXELS,
): number {
  if (!Number.isFinite(dpr) || dpr <= 0) return 1;
  const area = Math.max(1, width * height);
  if (area * dpr * dpr <= maxPixels) return dpr;
  return Math.min(dpr, Math.max(0.25, Math.sqrt(maxPixels / area)));
}

const motionPreference = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
export const reducedMotion = (): boolean => motionPreference?.matches ?? false;

interface StageState {
  el: HTMLElement;
  demo: Demo;
  t: number;
  visible: boolean;
  needsRender: boolean;
  alwaysOn: boolean;
  w: number;
  h: number;
  dpr: number;
  contextLost: boolean;
}

export const stageVisibility = { rootMargin: '160px 0px' };

const stages = new Map<HTMLElement, StageState>();
let frameId: number | null = null;
let last = 0;
let observer: IntersectionObserver | null = null;

function wantsFrame(st: StageState, still: boolean) {
  return !st.contextLost && (st.visible || st.alwaysOn) && !st.demo.paused && (!still || !st.demo.stillOnDemand || st.needsRender);
}

function frame(now: number) {
  const still = reducedMotion();
  const dt = still ? 0 : Math.min(0.05, (now - last) / 1000);
  last = now;
  let continuous = false;
  for (const st of stages.values()) {
    if (!wantsFrame(st, still)) continue;
    st.needsRender = false;
    st.t += dt;
    st.demo.render(st.t, dt);
    continuous ||= !still || !st.demo.stillOnDemand;
  }
  if (continuous) frameId = requestAnimationFrame(frame);
  else {
    frameId = null;
    syncLoop();
  }
}

function syncLoop() {
  const still = reducedMotion();
  const active = !document.hidden && Array.from(stages.values()).some(st => wantsFrame(st, still));
  if (active && frameId === null) {
    last = performance.now();
    frameId = requestAnimationFrame(frame);
  } else if (!active && frameId !== null) {
    cancelAnimationFrame(frameId);
    frameId = null;
  }
}

function onVisibilityChange() {
  if (!document.hidden) {
    for (const st of stages.values()) {
      if (st.visible || st.alwaysOn) st.needsRender = true;
    }
  }
  syncLoop();
}

function getObserver() {
  if (!observer) {
    document.addEventListener('visibilitychange', onVisibilityChange);
    motionPreference?.addEventListener('change', syncLoop);
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const st = stages.get(entry.target as HTMLElement);
          if (st) {
            st.visible = entry.isIntersecting;
            if (st.visible) st.needsRender = true;
          }
        }
        syncLoop();
      },
      stageVisibility,
    );
  }
  return observer;
}

/** Create a renderer for `el`'s canvas and run `factory`'s demo in it. Falls back to a still background on failure. */
export function mountStage(el: HTMLElement, factory: DemoFactory, options: StageOptions = {}): Demo | null {
  const canvas = el.querySelector('canvas');
  if (!canvas) return null;
  let renderer: THREE.WebGLRenderer;
  const antialias = options.antialias ?? true;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias, powerPreference: 'high-performance' });
  } catch {
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias });
    } catch (err) {
      console.warn('WebGL unavailable', err);
      el.classList.add('no-gl');
      return null;
    }
  }
  const rect = el.getBoundingClientRect();
  const initW = Math.max(2, Math.round(rect.width));
  const initH = Math.max(2, Math.round(rect.height));
  const maxDpr = options.maxDpr ?? 2;
  const maxPixels = options.maxPixels ?? MAX_RENDER_PIXELS;
  const initialDpr = capDprForPixels(initW, initH, Math.min(window.devicePixelRatio || 1, maxDpr), maxPixels);
  renderer.setPixelRatio(initialDpr);

  let demo: Demo;
  try {
    demo = factory(renderer, el, () => {
      const st = stages.get(el);
      if (st) {
        st.needsRender = true;
        syncLoop();
      }
    });
  } catch (err) {
    console.error(err);
    el.classList.add('no-gl');
    renderer.dispose();
    return null;
  }

  const st: StageState = { el, demo, t: demo.t0 ?? 0, visible: false, needsRender: false, alwaysOn: !!options.alwaysOn, w: 0, h: 0, dpr: initialDpr, contextLost: false };
  stages.set(el, st);

  const applyFit = (force = false) => {
    if (st.contextLost) return;
    const r = el.getBoundingClientRect();
    const w = Math.max(2, Math.round(r.width));
    const h = Math.max(2, Math.round(r.height));
    const rawDpr = Math.min(window.devicePixelRatio || 1, options.maxDpr ?? 2);
    const dpr = capDprForPixels(w, h, rawDpr, maxPixels);
    if (!force && w === st.w && h === st.h && dpr === st.dpr) return;
    st.w = w;
    st.h = h;
    st.dpr = dpr;
    const targetW = Math.max(1, Math.floor(w * dpr));
    const targetH = Math.max(1, Math.floor(h * dpr));
    renderer.setPixelRatio(dpr);
    // Avoid a second WebGL backbuffer reallocation if setPixelRatio() already sized the canvas.
    if (force || canvas.width !== targetW || canvas.height !== targetH) {
      renderer.setSize(w, h, false);
    }
    demo.resize(w, h, dpr);
    if (!demo.paused) demo.render(st.t, 0);
  };
  const fit = () => applyFit(false);
  let fitRaf = 0;
  const scheduleFit = () => {
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      applyFit(false);
    });
  };
  canvas.addEventListener?.('webglcontextlost', (event) => {
    event.preventDefault();
    st.contextLost = true;
    st.needsRender = false;
    el.classList.add('is-context-lost');
    syncLoop();
    demo.onContextLost?.();
  });
  canvas.addEventListener?.('webglcontextrestored', () => {
    st.contextLost = false;
    el.classList.remove('is-context-lost');
    demo.onContextRestored?.();
    applyFit(true);
    st.needsRender = true;
    syncLoop();
  });
  let dprMedia: MediaQueryList | null = null;
  const onDprChange = () => {
    fit();
    watchDpr();
  };
  const watchDpr = () => {
    dprMedia?.removeEventListener?.('change', onDprChange);
    dprMedia = null;
    if (typeof matchMedia === 'function') {
      dprMedia = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMedia?.addEventListener?.('change', onDprChange, { once: true });
    }
  };
  fit();
  new ResizeObserver(scheduleFit).observe(el);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', fit);
  }
  watchDpr();
  getObserver().observe(el);
  el.classList.add('live');
  syncLoop();
  return demo;
}

/** Mount every `.stage[data-demo=name]` on the page with the matching factory. */
export function mountAll(name: string, factory: DemoFactory, options?: StageOptions) {
  document.querySelectorAll<HTMLElement>(`.stage[data-demo="${name}"]`).forEach((el) => mountStage(el, factory, options));
}

/* ---------- pointer helper ---------- */

export interface Pointer {
  /** -1..1, left to right */
  x: number;
  /** -1..1, bottom to top */
  y: number;
  inside: boolean;
}

export function trackPointer(el: HTMLElement): Pointer {
  const p: Pointer = { x: 0, y: 0, inside: false };
  el.addEventListener('pointermove', (e) => {
    const r = el.getBoundingClientRect();
    p.x = ((e.clientX - r.left) / r.width) * 2 - 1;
    p.y = 1 - ((e.clientY - r.top) / r.height) * 2;
    p.inside = true;
  });
  el.addEventListener('pointerleave', () => {
    p.inside = false;
  });
  return p;
}

/** Fraction of the element (0..1, y up) under a pointer event. */
export function eventUV(el: HTMLElement, e: PointerEvent | MouseEvent): [number, number] {
  const r = el.getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
}

export function setText(el: Element | null, text: string) {
  if (el && el.textContent !== text) el.textContent = text;
}

export function press(buttons: HTMLElement[], active: HTMLElement) {
  buttons.forEach((b) => b.setAttribute('aria-pressed', b === active ? 'true' : 'false'));
}

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
