import {
  decodeMinimapData,
  resolvePlaceName,
  type MinimapData,
  type MinimapLang,
  type MinimapRawData,
} from './place-name.ts';

export interface MinimapPose {
  x: number;
  z: number;
  headingDeg: number;
}

export type MinimapZoomMode = 'local' | 'region';

export interface MinimapViewport {
  centerX: number;
  centerZ: number;
  spanM: number;
  width: number;
  height: number;
}

export interface MountMinimapOptions {
  lang?: MinimapLang;
  dataUrl?: string;
  reducedMotion?: () => boolean;
}

export interface MinimapController {
  update(pose: MinimapPose): void;
  setVisible(visible: boolean): void;
  setLanguage(lang: MinimapLang): void;
  toggleMode(): void;
  getMode(): MinimapZoomMode;
  destroy(): void;
}

/** Width/height represented across the minimap in zoomed local mode (~25 km around the user). */
export const LOCAL_SPAN_M = 25000;

/** Fallback Kansai 5-prefecture extent used before minimap.json finishes loading. */
const DEFAULT_REGION_BOUNDS: readonly [number, number, number, number] = [-137600, -86200, 63600, 127000];

/** Compute the north-up viewport for zoomed local mode or whole-region overview mode. */
export function computeMinimapViewport(
  mode: MinimapZoomMode,
  centerX: number,
  centerZ: number,
  regionBounds: readonly [number, number, number, number],
  width: number,
  height: number,
): MinimapViewport {
  if (mode === 'local') {
    return { centerX, centerZ, spanM: LOCAL_SPAN_M, width, height };
  }
  const [minX, minZ, maxX, maxZ] = regionBounds;
  const spanX = Math.max(1000, maxX - minX);
  const spanZ = Math.max(1000, maxZ - minZ);
  const minDim = Math.max(1, Math.min(width, height));
  const fitX = spanX * (minDim / Math.max(1, width));
  const fitZ = spanZ * (minDim / Math.max(1, height));
  return {
    centerX: (minX + maxX) * 0.5,
    centerZ: (minZ + maxZ) * 0.5,
    spanM: Math.max(fitX, fitZ) * 1.12,
    width,
    height,
  };
}

/** Project hero local metres `(worldX, worldZ)` (+x east, +z south) into north-up canvas pixels. */
export function worldToMinimap(
  worldX: number,
  worldZ: number,
  vp: MinimapViewport,
): { px: number; py: number } {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  return {
    px: vp.width * 0.5 + (worldX - vp.centerX) * scale,
    py: vp.height * 0.5 + (worldZ - vp.centerZ) * scale,
  };
}

function traceRings(ctx: CanvasRenderingContext2D, rings: readonly Float32Array[], vp: MinimapViewport) {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  const halfW = vp.width * 0.5;
  const halfH = vp.height * 0.5;
  const cx = vp.centerX;
  const cz = vp.centerZ;
  for (const ring of rings) {
    if (ring.length < 6) continue;
    ctx.moveTo(halfW + (ring[0] - cx) * scale, halfH + (ring[1] - cz) * scale);
    for (let i = 2; i < ring.length; i += 2) {
      ctx.lineTo(halfW + (ring[i] - cx) * scale, halfH + (ring[i + 1] - cz) * scale);
    }
    ctx.closePath();
  }
}

function viewportIntersection(vp: MinimapViewport) {
  const scale = Math.min(vp.width, vp.height) / Math.max(1, vp.spanM);
  const halfWorldW = (vp.width * 0.5) / scale;
  const halfWorldH = (vp.height * 0.5) / scale;
  const left = vp.centerX - halfWorldW, right = vp.centerX + halfWorldW;
  const top = vp.centerZ - halfWorldH, bottom = vp.centerZ + halfWorldH;
  return (bbox: readonly [number, number, number, number]) =>
    bbox[2] >= left && bbox[0] <= right && bbox[3] >= top && bbox[1] <= bottom;
}

/**
 * Mount the minimal explore-mode minimap & current place label inside `container`.
 * Expects optional `[data-minimap-primary]`, `[data-minimap-secondary]`, `[data-minimap-toggle]`
 * and `canvas` descendants, or creates them if absent.
 */
export function mountMinimap(container: HTMLElement, opts: MountMinimapOptions = {}): MinimapController {
  let lang: MinimapLang = opts.lang ?? 'ja';
  const dataUrl = opts.dataUrl ?? '/kansai/minimap.json';
  const isReducedMotion = opts.reducedMotion ?? (() => false);

  const primaryEl =
    container.querySelector<HTMLElement>('[data-minimap-primary]') ??
    (() => {
      const el = document.createElement('p');
      el.className = 'minimap-primary';
      el.dataset.minimapPrimary = '';
      container.appendChild(el);
      return el;
    })();
  const secondaryEl =
    container.querySelector<HTMLElement>('[data-minimap-secondary]') ??
    (() => {
      const el = document.createElement('p');
      el.className = 'minimap-secondary';
      el.dataset.minimapSecondary = '';
      container.appendChild(el);
      return el;
    })();
  const toggleBtn =
    container.querySelector<HTMLButtonElement>('[data-minimap-toggle]') ??
    (() => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'minimap-pad';
      btn.dataset.minimapToggle = '';
      container.appendChild(btn);
      return btn;
    })();
  const canvas =
    toggleBtn.querySelector<HTMLCanvasElement>('canvas') ??
    (() => {
      const c = document.createElement('canvas');
      toggleBtn.appendChild(c);
      return c;
    })();

  const ctx = canvas.getContext('2d');

  let data: MinimapData | null = null;
  let fetchAbort: AbortController | null = null;
  let fetchStarted = false;

  let visible = false;
  let mode: MinimapZoomMode = 'local';
  let destroyed = false;

  let pose: MinimapPose | null = null;
  let smoothX = 0;
  let smoothZ = 0;
  let smoothSpan = LOCAL_SPAN_M;
  let smoothInitialized = false;
  let rafId = 0;
  let lastFrameMs = 0;
  let lastPrimary = '';
  let lastSecondary = '';
  let cssWidth = 0;
  let cssHeight = 0;
  let lastDpr = 0;

  const syncAria = () => {
    const label =
      mode === 'local'
        ? lang === 'en'
          ? 'Minimap (25 km view). Click to show the whole Kansai region.'
          : 'ミニマップ（周辺25 km表示）。クリックで関西全域に切り替え。'
        : lang === 'en'
          ? 'Minimap (whole Kansai region). Click to zoom back in.'
          : 'ミニマップ（関西全域表示）。クリックで周辺表示に切り替え。';
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.setAttribute('aria-pressed', String(mode === 'region'));
    toggleBtn.title =
      mode === 'local'
        ? lang === 'en'
          ? 'Show whole region'
          : '全域を表示'
        : lang === 'en'
          ? 'Zoom to 25 km'
          : '周辺25 kmを表示';
  };

  const currentDpr = () => Math.min(window.devicePixelRatio || 1, 3);
  const syncCanvasSize = (): boolean => {
    const rect = canvas.getBoundingClientRect();
    const w = Math.round(rect.width) || 160;
    const h = Math.round(rect.height) || w;
    const dpr = currentDpr();
    if (w === cssWidth && h === cssHeight && dpr === lastDpr) return false;
    cssWidth = w;
    cssHeight = h;
    lastDpr = dpr;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    return true;
  };

  const updateLabels = () => {
    if (!pose) return;
    const resolved = resolvePlaceName(pose.x, pose.z, data, lang);
    if (resolved.primary !== lastPrimary) {
      lastPrimary = resolved.primary;
      primaryEl.textContent = resolved.primary;
    }
    if (resolved.secondary !== lastSecondary) {
      lastSecondary = resolved.secondary;
      secondaryEl.textContent = resolved.secondary;
      secondaryEl.hidden = !resolved.secondary;
    }
  };

  const targetViewport = (): MinimapViewport => {
    const bounds = data?.bounds ?? DEFAULT_REGION_BOUNDS;
    const w = cssWidth || 160;
    const h = cssHeight || w;
    const ux = pose?.x ?? 0;
    const uz = pose?.z ?? 0;
    return computeMinimapViewport(mode, ux, uz, bounds, w, h);
  };

  const draw = () => {
    if (!ctx || !visible || destroyed) return;
    const w = cssWidth;
    const h = cssHeight;
    if (w <= 0 || h <= 0) return;

    const dpr = lastDpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const vp: MinimapViewport = {
      centerX: smoothX,
      centerZ: smoothZ,
      spanM: smoothSpan,
      width: w,
      height: h,
    };

    // Subtle sea / backdrop tone inside the minimal frame.
    ctx.fillStyle = 'rgba(10, 14, 20, 0.34)';
    ctx.fillRect(0, 0, w, h);

    if (data) {
      const intersects = viewportIntersection(vp);
      const visiblePrefectures = data.prefectures.filter(pref => intersects(pref.bbox));
      // 1. Landmass fill: translucent dark grey for the 5 prefectures.
      ctx.beginPath();
      for (const pref of visiblePrefectures) {
        traceRings(ctx, pref.rings, vp);
      }
      ctx.fillStyle = 'rgba(34, 40, 48, 0.72)';
      ctx.fill();

      // 2. Municipal / ward boundaries as delicate hairlines.
      const zoomedWeight = Math.max(0, Math.min(1, 1 - (vp.spanM - LOCAL_SPAN_M) / 140000));
      ctx.beginPath();
      for (const muni of data.municipalities) {
        if (!intersects(muni.bbox)) continue;
        traceRings(ctx, muni.rings, vp);
      }
      ctx.strokeStyle = `rgba(255, 255, 255, ${(0.12 + 0.14 * zoomedWeight).toFixed(3)})`;
      ctx.lineWidth = 0.5 + 0.25 * zoomedWeight;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // 3. Lake Biwa, Lake Yogo & major rivers in soft blue (even-odd preserves islands like Nakanoshima).
      ctx.beginPath();
      traceRings(ctx, data.lakes, vp);
      ctx.fillStyle = 'rgba(116, 178, 226, 0.76)';
      ctx.fill('evenodd');

      ctx.beginPath();
      traceRings(ctx, data.rivers, vp);
      ctx.fillStyle = 'rgba(116, 178, 226, 0.72)';
      ctx.fill('evenodd');
      ctx.strokeStyle = 'rgba(128, 190, 236, 0.58)';
      ctx.lineWidth = zoomedWeight > 0.4 ? 0.85 : 0.6;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // 4. Prefecture outlines in crisp thin white strokes on top.
      ctx.beginPath();
      for (const pref of visiblePrefectures) {
        traceRings(ctx, pref.rings, vp);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.82)';
      ctx.lineWidth = 1.05;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }

    // 5. Minimal north indicator in the top-right corner.
    ctx.fillStyle = 'rgba(244, 249, 252, 0.52)';
    ctx.font = '600 8.5px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText('N', w - 6, 5);

    // 6. User position: crisp small warm-yellow arrowhead pointing in headingDeg.
    if (pose) {
      const { px, py } = worldToMinimap(pose.x, pose.z, vp);
      const clampedX = Math.max(7, Math.min(w - 7, px));
      const clampedY = Math.max(7, Math.min(h - 7, py));
      const rad = (pose.headingDeg * Math.PI) / 180;
      const s = w < 130 ? 0.84 : 1;

      ctx.save();
      ctx.translate(clampedX, clampedY);
      ctx.rotate(rad);
      ctx.beginPath();
      ctx.moveTo(0, -6.5 * s);
      ctx.lineTo(4.6 * s, 5.2 * s);
      ctx.lineTo(0, 2.5 * s);
      ctx.lineTo(-4.6 * s, 5.2 * s);
      ctx.closePath();
      ctx.fillStyle = '#f5d247';
      ctx.strokeStyle = 'rgba(10, 14, 20, 0.88)';
      ctx.lineWidth = 1.25;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.fill();
      ctx.restore();
    }
  };

  const stopAnim = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastFrameMs = 0;
  };

  const stepAnim = (now: number) => {
    rafId = 0;
    if (!visible || destroyed) return;
    syncCanvasSize();
    const target = targetViewport();
    if (!smoothInitialized || isReducedMotion()) {
      smoothX = target.centerX;
      smoothZ = target.centerZ;
      smoothSpan = target.spanM;
      smoothInitialized = true;
      draw();
      return;
    }
    const dt = lastFrameMs ? Math.min(0.1, Math.max(0.001, (now - lastFrameMs) / 1000)) : 1 / 60;
    lastFrameMs = now;
    const alpha = 1 - Math.exp(-10 * dt);
    smoothX += (target.centerX - smoothX) * alpha;
    smoothZ += (target.centerZ - smoothZ) * alpha;
    smoothSpan += (target.spanM - smoothSpan) * alpha;

    const posErr = Math.hypot(target.centerX - smoothX, target.centerZ - smoothZ);
    const spanErr = Math.abs(target.spanM - smoothSpan);
    if (posErr > 12 || spanErr > 40) {
      rafId = requestAnimationFrame(stepAnim);
    } else {
      smoothX = target.centerX;
      smoothZ = target.centerZ;
      smoothSpan = target.spanM;
      lastFrameMs = 0;
    }
    draw();
  };

  const scheduleDraw = () => {
    if (!visible || destroyed) return;
    if (!rafId) rafId = requestAnimationFrame(stepAnim);
  };

  const ensureData = () => {
    if (fetchStarted || destroyed) return;
    fetchStarted = true;
    fetchAbort = new AbortController();
    void fetch(dataUrl, { signal: fetchAbort.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MinimapRawData>;
      })
      .then((raw) => {
        if (destroyed) return;
        data = decodeMinimapData(raw);
        updateLabels();
        scheduleDraw();
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        fetchStarted = false;
      });
  };

  const onToggleClick = (e: MouseEvent) => {
    e.stopPropagation();
    mode = mode === 'local' ? 'region' : 'local';
    container.dataset.zoom = mode;
    syncAria();
    scheduleDraw();
  };

  const stopProp = (e: Event) => e.stopPropagation();
  toggleBtn.addEventListener('click', onToggleClick);
  toggleBtn.addEventListener('pointerdown', stopProp);
  toggleBtn.addEventListener('wheel', stopProp, { passive: true });

  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (visible && !destroyed) scheduleDraw();
        })
      : null;
  resizeObserver?.observe(canvas);

  container.dataset.zoom = mode;
  container.setAttribute('aria-hidden', 'true');
  container.inert = true;
  syncAria();

  return {
    update(nextPose: MinimapPose) {
      if (destroyed) return;
      if (pose?.x === nextPose.x && pose.z === nextPose.z) {
        if (pose.headingDeg === nextPose.headingDeg && lastDpr === currentDpr()) return;
        pose = nextPose;
        scheduleDraw();
        return;
      }
      pose = nextPose;
      if (!smoothInitialized) {
        syncCanvasSize();
        const target = targetViewport();
        smoothX = target.centerX;
        smoothZ = target.centerZ;
        smoothSpan = target.spanM;
        smoothInitialized = true;
      }
      updateLabels();
      if (visible) scheduleDraw();
    },

    setVisible(nextVisible: boolean) {
      if (destroyed || nextVisible === visible) return;
      visible = nextVisible;
      container.classList.toggle('is-visible', visible);
      container.setAttribute('aria-hidden', String(!visible));
      container.inert = !visible;
      if (visible) {
        ensureData();
        // Snap immediately to current pose when revealing so the map never flies in from (0,0).
        if (pose) {
          syncCanvasSize();
          const target = targetViewport();
          smoothX = target.centerX;
          smoothZ = target.centerZ;
          smoothSpan = target.spanM;
          smoothInitialized = true;
          updateLabels();
        }
        scheduleDraw();
      } else {
        stopAnim();
      }
    },

    setLanguage(nextLang: MinimapLang) {
      if (destroyed || nextLang === lang) return;
      lang = nextLang;
      syncAria();
      updateLabels();
    },

    toggleMode() {
      if (destroyed) return;
      mode = mode === 'local' ? 'region' : 'local';
      container.dataset.zoom = mode;
      syncAria();
      scheduleDraw();
    },

    getMode() {
      return mode;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      visible = false;
      stopAnim();
      fetchAbort?.abort();
      fetchAbort = null;
      resizeObserver?.disconnect();
      toggleBtn.removeEventListener('click', onToggleClick);
      toggleBtn.removeEventListener('pointerdown', stopProp);
      toggleBtn.removeEventListener('wheel', stopProp);
    },
  };
}
