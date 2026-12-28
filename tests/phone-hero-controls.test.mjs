import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { nav } from '../src/data/club.ts';
import { enhanceSelect } from '../src/scripts/hero/custom-select.ts';

const root = process.cwd();
const heroSrc = readFileSync(path.join(root, 'src/components/KyotoHero.astro'), 'utf8');
const headerSrc = readFileSync(path.join(root, 'src/components/SiteHeader.astro'), 'utf8');
const homeSrc = readFileSync(path.join(root, 'src/scripts/hero/home.ts'), 'utf8');

const EXPECTED_ICONS = [
  'about',
  'activities',
  'bird',
  'cinema',
  'explore',
  'gallery',
  'guide',
  'guidelines',
  'join',
  'language',
  'learn',
  'schedule',
  'season',
  'spot',
  'view',
];

test('public/icons/hero ships 48 and 96 WebP icons for every mapped control and excludes 512 masters', () => {
  const iconDir = path.join(root, 'public/icons/hero');
  const files = readdirSync(iconDir);
  for (const name of EXPECTED_ICONS) {
    assert.ok(existsSync(path.join(iconDir, `hero-icon-${name}-48.webp`)), `missing 48w webp for ${name}`);
    assert.ok(existsSync(path.join(iconDir, `hero-icon-${name}-96.webp`)), `missing 96w webp for ${name}`);
  }
  for (const file of files) {
    assert.doesNotMatch(file, /512/, `512px master must not be committed: ${file}`);
    assert.match(file, /^hero-icon-[a-z]+-(48|96)\.webp$/, `unexpected file in public/icons/hero: ${file}`);
  }
});

test('SiteHeader wires sticker icons for language switch, all nav items, and join CTA with accessible attributes', () => {
  const expectedNavIcons = {
    '/gallery/': 'gallery',
    '/activities/': 'activities',
    '/schedule/': 'schedule',
    '/learn/': 'learn',
    '/about/': 'about',
    '/guidelines/': 'guidelines',
  };
  for (const item of nav) {
    assert.equal(item.icon, expectedNavIcons[item.href], `nav icon mismatch for ${item.href}`);
  }
  assert.match(headerSrc, /hero-icon-language-48\.webp[\s\S]*hero-icon-language-96\.webp 2x/);
  assert.match(headerSrc, /hero-icon-\$\{item\.icon\}-48\.webp[\s\S]*hero-icon-\$\{item\.icon\}-96\.webp 2x/);
  assert.match(headerSrc, /hero-icon-join-48\.webp[\s\S]*hero-icon-join-96\.webp 2x/);
  // All decorative icon images carry alt="" and aria-hidden="true"
  const imgTags = headerSrc.match(/<img[\s\S]*?class="nav-icon[^"]*"[\s\S]*?\/>/g) ?? [];
  assert.equal(imgTags.length, 3);
  for (const tag of imgTags) {
    assert.match(tag, /alt=""/);
    assert.match(tag, /aria-hidden="true"/);
    assert.match(tag, /width="\d+"/);
    assert.match(tag, /height="\d+"/);
  }
});

test('KyotoHero structures compact phone controls, one-row lower bar, and icons with descriptive aria-labels', () => {
  assert.match(heroSrc, /<div class="hero-controls">/);
  assert.match(heroSrc, /class="explore-toggle"[\s\S]*aria-label=/);
  assert.match(heroSrc, /data-explore-label-full/);
  assert.match(heroSrc, /data-explore-label-short/);
  assert.match(heroSrc, /data-bird-toggle-label/);
  assert.match(heroSrc, /data-cinema-toggle-label/);
  assert.match(heroSrc, /data-explore-help-label/);
  assert.match(heroSrc, /hero-icon-view-48\.webp/);
  assert.match(heroSrc, /hero-icon-explore-48\.webp/);
  assert.match(heroSrc, /hero-icon-bird-48\.webp/);
  assert.match(heroSrc, /hero-icon-cinema-48\.webp/);
  assert.match(heroSrc, /hero-icon-guide-48\.webp/);
  assert.match(heroSrc, /hero-icon-season-48\.webp/);
  assert.match(heroSrc, /hero-icon-spot-48\.webp/);
  // Phone breakpoint hides non-camera minimal-toggle, keeps camera-toggle reachable (>=40px), and shows short explore label
  assert.match(heroSrc, /@media \(max-width: 760px\)[\s\S]*\.views \.minimal-toggle:not\(\.camera-toggle\)\s*\{\s*display:\s*none;/);
  assert.match(heroSrc, /@media \(max-width: 760px\)[\s\S]*\.hero:not\(\.is-minimal\) \.camera-toggle[\s\S]*min-height:\s*40px;/);
  assert.match(heroSrc, /@media \(max-width: 760px\)[\s\S]*\.explore-label-short\s*\{\s*display:\s*inline;/);
  assert.match(heroSrc, /@media \(max-width: 760px\)[\s\S]*\.copy \.next-chip[\s\S]*min-height:\s*40px;/);
  assert.match(heroSrc, /@media \(max-width: 760px\)[\s\S]*\.sky-toggle[\s\S]*min-height:\s*40px;/);
});

test('home.ts preserves button icons on language switches and accounts for .hero-controls in tour and minimap layout', () => {
  assert.match(homeSrc, /hero-icon-spot-48\.webp/);
  assert.match(homeSrc, /hero-icon-view-48\.webp/);
  assert.match(homeSrc, /exploreLabelShort\.textContent = short/);
  assert.match(homeSrc, /exploreToggle\.setAttribute\('aria-label', aria\)/);
  assert.match(homeSrc, /birdToggleLabel\.textContent = birdText/);
  assert.match(homeSrc, /cinemaToggleLabel\.textContent = cinemaText/);
  assert.match(homeSrc, /exploreHelpLabel\.textContent = guideText/);
  assert.match(homeSrc, /visibleRect\(heroControls, true\)/);
  assert.match(homeSrc, /rectOf\(heroControls\)/);
  assert.match(homeSrc, /heroControls\?\.getBoundingClientRect\(\)/);
});

test('enhanceSelect prepends decorative icon when opts.icon is provided', (t) => {
  class MockClassList {
    constructor() { this.set = new Set(); }
    add(...ns) { ns.forEach((n) => this.set.add(n)); }
    remove(...ns) { ns.forEach((n) => this.set.delete(n)); }
    toggle(n, force) {
      const next = force === undefined ? !this.set.has(n) : Boolean(force);
      if (next) this.set.add(n);
      else this.set.delete(n);
      return next;
    }
    contains(n) { return this.set.has(n); }
  }
  class MockNode {
    constructor(tagName) {
      this.tagName = tagName;
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.classList = new MockClassList();
      this.hidden = false;
      this.disabled = false;
      this.tabIndex = 0;
      this._text = '';
      this._value = '';
    }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classList.set].join(' '); }
    set textContent(v) { this._text = String(v); if (v === '') this.children = []; }
    get textContent() { return this._text; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    insertBefore(newNode, ref) {
      newNode.parentNode = this;
      const i = this.children.indexOf(ref);
      if (i >= 0) this.children.splice(i, 0, newNode);
      else this.children.push(newNode);
      return newNode;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    contains(node) { return node === this || this.children.some((c) => c.contains?.(node)); }
  }
  class MockSelect extends MockNode {
    constructor(opts) { super('select'); this.options = opts; this.selectedIndex = 0; }
    set value(v) { this._value = v; this.selectedIndex = Math.max(0, this.options.findIndex((o) => o.value === v)); }
    get value() { return this._value; }
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement: (tag) => new MockNode(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.window = { innerHeight: 844 };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const parent = new MockNode('div');
  const select = new MockSelect([
    { value: '', textContent: 'スポットへ移動', disabled: true },
    { value: 'gion', textContent: '祇園', disabled: false },
  ]);
  parent.appendChild(select);

  const ctrl = enhanceSelect(select, {
    className: 'cs-spot',
    icon: {
      src: '/icons/hero/hero-icon-spot-48.webp',
      srcset: '/icons/hero/hero-icon-spot-48.webp 1x, /icons/hero/hero-icon-spot-96.webp 2x',
      width: 20,
      height: 20,
    },
  });

  const iconEl = ctrl.trigger.children[0];
  const labelEl = ctrl.trigger.children[1];
  assert.equal(iconEl.tagName, 'img');
  assert.equal(iconEl.className, 'cs-icon');
  assert.equal(iconEl.src, '/icons/hero/hero-icon-spot-48.webp');
  assert.equal(iconEl.alt, '');
  assert.equal(iconEl.getAttribute('aria-hidden'), 'true');
  assert.equal(iconEl.width, 20);
  assert.equal(iconEl.height, 20);
  assert.equal(labelEl.className, 'cs-label');
  assert.equal(labelEl.textContent, 'スポットへ移動');
  ctrl.destroy();
});

test('KyotoHero keeps sky-toggle and sky-chip interactive during bird flight from spot/campus views and on landscape phones', () => {
  // Entering bird flight from a spot or campus view must never lock .hero-inner / .sky-toggle / .sky-chip to pointer-events: none
  assert.match(
    heroSrc,
    /\.hero\[data-view='campus'\]:not\(\.is-exploring\):not\(\.is-flying\):not\(\.is-riding\) \.hero-inner \*,\s*\.hero\[data-view='spot'\]:not\(\.is-exploring\):not\(\.is-flying\):not\(\.is-riding\) \.hero-inner \*\s*\{\s*pointer-events:\s*none;\s*\}/,
  );
  assert.doesNotMatch(
    heroSrc,
    /\.hero\[data-view='spot'\]:not\(\.is-exploring\)\s+\.hero-inner/,
    'spot/campus .hero-inner pointer-events/opacity lock must exclude .is-flying',
  );
  // Short-height landscape phones (including >900px wide Android/iPhone Pro Max) fit .hero.is-flying and keep .sky-chip fully reachable
  assert.match(heroSrc, /@media \(max-height: 500px\)[\s\S]*\.hero\.is-flying\s*\{[\s\S]*height:\s*100dvh;/);
  assert.match(heroSrc, /@media \(max-height: 500px\)[\s\S]*\.hero\.is-flying\.is-sky-open \.sky-chip\s*\{[\s\S]*z-index:\s*30;[\s\S]*max-height:\s*calc\(100dvh - 16px\);/);
  // .sky-toggle sits above .bird-hud (z=5) and .spot-works-cta (z=7) during flight
  assert.match(heroSrc, /\.hero\.is-flying \.sky-toggle\s*\{[\s\S]*z-index:\s*8;[\s\S]*pointer-events:\s*auto;/);
});
