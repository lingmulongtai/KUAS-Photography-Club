import { TAU, cardPose, easeOutQuart, layoutFor, photoFor, ringPose, type ReelLayout } from './pose';
import type { ReelCard } from '../../data/reel-placeholders';

/*
 * The photo reel. When it comes into view the cards are dealt round
 * a small ring while a counter shows how many photos have loaded; once both are done the ring
 * opens around the viewer and keeps turning slowly. It plays the same way on every visit and
 * every device. Drag, swipe, the arrow keys or the buttons turn
 * it; a spring follows so it never snaps. Sixteen cards (twelve on phones) show any number of
 * photos: each card takes the next photo while it is behind the viewer.
 *
 * Plain CSS 3D transforms. Card poses come from pose.ts.
 */


const DEAL_MS = 1500;
const REVEAL_MS = 1700;
/** reveal anyway if photos are this slow */
const WAIT_MS = 4500;
const AUTO_SPIN = 0.07;
/** how much of the reel must be on screen before the deal starts */
const START_RATIO = 0.3;

export function mountReel(root: HTMLElement) {
  let photos = JSON.parse(root.dataset.photos ?? '[]') as ReelCard[];
  const stage = root.querySelector<HTMLElement>('[data-reel-stage]')!;
  const ring = root.querySelector<HTMLElement>('[data-reel-ring]')!;
  const slots = Array.from(ring.querySelectorAll<HTMLAnchorElement>('[data-slot]'));
  const digits = Array.from(root.querySelectorAll<HTMLElement>('[data-digit]'));
  const caption = root.querySelector<HTMLElement>('[data-scramble]');
  const skip = root.querySelector<HTMLButtonElement>('[data-skip]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  if (!photos.length || !slots.length || !('IntersectionObserver' in window)) return;
  root.classList.add('is-mounted');

  let layout: ReelLayout = layoutFor(stage.clientWidth || 1280);
  let phase: 'deal' | 'reveal' | 'open' = 'deal';
  let formation = 0;
  let expansion = 0;
  let spin = 0;
  let target = 0;
  /** when the deal began; 0 until the reel is far enough on screen */
  let start = 0;
  let revealAt = 0;

  /* ---- what each slot shows ---- */
  const shown = slots.map(() => -1);
  const show = (slot: number, index: number, refresh = false) => {
    if (!refresh && shown[slot] === index) return;
    shown[slot] = index;
    const p = photos[index];
    const el = slots[slot];
    const img = el.querySelector('img')!;
    const art = el.querySelector<HTMLElement>('[data-art]')!;
    el.classList.toggle('is-art', !p.src);
    if (p.src) {
      img.hidden = false;
      if (img.getAttribute('src') !== p.src) img.src = p.src;
      img.alt = p.alt;
      art.hidden = true;
    } else {
      img.hidden = true;
      img.removeAttribute('src');
      img.alt = '';
      art.hidden = false;
      art.style.setProperty('--art', p.art ?? '');
      art.querySelector('[data-art-name]')!.textContent = p.title;
    }
    el.querySelector('[data-title]')!.textContent = p.title;
    el.querySelector('[data-meta]')!.textContent = p.meta;
    if (p.href) el.href = p.href;
    else el.removeAttribute('href');
    el.setAttribute('aria-label', `${p.title} ${p.meta}`);
  };

  document.addEventListener('home:language', () => {
    const translated = JSON.parse(root.dataset.photos ?? '[]') as ReelCard[];
    if (!translated.length) return;
    photos = translated;
    shown.forEach((index, slot) => {
      if (index >= 0) show(slot, index % photos.length, true);
    });
  });

  /* ---- loading progress: the first photos on the ring ---- */
  let loaded = 0;
  let ready = false;
  const firstCount = Math.min(layout.count, slots.length);
  const counted = new Set<HTMLImageElement>();
  const progress = () => {
    const pct = Math.round((loaded / firstCount) * 100);
    const text = String(pct).padStart(3, '0');
    digits.forEach((d, i) => d.style.setProperty('--d', text[i]));
    if (loaded >= firstCount) ready = true;
  };
  for (let i = 0; i < firstCount; i++) {
    const index = photoFor(i, Math.round(i / layout.count), layout.count, photos.length);
    show(i, index);
    const img = slots[i].querySelector('img')!;
    const done = () => {
      if (counted.has(img)) return;
      counted.add(img);
      loaded++;
      progress();
    };
    // drawn cards have nothing to load
    if (!photos[index].src || (img.complete && img.naturalWidth)) done();
    else {
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    }
  }
  progress();

  /* ---- entrance ---- */
  let stopScramble: (() => void) | undefined;
  const begin = (now: number) => {
    start = now;
    root.classList.add('is-entering');
    // the caption types itself in from scrambled letters
    if (!caption) return;
    const word = caption.textContent ?? '';
    const glyphs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let tick = 0;
    const timer = setInterval(() => {
      tick++;
      caption.textContent = [...word].map((c, i) => (c === ' ' || i < tick / 2 ? c : glyphs[(Math.random() * glyphs.length) | 0])).join('');
      if (tick / 2 >= word.length) stopScramble?.();
    }, 45);
    stopScramble = () => {
      clearInterval(timer);
      caption.textContent = word;
      stopScramble = undefined;
    };
  };
  const finishEntrance = () => {
    if (phase !== 'open') {
      phase = 'open';
      formation = 1;
      expansion = 1;
    }
    root.classList.add('is-open');
    if (skip) skip.hidden = true;
    stopScramble?.();
  };
  skip?.addEventListener('click', () => { finishEntrance(); stage.focus({ preventScroll: true }); run(); });
  // only while the deal is playing on screen: a key pressed elsewhere on the page must not spend it
  const onKey = (e: KeyboardEvent) => {
    if (start && phase !== 'open' && (e.key === 'Escape' || e.key === 'Tab')) finishEntrance();
  };
  addEventListener('keydown', onKey);

  /* ---- turning it ---- */
  let dragging = false;
  let moved = 0;
  let lastX = 0;
  let hover = false;
  let idleUntil = 0;
  const pxToAngle = () => 1 / (layout.perspective * 1.15);
  stage.addEventListener('pointerdown', (e) => {
    if (phase !== 'open' || (e.target as HTMLElement).closest('button')) return;
    dragging = true;
    moved = 0;
    lastX = e.clientX;
    (e.target as Element).setPointerCapture(e.pointerId);
    root.classList.add('is-dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    moved += Math.abs(dx);
    target += dx * pxToAngle();
    run();
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    idleUntil = performance.now() + 2500;
    root.classList.remove('is-dragging');
    // land on a card in the current ring, including after rotating a phone
    const step = TAU / layout.count;
    target = Math.round(target / step) * step;
    run();
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  // a drag is not a click on the card under the pointer
  stage.addEventListener('click', (e) => {
    if (moved > 6 && e.detail !== 0) {
      e.preventDefault();
      e.stopPropagation();
    }
    moved = 0;
  }, true);
  // sideways wheel (trackpads) turns the ring; vertical wheel still scrolls the page
  stage.addEventListener('wheel', (e) => {
    if (phase !== 'open' || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    target -= e.deltaX * pxToAngle();
    run();
    idleUntil = performance.now() + 2500;
  }, { passive: false });
  const turn = (by: number) => {
    const step = TAU / layout.count;
    target = Math.round(target / step) * step + by * step;
    run();
    idleUntil = performance.now() + 4000;
  };
  root.querySelector('[data-prev]')?.addEventListener('click', () => turn(1));
  root.querySelector('[data-next]')?.addEventListener('click', () => turn(-1));
  stage.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const direction = e.key === 'ArrowRight' ? 1 : -1;
    const focused = slots.indexOf(document.activeElement as HTMLAnchorElement);
    if (focused < 0 || phase !== 'open') {
      turn(-direction);
      return;
    }
    const next = (focused + direction + layout.count) % layout.count;
    if (!frontSlots[next]) {
      // Repeated keys can outrun the spring. Expose the neighbour before moving focus.
      spin -= cardPose(focused, layout, { formation, expansion, spin }).angle;
      render();
    }
    slots[next].focus({ preventScroll: true });
  });
  stage.addEventListener('pointerenter', () => (hover = true));
  stage.addEventListener('pointerleave', () => { hover = false; run(); });
  root.addEventListener('focusout', () => run());
  // bring a card that gets keyboard focus round to the front
  slots.forEach((el, i) =>
    el.addEventListener('focus', () => {
      const p = cardPose(i, layout, { formation, expansion, spin });
      target = spin - p.angle;
      if (motion.matches) { spin = target; render(); }
      run();
      idleUntil = performance.now() + 4000;
    }),
  );

  addEventListener('resize', () => {
    const next = layoutFor(stage.clientWidth || 1280);
    let focusedPlace: number | undefined;
    if (next.count !== layout.count) {
      const slot = slots.indexOf(document.activeElement as HTMLAnchorElement);
      if (slot >= 0) {
        const { cycle } = cardPose(slot, layout, { formation, expansion, spin });
        focusedPlace = slot - cycle * layout.count;
      }
      // Keep the same place in the catalogue as the spacing between cards changes.
      const scale = layout.count / next.count;
      spin *= scale;
      target *= scale;
      shown.fill(-1);
    }
    layout = next;
    if (focusedPlace !== undefined) {
      // The same place may now occupy another physical slot.
      spin = target = -focusedPlace * TAU / layout.count;
      render();
      const slot = ((focusedPlace % layout.count) + layout.count) % layout.count;
      slots[slot].focus({ preventScroll: true });
    }
    run();
  });

  /* ---- frame loop, paused while off screen ---- */
  let visible = false;
  let running = false;
  let wakeTimer: number | undefined;
  const run = () => {
    window.clearTimeout(wakeTimer);
    if (running || !visible || (phase === 'deal' && !start)) return;
    running = true;
    prev = performance.now();
    requestAnimationFrame(frame);
  };
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (phase === 'deal' && !start && entry.intersectionRatio >= START_RATIO) begin(performance.now());
    run();
  }, { threshold: [0, START_RATIO] }).observe(root);

  const last = { tilt: '', roll: '', p: '', w: '' };
  const transforms = slots.map(() => '');
  const opacities = slots.map(() => '');
  const frontSlots = slots.map(() => false);
  const setFront = (slot: number, front: boolean) => {
    if (frontSlots[slot] === front) return;
    frontSlots[slot] = front;
    const el = slots[slot];
    if (!front && document.activeElement === el) stage.focus({ preventScroll: true });
    el.tabIndex = front ? 0 : -1;
    if (front) el.removeAttribute('aria-hidden');
    else el.setAttribute('aria-hidden', 'true');
  };
  function render() {
    const r = ringPose(layout, expansion);
    const set = (key: keyof typeof last, el: HTMLElement, prop: string, value: string) => {
      if (last[key] !== value) {
        last[key] = value;
        el.style.setProperty(prop, value);
      }
    };
    set('tilt', ring, '--tilt', `${r.tilt.toFixed(3)}deg`);
    set('roll', ring, '--roll', `${r.roll.toFixed(3)}deg`);
    set('p', stage, '--p', `${r.perspective.toFixed(1)}px`);
    set('w', root, '--card-w', `${layout.width}px`);
    for (let i = 0; i < slots.length; i++) {
      const el = slots[i];
      if (i >= layout.count) {
        setFront(i, false);
        if (opacities[i] !== '0') {
          opacities[i] = '0';
          el.style.visibility = 'hidden';
        }
        continue;
      }
      const pose = cardPose(i, layout, { formation, expansion, spin }, r);
      // only the cards in front can take focus
      const front = phase === 'open' && pose.visible && Math.abs(pose.angle) < 0.9;
      setFront(i, front);
      if (shown[i] === -1 || !pose.visible) show(i, photoFor(i, pose.cycle, layout.count, photos.length));
      if (transforms[i] !== pose.transform) {
        transforms[i] = pose.transform;
        el.style.transform = pose.transform;
      }
      const o = pose.visible ? pose.opacity.toFixed(3) : '0';
      if (opacities[i] !== o) {
        opacities[i] = o;
        el.style.opacity = o;
        el.style.visibility = pose.visible ? '' : 'hidden';
      }
    }
  }
  let prev = performance.now();
  function frame(now: number) {
    if (!visible) {
      running = false;
      return;
    }
    const dt = Math.min(0.1, (now - prev) / 1000);
    prev = now;
    if (phase === 'deal' && start) {
      formation = Math.min(1, (now - start) / DEAL_MS);
      if (formation >= 1 && (ready || now - start > WAIT_MS)) {
        phase = 'reveal';
        revealAt = now;
      }
    }
    if (phase === 'reveal') {
      const x = Math.min(1, (now - revealAt) / REVEAL_MS);
      expansion = easeOutQuart(x);
      if (x > 0.55) root.classList.add('is-open');
      if (x >= 1) finishEntrance();
    }
    const autoSpin = !motion.matches && !dragging && !hover && !root.contains(document.activeElement);
    if (phase !== 'deal') {
      if (autoSpin && now >= idleUntil) target -= AUTO_SPIN * dt;
      // Card transforms are rounded to four decimal places in radians.
      if (motion.matches || Math.abs(target - spin) < 0.00005) spin = target;
      else spin += (target - spin) * (1 - Math.exp(-dt * 6));
    }

    render();
    if (!motion.matches && (phase !== 'open' || spin !== target || (autoSpin && now >= idleUntil))) {
      requestAnimationFrame(frame);
    } else {
      running = false;
      // Resume when a manual turn's pause expires, even without another pointer event.
      if (phase === 'open' && autoSpin && now < idleUntil) wakeTimer = window.setTimeout(run, Math.ceil(idleUntil - now));
    }
  }
  const updateMotion = () => {
    if (motion.matches) {
      target = spin;
      finishEntrance();
    }
    run();
  };
  motion.addEventListener('change', updateMotion);
  updateMotion();
}
