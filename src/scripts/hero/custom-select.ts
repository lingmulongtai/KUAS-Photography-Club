export interface CustomSelectIcon {
  src: string;
  srcset: string;
  width?: number;
  height?: number;
}

export interface CustomSelectOptions {
  className?: string;
  align?: 'left' | 'right';
  preferUp?: boolean;
  icon?: CustomSelectIcon;
  formatLabel?: (opt: HTMLOptionElement | undefined) => string;
  onClose?: () => void;
  /** Render a compact filter input at the top of the dropdown panel to search options & groups live. */
  searchable?: boolean;
  /** Custom placeholder for the search input (defaults to localized JP/EN text). */
  searchPlaceholder?: string;
  /** Custom empty-state label when search matches no options (defaults to localized JP/EN text). */
  emptyMessage?: string;
  /** Optional language hint ('ja' | 'en') for search placeholder, clear button, and empty state. */
  lang?: 'ja' | 'en';
}

export interface CustomSelectController {
  sync(): void;
  open(): void;
  close(): void;
  setLanguage(lang: 'ja' | 'en'): void;
  destroy(): void;
  trigger: HTMLButtonElement;
}

type SelectEntry =
  | { kind: 'option'; opt: HTMLOptionElement }
  | { kind: 'group'; label: string; options: HTMLOptionElement[] };

interface OptionRecord {
  value: string;
  el: HTMLLIElement;
  searchHaystack: string;
  visible: boolean;
}

interface GroupRecord {
  headerEl: HTMLLIElement;
  items: OptionRecord[];
}

let uid = 0;

/**
 * Normalize text for bilingual JP/EN substring filtering:
 * NFKC width folding, lowercase, Katakana -> Hiragana conversion, and collapsed whitespace.
 */
export function normalizeSearchText(input: string): string {
  const folded = input.normalize('NFKC').toLowerCase();
  let out = '';
  for (let i = 0; i < folded.length; i++) {
    const code = folded.charCodeAt(i);
    // Map full-width Katakana (ァ..ヶ) to Hiragana (ぁ..ゖ) so kana variants match interchangeably.
    out += code >= 0x30a1 && code <= 0x30f6 ? String.fromCharCode(code - 0x60) : folded[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

function splitIdentifierTokens(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_./]+/g, ' ');
}

function buildOptionSearchHaystack(opt: HTMLOptionElement, groupLabel: string): string {
  const ds = opt.dataset;
  const parts = [
    opt.textContent ?? '',
    ds?.desc ?? '',
    ds?.search ?? '',
    ds?.keywords ?? '',
    ds?.ja ?? '',
    ds?.en ?? '',
    groupLabel,
    splitIdentifierTokens(opt.value ?? ''),
  ];
  return normalizeSearchText(parts.filter(Boolean).join(' '));
}

function getOptgroupLabel(el: Element): string {
  const direct = (el as HTMLOptGroupElement).label;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  return el.getAttribute?.('label') ?? '';
}

function isOptgroupDisabled(el: Element): boolean {
  return Boolean((el as HTMLOptGroupElement).disabled || el.getAttribute?.('disabled') !== null);
}

/**
 * Read enabled options from `<select>` preserving `<optgroup label="...">` structure when present,
 * while staying 100% compatible with plain flat `<select>` elements and lightweight test mocks.
 */
function collectSelectEntries(select: HTMLSelectElement): SelectEntry[] {
  const rawChildren = Array.from((select as unknown as { children?: ArrayLike<Element> }).children ?? []);
  const hasStructuredChildren = rawChildren.some((c) => {
    const tag = c.tagName?.toUpperCase();
    return tag === 'OPTGROUP' || tag === 'OPTION';
  });

  if (hasStructuredChildren) {
    const entries: SelectEntry[] = [];
    for (const child of rawChildren) {
      const tag = child.tagName?.toUpperCase();
      if (tag === 'OPTGROUP') {
        if (isOptgroupDisabled(child)) continue;
        const groupOpts: HTMLOptionElement[] = [];
        const nested = Array.from((child as unknown as { children?: ArrayLike<Element> }).children ?? []);
        for (const sub of nested) {
          if (sub.tagName?.toUpperCase() !== 'OPTION') continue;
          const opt = sub as HTMLOptionElement;
          if (!opt.disabled) groupOpts.push(opt);
        }
        if (groupOpts.length > 0) {
          entries.push({ kind: 'group', label: getOptgroupLabel(child), options: groupOpts });
        }
      } else if (tag === 'OPTION') {
        const opt = child as HTMLOptionElement;
        if (!opt.disabled) entries.push({ kind: 'option', opt });
      }
    }
    return entries;
  }

  // Fallback for flat selects or mock selects populated only via `select.options`.
  const options = Array.from(select.options ?? []);
  const entries: SelectEntry[] = [];
  let activeGroupNode: Element | null = null;
  let activeGroupOpts: HTMLOptionElement[] = [];

  const flushGroup = () => {
    if (activeGroupNode && activeGroupOpts.length > 0) {
      entries.push({ kind: 'group', label: getOptgroupLabel(activeGroupNode), options: activeGroupOpts });
    }
    activeGroupNode = null;
    activeGroupOpts = [];
  };

  for (const opt of options) {
    const parent = (opt as unknown as { parentElement?: Element | null; parentNode?: Element | null }).parentElement
      ?? (opt as unknown as { parentNode?: Element | null }).parentNode
      ?? null;
    const inOptgroup = parent && parent.tagName?.toUpperCase() === 'OPTGROUP';
    if (inOptgroup) {
      if (isOptgroupDisabled(parent) || opt.disabled) continue;
      if (parent !== activeGroupNode) {
        flushGroup();
        activeGroupNode = parent;
      }
      activeGroupOpts.push(opt);
    } else {
      flushGroup();
      if (!opt.disabled) entries.push({ kind: 'option', opt });
    }
  }
  flushGroup();
  return entries;
}

/**
 * Progressive, accessible sketchbook dropdown enhancer backed by the native <select>
 * so existing state, `bilingualHome` option translation, and `change` listeners remain authoritative.
 * Supports `<optgroup>` section headers, optional live search filtering, and `data-custom-scroll="y"`.
 */
export function enhanceSelect(select: HTMLSelectElement, opts: CustomSelectOptions = {}): CustomSelectController {
  const searchable = Boolean(opts.searchable);
  let langOverride: 'ja' | 'en' | undefined = opts.lang;

  const detectEn = (): boolean => {
    if (langOverride) return langOverride === 'en';
    const ancestorLang = select.closest?.('[data-lang]')?.getAttribute?.('data-lang');
    if (ancestorLang === 'en' || ancestorLang === 'ja') return ancestorLang === 'en';
    const docLang = typeof document !== 'undefined' ? document.documentElement?.lang?.toLowerCase() : '';
    if (docLang?.startsWith('en')) return true;
    return false;
  };

  const wrap = document.createElement('span');
  wrap.className = `cs-wrap${opts.className ? ` ${opts.className}` : ''}`;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cs-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  if (opts.icon) {
    const img = document.createElement('img');
    img.className = 'cs-icon';
    img.src = opts.icon.src;
    img.srcset = opts.icon.srcset;
    img.width = opts.icon.width ?? 20;
    img.height = opts.icon.height ?? 20;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.setAttribute('decoding', 'async');
    trigger.appendChild(img);
  }

  const label = document.createElement('span');
  label.className = 'cs-label';
  trigger.appendChild(label);

  if (typeof document.createElementNS === 'function') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'cs-caret');
    svg.setAttribute('viewBox', '0 0 12 8');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '7');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M1 1.5 6 6.5l5-5');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    trigger.appendChild(svg);
  }

  const menuId = `${select.id || `cs-${++uid}`}-menu`;

  let panel: HTMLElement;
  let list: HTMLUListElement;
  let searchInput: HTMLInputElement | null = null;
  let searchClearBtn: HTMLButtonElement | null = null;
  let emptyEl: HTMLLIElement | null = null;

  if (searchable) {
    const panelDiv = document.createElement('div');
    panelDiv.className = `cs-menu cs-menu--searchable${opts.align === 'right' ? ' cs-right' : ''}`;
    panelDiv.hidden = true;

    const searchWrap = document.createElement('div');
    searchWrap.className = 'cs-search-wrap';

    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'cs-search';
    input.setAttribute('role', 'searchbox');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('aria-controls', menuId);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'cs-search-clear';
    clearBtn.textContent = '×';
    clearBtn.hidden = true;

    searchWrap.appendChild(input);
    searchWrap.appendChild(clearBtn);

    const ul = document.createElement('ul');
    ul.id = menuId;
    ul.className = 'cs-list';
    ul.setAttribute('role', 'listbox');
    ul.dataset.customScroll = 'y';
    ul.setAttribute('data-custom-scroll', 'y');

    panelDiv.appendChild(searchWrap);
    panelDiv.appendChild(ul);

    panel = panelDiv;
    list = ul;
    searchInput = input;
    searchClearBtn = clearBtn;
  } else {
    const ul = document.createElement('ul');
    ul.id = menuId;
    ul.className = `cs-menu cs-list${opts.align === 'right' ? ' cs-right' : ''}`;
    ul.setAttribute('role', 'listbox');
    ul.dataset.customScroll = 'y';
    ul.setAttribute('data-custom-scroll', 'y');
    ul.hidden = true;

    panel = ul;
    list = ul;
  }

  trigger.setAttribute('aria-controls', menuId);

  const docLabel =
    select.id && typeof document.querySelector === 'function'
      ? document.querySelector<HTMLLabelElement>(`label[for="${select.id}"]`)?.textContent?.trim()
      : undefined;
  const initialAria =
    select.getAttribute('aria-label') ||
    select.labels?.[0]?.textContent?.trim() ||
    docLabel;
  if (initialAria) trigger.setAttribute('aria-label', initialAria);

  select.parentNode?.insertBefore(wrap, select);
  wrap.appendChild(select);
  wrap.appendChild(trigger);
  wrap.appendChild(panel);

  select.classList.add('cs-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  let isOpen = false;
  let optionRecords: OptionRecord[] = [];
  let visibleRecords: OptionRecord[] = [];
  let groupRecords: GroupRecord[] = [];
  let optionSignature = '';
  let activeIndex = -1;
  let searchQuery = '';

  function syncSearchChrome() {
    if (!searchInput || !searchClearBtn) return;
    const isEn = detectEn();
    const placeholder = opts.searchPlaceholder ?? (isEn ? 'Search places…' : 'スポットを検索…');
    searchInput.placeholder = placeholder;
    searchInput.setAttribute('placeholder', placeholder);
    searchInput.setAttribute('aria-label', placeholder);
    searchClearBtn.setAttribute('aria-label', isEn ? 'Clear search' : '検索をクリア');
    if (emptyEl) {
      emptyEl.textContent = opts.emptyMessage ?? (isEn ? 'No matching places' : '該当するスポットがありません');
    }
  }

  function findVerticalClipBounds(): { top: number; bottom: number } {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    let top = 8;
    let bottom = vh - 8;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      let cur = wrap.parentElement;
      while (cur && cur !== document.documentElement) {
        const oy = window.getComputedStyle(cur).overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'hidden' || oy === 'clip') {
          const r = cur.getBoundingClientRect?.();
          if (r && r.height > 0) {
            top = Math.max(top, r.top + 8);
            bottom = Math.min(bottom, r.bottom - 8);
          }
        }
        cur = cur.parentElement;
      }
    }
    return { top, bottom };
  }

  function updateActive(nextIdx: number) {
    if (!visibleRecords.length) {
      activeIndex = -1;
      for (const rec of optionRecords) rec.el.classList.remove('cs-active');
      trigger.removeAttribute('aria-activedescendant');
      searchInput?.removeAttribute('aria-activedescendant');
      return;
    }
    const clamped = Math.max(0, Math.min(visibleRecords.length - 1, nextIdx));
    activeIndex = clamped;
    const activeRec = visibleRecords[clamped];
    for (const rec of optionRecords) {
      rec.el.classList.toggle('cs-active', rec === activeRec);
    }
    const activeEl = activeRec.el;
    if (activeEl?.id) {
      trigger.setAttribute('aria-activedescendant', activeEl.id);
      searchInput?.setAttribute('aria-activedescendant', activeEl.id);
    }
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }

  function applyFilter(preserveActiveValue?: string) {
    const normQuery = searchable ? normalizeSearchText(searchQuery) : '';
    const tokens = normQuery ? normQuery.split(' ').filter(Boolean) : [];
    const nextVisible: OptionRecord[] = [];

    for (const rec of optionRecords) {
      const matches = tokens.length === 0 || tokens.every((tok) => rec.searchHaystack.includes(tok));
      rec.visible = matches;
      rec.el.hidden = !matches;
      if (matches) nextVisible.push(rec);
    }

    for (const group of groupRecords) {
      const anyVisible = group.items.some((item) => item.visible);
      group.headerEl.hidden = !anyVisible;
    }

    visibleRecords = nextVisible;

    if (searchClearBtn) {
      searchClearBtn.hidden = searchQuery.length === 0;
    }
    if (emptyEl) {
      emptyEl.hidden = visibleRecords.length > 0 || normQuery.length === 0;
    }

    if (isOpen) {
      if (preserveActiveValue !== undefined) {
        const keptIdx = visibleRecords.findIndex((r) => r.value === preserveActiveValue);
        if (keptIdx >= 0) {
          updateActive(keptIdx);
          return;
        }
      }
      if (visibleRecords.length > 0) {
        updateActive(0);
      } else {
        updateActive(-1);
      }
    }
  }

  function resetSearch() {
    searchQuery = '';
    if (searchInput) searchInput.value = '';
    applyFilter();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    panel.hidden = true;
    if (panel.style) panel.style.maxHeight = '';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    searchInput?.removeAttribute('aria-activedescendant');
    wrap.classList.remove('is-open', 'cs-up');
    activeIndex = -1;
    if (searchable && searchQuery.length > 0) {
      resetSearch();
    }
    opts.onClose?.();
  }

  function open() {
    if (select.disabled || isOpen || !optionRecords.length) return;
    if (searchable && searchQuery.length > 0) {
      resetSearch();
    }
    isOpen = true;
    const rect = trigger.getBoundingClientRect?.();
    const bounds = findVerticalClipBounds();
    const spaceAbove = rect ? Math.max(0, rect.top - bounds.top - 6) : 340;
    const spaceBelow = rect ? Math.max(0, bounds.bottom - rect.bottom - 6) : 340;
    const flipUp = opts.preferUp
      ? (rect ? (spaceAbove >= 166 && (spaceAbove >= Math.min(260, spaceBelow) || spaceBelow < 180)) : true)
      : (rect ? spaceBelow < 220 && spaceAbove > spaceBelow : false);
    if (panel.style) {
      const avail = flipUp ? spaceAbove : spaceBelow;
      const cap = searchable ? 380 : 340;
      panel.style.maxHeight = rect ? `${Math.round(Math.max(110, Math.min(cap, avail)))}px` : '';
    }
    wrap.classList.toggle('cs-up', flipUp);
    wrap.classList.add('is-open');
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const selectedIdx = visibleRecords.findIndex((item) => item.value === select.value);
    updateActive(selectedIdx >= 0 ? selectedIdx : 0);
    if (searchInput) {
      searchInput.focus?.({ preventScroll: true });
    }
  }

  function choose(value: string) {
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sync();
    close();
    trigger.focus?.({ preventScroll: true });
  }

  function buildOptionLi(opt: HTMLOptionElement, itemSeq: number, groupLabel: string): OptionRecord {
    const li = document.createElement('li');
    li.id = `${menuId}-opt-${itemSeq}`;
    li.className = 'cs-option';
    li.setAttribute('role', 'option');
    li.dataset.value = opt.value;
    const isSelected = opt.value === select.value;
    li.setAttribute('aria-selected', String(isSelected));
    if (isSelected) li.classList.add('is-selected');
    const desc = opt.dataset?.desc?.trim() ?? '';
    if (desc) {
      li.classList.add('cs-option--detailed');
      const titleEl = document.createElement('span');
      titleEl.className = 'cs-option-title';
      titleEl.textContent = opt.textContent ?? '';
      const descEl = document.createElement('span');
      descEl.className = 'cs-option-desc';
      descEl.textContent = desc;
      li.appendChild(titleEl);
      li.appendChild(descEl);
    } else {
      li.textContent = opt.textContent ?? '';
    }
    li.addEventListener('click', (e) => {
      e.stopPropagation();
      choose(opt.value);
    });
    return {
      value: opt.value,
      el: li,
      searchHaystack: buildOptionSearchHaystack(opt, groupLabel),
      visible: true,
    };
  }

  function sync() {
    const labelText =
      select.id && typeof document.querySelector === 'function'
        ? document.querySelector<HTMLLabelElement>(`label[for="${select.id}"]`)?.textContent?.trim()
        : undefined;
    const nativeAria =
      select.getAttribute('aria-label') ||
      select.labels?.[0]?.textContent?.trim() ||
      labelText;
    if (nativeAria) trigger.setAttribute('aria-label', nativeAria);

    trigger.disabled = select.disabled;
    if (select.disabled) close();

    const options = Array.from(select.options ?? []);
    const selected = options.find((opt) => opt.value === select.value) ?? options[select.selectedIndex];
    const placeholder = options.find((opt) => opt.disabled && opt.value === '') ?? options[0];
    const displayOpt = selected && !selected.disabled ? selected : placeholder;
    label.textContent = opts.formatLabel ? opts.formatLabel(displayOpt) : (displayOpt?.textContent ?? '');
    const triggerDesc = displayOpt?.dataset?.desc?.trim() ?? '';
    if (triggerDesc) {
      trigger.title = triggerDesc;
    } else {
      if (trigger.title) trigger.title = '';
      trigger.removeAttribute('title');
    }
    trigger.classList.toggle('cs-placeholder', Boolean(!selected || selected.disabled || selected.value === ''));

    syncSearchChrome();

    const entries = collectSelectEntries(select);
    let nextSig = '';
    for (const entry of entries) {
      if (entry.kind === 'group') {
        nextSig += `G\x1f${entry.label}\x1e`;
        for (const opt of entry.options) {
          nextSig += `O\x1f${opt.value}\x1f${opt.textContent ?? ''}\x1f${opt.dataset?.desc?.trim() ?? ''}\x1f${opt.dataset?.search ?? ''}\x1e`;
        }
      } else {
        const opt = entry.opt;
        nextSig += `O\x1f${opt.value}\x1f${opt.textContent ?? ''}\x1f${opt.dataset?.desc?.trim() ?? ''}\x1f${opt.dataset?.search ?? ''}\x1e`;
      }
    }

    const prevActiveValue = activeIndex >= 0 ? visibleRecords[activeIndex]?.value : undefined;

    if (nextSig === optionSignature && optionRecords.length > 0) {
      for (const rec of optionRecords) {
        const isSelected = rec.value === select.value;
        rec.el.setAttribute('aria-selected', String(isSelected));
        rec.el.classList.toggle('is-selected', isSelected);
      }
    } else {
      optionSignature = nextSig;
      list.textContent = '';
      optionRecords = [];
      groupRecords = [];
      emptyEl = null;

      let itemSeq = 0;
      for (const entry of entries) {
        if (entry.kind === 'group') {
          const header = document.createElement('li');
          header.className = 'cs-group-label';
          header.setAttribute('role', 'presentation');
          header.dataset.groupLabel = entry.label;
          header.textContent = entry.label;
          header.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
          });
          list.appendChild(header);

          const groupItems: OptionRecord[] = [];
          for (const opt of entry.options) {
            const rec = buildOptionLi(opt, itemSeq++, entry.label);
            list.appendChild(rec.el);
            optionRecords.push(rec);
            groupItems.push(rec);
          }
          groupRecords.push({ headerEl: header, items: groupItems });
        } else {
          const rec = buildOptionLi(entry.opt, itemSeq++, '');
          list.appendChild(rec.el);
          optionRecords.push(rec);
        }
      }

      if (searchable) {
        const empty = document.createElement('li');
        empty.className = 'cs-empty';
        empty.setAttribute('role', 'presentation');
        empty.hidden = true;
        list.appendChild(empty);
        emptyEl = empty;
        syncSearchChrome();
      }
    }

    applyFilter(prevActiveValue);
  }

  const onTriggerClick = () => {
    if (isOpen) close();
    else open();
  };

  const onTriggerKeydown = (e: KeyboardEvent) => {
    if (select.disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) open();
      else updateActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) open();
      else updateActive(activeIndex - 1);
    } else if (e.key === 'Home' && isOpen) {
      e.preventDefault();
      updateActive(0);
    } else if (e.key === 'End' && isOpen) {
      e.preventDefault();
      updateActive(visibleRecords.length - 1);
    } else if (e.key === ' ') {
      e.preventDefault();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!isOpen) open();
      else if (activeIndex >= 0 && visibleRecords[activeIndex]) {
        choose(visibleRecords[activeIndex].value);
      }
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab' && isOpen) {
      close();
    }
  };

  const onTriggerKeyup = (e: KeyboardEvent) => {
    if (select.disabled || e.key !== ' ') return;
    e.preventDefault();
    if (!isOpen) open();
    else if (activeIndex >= 0 && visibleRecords[activeIndex]) {
      choose(visibleRecords[activeIndex].value);
    }
  };

  const onSearchInput = () => {
    if (!searchInput) return;
    const prevActiveVal = activeIndex >= 0 ? visibleRecords[activeIndex]?.value : undefined;
    searchQuery = searchInput.value ?? '';
    applyFilter(prevActiveVal);
  };

  const onSearchKeydown = (e: KeyboardEvent) => {
    // Keep hero global hotkeys (WASD / M / F / G / V / Space) from firing while typing in the filter input.
    e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateActive(activeIndex - 1);
    } else if (e.key === 'Home' && searchQuery.length === 0) {
      e.preventDefault();
      updateActive(0);
    } else if (e.key === 'End' && searchQuery.length === 0) {
      e.preventDefault();
      updateActive(visibleRecords.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeIndex >= 0 && visibleRecords[activeIndex]) {
        choose(visibleRecords[activeIndex].value);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
      trigger.focus?.({ preventScroll: true });
    } else if (e.key === 'Tab') {
      close();
    }
  };

  const onSearchKeyup = (e: KeyboardEvent) => {
    e.stopPropagation();
  };

  const onSearchClearClick = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
    resetSearch();
    searchInput?.focus?.({ preventScroll: true });
  };

  const onSelectFocus = () => {
    if (!select.disabled) trigger.focus?.({ preventScroll: true });
  };

  const onDocPointerDown = (e: Event) => {
    if (!isOpen) return;
    const target = e.target as (Node & { closest?: (sel: string) => Element | null }) | null;
    if (target && (wrap.contains(target) || target.closest?.('.ksb-rail, .ksb-overlay-host'))) return;
    close();
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeydown);
  trigger.addEventListener('keyup', onTriggerKeyup);
  searchInput?.addEventListener('input', onSearchInput);
  searchInput?.addEventListener('keydown', onSearchKeydown);
  searchInput?.addEventListener('keyup', onSearchKeyup);
  searchClearBtn?.addEventListener('click', onSearchClearClick);
  select.addEventListener('change', sync);
  select.addEventListener('focus', onSelectFocus);
  document.addEventListener('pointerdown', onDocPointerDown, true);

  sync();

  return {
    sync,
    open,
    close,
    setLanguage(nextLang: 'ja' | 'en') {
      if (langOverride === nextLang) return;
      langOverride = nextLang;
      syncSearchChrome();
    },
    trigger,
    destroy() {
      close();
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeydown);
      trigger.removeEventListener('keyup', onTriggerKeyup);
      searchInput?.removeEventListener('input', onSearchInput);
      searchInput?.removeEventListener('keydown', onSearchKeydown);
      searchInput?.removeEventListener('keyup', onSearchKeyup);
      searchClearBtn?.removeEventListener('click', onSearchClearClick);
      select.removeEventListener('change', sync);
      select.removeEventListener('focus', onSelectFocus);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
    },
  };
}
