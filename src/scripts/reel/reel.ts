import {
  AUTO_SPIN,
  TAU,
  cardPose,
  easeOutQuart,
  layoutFor,
  photoFor,
  pxToSpin,
  ringPose,
  stepSpinVelocity,
  type ReelLayout,
} from './pose';
import type { ReelCard } from '../../data/reel-placeholders';

/*
 * The photo reel. When it comes into view the cards deal out while initial photos load, then the
 * ring opens around the viewer and keeps turning smoothly. Touch swipe, drag, trackpad scroll,
 * arrow keys or buttons turn it effortlessly with momentum that glides back into auto-spin.
 */

const START_RATIO = 0.2;
const LOOKAHEAD = 6;
const MAX_FLICK_VEL = 6.5;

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

  const noCounter = root.classList.contains('no-counter');
  const dealMs = noCounter ? 650 : 1100;
  const revealMs = noCounter ? 950 : 1300;
  const waitMs = noCounter ? 500 : 1500;

  let layout: ReelLayout = layoutFor(stage.clientWidth || 1280);
  let phase: 'deal' | 'reveal' | 'open' = 'deal';
  let formation = 0;
  let expansion = 0;
  let spin = 0;
  let vel = -AUTO_SPIN;
  let pendingTurn = 0;
  /** when the deal began; 0 until the reel is far enough on screen */
  let start = 0;
  let revealAt = 0;

  /* ---- image preloading & decode cache ---- */
  const preloaded = new Map<string, Promise<void>>();
  const preload = (src: string): Promise<void> => {
    if (!src) return Promise.resolve();
    const cached = preloaded.get(src);
    if (cached) return cached;
    const job = new Promise<void>((resolve) => {
      const im = new Image();
      im.decoding = 'async';
      const settle = () => {
        if (typeof im.decode === 'function') im.decode().catch(() => {}).finally(resolve);
        else resolve();
      };
      im.addEventListener('load', settle, { once: true });
      im.addEventListener('error', () => resolve(), { once: true });
      im.src = src;
      if (im.complete) settle();
    });
    preloaded.set(src, job);
    return job;
  };

  /* ---- what each slot shows ---- */
  const shown = slots.map(() => -1);
  const desired = slots.map(() => -1);

  const applyPhoto = (slot: number, index: number) => {
    shown[slot] = index;
    const p = photos[index];
    const el = slots[slot];
    const img = el.querySelector<HTMLImageElement>('[data-front-img]') ?? el.querySelector('img')!;
    const backImg = el.querySelector<HTMLImageElement>('[data-back-img]');
    const art = el.querySelector<HTMLElement>('[data-art]')!;
    el.classList.toggle('is-art', !p.src);
    if (p.src) {
      img.hidden = false;
      if (img.getAttribute('src') !== p.src) {
        el.classList.remove('is-loaded');
        img.addEventListener(
          'load',
          () => {
            if (shown[slot] === index) el.classList.add('is-loaded');
          },
          { once: true },
        );
        img.src = p.src;
      }
      el.classList.toggle('is-loaded', img.complete && img.naturalWidth > 0);
      img.alt = p.alt;
      if (backImg) {
        backImg.hidden = false;
        if (backImg.getAttribute('src') !== p.src) backImg.src = p.src;
      }
      art.hidden = true;
    } else {
      el.classList.remove('is-loaded');
      img.hidden = true;
      img.removeAttribute('src');
      img.alt = '';
      if (backImg) {
        backImg.hidden = true;
        backImg.removeAttribute('src');
      }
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

  const show = (slot: number, index: number, refresh = false, waitDecode = false) => {
    if (!refresh && desired[slot] === index && shown[slot] === index) return;
    desired[slot] = index;
    const p = photos[index];
    if (waitDecode && p.src) {
      void preload(p.src).then(() => {
        if (desired[slot] === index) applyPhoto(slot, index);
      });
      return;
    }
    applyPhoto(slot, index);
  };

  const warmPool = (centerIdx: number) => {
    const n = photos.length;
    for (let offset = -LOOKAHEAD; offset <= LOOKAHEAD; offset++) {
      const idx = (((centerIdx + offset) % n) + n) % n;
      const src = photos[idx]?.src;
      if (src) void preload(src);
    }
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
    const img = slots[i].querySelector<HTMLImageElement>('[data-front-img]') ?? slots[i].querySelector('img')!;
    const done = () => {
      if (counted.has(img)) return;
      counted.add(img);
      loaded++;
      progress();
    };
    if (!photos[index].src || (img.complete && img.naturalWidth)) done();
    else {
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    }
  }
  progress();

  new IntersectionObserver(
    (entries, obs) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      warmPool(0);
      obs.disconnect();
    },
    { rootMargin: '600px 0px' },
  ).observe(root);

  /* ---- entrance ---- */
  let stopScramble: (() => void) | undefined;
  const begin = (now: number) => {
    start = now;
    root.classList.add('is-entering');
    if (!caption) return;
    const word = caption.textContent ?? '';
    const glyphs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let tick = 0;
    const timer = setInterval(() => {
      tick++;
      caption.textContent = [...word]
        .map((c, i) => (c === ' ' || i < tick / 2 ? c : glyphs[(Math.random() * glyphs.length) | 0]))
        .join('');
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
  skip?.addEventListener('click', () => {
    finishEntrance();
    stage.focus({ preventScroll: true });
    run();
  });
  const onKey = (e: KeyboardEvent) => {
    if (start && phase !== 'open' && (e.key === 'Escape' || e.key === 'Tab')) finishEntrance();
  };
  addEventListener('keydown', onKey);

  /* ---- turning it: continuous auto-spin + light touch flick + direction-locked drag ---- */
  let activePointerId: number | null = null;
  let gesture: 'none' | 'pending' | 'horiz' | 'vert' = 'none';
  let dragging = false;
  let moved = 0;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastMoveAt = 0;
  let dragVel = 0;

  const keyboardFocused = () => {
    const active = document.activeElement;
    return active instanceof HTMLAnchorElement && slots.includes(active) && active.matches(':focus-visible');
  };

  stage.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    if (activePointerId !== null) return;
    if (phase !== 'open') finishEntrance();
    activePointerId = e.pointerId;
    gesture = e.pointerType === 'mouse' ? 'horiz' : 'pending';
    dragging = e.pointerType === 'mouse';
    moved = 0;
    startX = e.clientX;
    startY = e.clientY;
    lastX = e.clientX;
    lastMoveAt = performance.now();
    dragVel = 0;
    if (dragging) {
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events or unsupported targets ignore capture.
      }
      root.classList.add('is-dragging');
    }
  });

  stage.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointerId || gesture === 'vert' || gesture === 'none') return;
    const now = performance.now();
    if (gesture === 'pending') {
      const dxTotal = e.clientX - startX;
      const dyTotal = e.clientY - startY;
      if (Math.hypot(dxTotal, dyTotal) < 6) return;
      if (Math.abs(dxTotal) >= Math.abs(dyTotal) * 0.8) {
        gesture = 'horiz';
        dragging = true;
        try {
          stage.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events ignore capture.
        }
        root.classList.add('is-dragging');
      } else {
        gesture = 'vert';
        activePointerId = null;
        return;
      }
    }
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    moved += Math.abs(dx);
    const dtMove = Math.max(0.004, (now - lastMoveAt) / 1000);
    lastMoveAt = now;
    const dSpin = pxToSpin(dx, layout, e.pointerType === 'touch');
    spin += dSpin;
    pendingTurn = 0;
    const instVel = Math.max(-MAX_FLICK_VEL, Math.min(MAX_FLICK_VEL, dSpin / dtMove));
    dragVel = dragVel * 0.45 + instVel * 0.55;
    render();
    run();
  });

  const endDrag = (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    if (dragging) {
      if (performance.now() - lastMoveAt > 85) dragVel = 0;
      vel = Math.max(-MAX_FLICK_VEL, Math.min(MAX_FLICK_VEL, dragVel * 1.15));
      dragging = false;
      root.classList.remove('is-dragging');
      run();
    }
    gesture = 'none';
    activePointerId = null;
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  stage.addEventListener(
    'click',
    (e) => {
      if (moved > 8 && e.detail !== 0) {
        e.preventDefault();
        e.stopPropagation();
      }
      moved = 0;
    },
    true,
  );

  // Sideways wheel (trackpads) imparts smooth rotational velocity without hijacking vertical scroll.
  stage.addEventListener(
    'wheel',
    (e) => {
      if (phase !== 'open' || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      vel = Math.max(-5, Math.min(5, vel - pxToSpin(e.deltaX, layout, false) * 14));
      run();
    },
    { passive: false },
  );

  const turn = (by: number) => {
    if (phase !== 'open') finishEntrance();
    pendingTurn += by * (TAU / layout.count);
    run();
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
      spin -= cardPose(focused, layout, { formation, expansion, spin }).angle;
      render();
    }
    slots[next].focus({ preventScroll: true });
  });

  root.addEventListener('focusout', () => run());

  slots.forEach((el, i) =>
    el.addEventListener('focus', () => {
      if (!el.matches(':focus-visible')) return;
      const p = cardPose(i, layout, { formation, expansion, spin });
      pendingTurn = -p.angle;
      if (motion.matches) {
        spin += pendingTurn;
        pendingTurn = 0;
        render();
      }
      run();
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
      const scale = layout.count / next.count;
      spin *= scale;
      pendingTurn *= scale;
      shown.fill(-1);
      desired.fill(-1);
    }
    layout = next;
    if (focusedPlace !== undefined) {
      spin = (-focusedPlace * TAU) / layout.count;
      pendingTurn = 0;
      render();
      const slot = ((focusedPlace % layout.count) + layout.count) % layout.count;
      slots[slot].focus({ preventScroll: true });
    }
    run();
  });

  /* ---- frame loop, paused while off screen ---- */
  let visible = false;
  let running = false;
  let lastWarmFront = -1;

  const run = () => {
    if (running || !visible || (phase === 'deal' && !start)) return;
    running = true;
    prev = performance.now();
    requestAnimationFrame(frame);
  };

  new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting;
      if (phase === 'deal' && !start && entry.intersectionRatio >= START_RATIO) begin(performance.now());
      run();
    },
    { threshold: [0, START_RATIO] },
  ).observe(root);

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

    let frontIdx = -1;
    let bestAbsAngle = Infinity;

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
      const front = phase === 'open' && pose.visible && Math.abs(pose.angle) < 0.9;
      setFront(i, front);
      const targetIdx = photoFor(i, pose.cycle, layout.count, photos.length);
      if (shown[i] === -1) show(i, targetIdx, false, false);
      else if (!pose.visible) show(i, targetIdx, false, true);

      if (Math.abs(pose.angle) < bestAbsAngle) {
        bestAbsAngle = Math.abs(pose.angle);
        frontIdx = targetIdx;
      }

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

    if (frontIdx >= 0 && frontIdx !== lastWarmFront) {
      lastWarmFront = frontIdx;
      warmPool(frontIdx);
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
      formation = Math.min(1, (now - start) / dealMs);
      if (formation >= 1 && (ready || now - start > waitMs)) {
        phase = 'reveal';
        revealAt = now;
      }
    }
    if (phase === 'reveal') {
      const x = Math.min(1, (now - revealAt) / revealMs);
      expansion = easeOutQuart(x);
      if (x > 0.55) root.classList.add('is-open');
      if (x >= 1) finishEntrance();
    }

    const pausedByFocus = keyboardFocused();
    if (!motion.matches) {
      if (!dragging) {
        const targetVel = pausedByFocus ? 0 : -AUTO_SPIN;
        vel = stepSpinVelocity(vel, dt, targetVel);
        spin += vel * dt;
        if (Math.abs(pendingTurn) > 0.0001) {
          const stepDelta = pendingTurn * (1 - Math.exp(-dt * 8));
          spin += stepDelta;
          pendingTurn -= stepDelta;
        } else {
          pendingTurn = 0;
        }
      }
    } else {
      vel = 0;
      spin += pendingTurn;
      pendingTurn = 0;
    }

    render();
    const stillTurning =
      !motion.matches &&
      (phase !== 'open' || !pausedByFocus || Math.abs(vel) > 0.0005 || Math.abs(pendingTurn) > 0.0002);
    if (stillTurning) {
      requestAnimationFrame(frame);
    } else {
      running = false;
    }
  }

  const updateMotion = () => {
    if (motion.matches) {
      vel = 0;
      finishEntrance();
    }
    run();
  };
  motion.addEventListener('change', updateMotion);
  updateMotion();
}
