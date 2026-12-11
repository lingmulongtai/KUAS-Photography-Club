// Licenses: licenses/img-auto-parallax-MIT.txt, licenses/depth-anything-v2-Apache-2.0.txt.
import type { ImgAutoParallaxElement } from 'img-auto-parallax/types';
import {
  chooseCoverCutoff,
  COVER_STRENGTH,
  parseFocusPosition,
  rgbaToNearness,
  type DepthMap,
  type GlyphRect,
} from '../lib/trip-cover';

interface ParallaxModule {
  defineImgAutoParallax(tag?: string): unknown;
}

interface PrimitivesModule {
  getRenderGpu?(): Promise<{ device?: { gpu?: { lost?: Promise<unknown> } } }>;
}

const RECOMPUTE_DEBOUNCE_MS = 120;
const IDLE_TIMEOUT_MS = 2000;
const CUTOFF_EPSILON = 0.005;

let parallaxModPromise: Promise<ParallaxModule> | null = null;
let primitivesModPromise: Promise<PrimitivesModule | null> | null = null;

function loadParallaxModule(): Promise<ParallaxModule> {
  parallaxModPromise ??= import('img-auto-parallax').catch((err) => {
    parallaxModPromise = null;
    throw err;
  });
  return parallaxModPromise;
}

function loadPrimitivesModule(): Promise<PrimitivesModule | null> {
  primitivesModPromise ??= import('img-auto-parallax/primitives').catch(() => null);
  return primitivesModPromise;
}

export function canEnhanceCover(depthSrc: string): boolean {
  if (!depthSrc) return false;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (typeof window.isSecureContext !== 'undefined' && !window.isSecureContext) return false;
  if (!('gpu' in navigator) || !navigator.gpu) return false;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn?.saveData) return false;
  return true;
}

/** Collect per-glyph em-box ink rects for a heading in cover-frame-local CSS px. */
export function collectGlyphRects(heading: HTMLElement, frameRect: DOMRect): GlyphRect[] {
  const doc = heading.ownerDocument;
  const walker = doc.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  const em = parseFloat(getComputedStyle(heading).fontSize) || 0;
  const rects: GlyphRect[] = [];

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? '';
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const ch = text.slice(i, i + step);
      if (!/^\s+$/.test(ch)) {
        range.setStart(node, i);
        range.setEnd(node, i + step);
        const list = range.getClientRects();
        for (let r = 0; r < list.length; r++) {
          const box = list[r];
          if (box.width > 0.5 && box.height > 0.5) {
            const inkHeight = em > 0 ? Math.min(box.height, em) : box.height;
            const inkTop = box.top + (box.height - inkHeight) * 0.5;
            rects.push({
              left: box.left - frameRect.left,
              top: inkTop - frameRect.top,
              width: box.width,
              height: inkHeight,
            });
          }
        }
      }
      i += step;
    }
  }
  range.detach?.();
  return rects;
}

async function decodeDepthPng(url: string): Promise<DepthMap | null> {
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!(width > 0 && height > 0)) return null;

    let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    return { width, height, nearness: rgbaToNearness(data, width, height) };
  } catch {
    return null;
  }
}

async function waitForImageReady(img: HTMLImageElement): Promise<boolean> {
  if (img.complete && img.naturalWidth > 0) return true;
  try {
    await img.decode();
    return img.naturalWidth > 0 && img.naturalHeight > 0;
  } catch {
    return img.naturalWidth > 0 && img.naturalHeight > 0;
  }
}

function waitForPageIdle(signal: { disposed: boolean }): Promise<void> {
  return new Promise((resolve) => {
    const scheduleIdle = () => {
      if (signal.disposed) {
        resolve();
        return;
      }
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => resolve(), { timeout: IDLE_TIMEOUT_MS });
      } else {
        window.setTimeout(() => resolve(), 150);
      }
    };
    if (document.readyState === 'complete') {
      scheduleIdle();
    } else {
      window.addEventListener('load', scheduleIdle, { once: true });
    }
  });
}

export function initTripCover(root: HTMLElement): () => void {
  const photoSrc = root.dataset.src ?? '';
  const depthSrc = root.dataset.depth ?? '';
  const focusCss = root.dataset.focus || '50% 50%';
  const img = root.querySelector<HTMLImageElement>('.cover-img');
  const titleSlot = root.querySelector<HTMLElement>('.cover-title-slot');
  const heading = titleSlot?.querySelector<HTMLElement>('h1');

  if (!photoSrc || !img || !titleSlot || !heading || !canEnhanceCover(depthSrc)) {
    return () => {};
  }

  const focus = parseFocusPosition(focusCss);
  const state = { disposed: false };
  let failed = false;
  let mounting = false;
  let depthMap: DepthMap | null = null;
  let currentCutoff: number | null = null;
  let bgEl: ImgAutoParallaxElement | null = null;
  let fgEl: ImgAutoParallaxElement | null = null;
  let stateObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let debounceTimer = 0;
  let revealRaf = 0;
  let watchingLoss = false;

  const cancelReveal = () => {
    if (revealRaf) {
      cancelAnimationFrame(revealRaf);
      revealRaf = 0;
    }
  };

  const unmountLayers = () => {
    cancelReveal();
    stateObserver?.disconnect();
    stateObserver = null;
    if (bgEl) {
      bgEl.removeEventListener('parallax-ready', syncLayerVisibility);
      bgEl.removeEventListener('parallax-error', failPermanently);
      bgEl.remove();
      bgEl = null;
    }
    if (fgEl) {
      fgEl.removeEventListener('parallax-ready', syncLayerVisibility);
      fgEl.removeEventListener('parallax-error', failPermanently);
      fgEl.remove();
      fgEl = null;
    }
    delete root.dataset.coverState;
  };

  const failPermanently = () => {
    failed = true;
    currentCutoff = null;
    delete root.dataset.coverCutoff;
    unmountLayers();
    resizeObserver?.disconnect();
    resizeObserver = null;
  };

  const watchDeviceLoss = () => {
    if (watchingLoss || state.disposed || failed) return;
    watchingLoss = true;
    void loadPrimitivesModule().then(async (primitives) => {
      if (state.disposed || failed || !primitives?.getRenderGpu) return;
      try {
        const gpu = await primitives.getRenderGpu();
        const lost = gpu?.device?.gpu?.lost;
        if (!lost) return;
        await lost;
        if (!state.disposed && !failed) failPermanently();
      } catch {
        // Ignore if GPU was not initialized via getRenderGpu.
      }
    });
  };

  const syncLayerVisibility = () => {
    if (state.disposed || failed || !bgEl || !fgEl) return;
    const bgState = bgEl.dataset.state;
    const fgState = fgEl.dataset.state;
    if (bgState === 'error' || bgState === 'unsupported' || fgState === 'error' || fgState === 'unsupported') {
      failPermanently();
      return;
    }
    if (bgState === 'ready' && fgState === 'ready') {
      if (root.dataset.coverState === 'ready' || revealRaf) return;
      revealRaf = requestAnimationFrame(() => {
        revealRaf = 0;
        if (state.disposed || failed || !bgEl || !fgEl) return;
        if (bgEl.dataset.state === 'ready' && fgEl.dataset.state === 'ready') {
          root.dataset.coverState = 'ready';
          watchDeviceLoss();
        }
      });
    } else {
      cancelReveal();
      if (root.dataset.coverState === 'ready') delete root.dataset.coverState;
    }
  };

  const makeLayer = (layer: 'background' | 'foreground', cutoff: number): ImgAutoParallaxElement => {
    const el = document.createElement('img-auto-parallax') as ImgAutoParallaxElement;
    el.className = `cover-layer cover-layer--${layer === 'background' ? 'bg' : 'fg'}`;
    el.setAttribute('alt', '');
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('renderer', 'webgpu');
    el.setAttribute('layer', layer);
    el.setAttribute('strength', String(COVER_STRENGTH));
    el.setAttribute('trigger', 'auto');
    el.setAttribute('trigger-hover-target', 'document');
    el.setAttribute('idle', 'none');
    el.setAttribute('cutoff', cutoff.toFixed(2));
    el.setAttribute('src', photoSrc);
    el.setAttribute('src-depth', depthSrc);
    el.style.objectPosition = focusCss;
    el.addEventListener('parallax-ready', syncLayerVisibility);
    el.addEventListener('parallax-error', failPermanently);
    return el;
  };

  const mountLayers = async () => {
    if (state.disposed || failed || mounting || (bgEl && fgEl)) return;
    mounting = true;
    let mod: ParallaxModule;
    try {
      mod = await loadParallaxModule();
    } catch {
      mounting = false;
      failPermanently();
      return;
    }
    mounting = false;
    if (state.disposed || failed || currentCutoff === null) return;

    mod.defineImgAutoParallax();
    const activeCutoff = currentCutoff;
    const bg = makeLayer('background', activeCutoff);
    const fg = makeLayer('foreground', activeCutoff);
    bgEl = bg;
    fgEl = fg;

    stateObserver = new MutationObserver(syncLayerVisibility);
    stateObserver.observe(bg, { attributes: true, attributeFilter: ['data-state'] });
    stateObserver.observe(fg, { attributes: true, attributeFilter: ['data-state'] });

    titleSlot.before(bg);
    titleSlot.after(fg);
    syncLayerVisibility();
  };

  const recompute = () => {
    if (state.disposed || failed || !depthMap) return;
    const rect = root.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && img.naturalWidth > 0 && img.naturalHeight > 0)) return;

    const glyphs = collectGlyphRects(heading, rect);
    const result = chooseCoverCutoff({
      depth: depthMap,
      box: [rect.width, rect.height],
      image: [img.naturalWidth, img.naturalHeight],
      focus,
      glyphs,
    });

    if (result.cutoff === null) {
      currentCutoff = null;
      delete root.dataset.coverCutoff;
      delete root.dataset.coverOcclusion;
      delete root.dataset.coverMaxGlyph;
      unmountLayers();
      return;
    }

    const prev = currentCutoff;
    currentCutoff = result.cutoff;
    root.dataset.coverCutoff = result.cutoff.toFixed(2);
    root.dataset.coverOcclusion = result.totalOcclusion.toFixed(3);
    root.dataset.coverMaxGlyph = result.maxGlyphOcclusion.toFixed(3);

    if (bgEl && fgEl) {
      if (prev === null || Math.abs(prev - result.cutoff) >= CUTOFF_EPSILON) {
        const val = result.cutoff.toFixed(2);
        bgEl.setAttribute('cutoff', val);
        fgEl.setAttribute('cutoff', val);
      }
    } else if (!mounting) {
      void mountLayers();
    }
  };

  const scheduleRecompute = () => {
    if (state.disposed || failed) return;
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(recompute, RECOMPUTE_DEBOUNCE_MS);
  };

  const reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const onMotionChange = (e: MediaQueryListEvent) => {
    if (e.matches) failPermanently();
  };
  reducedMotionQuery?.addEventListener('change', onMotionChange);

  const onOrientationChange = () => scheduleRecompute();
  const dispose = () => {
    state.disposed = true;
    window.clearTimeout(debounceTimer);
    window.removeEventListener('orientationchange', onOrientationChange);
    window.removeEventListener('pagehide', dispose);
    reducedMotionQuery?.removeEventListener('change', onMotionChange);
    resizeObserver?.disconnect();
    resizeObserver = null;
    unmountLayers();
  };
  window.addEventListener('pagehide', dispose, { once: true });

  void (async () => {
    await waitForPageIdle(state);
    if (state.disposed || failed || !canEnhanceCover(depthSrc)) return;

    const [imgOk, decodedDepth] = await Promise.all([
      waitForImageReady(img),
      decodeDepthPng(depthSrc),
    ]);
    if (state.disposed || failed || !imgOk || !decodedDepth) return;
    depthMap = decodedDepth;

    // Wait briefly for web fonts before the initial measurement so glyph boxes are accurate.
    if (document.fonts?.ready) {
      await Promise.race([
        document.fonts.ready.catch(() => {}),
        new Promise((r) => window.setTimeout(r, 1200)),
      ]);
      if (state.disposed || failed) return;
    }

    recompute();

    // Recompute again if fonts finish loading after the timeout.
    if (document.fonts?.status !== 'loaded') {
      void document.fonts?.ready.then(() => scheduleRecompute()).catch(() => {});
    }

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(scheduleRecompute);
      resizeObserver.observe(root);
    }
    window.addEventListener('orientationchange', onOrientationChange);
  })();

  return dispose;
}
