import assert from 'node:assert/strict';
import test from 'node:test';
import { enhanceSelect, normalizeSearchText } from '../src/scripts/hero/custom-select.ts';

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

  // Every enhanced dropdown list carries data-custom-scroll="y" for custom sketchbook scrollbars.
  assert.equal(menu.dataset.customScroll, 'y');
  assert.equal(menu.getAttribute('data-custom-scroll'), 'y');
  assert.ok(menu.classList.contains('cs-list'));

  ctrl.destroy();
});

test('enhanceSelect natively renders <optgroup> headers and skips them during click & keyboard navigation', (t) => {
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

  const makeOpt = (value, text, extra = {}) => {
    const opt = new MockNode('option');
    opt._value = value;
    opt.value = value;
    opt.textContent = text;
    opt.disabled = Boolean(extra.disabled);
    opt.dataset = extra.dataset ?? {};
    return opt;
  };
  const makeGroup = (label, opts) => {
    const grp = new MockNode('optgroup');
    grp.label = label;
    grp.setAttribute('label', label);
    for (const o of opts) grp.appendChild(o);
    return grp;
  };

  const placeholder = makeOpt('', 'スポットへ移動', { disabled: true });
  const kiyomizu = makeOpt('kiyomizu', '清水寺');
  const kinkaku = makeOpt('kinkaku', '金閣寺');
  const skytree = makeOpt('tokyoSkytree', '東京スカイツリー');
  const haneda = makeOpt('haneda', '羽田空港');

  const gKyoto = makeGroup('京都', [kiyomizu, kinkaku]);
  const gKanto = makeGroup('関東', [skytree, haneda]);

  const parent = new MockNode('div');
  const select = new MockSelect([placeholder, kiyomizu, kinkaku, skytree, haneda]);
  select.id = 'hero-spot-grouped';
  select.value = '';
  select.appendChild(placeholder);
  select.appendChild(gKyoto);
  select.appendChild(gKanto);
  parent.appendChild(select);

  const ctrl = enhanceSelect(select, { className: 'cs-spot' });
  const wrap = select.parentNode;
  const list = wrap.children[2];
  assert.equal(list.dataset.customScroll, 'y');
  assert.equal(list.getAttribute('data-custom-scroll'), 'y');

  // List renders [header(京都), opt(kiyomizu), opt(kinkaku), header(関東), opt(tokyoSkytree), opt(haneda)]
  assert.equal(list.children.length, 6);
  assert.ok(list.children[0].classList.contains('cs-group-label'));
  assert.equal(list.children[0].getAttribute('role'), 'presentation');
  assert.equal(list.children[0].textContent, '京都');
  assert.ok(list.children[3].classList.contains('cs-group-label'));
  assert.equal(list.children[3].textContent, '関東');

  // Clicking a group header does NOT select anything or close the dropdown.
  ctrl.open();
  let changes = 0;
  select.addEventListener('change', () => { changes++; });
  list.children[3].dispatchEvent({ type: 'click' });
  assert.equal(list.hidden, false, 'clicking group header must keep dropdown open');
  assert.equal(changes, 0, 'clicking group header must not fire change');

  // Keyboard ArrowDown/ArrowUp/Home/End and aria-activedescendant skip group headers cleanly.
  assert.equal(ctrl.trigger.getAttribute('aria-activedescendant'), list.children[1].id);
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' }); // kinkaku
  assert.equal(ctrl.trigger.getAttribute('aria-activedescendant'), list.children[2].id);
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' }); // skips header[3] -> tokyoSkytree[4]
  assert.equal(ctrl.trigger.getAttribute('aria-activedescendant'), list.children[4].id);
  assert.ok(list.children[4].classList.contains('cs-active'));
  assert.ok(!list.children[3].classList.contains('cs-active'));

  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'End' }); // haneda[5]
  assert.equal(ctrl.trigger.getAttribute('aria-activedescendant'), list.children[5].id);
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'Home' }); // kiyomizu[1]
  assert.equal(ctrl.trigger.getAttribute('aria-activedescendant'), list.children[1].id);
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  ctrl.trigger.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(select.value, 'tokyoSkytree');
  assert.equal(changes, 1);
  assert.equal(list.hidden, true);

  // Translating <optgroup> & <option> labels refreshes group headers cleanly on sync().
  gKyoto.label = 'Kyoto';
  gKanto.label = 'Kanto';
  skytree.textContent = 'Tokyo Skytree';
  ctrl.sync();
  assert.equal(list.children[0].textContent, 'Kyoto');
  assert.equal(list.children[3].textContent, 'Kanto');
  assert.equal(ctrl.trigger.children[0].textContent, 'Tokyo Skytree');

  ctrl.destroy();
});

test('enhanceSelect searchable mode filters options & hides empty <optgroup>s across JP/EN queries with keyboard support', (t) => {
  assert.equal(normalizeSearchText('ＴＯＫＹＯ　フジ'), 'tokyo ふじ');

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

  const makeOpt = (value, text, extra = {}) => {
    const opt = new MockNode('option');
    opt._value = value;
    opt.value = value;
    opt.textContent = text;
    opt.disabled = Boolean(extra.disabled);
    opt.dataset = extra.dataset ?? {};
    return opt;
  };
  const makeGroup = (label, opts) => {
    const grp = new MockNode('optgroup');
    grp.label = label;
    grp.setAttribute('label', label);
    for (const o of opts) grp.appendChild(o);
    return grp;
  };

  const placeholder = makeOpt('', 'スポットへ移動', { disabled: true });
  const fuji = makeOpt('mtFuji', '富士山・河口湖', { dataset: { search: '富士山 Mt. Fuji Lake Kawaguchi 忠霊塔' } });
  const skytree = makeOpt('tokyoSkytree', '東京スカイツリー', { dataset: { search: '東京スカイツリー Tokyo Skytree 関東' } });
  const haneda = makeOpt('haneda', '羽田空港', { dataset: { search: '羽田空港 Tokyo Haneda Airport HND 東京' } });
  const sapporo = makeOpt('sapporo', '札幌・大通公園', { dataset: { search: '札幌 Sapporo Odori Park 北海道' } });
  const naha = makeOpt('naha', '那覇・首里城', { dataset: { search: '那覇 首里城 Naha Shuri Castle 沖縄 Okinawa' } });

  const gChubu = makeGroup('中部', [fuji]);
  const gKanto = makeGroup('関東', [skytree, haneda]);
  const gHokkaido = makeGroup('北海道', [sapporo]);
  const gKyushu = makeGroup('九州・沖縄', [naha]);

  const parent = new MockNode('div');
  const select = new MockSelect([placeholder, fuji, skytree, haneda, sapporo, naha]);
  select.id = 'hero-spot';
  select.value = '';
  select.appendChild(placeholder);
  select.appendChild(gChubu);
  select.appendChild(gKanto);
  select.appendChild(gHokkaido);
  select.appendChild(gKyushu);
  parent.appendChild(select);

  const ctrl = enhanceSelect(select, { className: 'cs-spot', searchable: true, lang: 'ja' });
  const wrap = select.parentNode;
  const panel = wrap.children[2];
  assert.ok(panel.classList.contains('cs-menu'));
  assert.ok(panel.classList.contains('cs-menu--searchable'));

  const searchWrap = panel.children[0];
  const searchInput = searchWrap.children[0];
  const clearBtn = searchWrap.children[1];
  const list = panel.children[1];
  assert.equal(searchInput.className, 'cs-search');
  assert.equal(clearBtn.className, 'cs-search-clear');
  assert.equal(clearBtn.hidden, true);
  assert.equal(list.className, 'cs-list');
  assert.equal(list.dataset.customScroll, 'y');
  assert.equal(list.getAttribute('data-custom-scroll'), 'y');
  assert.match(searchInput.placeholder, /検索/);

  const visibleOptionValues = () =>
    list.children
      .filter((el) => el.classList.contains('cs-option') && !el.hidden)
      .map((el) => el.dataset.value);
  const visibleGroupLabels = () =>
    list.children
      .filter((el) => el.classList.contains('cs-group-label') && !el.hidden)
      .map((el) => el.textContent);
  const emptyRow = () => list.children.find((el) => el.classList.contains('cs-empty'));

  const typeQuery = (q) => {
    searchInput.value = q;
    searchInput.dispatchEvent({ type: 'input' });
  };

  ctrl.open();
  assert.equal(panel.hidden, false);
  assert.equal(searchInput.focused, true, 'opening searchable dropdown focuses the filter input');
  assert.equal(visibleOptionValues().length, 5);
  assert.equal(visibleGroupLabels().length, 4);

  // Japanese & English queries filter accurately and hide empty <optgroup> headers.
  typeQuery('富士');
  assert.deepEqual(visibleOptionValues(), ['mtFuji']);
  assert.deepEqual(visibleGroupLabels(), ['中部']);
  assert.equal(clearBtn.hidden, false);
  assert.equal(emptyRow().hidden, true);

  typeQuery('fuji');
  assert.deepEqual(visibleOptionValues(), ['mtFuji']);
  assert.deepEqual(visibleGroupLabels(), ['中部']);

  typeQuery('東京');
  assert.deepEqual(visibleOptionValues(), ['tokyoSkytree', 'haneda']);
  assert.deepEqual(visibleGroupLabels(), ['関東']);

  typeQuery('tokyo');
  assert.deepEqual(visibleOptionValues(), ['tokyoSkytree', 'haneda']);

  typeQuery('札幌');
  assert.deepEqual(visibleOptionValues(), ['sapporo']);
  assert.deepEqual(visibleGroupLabels(), ['北海道']);

  typeQuery('羽田');
  assert.deepEqual(visibleOptionValues(), ['haneda']);
  assert.deepEqual(visibleGroupLabels(), ['関東']);

  typeQuery('naha');
  assert.deepEqual(visibleOptionValues(), ['naha']);
  assert.deepEqual(visibleGroupLabels(), ['九州・沖縄']);

  // No match shows empty row and hides every group header.
  typeQuery('zzzz-nonexistent');
  assert.deepEqual(visibleOptionValues(), []);
  assert.deepEqual(visibleGroupLabels(), []);
  assert.equal(emptyRow().hidden, false);

  // Clear button resets query & restores every group and option without closing.
  clearBtn.dispatchEvent({ type: 'click' });
  assert.equal(searchInput.value, '');
  assert.equal(clearBtn.hidden, true);
  assert.equal(panel.hidden, false);
  assert.equal(visibleOptionValues().length, 5);
  assert.equal(visibleGroupLabels().length, 4);

  // Keydown in searchInput stops propagation (so hero hotkeys never fire) and supports ArrowDown + Enter selection.
  let propagated = true;
  typeQuery('tokyo');
  searchInput.dispatchEvent({
    type: 'keydown',
    key: 'ArrowDown',
    stopPropagation() { propagated = false; },
    preventDefault() {},
  });
  assert.equal(propagated, false, 'search input keydown must stopPropagation to protect hero hotkeys');
  searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(select.value, 'haneda', 'ArrowDown from tokyoSkytree -> haneda, Enter selects haneda');
  assert.equal(panel.hidden, true);
  assert.equal(searchInput.value, '', 'closing resets search query for next open');

  // Language switch updates placeholder and empty state text.
  ctrl.setLanguage('en');
  assert.match(searchInput.placeholder, /Search/i);
  assert.match(emptyRow().textContent, /No matching/i);

  // Interacting with an external custom-scrollbar overlay rail (.ksb-rail) must NOT close the open dropdown.
  ctrl.open();
  const fakeRailThumb = new MockNode('div');
  fakeRailThumb.closest = (sel) => (sel.includes('.ksb-rail') ? fakeRailThumb : null);
  for (const fn of docListeners.get('pointerdown') ?? []) fn({ target: fakeRailThumb });
  assert.equal(panel.hidden, false, 'dragging .ksb-rail custom scrollbar thumb must keep dropdown open');
  // Clicking outside wrap & outside scrollbar rails still closes cleanly.
  const outsideNode = new MockNode('div');
  outsideNode.closest = () => null;
  for (const fn of docListeners.get('pointerdown') ?? []) fn({ target: outsideNode });
  assert.equal(panel.hidden, true);

  ctrl.destroy();
});
