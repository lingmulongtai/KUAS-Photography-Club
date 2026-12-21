/**
 * KUAS Sketchbook & Exposure-Scale Custom Scrollbar runtime.
 *
 * Pure math helpers (`computeThumbMetrics`, `thumbDeltaToScrollDelta`,
 * `computeTrackClickScroll`, `computeHorizontalWheelDelta`) are exported cleanly
 * with zero DOM dependencies so Node unit tests verify every boundary case.
 *
 * Runtime API:
 * - `initCustomScrollbars(root?)` — idempotent global initializer (root viewport + auto-discovery + MutationObserver).
 * - `attachCustomScrollbar(el, opts?)` — attach/configure a single scrollable container (idempotent).
 * - `refreshCustomScrollbars(el?)` — force immediate thumb/visibility sync for one element or all controllers.
 */

export type ScrollAxis = 'y' | 'x' | 'both';
export type ScrollbarTone = 'default' | 'dark' | 'brand';

export interface ThumbMetrics {
  /** True when content meaningfully overflows the viewport beyond subpixel rounding. */
  overflows: boolean;
  /** Maximum valid scroll offset (`scrollSize - clientSize`), clamped >= 0. */
  maxScroll: number;
  /** Normalized scroll progress in [0, 1]. */
  progress: number;
  /** Computed thumb length in px along the track (0 when `!overflows`). */
  thumbSize: number;
  /** Computed thumb offset in px from track start (0 when `!overflows`). */
  thumbOffset: number;
  /** Travel distance available for the thumb (`trackSize - thumbSize`), >= 0. */
  maxThumbOffset: number;
}

export interface CustomScrollbarOptions {
  axis?: ScrollAxis;
  alwaysVisible?: boolean;
  tone?: ScrollbarTone;
  shell?: HTMLElement | null;
  slotX?: HTMLElement | null;
  slotY?: HTMLElement | null;
  minThumbPx?: number;
  insetStart?: number;
  insetEnd?: number;
  edgeOffset?: number;
  wheelHorizontal?: boolean;
}

export interface CustomScrollbarController {
  readonly target: HTMLElement;
  refresh(): void;
  destroy(): void;
}

/** Ignore <= 2px subpixel rounding overflow (common at 125% / 150% Windows DPI scaling). */
export const OVERFLOW_EPSILON = 2;
export const DEFAULT_MIN_THUMB_PX = 28;
const SCROLL_ACTIVE_MS = 750;
const RAIL_HIT_PX = 14;
const DEFAULT_INSET_Y = 11;
const DEFAULT_INSET_X = 10;
const DEFAULT_EDGE_OFFSET = 4;

/**
 * Compute proportional thumb length and offset for a single scroll axis.
 * Pure, deterministic, side-effect free.
 */
export function computeThumbMetrics(
  scrollPos: number,
  clientSize: number,
  scrollSize: number,
  trackSize: number,
  minThumbPx = DEFAULT_MIN_THUMB_PX,
): ThumbMetrics {
  if (
    !Number.isFinite(clientSize) ||
    !Number.isFinite(scrollSize) ||
    !Number.isFinite(trackSize) ||
    clientSize <= 0 ||
    scrollSize <= 0 ||
    trackSize <= 0
  ) {
    return {
      overflows: false,
      maxScroll: 0,
      progress: 0,
      thumbSize: 0,
      thumbOffset: 0,
      maxThumbOffset: 0,
    };
  }

  const maxScroll = Math.max(0, scrollSize - clientSize);
  if (maxScroll <= OVERFLOW_EPSILON) {
    return {
      overflows: false,
      maxScroll: 0,
      progress: 0,
      thumbSize: 0,
      thumbOffset: 0,
      maxThumbOffset: 0,
    };
  }

  const safeMin = Number.isFinite(minThumbPx) ? Math.max(0, minThumbPx) : DEFAULT_MIN_THUMB_PX;
  const proportional = (clientSize / scrollSize) * trackSize;
  const thumbSize = Math.min(trackSize, Math.max(Math.min(trackSize, safeMin), proportional));
  const maxThumbOffset = Math.max(0, trackSize - thumbSize);

  const safeScroll = Number.isFinite(scrollPos) ? scrollPos : 0;
  const clampedScroll = Math.max(0, Math.min(maxScroll, safeScroll));
  const progress = maxScroll > 0 ? clampedScroll / maxScroll : 0;
  const thumbOffset = progress * maxThumbOffset;

  return {
    overflows: true,
    maxScroll,
    progress,
    thumbSize,
    thumbOffset,
    maxThumbOffset,
  };
}

/**
 * Convert a pointer drag delta along the track (px) into the corresponding content scroll delta (px).
 * Pure, deterministic, exact inverse of `computeThumbMetrics`.
 */
export function thumbDeltaToScrollDelta(
  deltaPx: number,
  clientSize: number,
  scrollSize: number,
  trackSize: number,
  thumbSize: number,
): number {
  if (
    !Number.isFinite(deltaPx) ||
    !Number.isFinite(clientSize) ||
    !Number.isFinite(scrollSize) ||
    !Number.isFinite(trackSize) ||
    !Number.isFinite(thumbSize) ||
    deltaPx === 0
  ) {
    return 0;
  }
  const maxScroll = Math.max(0, scrollSize - clientSize);
  const maxThumbOffset = Math.max(0, trackSize - thumbSize);
  if (maxScroll <= 0 || maxThumbOffset <= 0) return 0;
  return (deltaPx / maxThumbOffset) * maxScroll;
}

/**
 * Compute target scroll offset when clicking a point along the track, centering the thumb there.
 */
export function computeTrackClickScroll(
  clickOffsetPx: number,
  clientSize: number,
  scrollSize: number,
  trackSize: number,
  thumbSize: number,
): number {
  if (
    !Number.isFinite(clickOffsetPx) ||
    !Number.isFinite(clientSize) ||
    !Number.isFinite(scrollSize) ||
    !Number.isFinite(trackSize) ||
    !Number.isFinite(thumbSize)
  ) {
    return 0;
  }
  const maxScroll = Math.max(0, scrollSize - clientSize);
  const maxThumbOffset = Math.max(0, trackSize - thumbSize);
  if (maxScroll <= 0 || maxThumbOffset <= 0) return 0;
  const desiredThumbStart = Math.max(0, Math.min(maxThumbOffset, clickOffsetPx - thumbSize / 2));
  return (desiredThumbStart / maxThumbOffset) * maxScroll;
}

/**
 * Decide whether vertical mouse-wheel input on a horizontal-only container should scroll it
 * horizontally, returning the horizontal pixel delta to apply (or 0 to let page vertical scroll pass through).
 */
export function computeHorizontalWheelDelta(
  deltaX: number,
  deltaY: number,
  scrollLeft: number,
  clientWidth: number,
  scrollWidth: number,
  shiftKey = false,
): number {
  if (
    !Number.isFinite(deltaX) ||
    !Number.isFinite(deltaY) ||
    !Number.isFinite(scrollLeft) ||
    !Number.isFinite(clientWidth) ||
    !Number.isFinite(scrollWidth)
  ) {
    return 0;
  }
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= OVERFLOW_EPSILON) return 0;

  // Let native trackpad horizontal gestures handle themselves when horizontal dominates.
  if (!shiftKey && Math.abs(deltaX) >= Math.abs(deltaY)) return 0;
  if (deltaY === 0) return 0;

  // Release at edges so vertical page scrolling never gets trapped.
  if (deltaY > 0 && scrollLeft >= maxScroll - 0.5) return 0;
  if (deltaY < 0 && scrollLeft <= 0.5) return 0;
  return deltaY;
}

/* ============================================================================
 * Browser Runtime
 * ============================================================================ */

interface AutoSelectorRule {
  selector: string;
  axis: ScrollAxis;
  alwaysVisible?: boolean;
  tone?: ScrollbarTone;
}

const AUTO_SELECTORS: readonly AutoSelectorRule[] = [
  { selector: '.pin-trips-scroll', axis: 'y' },
  { selector: '.pin-trips:not([data-custom-scroll-shell])', axis: 'y' },
  { selector: '.spot-thumbs', axis: 'x', alwaysVisible: true },
  { selector: '.cs-menu', axis: 'y' },
  { selector: '.cs-list', axis: 'y' },
  { selector: '.views', axis: 'x', alwaysVisible: true },
  { selector: '.sky-panel', axis: 'y' },
  { selector: '.sky-chip', axis: 'y' },
  { selector: '.site-tour-body', axis: 'y' },
  { selector: '.tour-bubble.is-docked', axis: 'y' },
  { selector: '.cards.is-rail', axis: 'x', alwaysVisible: true },
  { selector: '.sl-side', axis: 'y' },
  { selector: '.sl-tablist', axis: 'x', alwaysVisible: true },
  { selector: '.table-wrap', axis: 'x', alwaysVisible: true },
];

const AUTO_SELECTOR_QUERY =
  '[data-custom-scroll], ' + AUTO_SELECTORS.map((r) => r.selector).join(', ');

const OVERFLOW_CANDIDATE_QUERY = 'div, aside, nav, ul, ol, pre, section, dialog, article';

type MountMode = 'root' | 'slot' | 'shell' | 'anchored' | 'fixed';

interface AxisState {
  axis: 'x' | 'y';
  mode: MountMode;
  rail: HTMLDivElement;
  track: HTMLDivElement;
  thumb: HTMLDivElement;
  slotEl: HTMLElement | null;
  mountParent: HTMLElement;
  metrics: ThumbMetrics;
  trackSize: number;
  lastThumbSize: string;
  lastThumbOffset: string;
  lastRailLeft: string;
  lastRailTop: string;
  lastRailWidth: string;
  lastRailHeight: string;
  scrollTimer: ReturnType<typeof setTimeout> | undefined;
  dragging: boolean;
  dragPointerId: number;
  dragStartCoord: number;
  dragStartScroll: number;
  cleanup: () => void;
}

const controllersByElement = new WeakMap<HTMLElement, CustomScrollbarController>();
const controllerHasDetachedRail = new WeakMap<CustomScrollbarController, () => boolean>();
const activeControllers = new Set<CustomScrollbarController>();

let overlayHost: HTMLDivElement | null = null;
let initializedDoc: Document | null = null;
let mutationObserver: MutationObserver | null = null;
let globalRaf = 0;
let pendingScanRoots = new Set<ParentNode>();
let pendingIdleScan = false;
let idleScanHandle: ReturnType<typeof setTimeout> | undefined;

function hasDom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isInsideScrollbarDom(node: Node | null): boolean {
  if (!node) return false;
  if (node instanceof HTMLElement) {
    return node.classList.contains('ksb-rail') || Boolean(node.closest('.ksb-rail, .ksb-overlay-host'));
  }
  const parent = node.parentElement;
  return Boolean(parent && parent.closest('.ksb-rail, .ksb-overlay-host'));
}

function isNodeInBody(node: Node): boolean {
  if (!node.isConnected) return false;
  const body = document.body;
  if (!body) return false;
  if (typeof body.contains === 'function') return body.contains(node);
  let cur: Node | null = node;
  while (cur) {
    if (cur === body) return true;
    cur = cur.parentNode ?? (cur as HTMLElement).parentElement ?? null;
  }
  return false;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function getOverlayHost(): HTMLDivElement {
  if (overlayHost && isNodeInBody(overlayHost)) return overlayHost;
  const existing = document.querySelector<HTMLDivElement>('.ksb-overlay-host');
  if (existing && isNodeInBody(existing)) {
    overlayHost = existing;
    return existing;
  }
  const host = document.createElement('div');
  host.className = 'ksb-overlay-host';
  host.setAttribute('aria-hidden', 'true');
  document.body.appendChild(host);
  overlayHost = host;
  return host;
}

function applyRailRect(
  state: AxisState,
  left: string,
  top: string,
  width: string,
  height: string,
): void {
  const { style } = state.rail;
  if (state.lastRailLeft !== left) {
    state.lastRailLeft = left;
    style.left = left;
  }
  if (state.lastRailTop !== top) {
    state.lastRailTop = top;
    style.top = top;
  }
  if (state.lastRailWidth !== width) {
    state.lastRailWidth = width;
    style.width = width;
  }
  if (state.lastRailHeight !== height) {
    state.lastRailHeight = height;
    style.height = height;
  }
}

function parseAxisAttr(value: string | undefined): ScrollAxis | undefined {
  if (value === 'y' || value === 'x' || value === 'both') return value;
  return undefined;
}

function parseToneAttr(value: string | undefined): ScrollbarTone | undefined {
  if (value === 'dark' || value === 'brand' || value === 'default') return value;
  return undefined;
}

function resolveAutoOptions(el: HTMLElement): CustomScrollbarOptions {
  const opts: CustomScrollbarOptions = {};

  for (const rule of AUTO_SELECTORS) {
    if (el.matches?.(rule.selector)) {
      opts.axis = rule.axis;
      if (rule.alwaysVisible) opts.alwaysVisible = true;
      if (rule.tone) opts.tone = rule.tone;
      break;
    }
  }

  const attrAxis = parseAxisAttr(el.dataset.customScroll);
  if (attrAxis) opts.axis = attrAxis;

  if (el.dataset.customScrollAlways === 'true' || el.dataset.customScrollAlways === '') {
    opts.alwaysVisible = true;
  } else if (el.dataset.customScrollAlways === 'false') {
    opts.alwaysVisible = false;
  }

  const attrTone = parseToneAttr(el.dataset.customScrollTone);
  if (attrTone) opts.tone = attrTone;

  if (!opts.axis) {
    const cs = window.getComputedStyle(el);
    const canY = cs.overflowY === 'auto' || cs.overflowY === 'scroll';
    const canX = cs.overflowX === 'auto' || cs.overflowX === 'scroll';
    if (canY && canX) opts.axis = 'both';
    else if (canX) opts.axis = 'x';
    else opts.axis = 'y';
  }

  return opts;
}

function findShell(el: HTMLElement, explicit?: HTMLElement | null): HTMLElement | null {
  if (explicit) return explicit;
  const shell = el.closest<HTMLElement>('[data-custom-scroll-shell]');
  if (shell && shell !== el) return shell;
  return null;
}

function findSlot(
  el: HTMLElement,
  axis: 'x' | 'y',
  shell: HTMLElement | null,
  explicit?: HTMLElement | null,
): HTMLElement | null {
  if (explicit) return explicit;

  const targetId = el.dataset.customScrollId || el.id;
  if (targetId) {
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(targetId)
        : targetId.replace(/["\\]/g, '\\$&');
    const byFor = document.querySelector<HTMLElement>(
      `[data-custom-scroll-bar="${axis}"][data-custom-scroll-for="${escapedId}"]`,
    );
    if (byFor) return byFor;
  }

  // Check immediate siblings first (e.g., `<div class="spot-thumbs"></div><div data-custom-scroll-bar="x"></div>`).
  const next = el.nextElementSibling;
  if (next instanceof HTMLElement && next.getAttribute('data-custom-scroll-bar') === axis) {
    return next;
  }
  const prev = el.previousElementSibling;
  if (prev instanceof HTMLElement && prev.getAttribute('data-custom-scroll-bar') === axis) {
    return prev;
  }

  if (shell) {
    const inside = shell.querySelector<HTMLElement>(`:scope > [data-custom-scroll-bar="${axis}"]`);
    if (inside) return inside;
  }

  return null;
}

function isTargetVisible(el: HTMLElement, isRoot: boolean): boolean {
  if (!el.isConnected) return false;
  const docEl = document.documentElement;

  if (isRoot) {
    if (docEl.classList.contains('hero-intro-open') || docEl.classList.contains('menu-open')) {
      return false;
    }
    const htmlStyle = window.getComputedStyle(docEl);
    if (htmlStyle.overflowY === 'hidden' || htmlStyle.overflowY === 'clip') return false;
    if (document.body) {
      const bodyStyle = window.getComputedStyle(document.body);
      if (bodyStyle.overflowY === 'hidden' || bodyStyle.overflowY === 'clip') return false;
    }
    return true;
  }

  if (el.hidden || el.closest('[hidden]')) return false;

  // Hide background overlays while full-screen modal intro or mobile menu drawer is open,
  // unless the scroller itself belongs to that open overlay.
  if (docEl.classList.contains('hero-intro-open') && !el.closest('.hero-intro')) return false;
  if (docEl.classList.contains('menu-open') && !el.closest('.site-header')) return false;

  const cs = window.getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
    return false;
  }
  const opacity = Number.parseFloat(cs.opacity);
  if (Number.isFinite(opacity) && opacity < 0.05) return false;

  return true;
}

function computeOverlayZIndex(el: HTMLElement): number {
  if (el.closest('.map-tour')) return 65;
  if (el.closest('.site-header')) return 55;
  if (el.closest('.cs-wrap')) return 52;
  if (el.closest('.hero-pin')) return 50;
  return 48;
}

function createRailDom(
  axis: 'x' | 'y',
  mode: MountMode,
  alwaysVisible: boolean,
  tone: ScrollbarTone,
): { rail: HTMLDivElement; track: HTMLDivElement; thumb: HTMLDivElement } {
  const rail = document.createElement('div');
  rail.className = `ksb-rail ksb-rail--${axis} ksb-rail--${mode === 'root' ? 'root' : mode}`;
  if (alwaysVisible) rail.classList.add('is-always');
  if (tone !== 'default') rail.dataset.ksbTone = tone;
  rail.setAttribute('aria-hidden', 'true');

  const track = document.createElement('div');
  track.className = 'ksb-track';

  const thumb = document.createElement('div');
  thumb.className = 'ksb-thumb';

  track.appendChild(thumb);
  rail.appendChild(track);
  return { rail, track, thumb };
}

/**
 * Attach a custom KUAS sketchbook scrollbar to a scrollable element (or `document.documentElement`).
 * Idempotent: returns the existing controller if already attached.
 */
export function attachCustomScrollbar(
  el: HTMLElement,
  opts: CustomScrollbarOptions = {},
): CustomScrollbarController {
  const existing = controllersByElement.get(el);
  if (existing) {
    if (controllerHasDetachedRail.get(existing)?.()) {
      existing.destroy();
    } else {
      existing.refresh();
      return existing;
    }
  }

  const isRoot = el === document.documentElement;
  const resolved = isRoot ? { axis: 'y' as ScrollAxis, ...opts } : { ...resolveAutoOptions(el), ...opts };
  const axisMode: ScrollAxis = resolved.axis ?? 'y';
  const axes: ('x' | 'y')[] = axisMode === 'both' ? ['y', 'x'] : [axisMode];
  const minThumbPx = resolved.minThumbPx ?? DEFAULT_MIN_THUMB_PX;
  const tone: ScrollbarTone = resolved.tone ?? 'default';
  const alwaysVisible = Boolean(resolved.alwaysVisible);
  const edgeOffset = resolved.edgeOffset ?? DEFAULT_EDGE_OFFSET;

  const shell = isRoot ? null : findShell(el, resolved.shell);
  if (shell && el.isConnected) {
    const shellPos = window.getComputedStyle(shell).position;
    if (shellPos === 'static') shell.classList.add('ksb-shell-rel');
  }

  if (!isRoot) {
    el.dataset.ksbBound = axisMode;
  }

  const axisStates: AxisState[] = [];
  let rafId = 0;
  let destroyed = false;
  let wasConnected = isRoot || el.isConnected;

  const getScrollPos = (axis: 'x' | 'y'): number => {
    if (isRoot) return axis === 'y' ? window.scrollY || el.scrollTop : window.scrollX || el.scrollLeft;
    return axis === 'y' ? el.scrollTop : el.scrollLeft;
  };

  const getClientSize = (axis: 'x' | 'y'): number => {
    if (isRoot) return axis === 'y' ? window.innerHeight || el.clientHeight : window.innerWidth || el.clientWidth;
    return axis === 'y' ? el.clientHeight : el.clientWidth;
  };

  const getScrollSize = (axis: 'x' | 'y'): number => {
    if (isRoot) {
      const body = document.body;
      return axis === 'y'
        ? Math.max(el.scrollHeight, body?.scrollHeight ?? 0)
        : Math.max(el.scrollWidth, body?.scrollWidth ?? 0);
    }
    return axis === 'y' ? el.scrollHeight : el.scrollWidth;
  };

  const setScrollPos = (axis: 'x' | 'y', value: number, smooth = false): void => {
    const behavior: ScrollBehavior = smooth && !prefersReducedMotion() ? 'smooth' : 'auto';
    if (isRoot) {
      window.scrollTo({ [axis === 'y' ? 'top' : 'left']: value, behavior });
      return;
    }
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ [axis === 'y' ? 'top' : 'left']: value, behavior });
    } else if (axis === 'y') {
      el.scrollTop = value;
    } else {
      el.scrollLeft = value;
    }
  };

  const markScrolling = (state: AxisState) => {
    state.rail.classList.add('is-scrolling');
    if (state.scrollTimer !== undefined) clearTimeout(state.scrollTimer);
    state.scrollTimer = setTimeout(() => {
      state.scrollTimer = undefined;
      state.rail.classList.remove('is-scrolling');
    }, SCROLL_ACTIVE_MS);
  };

  const mountAxis = (axis: 'x' | 'y'): AxisState => {
    const explicitSlot = axis === 'x' ? resolved.slotX : resolved.slotY;
    const slotEl = isRoot ? null : findSlot(el, axis, shell, explicitSlot);

    let mode: MountMode;
    let mountParent: HTMLElement;

    if (isRoot) {
      mode = 'root';
      mountParent = getOverlayHost();
    } else if (slotEl) {
      mode = 'slot';
      mountParent = slotEl;
    } else if (shell) {
      mode = 'shell';
      mountParent = shell;
    } else if (el.parentElement?.classList.contains('cs-wrap')) {
      mode = 'anchored';
      mountParent = el.parentElement;
    } else {
      const dialogAncestor = el.closest('dialog');
      if (dialogAncestor instanceof HTMLElement) {
        mode = 'fixed';
        mountParent = dialogAncestor;
      } else {
        mode = 'fixed';
        mountParent = getOverlayHost();
      }
    }

    const { rail, track, thumb } = createRailDom(axis, mode, alwaysVisible, tone);
    if (resolved.insetStart !== undefined) {
      rail.style.setProperty('--ksb-inset-start', `${resolved.insetStart}px`);
    }
    if (resolved.insetEnd !== undefined) {
      rail.style.setProperty('--ksb-inset-end', `${resolved.insetEnd}px`);
    }
    if (resolved.edgeOffset !== undefined) {
      rail.style.setProperty('--ksb-edge-offset', `${resolved.edgeOffset}px`);
    }
    if (mode === 'fixed') {
      rail.style.setProperty('--ksb-z', String(computeOverlayZIndex(el)));
    }
    mountParent.appendChild(rail);

    const state: AxisState = {
      axis,
      mode,
      rail,
      track,
      thumb,
      slotEl,
      mountParent,
      metrics: {
        overflows: false,
        maxScroll: 0,
        progress: 0,
        thumbSize: 0,
        thumbOffset: 0,
        maxThumbOffset: 0,
      },
      trackSize: 0,
      lastThumbSize: '',
      lastThumbOffset: '',
      lastRailLeft: '',
      lastRailTop: '',
      lastRailWidth: '',
      lastRailHeight: '',
      scrollTimer: undefined,
      dragging: false,
      dragPointerId: -1,
      dragStartCoord: 0,
      dragStartScroll: 0,
      cleanup: () => {},
    };

    const endDrag = () => {
      if (!state.dragging) return;
      state.dragging = false;
      const pid = state.dragPointerId;
      state.dragPointerId = -1;
      state.rail.classList.remove('is-dragging');
      document.documentElement.classList.remove('ksb-dragging');
      el.removeAttribute('data-ksb-dragging');
      shell?.removeAttribute('data-ksb-dragging');
      if (pid >= 0 && rail.hasPointerCapture?.(pid)) {
        try {
          rail.releasePointerCapture(pid);
        } catch {
          // Capture may already be released by browser.
        }
      }
      el.dispatchEvent(new CustomEvent('ksb:dragend', { bubbles: true }));
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!state.metrics.overflows) return;
      e.preventDefault();
      e.stopPropagation();

      // Sync latest geometry before drag/click math.
      syncAxis(state, axisStates.length > 1);
      if (!state.metrics.overflows || state.trackSize <= 0) return;

      const isY = axis === 'y';
      const trackRect = track.getBoundingClientRect();
      const clickOffset = isY ? e.clientY - trackRect.top : e.clientX - trackRect.left;
      const hitThumb =
        e.target === thumb ||
        (clickOffset >= state.metrics.thumbOffset - 2 &&
          clickOffset <= state.metrics.thumbOffset + state.metrics.thumbSize + 2);

      if (!hitThumb) {
        const nextScroll = computeTrackClickScroll(
          clickOffset,
          getClientSize(axis),
          getScrollSize(axis),
          state.trackSize,
          state.metrics.thumbSize,
        );
        setScrollPos(axis, nextScroll, true);
        markScrolling(state);
        return;
      }

      state.dragging = true;
      state.dragPointerId = e.pointerId;
      state.dragStartCoord = isY ? e.clientY : e.clientX;
      state.dragStartScroll = getScrollPos(axis);
      state.rail.classList.add('is-dragging');
      document.documentElement.classList.add('ksb-dragging');
      el.setAttribute('data-ksb-dragging', 'true');
      shell?.setAttribute('data-ksb-dragging', 'true');
      try {
        rail.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic or unsupported pointer IDs fall back to window listeners.
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!state.dragging || e.pointerId !== state.dragPointerId) return;
      e.preventDefault();
      const isY = axis === 'y';
      const coord = isY ? e.clientY : e.clientX;
      const deltaPx = coord - state.dragStartCoord;
      const scrollDelta = thumbDeltaToScrollDelta(
        deltaPx,
        getClientSize(axis),
        getScrollSize(axis),
        state.trackSize,
        state.metrics.thumbSize,
      );
      setScrollPos(axis, state.dragStartScroll + scrollDelta, false);
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!state.dragging || e.pointerId !== state.dragPointerId) return;
      endDrag();
    };

    const onLostCapture = () => {
      if (state.dragging) endDrag();
    };

    rail.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    rail.addEventListener('lostpointercapture', onLostCapture);

    // Let wheel turning over a horizontal rail also scroll the container horizontally.
    const onRailWheel = (e: WheelEvent) => {
      if (axis !== 'x') return;
      const normY = normalizeWheelDelta(e.deltaY, e.deltaMode, getClientSize('x'));
      const normX = normalizeWheelDelta(e.deltaX, e.deltaMode, getClientSize('x'));
      const delta = computeHorizontalWheelDelta(
        normX,
        normY,
        getScrollPos('x'),
        getClientSize('x'),
        getScrollSize('x'),
        e.shiftKey,
      );
      if (delta !== 0) {
        e.preventDefault();
        setScrollPos('x', getScrollPos('x') + delta, false);
        markScrolling(state);
      }
    };
    if (axis === 'x') {
      rail.addEventListener('wheel', onRailWheel, { passive: false });
    }

    state.cleanup = () => {
      endDrag();
      if (state.scrollTimer !== undefined) clearTimeout(state.scrollTimer);
      rail.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      rail.removeEventListener('lostpointercapture', onLostCapture);
      if (axis === 'x') rail.removeEventListener('wheel', onRailWheel);
      rail.remove();
    };

    return state;
  };

  const syncAxis = (state: AxisState, hasSiblingOverflow: boolean) => {
    const { axis, mode, rail, track, thumb, slotEl } = state;
    const isY = axis === 'y';
    const overflowAttr = `data-ksb-overflow-${axis}`;
    const visible = isTargetVisible(el, isRoot);

    if (!visible) {
      state.metrics = {
        overflows: false,
        maxScroll: 0,
        progress: 0,
        thumbSize: 0,
        thumbOffset: 0,
        maxThumbOffset: 0,
      };
      rail.classList.remove('is-overflowing');
      rail.classList.add('is-hidden');
      if (slotEl) {
        slotEl.hidden = true;
        slotEl.classList.add('is-empty');
      }
      if (!isRoot && el.hasAttribute(overflowAttr)) el.removeAttribute(overflowAttr);
      return;
    }

    const clientSize = getClientSize(axis);
    const scrollSize = getScrollSize(axis);
    const scrollPos = getScrollPos(axis);
    const hasOverflow = scrollSize - clientSize > OVERFLOW_EPSILON;

    if (!hasOverflow) {
      state.metrics = {
        overflows: false,
        maxScroll: 0,
        progress: 0,
        thumbSize: 0,
        thumbOffset: 0,
        maxThumbOffset: 0,
      };
      rail.classList.remove('is-overflowing');
      rail.classList.add('is-hidden');
      if (slotEl) {
        slotEl.hidden = true;
        slotEl.classList.add('is-empty');
      }
      if (!isRoot && el.hasAttribute(overflowAttr)) el.removeAttribute(overflowAttr);
      return;
    }

    const insetStart = resolved.insetStart ?? (isY ? DEFAULT_INSET_Y : DEFAULT_INSET_X);
    const insetEnd = hasSiblingOverflow
      ? Math.max(resolved.insetEnd ?? 20, 20)
      : (resolved.insetEnd ?? (isY ? DEFAULT_INSET_Y : DEFAULT_INSET_X));

    rail.classList.toggle('has-sibling-axis', hasSiblingOverflow);

    if (slotEl) {
      slotEl.hidden = false;
      slotEl.classList.remove('is-empty');
    }

    let trackSize = 0;

    if (mode === 'fixed') {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const outOfView =
        rect.width < 16 ||
        rect.height < 16 ||
        rect.bottom <= 4 ||
        rect.top >= vh - 4 ||
        rect.right <= 4 ||
        rect.left >= vw - 4;
      if (outOfView) {
        rail.classList.remove('is-overflowing');
        rail.classList.add('is-hidden');
        return;
      }

      if (isY) {
        const clampedTop = Math.max(4, rect.top + insetStart);
        const clampedBottom = Math.min(vh - 4, rect.bottom - insetEnd);
        const railHeight = Math.max(0, clampedBottom - clampedTop);
        const railLeft = Math.min(vw - RAIL_HIT_PX - 2, rect.right - RAIL_HIT_PX - edgeOffset);
        if (railHeight < 20) {
          rail.classList.remove('is-overflowing');
          rail.classList.add('is-hidden');
          return;
        }
        applyRailRect(
          state,
          `${Math.round(railLeft)}px`,
          `${Math.round(clampedTop)}px`,
          `${RAIL_HIT_PX}px`,
          `${Math.round(railHeight)}px`,
        );
        trackSize = railHeight;
      } else {
        const clampedLeft = Math.max(4, rect.left + insetStart);
        const clampedRight = Math.min(vw - 4, rect.right - insetEnd);
        const railWidth = Math.max(0, clampedRight - clampedLeft);
        const railTop = Math.min(vh - RAIL_HIT_PX - 2, rect.bottom - RAIL_HIT_PX - edgeOffset);
        if (railWidth < 20) {
          rail.classList.remove('is-overflowing');
          rail.classList.add('is-hidden');
          return;
        }
        applyRailRect(
          state,
          `${Math.round(clampedLeft)}px`,
          `${Math.round(railTop)}px`,
          `${Math.round(railWidth)}px`,
          `${RAIL_HIT_PX}px`,
        );
        trackSize = railWidth;
      }
    } else if (mode === 'anchored') {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w < 16 || h < 16) {
        rail.classList.remove('is-overflowing');
        rail.classList.add('is-hidden');
        return;
      }
      if (isY) {
        const railHeight = Math.max(0, h - insetStart - insetEnd);
        if (railHeight < 20) {
          rail.classList.remove('is-overflowing');
          rail.classList.add('is-hidden');
          return;
        }
        applyRailRect(
          state,
          `${Math.round(el.offsetLeft + w - RAIL_HIT_PX - edgeOffset)}px`,
          `${Math.round(el.offsetTop + insetStart)}px`,
          `${RAIL_HIT_PX}px`,
          `${Math.round(railHeight)}px`,
        );
        trackSize = railHeight;
      } else {
        const railWidth = Math.max(0, w - insetStart - insetEnd);
        if (railWidth < 20) {
          rail.classList.remove('is-overflowing');
          rail.classList.add('is-hidden');
          return;
        }
        applyRailRect(
          state,
          `${Math.round(el.offsetLeft + insetStart)}px`,
          `${Math.round(el.offsetTop + h - RAIL_HIT_PX - edgeOffset)}px`,
          `${Math.round(railWidth)}px`,
          `${RAIL_HIT_PX}px`,
        );
        trackSize = railWidth;
      }
    } else {
      // 'root', 'shell', or 'slot' — CSS lays out the rail/track directly; read actual track dimension.
      trackSize = isY ? track.clientHeight : track.clientWidth;
      if (trackSize <= 0) {
        const tr = track.getBoundingClientRect();
        trackSize = isY ? tr.height : tr.width;
      }
    }

    if (trackSize <= 0) {
      rail.classList.remove('is-overflowing');
      rail.classList.add('is-hidden');
      return;
    }

    const metrics = computeThumbMetrics(scrollPos, clientSize, scrollSize, trackSize, minThumbPx);
    state.metrics = metrics;
    state.trackSize = trackSize;

    if (!metrics.overflows) {
      rail.classList.remove('is-overflowing');
      rail.classList.add('is-hidden');
      if (slotEl) {
        slotEl.hidden = true;
        slotEl.classList.add('is-empty');
      }
      if (!isRoot && el.hasAttribute(overflowAttr)) el.removeAttribute(overflowAttr);
      return;
    }

    rail.classList.remove('is-hidden');
    rail.classList.add('is-overflowing');
    if (!isRoot && el.getAttribute(overflowAttr) !== 'true') {
      el.setAttribute(overflowAttr, 'true');
    }

    const nextThumbSize = `${metrics.thumbSize.toFixed(2)}px`;
    if (state.lastThumbSize !== nextThumbSize) {
      state.lastThumbSize = nextThumbSize;
      thumb.style.setProperty('--ksb-thumb-size', nextThumbSize);
    }
    const nextThumbOffset = `${metrics.thumbOffset.toFixed(2)}px`;
    if (state.lastThumbOffset !== nextThumbOffset) {
      state.lastThumbOffset = nextThumbOffset;
      thumb.style.setProperty('--ksb-thumb-offset', nextThumbOffset);
    }
  };

  for (const ax of axes) {
    axisStates.push(mountAxis(ax));
  }

  const syncAll = () => {
    rafId = 0;
    if (destroyed) return;
    if (!el.isConnected) {
      if (wasConnected) controller.destroy();
      return;
    }
    if (!wasConnected) {
      wasConnected = true;
      if (shell && window.getComputedStyle(shell).position === 'static') {
        shell.classList.add('ksb-shell-rel');
      }
      for (const st of axisStates) {
        if (st.mode === 'fixed') {
          st.rail.style.setProperty('--ksb-z', String(computeOverlayZIndex(el)));
        }
      }
    }
    const bothOverflow =
      axisStates.length > 1 &&
      getScrollSize('y') - getClientSize('y') > OVERFLOW_EPSILON &&
      getScrollSize('x') - getClientSize('x') > OVERFLOW_EPSILON;
    for (const st of axisStates) {
      if (st.mode === 'fixed' && !el.closest('dialog') && !isNodeInBody(st.rail)) {
        st.mountParent = getOverlayHost();
        st.mountParent.appendChild(st.rail);
      }
      syncAxis(st, bothOverflow);
    }
  };

  const scheduleSync = () => {
    if (destroyed || rafId) return;
    rafId = requestAnimationFrame(syncAll);
  };

  const scrollTarget: EventTarget = isRoot ? window : el;
  const onScroll = () => {
    for (const st of axisStates) markScrolling(st);
    scheduleSync();
  };
  scrollTarget.addEventListener('scroll', onScroll, { passive: true });

  // Horizontal mouse-wheel support on horizontal-only containers (e.g. .spot-thumbs, .cards.is-rail).
  const enableHorizontalWheel = !isRoot && axisMode === 'x' && resolved.wheelHorizontal !== false;
  const onTargetWheel = (e: WheelEvent) => {
    const normY = normalizeWheelDelta(e.deltaY, e.deltaMode, el.clientWidth);
    const normX = normalizeWheelDelta(e.deltaX, e.deltaMode, el.clientWidth);
    const delta = computeHorizontalWheelDelta(
      normX,
      normY,
      el.scrollLeft,
      el.clientWidth,
      el.scrollWidth,
      e.shiftKey,
    );
    if (delta !== 0) {
      e.preventDefault();
      el.scrollLeft += delta;
      for (const st of axisStates) markScrolling(st);
      scheduleSync();
    }
  };
  if (enableHorizontalWheel) {
    el.addEventListener('wheel', onTargetWheel, { passive: false });
  }

  // Observe container & content resizing cleanly.
  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          scheduleSync();
        })
      : null;
  if (resizeObserver) {
    resizeObserver.observe(isRoot && document.body ? document.body : el);
    if (shell) resizeObserver.observe(shell);
    for (const st of axisStates) {
      if (st.slotEl) resizeObserver.observe(st.slotEl);
    }
  }

  // Track children/content changes inside non-root scrollers (e.g., spot-thumbs photos swapped).
  // Ignore mutations originating from or adding/removing our own `.ksb-rail` DOM (e.g. `<dialog>`).
  const childObserver =
    !isRoot && typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
          let relevant = false;
          for (const rec of records) {
            if (isInsideScrollbarDom(rec.target)) continue;
            if (rec.type === 'childList') {
              let hasExternalNode = false;
              for (const node of rec.addedNodes) {
                if (!isInsideScrollbarDom(node)) {
                  hasExternalNode = true;
                  break;
                }
              }
              if (!hasExternalNode) {
                for (const node of rec.removedNodes) {
                  if (!isInsideScrollbarDom(node)) {
                    hasExternalNode = true;
                    break;
                  }
                }
              }
              if (!hasExternalNode) continue;
            }
            relevant = true;
            break;
          }
          if (relevant) scheduleSync();
        })
      : null;
  if (childObserver) {
    childObserver.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'class', 'style'],
    });
  }

  const controller: CustomScrollbarController = {
    target: el,
    refresh() {
      if (destroyed) return;
      syncAll();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      scrollTarget.removeEventListener('scroll', onScroll);
      if (enableHorizontalWheel) el.removeEventListener('wheel', onTargetWheel);
      resizeObserver?.disconnect();
      childObserver?.disconnect();
      for (const st of axisStates) st.cleanup();
      axisStates.length = 0;
      if (!isRoot) {
        delete el.dataset.ksbBound;
        el.removeAttribute('data-ksb-overflow-x');
        el.removeAttribute('data-ksb-overflow-y');
      }
      controllersByElement.delete(el);
      controllerHasDetachedRail.delete(controller);
      activeControllers.delete(controller);
    },
  };

  controllerHasDetachedRail.set(controller, () => {
    if (destroyed || axisStates.length === 0) return true;
    if (!isRoot && !el.isConnected) return false;
    return axisStates.some((st) => {
      if (!st.rail.isConnected) return true;
      if (st.mode === 'root' && !isNodeInBody(st.rail)) return true;
      if (st.mode === 'fixed' && !el.closest('dialog') && !isNodeInBody(st.rail)) return true;
      return false;
    });
  });

  controllersByElement.set(el, controller);
  activeControllers.add(controller);
  if (el.isConnected) {
    syncAll();
  }

  return controller;
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * 16; // DOM_DELTA_LINE
  if (deltaMode === 2) return delta * Math.max(100, pageSize); // DOM_DELTA_PAGE
  return delta;
}

function shouldSkipAutoElement(el: HTMLElement): boolean {
  if (el === document.documentElement || el === document.body) return true;
  if (el.dataset.customScroll === 'none') return true;
  if (el.hasAttribute('data-custom-scroll-shell')) return true;
  if (el.closest('.ksb-rail, .ksb-overlay-host')) return true;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION') return true;
  return false;
}

function scanExplicitAndKnown(root: ParentNode): void {
  if (root instanceof HTMLElement && !shouldSkipAutoElement(root)) {
    if (root.matches?.(AUTO_SELECTOR_QUERY)) {
      attachCustomScrollbar(root);
    }
  }
  const matches = root.querySelectorAll?.<HTMLElement>(AUTO_SELECTOR_QUERY);
  if (!matches) return;
  for (const el of matches) {
    if (shouldSkipAutoElement(el)) continue;
    attachCustomScrollbar(el);
  }
}

function scanComputedScrollables(root: ParentNode): void {
  const candidates = root.querySelectorAll?.<HTMLElement>(OVERFLOW_CANDIDATE_QUERY);
  if (!candidates) return;
  for (const el of candidates) {
    if (controllersByElement.has(el) || shouldSkipAutoElement(el)) continue;
    // Fast geometry pre-check avoids getComputedStyle on non-overflowing nodes.
    const maybeY = el.scrollHeight > el.clientHeight + OVERFLOW_EPSILON && el.clientHeight > 0;
    const maybeX = el.scrollWidth > el.clientWidth + OVERFLOW_EPSILON && el.clientWidth > 0;
    if (!maybeY && !maybeX) continue;
    const cs = window.getComputedStyle(el);
    const canY = maybeY && (cs.overflowY === 'auto' || cs.overflowY === 'scroll');
    const canX = maybeX && (cs.overflowX === 'auto' || cs.overflowX === 'scroll');
    if (!canY && !canX) continue;
    attachCustomScrollbar(el, { axis: canY && canX ? 'both' : canY ? 'y' : 'x' });
  }
}

function scheduleGlobalSync(scanRoot?: ParentNode, includeIdleComputed = false): void {
  if (scanRoot) pendingScanRoots.add(scanRoot);
  if (includeIdleComputed) pendingIdleScan = true;
  if (globalRaf) return;
  globalRaf = requestAnimationFrame(() => {
    globalRaf = 0;
    const roots = Array.from(pendingScanRoots);
    pendingScanRoots.clear();
    for (const r of roots) {
      if (r === document || (r instanceof Node && r.isConnected)) {
        scanExplicitAndKnown(r);
      }
    }
    for (const ctrl of Array.from(activeControllers)) {
      ctrl.refresh();
    }
    if (pendingIdleScan) {
      pendingIdleScan = false;
      if (idleScanHandle !== undefined) clearTimeout(idleScanHandle);
      idleScanHandle = setTimeout(() => {
        idleScanHandle = undefined;
        if (!hasDom()) return;
        scanComputedScrollables(document);
      }, 120);
    }
  });
}

/**
 * Force immediate scrollbar refresh for a specific element (or every attached scrollbar).
 */
export function refreshCustomScrollbars(el?: Element): void {
  if (!hasDom()) return;
  if (el instanceof HTMLElement) {
    const existing = controllersByElement.get(el);
    if (existing) {
      existing.refresh();
      return;
    }
    if (!shouldSkipAutoElement(el)) {
      attachCustomScrollbar(el);
      return;
    }
  }
  for (const ctrl of Array.from(activeControllers)) {
    ctrl.refresh();
  }
}

/**
 * Boot the site-wide KUAS custom scrollbar system (idempotent).
 * Enhances the root viewport (`document.documentElement`), scans `[data-custom-scroll]` and known
 * site containers immediately, and observes dynamic DOM additions / visibility toggles.
 */
export function initCustomScrollbars(root: ParentNode = document): void {
  if (!hasDom()) return;

  const ensureRootScrollbar = () => {
    document.documentElement.classList.add('ksb-ready');
    const existingRoot = controllersByElement.get(document.documentElement);
    if (existingRoot && (controllerHasDetachedRail.get(existingRoot)?.() ?? false)) {
      existingRoot.destroy();
    }
    attachCustomScrollbar(document.documentElement, { axis: 'y' });
  };

  const boot = () => {
    const needsGlobalSetup = initializedDoc !== document;
    if (needsGlobalSetup) {
      if (initializedDoc !== null) {
        for (const ctrl of Array.from(activeControllers)) ctrl.destroy();
      }
      mutationObserver?.disconnect();
      mutationObserver = null;
      pendingScanRoots.clear();
      pendingIdleScan = false;
      if (idleScanHandle !== undefined) {
        clearTimeout(idleScanHandle);
        idleScanHandle = undefined;
      }
      globalRaf = 0;
      overlayHost = null;
      initializedDoc = document;
    }

    ensureRootScrollbar();
    scanExplicitAndKnown(root);

    if (needsGlobalSetup) {
      const onViewportEvent = () => scheduleGlobalSync();
      window.addEventListener('resize', onViewportEvent, { passive: true });
      window.addEventListener('scroll', onViewportEvent, { capture: true, passive: true });
      window.addEventListener('load', () => scheduleGlobalSync(document, true), { once: true });
      document.fonts?.ready?.then(() => scheduleGlobalSync(document, true));

      document.addEventListener('astro:page-load', () => {
        ensureRootScrollbar();
        scheduleGlobalSync(document, true);
      });
      document.addEventListener('astro:after-swap', () => {
        ensureRootScrollbar();
        scheduleGlobalSync(document, true);
      });
      document.addEventListener('hero:intro-done', () => scheduleGlobalSync(document, true));

      if (typeof MutationObserver === 'function' && document.documentElement) {
        mutationObserver = new MutationObserver((records) => {
          let dirty = false;
          let needsComputed = false;
          for (const rec of records) {
            if (rec.type === 'childList') {
              if (isInsideScrollbarDom(rec.target)) continue;
              for (const node of rec.addedNodes) {
                if (node instanceof HTMLElement && !isInsideScrollbarDom(node)) {
                  pendingScanRoots.add(node);
                  needsComputed = true;
                  dirty = true;
                }
              }
              for (const node of rec.removedNodes) {
                if (node instanceof HTMLElement && !isInsideScrollbarDom(node)) {
                  const direct = controllersByElement.get(node);
                  if (direct) direct.destroy();
                  dirty = true;
                }
              }
            } else if (rec.type === 'attributes') {
              const t = rec.target;
              if (t instanceof HTMLElement && !isInsideScrollbarDom(t)) {
                if (t === document.documentElement || t.matches?.(AUTO_SELECTOR_QUERY) || controllersByElement.has(t)) {
                  pendingScanRoots.add(t);
                  dirty = true;
                }
              }
            }
          }
          if (dirty) scheduleGlobalSync(undefined, needsComputed);
        });

        mutationObserver.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'hidden', 'open', 'data-custom-scroll'],
        });
      }
    }

    // Deferred pass picks up any arbitrary overflowing `overflow: auto/scroll` element on the page.
    scheduleGlobalSync(root, true);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
