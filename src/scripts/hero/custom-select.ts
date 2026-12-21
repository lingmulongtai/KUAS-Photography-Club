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
}

export interface CustomSelectController {
  sync(): void;
  open(): void;
  close(): void;
  destroy(): void;
  trigger: HTMLButtonElement;
}

let uid = 0;

/**
 * Progressive, accessible frosted-glass dropdown enhancer backed by the native <select>
 * so existing state, `bilingualHome` option translation, and `change` listeners remain authoritative.
 */
export function enhanceSelect(select: HTMLSelectElement, opts: CustomSelectOptions = {}): CustomSelectController {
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

  const menu = document.createElement('ul');
  const menuId = `${select.id || `cs-${++uid}`}-menu`;
  menu.id = menuId;
  menu.className = `cs-menu${opts.align === 'right' ? ' cs-right' : ''}`;
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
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
  wrap.appendChild(menu);

  select.classList.add('cs-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  let isOpen = false;
  let optionItems: HTMLLIElement[] = [];
  let optionSignature = '';
  let activeIndex = -1;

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
    if (!optionItems.length) {
      activeIndex = -1;
      trigger.removeAttribute('aria-activedescendant');
      return;
    }
    const clamped = Math.max(0, Math.min(optionItems.length - 1, nextIdx));
    activeIndex = clamped;
    optionItems.forEach((item, i) => {
      item.classList.toggle('cs-active', i === clamped);
    });
    const activeEl = optionItems[clamped];
    if (activeEl?.id) trigger.setAttribute('aria-activedescendant', activeEl.id);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    menu.hidden = true;
    if (menu.style) menu.style.maxHeight = '';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    wrap.classList.remove('is-open', 'cs-up');
    activeIndex = -1;
    opts.onClose?.();
  }

  function open() {
    if (select.disabled || isOpen || !optionItems.length) return;
    isOpen = true;
    const rect = trigger.getBoundingClientRect?.();
    const bounds = findVerticalClipBounds();
    const spaceAbove = rect ? Math.max(0, rect.top - bounds.top - 6) : 340;
    const spaceBelow = rect ? Math.max(0, bounds.bottom - rect.bottom - 6) : 340;
    const flipUp = opts.preferUp
      ? (rect ? (spaceAbove >= 166 && (spaceAbove >= Math.min(260, spaceBelow) || spaceBelow < 180)) : true)
      : (rect ? spaceBelow < 220 && spaceAbove > spaceBelow : false);
    if (menu.style) {
      const avail = flipUp ? spaceAbove : spaceBelow;
      menu.style.maxHeight = rect ? `${Math.round(Math.max(110, Math.min(340, avail)))}px` : '';
    }
    wrap.classList.toggle('cs-up', flipUp);
    wrap.classList.add('is-open');
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const selectedIdx = optionItems.findIndex((item) => item.dataset.value === select.value);
    updateActive(selectedIdx >= 0 ? selectedIdx : 0);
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

    const options = Array.from(select.options);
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

    let nextSig = '';
    for (const opt of options) {
      if (opt.disabled) continue;
      nextSig += `${opt.value}\x1f${opt.textContent ?? ''}\x1f${opt.dataset?.desc?.trim() ?? ''}\x1e`;
    }

    if (nextSig === optionSignature && optionItems.length > 0) {
      for (const li of optionItems) {
        const isSelected = li.dataset.value === select.value;
        li.setAttribute('aria-selected', String(isSelected));
        li.classList.toggle('is-selected', isSelected);
      }
    } else {
      optionSignature = nextSig;
      menu.textContent = '';
      optionItems = [];
      let itemSeq = 0;
      for (const opt of options) {
        if (opt.disabled) continue;
        const li = document.createElement('li');
        li.id = `${menuId}-opt-${itemSeq++}`;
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
        menu.appendChild(li);
        optionItems.push(li);
      }
    }
    if (isOpen) updateActive(activeIndex >= 0 ? activeIndex : 0);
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
      updateActive(optionItems.length - 1);
    } else if (e.key === ' ') {
      e.preventDefault();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!isOpen) open();
      else if (activeIndex >= 0 && optionItems[activeIndex]?.dataset.value !== undefined) {
        choose(optionItems[activeIndex].dataset.value!);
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
    else if (activeIndex >= 0 && optionItems[activeIndex]?.dataset.value !== undefined) {
      choose(optionItems[activeIndex].dataset.value!);
    }
  };

  const onSelectFocus = () => {
    if (!select.disabled) trigger.focus?.({ preventScroll: true });
  };

  const onDocPointerDown = (e: Event) => {
    if (isOpen && !wrap.contains(e.target as Node)) close();
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeydown);
  trigger.addEventListener('keyup', onTriggerKeyup);
  select.addEventListener('change', sync);
  select.addEventListener('focus', onSelectFocus);
  document.addEventListener('pointerdown', onDocPointerDown, true);

  sync();

  return {
    sync,
    open,
    close,
    trigger,
    destroy() {
      close();
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeydown);
      trigger.removeEventListener('keyup', onTriggerKeyup);
      select.removeEventListener('change', sync);
      select.removeEventListener('focus', onSelectFocus);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
    },
  };
}
