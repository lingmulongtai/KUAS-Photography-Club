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
