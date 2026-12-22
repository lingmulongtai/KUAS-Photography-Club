import assert from 'node:assert/strict';
import test from 'node:test';
import { enhanceSelect } from '../src/scripts/hero/custom-select.ts';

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
      this.focused = false;
      this._text = '';
      this._value = '';
    }
    set className(v) {
      this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    get className() {
      return [...this.classList.set].join(' ');
    }
    set textContent(v) {
      this._text = String(v);
      if (v === '') this.children = [];
    }
    get textContent() {
      return this._text;
    }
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
    set title(v) { this.attrs.set('title', String(v)); }
    get title() { return this.attrs.get('title') ?? ''; }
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
    focus() { this.focused = true; }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains?.(node));
    }
    getBoundingClientRect() { return { top: 100, bottom: 136, left: 10, right: 160, width: 150, height: 36 }; }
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
  return { MockNode, MockSelect, document, docListeners };
}

test('enhanceSelect syncs options, dispatches change on click & keyboard, translates on sync, and cleans up', (t) => {
  const { MockNode, MockSelect, document, docListeners } = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEvent = globalThis.Event;
  globalThis.document = document;
  globalThis.window = { innerHeight: 800 };
  globalThis.Event = class Event { constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; } };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Event = prevEvent;
  });

  const parent = new MockNode('div');
  const labelEl = new MockNode('label');
  labelEl.textContent = 'Explore a place in 3D';
  const select = new MockSelect([
    { value: '', disabled: true, textContent: 'Choose place' },
    { value: 'kiyomizu', disabled: false, textContent: 'Kiyomizu' },
    { value: 'kinkaku', disabled: false, textContent: 'Kinkaku' },
  ]);
  select.id = 'hero-spot';
  select.value = '';
  select.disabled = true;
  select.labels = [labelEl];
  parent.appendChild(select);

  let closed = 0;
  const ctrl = enhanceSelect(select, { className: 'cs-spot', onClose: () => { closed++; } });
  assert.equal(ctrl.trigger.disabled, true);
  assert.equal(ctrl.trigger.children[0].textContent, 'Choose place');
  assert.ok(ctrl.trigger.classList.contains('cs-placeholder'));
  assert.equal(ctrl.trigger.getAttribute('aria-label'), 'Explore a place in 3D');

  // Enable and translate option labels + <label> via sync().
  select.disabled = false;
  labelEl.textContent = '3Dで近づくスポット';
  select.options[0].textContent = 'スポットへ移動';
  select.options[1].textContent = '清水寺';
  select.options[2].textContent = '金閣寺';
  ctrl.sync();
  assert.equal(ctrl.trigger.disabled, false);
  assert.equal(ctrl.trigger.getAttribute('aria-label'), '3Dで近づくスポット');
  assert.equal(ctrl.trigger.children[0].textContent, 'スポットへ移動');

  const wrap = select.parentNode;
  const menu = wrap.children[2];
  assert.equal(menu.children.length, 2);
  assert.equal(menu.children[0].textContent, '清水寺');

  // Keyboard navigation opens menu, preserves active highlight on sync(), and chooses second option.
  let changes = 0;
  select.addEventListener('change', () => { changes++; });
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.equal(menu.hidden, false);
  assert.equal(ctrl.trigger.getAttribute('aria-expanded'), 'true');
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  ctrl.sync();
  assert.ok(menu.children[1].classList.contains('cs-active'), 'sync() keeps active highlight while open');
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(select.value, 'kinkaku');
  assert.equal(changes, 1);
  assert.equal(closed, 1);
  assert.equal(menu.hidden, true);
  assert.equal(ctrl.trigger.children[0].textContent, '金閣寺');

  // Space opens on keyup (Firefox click-suppression safety) and Escape closes firing onClose.
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: ' ' });
  assert.equal(menu.hidden, true);
  ctrl.trigger.dispatchEvent({ type: 'keyup', key: ' ' });
  assert.equal(menu.hidden, false);
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(menu.hidden, true);
  assert.equal(closed, 2);

  ctrl.destroy();
  assert.equal(docListeners.get('pointerdown')?.size ?? 0, 0);
});

test('enhanceSelect renders data-desc detailed options, syncs trigger.title, respects preferUp, and applies formatLabel', (t) => {
  const { MockNode, MockSelect, document } = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEvent = globalThis.Event;
  globalThis.document = document;
  globalThis.window = { innerHeight: 800 };
  globalThis.Event = class Event { constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; } };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Event = prevEvent;
  });

  const parent = new MockNode('div');
  const select = new MockSelect([
    { value: 'auto', disabled: false, textContent: 'Auto', dataset: { desc: 'Adapts automatically to your device' } },
    { value: 'lowest', disabled: false, textContent: 'Lowest', dataset: { desc: 'Fastest · lowest GPU & battery use' } },
    { value: 'plain', disabled: false, textContent: 'Plain', dataset: {} },
  ]);
  select.id = 'hero-quality';
  select.value = 'auto';
  parent.appendChild(select);

  let effectiveTier = 'Medium';
  const ctrl = enhanceSelect(select, {
    className: 'cs-quality',
    align: 'right',
    preferUp: true,
    formatLabel: (opt) => (opt?.value === 'auto' ? `${opt.textContent} (${effectiveTier})` : (opt?.textContent ?? '')),
  });

  const wrap = select.parentNode;
  const menu = wrap.children[2];

  // formatLabel formats the closed trigger label and syncs trigger.title from data-desc.
  assert.equal(ctrl.trigger.children[0].textContent, 'Auto (Medium)');
  assert.equal(ctrl.trigger.title, 'Adapts automatically to your device');
  assert.equal(ctrl.trigger.getAttribute('title'), 'Adapts automatically to your device');

  // Detailed options render .cs-option-title and .cs-option-desc; plain options remain simple textContent.
  assert.equal(menu.children.length, 3);
  assert.ok(menu.children[0].classList.contains('cs-option--detailed'));
  assert.equal(menu.children[0].children.length, 2);
  assert.equal(menu.children[0].children[0].className, 'cs-option-title');
  assert.equal(menu.children[0].children[0].textContent, 'Auto');
  assert.equal(menu.children[0].children[1].className, 'cs-option-desc');
  assert.equal(menu.children[0].children[1].textContent, 'Adapts automatically to your device');
  assert.ok(!menu.children[2].classList.contains('cs-option--detailed'));
  assert.equal(menu.children[2].children.length, 0);
  assert.equal(menu.children[2].textContent, 'Plain');

  // preferUp opens upward when rect.top > 180 and downward when rect.top <= 180.
  ctrl.trigger.getBoundingClientRect = () => ({ top: 420, bottom: 452, left: 20, right: 200, width: 180, height: 32 });
  ctrl.open();
  assert.ok(wrap.classList.contains('cs-up'), 'preferUp opens .cs-up when rect.top > 180');
  ctrl.close();
  assert.ok(!wrap.classList.contains('cs-up'));

  ctrl.trigger.getBoundingClientRect = () => ({ top: 120, bottom: 152, left: 20, right: 200, width: 180, height: 32 });
  ctrl.open();
  assert.ok(!wrap.classList.contains('cs-up'), 'preferUp falls back downward when rect.top <= 180');
  ctrl.close();

  ctrl.trigger.getBoundingClientRect = undefined;
  ctrl.open();
  assert.ok(wrap.classList.contains('cs-up'), 'preferUp defaults to .cs-up when bounding rect is unavailable');
  ctrl.close();

  // formatLabel updates dynamically on sync(), and switching to an option without data-desc clears title attribute.
  effectiveTier = 'High';
  select.options[0].textContent = '自動';
  select.options[0].dataset.desc = '端末に合わせて自動調整';
  ctrl.sync();
  assert.equal(ctrl.trigger.children[0].textContent, '自動 (High)');
  assert.equal(ctrl.trigger.title, '端末に合わせて自動調整');
  assert.equal(menu.children[0].children[0].textContent, '自動');
  assert.equal(menu.children[0].children[1].textContent, '端末に合わせて自動調整');

  select.value = 'lowest';
  ctrl.sync();
  assert.equal(ctrl.trigger.children[0].textContent, 'Lowest');
  assert.equal(ctrl.trigger.title, 'Fastest · lowest GPU & battery use');

  select.value = 'plain';
  ctrl.sync();
  assert.equal(ctrl.trigger.children[0].textContent, 'Plain');
  assert.equal(ctrl.trigger.title, '');
  assert.equal(ctrl.trigger.getAttribute('title'), null);

  // Opening menu and calling sync() with unchanged options preserves <li> DOM node identity (no dropped mid-click events).
  ctrl.open();
  const initialNodes = [...menu.children];
  ctrl.sync();
  assert.equal(menu.children.length, initialNodes.length);
  for (let i = 0; i < initialNodes.length; i++) {
    assert.strictEqual(menu.children[i], initialNodes[i], 'sync() must preserve <li> DOM identity when options are unchanged');
  }
  ctrl.close();

  // Focusing the hidden native <select> (e.g. clicking <label for=...>) forwards focus to the custom trigger.
  ctrl.trigger.focused = false;
  select.dispatchEvent({ type: 'focus' });
  assert.equal(ctrl.trigger.focused, true, 'native select focus forwards to custom trigger');

  ctrl.destroy();
});
