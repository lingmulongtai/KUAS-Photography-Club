import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { enhanceSelect } from '../src/scripts/hero/custom-select.ts';
import { PANORAMA_VIEWS, VIEWS } from '../src/scripts/hero/views.ts';

function createMockDom() {
  const docListeners = new Map();
  class MockClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...names) { names.forEach((n) => this.set.add(n)); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); }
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
      this.classList = new MockClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.tabIndex = 0;
      this._text = '';
      this._value = '';
    }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classList.set].join(' '); }
    set textContent(v) {
      this._text = String(v);
      if (v === '') this.children = [];
    }
    get textContent() { return this._text; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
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
    dispatchEvent(evt) {
      evt.target ??= this;
      evt.preventDefault ??= () => {};
      evt.stopPropagation ??= () => {};
      for (const fn of this.listeners.get(evt.type) ?? []) fn(evt);
      return true;
    }
    focus() {}
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains?.(node));
    }
    getBoundingClientRect() { return { top: 64, bottom: 96, left: 16, right: 196, width: 180, height: 32 }; }
  }
  class MockSelect extends MockNode {
    constructor(opts) {
      super('select');
      this.options = opts;
      this.selectedIndex = 0;
    }
    set value(v) {
      this._value = v;
      this.selectedIndex = Math.max(0, this.options.findIndex((o) => o.value === v));
    }
    get value() { return this._value; }
  }
  const document = {
    createElement: (tag) => new MockNode(tag),
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
  };
  return { MockNode, MockSelect, document };
}

test('KyotoHero renders #hero-view inside .views with one option per PANORAMA_VIEWS entry', () => {
  const heroSrc = readFileSync(new URL('../src/components/KyotoHero.astro', import.meta.url), 'utf8');
  const navMatch = heroSrc.match(/<nav class="views"[\s\S]*?<\/nav>/);
  assert.ok(navMatch, 'expected <nav class="views"> block');
  const navBlock = navMatch[0];

  assert.match(navBlock, /<label class="visually-hidden" for="hero-view">/);
  assert.match(navBlock, /<select id="hero-view" class="view-select" disabled>/);
  assert.match(navBlock, /\{PANORAMA_VIEWS\.map\(view => <option value=\{view\}>\{VIEWS\[view\]\[lang\]\}<\/option>\)\}/);

  assert.ok(PANORAMA_VIEWS.length > 0);
  for (const view of PANORAMA_VIEWS) {
    assert.ok(VIEWS[view]?.ja, `missing Japanese label for ${view}`);
    assert.ok(VIEWS[view]?.en, `missing English label for ${view}`);
  }
});

test('enhanced #hero-view select exposes all PANORAMA_VIEWS options and tracks active view changes', (t) => {
  const { MockNode, MockSelect, document } = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEvent = globalThis.Event;
  globalThis.document = document;
  globalThis.window = { innerHeight: 844 };
  globalThis.Event = class Event { constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; } };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Event = prevEvent;
  });

  const nav = new MockNode('nav');
  const options = [
    { value: '', textContent: '展望地点', disabled: true },
    ...PANORAMA_VIEWS.map((view) => ({ value: view, textContent: VIEWS[view].ja, disabled: false })),
  ];
  const select = new MockSelect(options);
  select.id = 'hero-view';
  select.disabled = true;
  nav.appendChild(select);

  const ctrl = enhanceSelect(select, { className: 'cs-view' });
  const wrap = nav.children[0];
  const menu = wrap.children[2];

  assert.equal(menu.children.length, PANORAMA_VIEWS.length);
  assert.deepEqual(
    menu.children.map((li) => li.dataset.value),
    [...PANORAMA_VIEWS],
  );
  assert.equal(ctrl.trigger.disabled, true);

  select.disabled = false;
  select.value = PANORAMA_VIEWS[1];
  ctrl.sync();
  assert.equal(ctrl.trigger.disabled, false);
  assert.equal(ctrl.trigger.children[0].textContent, VIEWS[PANORAMA_VIEWS[1]].ja);

  let changedTo = '';
  select.addEventListener('change', () => { changedTo = select.value; });
  ctrl.open();
  menu.children[2].dispatchEvent({ type: 'click' });
  assert.equal(changedTo, PANORAMA_VIEWS[2]);
  assert.equal(ctrl.trigger.children[0].textContent, VIEWS[PANORAMA_VIEWS[2]].ja);

  // Language switch updates the native options and sync reflects the new labels.
  options[0].textContent = 'Viewpoint';
  PANORAMA_VIEWS.forEach((view, i) => { options[i + 1].textContent = VIEWS[view].en; });
  ctrl.sync();
  assert.equal(ctrl.trigger.children[0].textContent, VIEWS[PANORAMA_VIEWS[2]].en);
  ctrl.destroy();
});
