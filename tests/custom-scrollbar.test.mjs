import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OVERFLOW_EPSILON,
  DEFAULT_MIN_THUMB_PX,
  computeThumbMetrics,
  thumbDeltaToScrollDelta,
  computeTrackClickScroll,
  computeHorizontalWheelDelta,
  attachCustomScrollbar,
  initCustomScrollbars,
} from '../src/scripts/custom-scrollbar.ts';

test('computeThumbMetrics returns non-overflowing zeroed metrics when content fits or inputs are invalid', () => {
  // Exact fit
  assert.deepEqual(computeThumbMetrics(0, 300, 300, 280), {
    overflows: false,
    maxScroll: 0,
    progress: 0,
    thumbSize: 0,
    thumbOffset: 0,
    maxThumbOffset: 0,
  });

  // Subpixel rounding within OVERFLOW_EPSILON (<= 2px) should not spawn a phantom scrollbar
  assert.equal(computeThumbMetrics(0, 300, 300 + OVERFLOW_EPSILON, 280).overflows, false);
  assert.equal(computeThumbMetrics(0, 300, 300 + OVERFLOW_EPSILON + 1, 280).overflows, true);

  // Content smaller than viewport
  assert.equal(computeThumbMetrics(0, 400, 200, 380).overflows, false);

  // Invalid / degenerate dimensions
  for (const args of [
    [0, 0, 500, 200],
    [0, 200, 0, 200],
    [0, 200, 500, 0],
    [0, -10, 500, 200],
    [0, Number.NaN, 500, 200],
    [0, 200, Number.POSITIVE_INFINITY, 200],
  ]) {
    const m = computeThumbMetrics(...args);
    assert.equal(m.overflows, false);
    assert.equal(m.thumbSize, 0);
    assert.equal(m.thumbOffset, 0);
  }
});

test('computeThumbMetrics computes proportional thumb length, min clamping, and clamped offsets', () => {
  // Proportional case: 200 / 1000 * 200 = 40px thumb, 160px travel
  const mid = computeThumbMetrics(400, 200, 1000, 200, 28);
  assert.equal(mid.overflows, true);
  assert.equal(mid.maxScroll, 800);
  assert.equal(mid.progress, 0.5);
  assert.equal(mid.thumbSize, 40);
  assert.equal(mid.maxThumbOffset, 160);
  assert.equal(mid.thumbOffset, 80);

  // Very long document clamps thumb to minThumbPx
  const longDoc = computeThumbMetrics(0, 500, 50000, 400, DEFAULT_MIN_THUMB_PX);
  assert.equal(longDoc.overflows, true);
  assert.equal(longDoc.thumbSize, DEFAULT_MIN_THUMB_PX);
  assert.equal(longDoc.maxThumbOffset, 400 - DEFAULT_MIN_THUMB_PX);
  assert.equal(longDoc.thumbOffset, 0);

  // Out-of-bounds scrollPos clamps cleanly into [0, maxThumbOffset]
  assert.equal(computeThumbMetrics(-120, 200, 1000, 200, 28).thumbOffset, 0);
  assert.equal(computeThumbMetrics(99999, 200, 1000, 200, 28).thumbOffset, 160);
  assert.equal(computeThumbMetrics(Number.NaN, 200, 1000, 200, 28).thumbOffset, 0);

  // Track shorter than minThumbPx safely caps thumb to trackSize
  const tinyTrack = computeThumbMetrics(100, 200, 1000, 20, 28);
  assert.equal(tinyTrack.overflows, true);
  assert.equal(tinyTrack.thumbSize, 20);
  assert.equal(tinyTrack.maxThumbOffset, 0);
  assert.equal(tinyTrack.thumbOffset, 0);
});

test('thumbDeltaToScrollDelta is the exact inverse of computeThumbMetrics across normal and clamped thumbs', () => {
  // Standard proportional scrollbar
  const m1 = computeThumbMetrics(0, 200, 1000, 180, 28);
  assert.equal(m1.thumbSize, 36);
  assert.equal(m1.maxThumbOffset, 144);
  assert.ok(Math.abs(thumbDeltaToScrollDelta(72, 200, 1000, 180, m1.thumbSize) - 400) < 1e-9);
  assert.ok(Math.abs(thumbDeltaToScrollDelta(144, 200, 1000, 180, m1.thumbSize) - 800) < 1e-9);
  assert.ok(Math.abs(thumbDeltaToScrollDelta(-36, 200, 1000, 180, m1.thumbSize) - -200) < 1e-9);

  // Clamped minimum thumb round-trip (horizontal .spot-thumbs strip)
  const m2 = computeThumbMetrics(0, 240, 1800, 220, 28);
  const fullScroll = thumbDeltaToScrollDelta(m2.maxThumbOffset, 240, 1800, 220, m2.thumbSize);
  assert.ok(Math.abs(fullScroll - m2.maxScroll) < 1e-9);

  // Mid-drag round-trip consistency
  const targetScroll = 612;
  const atTarget = computeThumbMetrics(targetScroll, 240, 1800, 220, 28);
  const recovered = thumbDeltaToScrollDelta(atTarget.thumbOffset, 240, 1800, 220, atTarget.thumbSize);
  assert.ok(Math.abs(recovered - targetScroll) < 1e-9);

  // Edge / degenerate cases return 0
  assert.equal(thumbDeltaToScrollDelta(0, 200, 1000, 180, 36), 0);
  assert.equal(thumbDeltaToScrollDelta(50, 200, 200, 180, 36), 0);
  assert.equal(thumbDeltaToScrollDelta(50, 200, 1000, 36, 36), 0);
  assert.equal(thumbDeltaToScrollDelta(Number.NaN, 200, 1000, 180, 36), 0);
});

test('computeTrackClickScroll centers the thumb on click and clamps cleanly at ends', () => {
  // client=200, scroll=1000 (maxScroll=800), track=200, thumb=40 (maxThumbOffset=160)
  // Clicking exact middle (100px) -> thumb starts at 80px -> 50% scroll = 400px
  assert.ok(Math.abs(computeTrackClickScroll(100, 200, 1000, 200, 40) - 400) < 1e-9);
  // Clicking near top (<= thumb/2) -> scrolls to 0
  assert.equal(computeTrackClickScroll(0, 200, 1000, 200, 40), 0);
  assert.equal(computeTrackClickScroll(15, 200, 1000, 200, 40), 0);
  // Clicking near bottom (>= track - thumb/2) -> scrolls to maxScroll (800)
  assert.equal(computeTrackClickScroll(200, 200, 1000, 200, 40), 800);
  assert.equal(computeTrackClickScroll(190, 200, 1000, 200, 40), 800);
});

test('computeHorizontalWheelDelta translates vertical wheel into horizontal scroll while releasing at edges', () => {
  // Middle of horizontal strip: scrolls right and left smoothly
  assert.equal(computeHorizontalWheelDelta(0, 60, 120, 300, 900), 60);
  assert.equal(computeHorizontalWheelDelta(0, -60, 120, 300, 900), -60);

  // At left edge: upward wheel releases cleanly to vertical page scroll; downward wheel scrolls right
  assert.equal(computeHorizontalWheelDelta(0, -60, 0, 300, 900), 0);
  assert.equal(computeHorizontalWheelDelta(0, 60, 0, 300, 900), 60);

  // At right edge (maxScroll = 600): downward wheel releases cleanly; upward wheel scrolls left
  assert.equal(computeHorizontalWheelDelta(0, 60, 600, 300, 900), 0);
  assert.equal(computeHorizontalWheelDelta(0, -60, 600, 300, 900), -60);

  // Trackpad horizontal swipe dominates: do not intercept
  assert.equal(computeHorizontalWheelDelta(48, 12, 120, 300, 900, false), 0);

  // Shift + vertical wheel overrides even when deltaX is present
  assert.equal(computeHorizontalWheelDelta(10, 40, 120, 300, 900, true), 40);

  // Non-overflowing strip never captures wheel
  assert.equal(computeHorizontalWheelDelta(0, 60, 0, 300, 300), 0);
});

test('site-wide custom scrollbar CSS, Base boot, and pin-trips shell structure are wired consistently', () => {
  const globalCss = readFileSync('src/styles/global.css', 'utf8');
  assert.match(globalCss, /@import\s+["']\.\/custom-scrollbar\.css["'];/);

  const baseAstro = readFileSync('src/layouts/Base.astro', 'utf8');
  assert.match(baseAstro, /import\s+\{\s*initCustomScrollbars\s*\}\s+from\s+['"]\.\.\/scripts\/custom-scrollbar['"]/);
  assert.match(baseAstro, /initCustomScrollbars\(\)/);

  const labelsTs = readFileSync('src/scripts/hero/labels.ts', 'utf8');
  assert.match(labelsTs, /popup\.dataset\.customScrollShell\s*=\s*''/);
  assert.match(labelsTs, /popupScroll\.className\s*=\s*'pin-trips-scroll'/);
  assert.match(labelsTs, /popupScroll\.dataset\.customScroll\s*=\s*'y'/);
  // I3: node is appended to layer before attachCustomScrollbar so popupScroll is connected
  assert.ok(
    labelsTs.indexOf('layer.appendChild(node)') < labelsTs.indexOf('attachCustomScrollbar(popupScroll'),
    'labels.ts appends pin node to layer before attachCustomScrollbar(popupScroll, ...)',
  );

  const scrollbarCss = readFileSync('src/styles/custom-scrollbar.css', 'utf8');
  assert.match(scrollbarCss, /html\.ksb-ready/);
  assert.match(scrollbarCss, /--sketch-accent/);
  assert.match(scrollbarCss, /--sketch-stroke/);
  assert.match(scrollbarCss, /--sketch-fill/);
  assert.match(scrollbarCss, /\.ksb-rail--x/);
  assert.match(scrollbarCss, /\.ksb-rail--y/);
  assert.match(scrollbarCss, /\.ksb-rail--slot/);
  assert.match(scrollbarCss, /\.ksb-rail--shell/);

  // C1: .ksb-overlay-host must not create a stacking context (no z-index, no contain, no position: fixed)
  const overlayHostBlock = scrollbarCss.match(/\.ksb-overlay-host\s*\{([^}]*)\}/);
  assert.ok(overlayHostBlock, '.ksb-overlay-host rule exists');
  assert.match(overlayHostBlock[1], /display:\s*contents\s*;/);
  assert.doesNotMatch(overlayHostBlock[1], /z-index\s*:/);
  assert.doesNotMatch(overlayHostBlock[1], /contain\s*:/);
  assert.doesNotMatch(overlayHostBlock[1], /position\s*:\s*fixed/);

  // Verify owned Astro components declare custom scroll hooks cleanly
  const learnCards = readFileSync('src/components/learn/LearnCards.astro', 'utf8');
  assert.match(learnCards, /data-custom-scroll-bar="x"/);
  const studio = readFileSync('src/components/learn/Studio.astro', 'utf8');
  assert.match(studio, /data-custom-scroll="y"/);
  assert.match(studio, /data-custom-scroll-bar="x"/);
  const clubAbout = readFileSync('src/components/ClubAbout.astro', 'utf8');
  assert.match(clubAbout, /data-custom-scroll="x"/);
  const guidelines = readFileSync('src/components/GuidelinesView.astro', 'utf8');
  assert.match(guidelines, /data-custom-scroll="y"/);
  const heroIntro = readFileSync('src/components/HeroIntro.astro', 'utf8');
  assert.match(heroIntro, /data-custom-scroll="y"/);
  const siteHeader = readFileSync('src/components/SiteHeader.astro', 'utf8');
  assert.match(siteHeader, /data-custom-scroll="y"/);
  // I4: mobile nav drawer refreshes custom scrollbar once opacity transition finishes
  assert.match(siteHeader, /navEl\?\.addEventListener\('transitionend'/);
  assert.match(siteHeader, /e\.propertyName\s*===\s*'opacity'/);
  const adminPage = readFileSync('src/pages/admin/index.astro', 'utf8');
  assert.match(adminPage, /data-custom-scroll="both"/);
});

function createMockDom() {
  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
    }
    toggle(name, force) {
      if (force === true) { this._set.add(name); return true; }
      if (force === false) { this._set.delete(name); return false; }
      if (this._set.has(name)) { this._set.delete(name); return false; }
      this._set.add(name);
      return true;
    }
    contains(name) {
      return this._set.has(name);
    }
    toString() {
      return [...this._set].join(' ');
    }
  }

  class MockElement extends EventTarget {
    constructor(tagName) {
      super();
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attrs = new Map();
      this.dataset = new Proxy({}, {
        get: (_, key) => this.attrs.get(`data-${String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`),
        set: (_, key, val) => {
          this.attrs.set(`data-${String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`, String(val));
          return true;
        },
        deleteProperty: (_, key) => {
          this.attrs.delete(`data-${String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`);
          return true;
        },
      });
      this.classList = new MockClassList(this);
      this.hidden = false;
      this.id = '';
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.clientWidth = 240;
      this.clientHeight = 200;
      this.scrollWidth = 240;
      this.scrollHeight = 200;
      this.offsetLeft = 0;
      this.offsetTop = 0;
      this._props = new Map();
      this._inline = { left: '', top: '', width: '', height: '' };
      this.styleWrites = { left: 0, top: 0, width: 0, height: 0, props: new Map() };
      const self = this;
      this.style = {
        get left() { return self._inline.left; },
        set left(v) { self._inline.left = String(v); self.styleWrites.left++; },
        get top() { return self._inline.top; },
        set top(v) { self._inline.top = String(v); self.styleWrites.top++; },
        get width() { return self._inline.width; },
        set width(v) { self._inline.width = String(v); self.styleWrites.width++; },
        get height() { return self._inline.height; },
        set height(v) { self._inline.height = String(v); self.styleWrites.height++; },
        setProperty(k, v) {
          self._props.set(k, String(v));
          self.styleWrites.props.set(k, (self.styleWrites.props.get(k) ?? 0) + 1);
        },
        getPropertyValue(k) { return self._props.get(k) ?? ''; },
      };
    }
    get className() { return this.classList.toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get offsetWidth() { return this.clientWidth; }
    get offsetHeight() { return this.clientHeight; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null;
    }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx > 0 ? this.parentElement.children[idx - 1] ?? null : null;
    }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    matches(sel) {
      if (!sel) return false;
      return sel.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        const notMatch = s.match(/^(.*):not\(([^)]+)\)$/);
        if (notMatch) {
          return (!notMatch[1] || this.matches(notMatch[1])) && !this.matches(notMatch[2]);
        }
        const tokens = s.match(/^[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]/g);
        if (!tokens || tokens.join('') !== s) return false;
        return tokens.every((tok) => {
          if (tok.startsWith('.')) return this.classList.contains(tok.slice(1));
          if (tok.startsWith('[')) {
            const m = tok.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (!m) return false;
            if (m[1] === 'hidden' && m[2] === undefined) return this.hidden || this.hasAttribute('hidden');
            return m[2] === undefined ? this.hasAttribute(m[1]) : this.getAttribute(m[1]) === m[2];
          }
          return this.tagName.toLowerCase() === tok.toLowerCase();
        });
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(sel)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(sel) {
      if (sel.startsWith(':scope > ')) {
        const sub = sel.slice(':scope > '.length).trim();
        return this.children.find((c) => c.matches(sub)) ?? null;
      }
      return this.querySelectorAll(sel)[0] ?? null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
    }
  }

  const winTarget = new EventTarget();
  const docTarget = new EventTarget();
  const doc = {
    documentElement: null,
    body: null,
    readyState: 'complete',
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    createElement: (tag) => new MockElement(tag),
    querySelector: (sel) => doc.documentElement?.querySelector(sel) ?? null,
    querySelectorAll: (sel) => doc.documentElement?.querySelectorAll(sel) ?? [],
  };
  doc.documentElement = new MockElement('html');
  doc.body = new MockElement('body');
  doc.documentElement.appendChild(doc.body);

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, opts) {
      this.targets.push({ target, opts });
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(records) {
      if (!this.disconnected) this.cb(records, this);
    }
  }

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'relative', overflowX: 'auto', overflowY: 'auto' }),
    matchMedia: () => ({ matches: false }),
    scrollTo: () => {},
  };
  return { MockElement, MockMutationObserver, observers, doc, win };
}

test('attachCustomScrollbar supports Shell Mode (.pin-trips), Slot Mode (.spot-thumbs), pointer drag, and horizontal wheel', () => {
  const { MockElement, doc, win } = createMockDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = MockElement;
  globalThis.requestAnimationFrame = (fn) => { fn(0); return 1; };
  globalThis.cancelAnimationFrame = () => {};

  try {
    // 1. Shell Mode (vertical card popover like .pin-trips)
    const shell = doc.createElement('div');
    shell.className = 'pin-trips';
    shell.setAttribute('data-custom-scroll-shell', '');
    const scroller = doc.createElement('div');
    scroller.className = 'pin-trips-scroll';
    scroller.setAttribute('data-custom-scroll', 'y');
    scroller.clientHeight = 200;
    scroller.scrollHeight = 1000;
    shell.appendChild(scroller);
    doc.body.appendChild(shell);

    const ctrlY = attachCustomScrollbar(scroller, { axis: 'y', shell });
    const railY = shell.children.find((c) => c.classList.contains('ksb-rail--y'));
    assert.ok(railY, 'mounts vertical rail inside shell');
    assert.ok(railY.classList.contains('ksb-rail--shell'));
    assert.ok(railY.classList.contains('is-overflowing'));
    assert.equal(scroller.getAttribute('data-ksb-overflow-y'), 'true');

    // Simulate pointer drag down by 80px on 200px track (thumbSize=40, maxThumbOffset=160 -> 400px scroll)
    const trackY = railY.children[0];
    const thumbY = trackY.children[0];
    trackY.clientHeight = 200;
    ctrlY.refresh();
    assert.equal(thumbY.style.getPropertyValue('--ksb-thumb-size'), '40.00px');

    const downEvt = Object.assign(new Event('pointerdown', { cancelable: true }), {
      pointerType: 'mouse', button: 0, pointerId: 1, clientY: 10, clientX: 5,
    });
    Object.defineProperty(downEvt, 'target', { value: thumbY });
    railY.dispatchEvent(downEvt);
    assert.equal(shell.getAttribute('data-ksb-dragging'), 'true');
    assert.equal(scroller.getAttribute('data-ksb-dragging'), 'true');

    const moveEvt = Object.assign(new Event('pointermove', { cancelable: true }), {
      pointerId: 1, clientY: 90, clientX: 5,
    });
    win.dispatchEvent(moveEvt);
    assert.ok(Math.abs(scroller.scrollTop - 400) < 1e-6, '1:1 vertical drag updates scrollTop accurately');

    const upEvt = Object.assign(new Event('pointerup'), { pointerId: 1 });
    win.dispatchEvent(upEvt);
    assert.equal(shell.hasAttribute('data-ksb-dragging'), false);
    assert.equal(scroller.hasAttribute('data-ksb-dragging'), false);
    ctrlY.destroy();
    assert.equal(shell.children.includes(railY), false, 'destroy cleans up shell rail');

    // 2. Slot Mode (horizontal thumbnail strip like .spot-thumbs + [data-custom-scroll-bar="x"])
    const card = doc.createElement('div');
    const thumbs = doc.createElement('div');
    thumbs.className = 'spot-thumbs';
    thumbs.setAttribute('data-custom-scroll', 'x');
    thumbs.setAttribute('data-custom-scroll-always', 'true');
    thumbs.clientWidth = 240;
    thumbs.scrollWidth = 720;
    const slotX = doc.createElement('div');
    slotX.setAttribute('data-custom-scroll-bar', 'x');
    slotX.hidden = true;
    card.appendChild(thumbs);
    card.appendChild(slotX);
    doc.body.appendChild(card);

    const ctrlX = attachCustomScrollbar(thumbs);
    const railX = slotX.children.find((c) => c.classList.contains('ksb-rail--x'));
    assert.ok(railX, 'mounts horizontal rail inside adjacent [data-custom-scroll-bar="x"] slot');
    assert.ok(railX.classList.contains('ksb-rail--slot'));
    assert.ok(railX.classList.contains('is-always'));
    assert.equal(slotX.hidden, false, 'slot un-hides when horizontal content overflows');

    // Vertical wheel translates to horizontal scroll while inside range
    const wheelRight = Object.assign(new Event('wheel', { cancelable: true }), { deltaX: 0, deltaY: 80, deltaMode: 0, shiftKey: false });
    thumbs.dispatchEvent(wheelRight);
    assert.equal(wheelRight.defaultPrevented, true);
    assert.equal(thumbs.scrollLeft, 80);

    // At left edge, upward wheel passes through without preventing default
    thumbs.scrollLeft = 0;
    const wheelLeftAtEdge = Object.assign(new Event('wheel', { cancelable: true }), { deltaX: 0, deltaY: -80, deltaMode: 0, shiftKey: false });
    thumbs.dispatchEvent(wheelLeftAtEdge);
    assert.equal(wheelLeftAtEdge.defaultPrevented, false);

    // Collapses slot cleanly when content fits without horizontal overflow
    thumbs.scrollWidth = 240;
    ctrlX.refresh();
    assert.equal(slotX.hidden, true);
    assert.ok(slotX.classList.contains('is-empty'));
    ctrlX.destroy();
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
  }
});

function withMockRuntime(fn) {
  const dom = createMockDom();
  const rafQueue = [];
  let rafIdSeq = 0;
  let rafCalls = 0;
  const timers = new Set();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.HTMLElement = dom.MockElement;
  globalThis.Node = dom.MockElement;
  globalThis.MutationObserver = dom.MockMutationObserver;
  globalThis.requestAnimationFrame = (cb) => {
    rafCalls++;
    const id = ++rafIdSeq;
    rafQueue.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  globalThis.setTimeout = (cb, ms) => {
    const h = prev.setTimeout(() => {
      timers.delete(h);
      cb();
    }, ms);
    timers.add(h);
    return h;
  };
  globalThis.clearTimeout = (h) => {
    timers.delete(h);
    prev.clearTimeout(h);
  };

  const flushRaf = () => {
    const pending = rafQueue.splice(0, rafQueue.length);
    for (const item of pending) item.cb(0);
  };

  try {
    return fn({
      ...dom,
      get rafCalls() { return rafCalls; },
      resetRafCalls() { rafCalls = 0; },
      get pendingRafCount() { return rafQueue.length; },
      flushRaf,
    });
  } finally {
    for (const h of timers) prev.clearTimeout(h);
    timers.clear();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.Node = prev.Node;
    globalThis.MutationObserver = prev.MutationObserver;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.setTimeout = prev.setTimeout;
    globalThis.clearTimeout = prev.clearTimeout;
  }
}

test('C1: fixed overlay rails set stacking-context z-index vars for site-header (55), map-tour (65), hero-pin (50), and default (48)', () => {
  withMockRuntime(({ doc }) => {
    const header = doc.createElement('header');
    header.className = 'site-header';
    const nav = doc.createElement('nav');
    nav.className = 'nav';
    nav.setAttribute('data-custom-scroll', 'y');
    nav.clientHeight = 300;
    nav.scrollHeight = 900;
    header.appendChild(nav);
    doc.body.appendChild(header);

    const tour = doc.createElement('aside');
    tour.className = 'map-tour';
    const tourBody = doc.createElement('div');
    tourBody.className = 'site-tour-body';
    tourBody.clientHeight = 200;
    tourBody.scrollHeight = 600;
    tour.appendChild(tourBody);
    doc.body.appendChild(tour);

    const pin = doc.createElement('div');
    pin.className = 'hero-pin';
    const pinList = doc.createElement('div');
    pinList.className = 'pin-trips';
    pinList.clientHeight = 200;
    pinList.scrollHeight = 600;
    pin.appendChild(pinList);
    doc.body.appendChild(pin);

    const ctrlHeader = attachCustomScrollbar(nav, { axis: 'y' });
    const ctrlTour = attachCustomScrollbar(tourBody, { axis: 'y' });
    const ctrlPin = attachCustomScrollbar(pinList, { axis: 'y' });

    const host = doc.querySelector('.ksb-overlay-host');
    assert.ok(host, 'overlay host is mounted in document.body');
    const rails = host.children.filter((c) => c.classList.contains('ksb-rail--fixed'));
    assert.deepEqual(
      rails.map((r) => r.style.getPropertyValue('--ksb-z')),
      ['55', '65', '50'],
      'fixed rails carry per-layer --ksb-z above .site-header (50) and .map-tour (60)',
    );

    ctrlHeader.destroy();
    ctrlTour.destroy();
    ctrlPin.destroy();
  });
});

test('C2: dialog childObserver ignores .ksb-rail mutations and syncAxis caches unchanged style writes', () => {
  withMockRuntime((rt) => {
    const { doc, observers } = rt;
    const dialog = doc.createElement('dialog');
    dialog.className = 'hero-intro';
    dialog.setAttribute('data-custom-scroll', 'y');
    dialog.clientHeight = 400;
    dialog.scrollHeight = 1200;
    doc.body.appendChild(dialog);

    const ctrl = attachCustomScrollbar(dialog, { axis: 'y' });
    const rail = dialog.children.find((c) => c.classList.contains('ksb-rail--y'));
    assert.ok(rail, 'dialog mounts its fixed rail directly inside the dialog top layer');
    const track = rail.children[0];
    const thumb = track.children[0];

    const dialogObserver = observers.find((o) => o.targets.some((t) => t.target === dialog));
    assert.ok(dialogObserver, 'childObserver observes the dialog scroller');

    // Initial sync wrote rect & thumb styles exactly once
    assert.equal(rail.styleWrites.left, 1);
    assert.equal(rail.styleWrites.top, 1);
    assert.equal(rail.styleWrites.width, 1);
    assert.equal(rail.styleWrites.height, 1);
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-size'), 1);
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-offset'), 1);

    // Repeating refresh without layout/scroll changes performs zero redundant style writes
    ctrl.refresh();
    ctrl.refresh();
    assert.equal(rail.styleWrites.left, 1);
    assert.equal(rail.styleWrites.top, 1);
    assert.equal(rail.styleWrites.width, 1);
    assert.equal(rail.styleWrites.height, 1);
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-size'), 1);
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-offset'), 1);

    // Scrolling updates only --ksb-thumb-offset, leaving size & rail rect untouched
    dialog.scrollTop = 200;
    ctrl.refresh();
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-size'), 1);
    assert.equal(thumb.styleWrites.props.get('--ksb-thumb-offset'), 2);
    assert.equal(rail.styleWrites.left, 1);

    // Self-mutations on .ksb-rail / .ksb-thumb / rail childList MUST NOT schedule a sync rAF loop
    rt.resetRafCalls();
    dialogObserver.emit([
      { type: 'attributes', target: rail, attributeName: 'style', addedNodes: [], removedNodes: [] },
      { type: 'attributes', target: thumb, attributeName: 'style', addedNodes: [], removedNodes: [] },
      { type: 'childList', target: dialog, addedNodes: [rail], removedNodes: [] },
      { type: 'childList', target: dialog, addedNodes: [], removedNodes: [rail] },
    ]);
    assert.equal(rt.rafCalls, 0, 'mutations inside or of .ksb-rail never trigger perpetual rAF sync');

    // External content mutations inside dialog still trigger sync
    const contentChild = doc.createElement('p');
    dialog.appendChild(contentChild);
    dialogObserver.emit([
      { type: 'childList', target: dialog, addedNodes: [contentChild], removedNodes: [] },
    ]);
    assert.equal(rt.rafCalls, 1, 'real content mutations inside dialog still schedule sync');

    ctrl.destroy();
  });
});

test('I3: attachCustomScrollbar skips initial sync on detached element instead of self-destroying, then destroys on later detach', () => {
  withMockRuntime(({ doc }) => {
    const shell = doc.createElement('div');
    shell.className = 'pin-trips';
    shell.setAttribute('data-custom-scroll-shell', '');
    const scroller = doc.createElement('div');
    scroller.className = 'pin-trips-scroll';
    scroller.setAttribute('data-custom-scroll', 'y');
    scroller.clientHeight = 200;
    scroller.scrollHeight = 800;
    shell.appendChild(scroller);

    // Attach BEFORE connecting to document.body
    const ctrl = attachCustomScrollbar(scroller, { axis: 'y', shell });
    const rail = shell.children.find((c) => c.classList.contains('ksb-rail--y'));
    assert.ok(rail, 'rail remains mounted when attached while detached');
    assert.equal(scroller.getAttribute('data-ksb-bound'), 'y');

    // Subsequent refresh while still detached also skips without self-destroying
    ctrl.refresh();
    assert.ok(shell.children.includes(rail), 'still alive before first connection');

    // Once connected, refresh activates and syncs the rail
    doc.body.appendChild(shell);
    const track = rail.children[0];
    track.clientHeight = 200;
    ctrl.refresh();
    assert.ok(rail.classList.contains('is-overflowing'));
    assert.equal(scroller.getAttribute('data-ksb-overflow-y'), 'true');

    // Once subsequently detached, refresh destroys cleanly
    shell.remove();
    ctrl.refresh();
    assert.equal(shell.children.includes(rail), false, 'destroys cleanly after subsequent detach');
    assert.equal(scroller.hasAttribute('data-ksb-bound'), false);
  });
});

test('I8: global MutationObserver skips unrelated 3D pin/PAPI class toggles and only syncs on dirty mutations', () => {
  withMockRuntime((rt) => {
    const { doc, observers } = rt;
    initCustomScrollbars(doc);
    rt.flushRaf();
    rt.resetRafCalls();

    const globalObserver = observers.find((o) => o.targets.some((t) => t.target === doc.documentElement));
    assert.ok(globalObserver, 'global MutationObserver observes documentElement');

    const pin = doc.createElement('div');
    pin.className = 'hero-pin is-shown';
    doc.body.appendChild(pin);
    const papi = doc.createElement('span');
    papi.className = 'papi-lamp is-red';
    doc.body.appendChild(papi);
    const rootRail = doc.querySelector('.ksb-rail--root');
    assert.ok(rootRail);

    // 60fps 3D pin / PAPI class toggles and .ksb-rail mutations must NOT schedule global sync
    globalObserver.emit([
      { type: 'attributes', target: pin, attributeName: 'class', addedNodes: [], removedNodes: [] },
      { type: 'attributes', target: papi, attributeName: 'class', addedNodes: [], removedNodes: [] },
      { type: 'attributes', target: rootRail, attributeName: 'class', addedNodes: [], removedNodes: [] },
      { type: 'childList', target: doc.body, addedNodes: [rootRail], removedNodes: [] },
    ]);
    assert.equal(rt.rafCalls, 0, 'unrelated class toggles and scrollbar DOM mutations schedule zero global syncs');

    // Attribute change on a known scrollbar target (e.g. .cs-menu hidden toggle) DOES schedule global sync
    const menu = doc.createElement('div');
    menu.className = 'cs-menu';
    doc.body.appendChild(menu);
    globalObserver.emit([
      { type: 'attributes', target: menu, attributeName: 'hidden', addedNodes: [], removedNodes: [] },
    ]);
    assert.equal(rt.rafCalls, 1, 'attribute mutation on matching scrollbar target schedules sync');
    rt.flushRaf();
    rt.resetRafCalls();

    // External element addition DOES schedule global sync
    const added = doc.createElement('section');
    doc.body.appendChild(added);
    globalObserver.emit([
      { type: 'childList', target: doc.body, addedNodes: [added], removedNodes: [] },
    ]);
    assert.equal(rt.rafCalls, 1, 'non-scrollbar element addition schedules sync');
  });
});

test('M6: .hero-controls is excluded from AUTO_SELECTORS and astro:after-swap remounts detached root rail', () => {
  withMockRuntime((rt) => {
    const { doc } = rt;
    const controls = doc.createElement('div');
    controls.className = 'hero-controls';
    controls.clientWidth = 300;
    controls.scrollWidth = 300;
    doc.body.appendChild(controls);

    initCustomScrollbars(doc);
    rt.flushRaf();

    assert.equal(
      controls.hasAttribute('data-ksb-bound'),
      false,
      '.hero-controls is not auto-bound by AUTO_SELECTORS',
    );

    const oldBody = doc.body;
    const oldRootRail = oldBody.querySelector('.ksb-rail--root');
    assert.ok(oldRootRail, 'root rail initially mounted inside document.body');

    // Simulate Astro View Transitions swapping document.body while keeping document.documentElement
    oldBody.remove();
    const newBody = doc.createElement('body');
    doc.body = newBody;
    doc.documentElement.appendChild(newBody);
    assert.equal(oldRootRail.isConnected, false, 'old root rail is detached after body swap');
    assert.equal(newBody.querySelector('.ksb-rail--root'), null);

    doc.dispatchEvent(new Event('astro:after-swap'));
    rt.flushRaf();

    const newRootRail = newBody.querySelector('.ksb-rail--root');
    assert.ok(newRootRail, 'astro:after-swap remounts a fresh root rail inside the new document.body');
    assert.notEqual(newRootRail, oldRootRail);
    assert.equal(newRootRail.isConnected, true);
  });
});

test('Scroll-only reveal and intro-screen suppression hide idle and HeroIntro scrollbars', () => {
  const scrollbarCss = readFileSync('src/styles/custom-scrollbar.css', 'utf8');
  assert.match(scrollbarCss, /--ksb-rest-opacity:\s*0\s*;/);
  assert.match(scrollbarCss, /--ksb-root-rest-opacity:\s*0\s*;/);
  assert.match(scrollbarCss, /\.ksb-rail\.is-overflowing\.is-scrolling/);
  assert.match(scrollbarCss, /html\.hero-intro-open\s+\.ksb-rail/);

  withMockRuntime(({ doc }) => {
    doc.documentElement.classList.add('hero-intro-open');
    const dialog = doc.createElement('dialog');
    dialog.className = 'hero-intro';
    dialog.setAttribute('data-custom-scroll', 'y');
    dialog.clientHeight = 400;
    dialog.scrollHeight = 1200;
    doc.body.appendChild(dialog);

    const ctrl = attachCustomScrollbar(dialog, { axis: 'y' });
    const rail = dialog.children.find((c) => c.classList.contains('ksb-rail--y'));
    assert.ok(rail, 'rail is created');
    assert.equal(rail.classList.contains('is-hidden'), true, 'intro rail stays hidden while hero-intro-open is active');
    assert.equal(rail.classList.contains('is-overflowing'), false);

    doc.documentElement.classList.remove('hero-intro-open');
    ctrl.refresh();
    assert.equal(rail.classList.contains('is-hidden'), false);
    assert.equal(rail.classList.contains('is-overflowing'), true);
    ctrl.destroy();
  });
});
