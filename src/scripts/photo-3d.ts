// Licenses: licenses/img-auto-parallax-MIT.txt, licenses/depth-anything-v2-Apache-2.0.txt.
import type { ImgAutoParallaxElement, ModelProgress } from 'img-auto-parallax/types';

export interface Photo3dText {
  loading: string;
  failed: string;
}

export interface Photo3dModule {
  configure(options: {
    cacheModel?: 'cache-api' | 'indexeddb' | 'none';
    cacheDepthMap?: 'session' | 'indexeddb' | 'none';
    onProgress?: (progress: ModelProgress) => void;
  }): void;
  defineImgAutoParallax(tag?: string): unknown;
}

export interface Photo3dOptions {
  stage: HTMLElement;
  img: HTMLImageElement;
  button: HTMLButtonElement;
  status: HTMLElement;
  text: Photo3dText;
  load?: () => Promise<Photo3dModule>;
}

const TRIGGER = 'hover gyro';
const defaultLoad = (): Promise<Photo3dModule> => import('img-auto-parallax');
type GyroCtor = { requestPermission?: () => Promise<unknown> };

export function createPhoto3d(o: Photo3dOptions) {
  const { stage, img, button, status, text } = o;
  const load = o.load ?? defaultLoad;

  let on = false;
  let pending = false;
  let runId = 0;
  let currentSrc = '';
  let currentDepth = '';
  let el: ImgAutoParallaxElement | null = null;
  let activePointerId: number | null = null;

  const showPlain = () => {
    img.style.opacity = '';
    if (el) Object.assign(el.style, { opacity: '0', pointerEvents: 'none' });
  };
  const reveal = () => {
    if (!on || !el) return;
    pending = false;
    status.textContent = '';
    Object.assign(el.style, { opacity: '1', pointerEvents: 'auto' });
    img.style.opacity = '0';
  };
  const fail = () => {
    if (!on) return;
    pending = false;
    showPlain();
    status.textContent = text.failed;
  };
  const onReady = (e: Event) => {
    if (on && el && e.currentTarget === el && el.getAttribute('src') === currentSrc) reveal();
  };
  const onError = (e: Event) => {
    if (on && e.currentTarget === el) fail();
  };

  const applyPhoto = (target: ImgAutoParallaxElement, src: string, depth: string) => {
    const same = target.getAttribute('src') === src && (target.getAttribute('src-depth') ?? '') === depth;
    if (same) {
      if (target.dataset.state === 'ready') reveal();
      else if (target.dataset.state === 'unsupported' || target.dataset.state === 'error') fail();
      return;
    }
    pending = true;
    showPlain();
    status.textContent = text.loading;
    target.setPointer?.(null);
    // Set src BEFORE src-depth: 'src' cancels any in-flight estimate without starting a new one,
    // while 'src-depth' restarts immediately, avoiding pairing a new map with the previous photo.
    target.setAttribute('src', src);
    if (depth) target.setAttribute('src-depth', depth);
    else target.removeAttribute('src-depth');
    if (target.dataset.state === 'unsupported' || target.dataset.state === 'error') fail();
  };

  const mount = async () => {
    const id = ++runId;
    pending = true;
    status.textContent = text.loading;
    let mod: Photo3dModule;
    try {
      mod = await load();
    } catch {
      if (id === runId && on) fail();
      return;
    }
    if (id !== runId || !on) return;

    mod.configure({
      cacheModel: 'cache-api',
      cacheDepthMap: 'indexeddb',
      onProgress: ({ loaded, total }) => {
        if (!on || !pending || currentDepth || !total) return;
        const pct = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
        status.textContent = `${text.loading} ${pct}%`;
      },
    });
    mod.defineImgAutoParallax();

    const node = stage.ownerDocument.createElement('img-auto-parallax') as ImgAutoParallaxElement;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    node.setAttribute('alt', '');
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('strength', '0.03');
    node.setAttribute('focus-blur', '0.35');
    node.setAttribute('trigger', TRIGGER);
    node.setAttribute('idle', reduced ? 'none' : 'sway');
    Object.assign(node.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      display: 'block', objectFit: 'contain', objectPosition: 'center', opacity: '0', pointerEvents: 'none',
    });
    node.addEventListener('parallax-ready', onReady);
    node.addEventListener('parallax-error', onError);
    el = node;
    if (currentSrc) {
      node.setAttribute('src', currentSrc);
      if (currentDepth) node.setAttribute('src-depth', currentDepth);
    }
    stage.appendChild(node);
    if (on && node === el) {
      if (node.dataset.state === 'ready') reveal();
      else if (node.dataset.state === 'unsupported' || node.dataset.state === 'error') fail();
    }
  };

  const stop = () => {
    on = false;
    pending = false;
    runId++;
    activePointerId = null;
    if (el) {
      el.removeEventListener('parallax-ready', onReady);
      el.removeEventListener('parallax-error', onError);
      el.remove();
      el = null;
    }
    img.style.opacity = '';
    stage.style.touchAction = '';
    button.setAttribute('aria-pressed', 'false');
    status.textContent = '';
  };

  const steer = (e: PointerEvent) => {
    if (!el) return;
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
    const y = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
    el.setPointer(x, y);
  };
  stage.addEventListener('pointerdown', (e) => {
    if (!on || !el || e.pointerType === 'mouse') return;
    activePointerId = e.pointerId;
    // Tilt readings arrive every frame and would overwrite the finger, so pause them while dragging.
    el.setAttribute('trigger', 'hover');
    steer(e);
  });
  stage.addEventListener('pointermove', (e) => {
    if (on && el && activePointerId === e.pointerId) steer(e);
  });
  const release = (e: PointerEvent) => {
    if (activePointerId !== e.pointerId) return;
    activePointerId = null;
    el?.setAttribute('trigger', TRIGGER);
    el?.setPointer(null);
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);

  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    if (on) { stop(); return; }
    // iOS Safari requires DeviceOrientationEvent.requestPermission() inside the click tick.
    try {
      const ctor = (globalThis as { DeviceOrientationEvent?: GyroCtor }).DeviceOrientationEvent;
      void Promise.resolve(ctor?.requestPermission?.()).catch(() => {});
    } catch {}
    on = true;
    button.setAttribute('aria-pressed', 'true');
    stage.style.touchAction = 'pan-y';
    void mount();
  });

  return {
    show(src: string, depth: string) {
      currentSrc = src;
      currentDepth = depth;
      if (!on) return;
      if (el) applyPhoto(el, src, depth);
      else if (!pending) void mount();
    },
    stop,
    /** The 3D view is on screen, not merely switched on (loading or failed). */
    get showing() { return on && img.style.opacity === '0'; },
  };
}
