/** Drag angles in degrees; velocity in degrees/second. */
export function createLookRotation() {
  const state = { yaw: 0, pitch: 0, vx: 0, vy: 0, dragging: false };
  const limit = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  return {
    state,
    reset() {
      state.yaw = state.pitch = state.vx = state.vy = 0;
      state.dragging = false;
    },
    move(dx: number, dy: number, width: number, height: number, seconds: number) {
      const yaw = state.yaw;
      const pitch = state.pitch;
      state.yaw = yaw - dx / Math.max(1, width) * 180;
      state.pitch = limit(pitch + dy / Math.max(1, height) * 90, -75, 89);
      const dt = Math.max(1 / 120, seconds);
      state.vx = limit((state.yaw - yaw) / dt, -120, 120);
      state.vy = limit((state.pitch - pitch) / dt, -60, 60);
    },
    stop() { state.dragging = false; state.vx = state.vy = 0; },
    step(dt: number, reduced: boolean) {
      if (reduced) state.vx = state.vy = 0;
      if (state.dragging || dt <= 0) return;
      const decay = Math.exp(-6 * dt);
      const yaw = state.yaw + state.vx * (1 - decay) / 6;
      const pitch = state.pitch + state.vy * (1 - decay) / 6;
      state.yaw = yaw;
      state.pitch = limit(pitch, -75, 89);
      state.vx *= decay;
      state.vy = pitch === state.pitch ? state.vy * decay : 0;
    },
  };
}

export interface ExplorePanHandlers {
  active: () => boolean;
  onPanStart?: (clientX: number, clientY: number) => void;
  onPan: (dx: number, dy: number, dt: number, clientX?: number, clientY?: number) => void;
  onPanEnd: (cancel?: boolean) => void;
  onOrbitStart?: () => void;
  onOrbit?: (dx: number, dy: number, dt: number) => void;
  onOrbitEnd?: (cancel?: boolean) => void;
  onTwoFingerStart?: () => void;
  onTwoFinger?: (pinchRatio: number, twistDeg: number, tiltDy: number, midX: number, midY: number, dt: number) => void;
  onTwoFingerEnd?: (cancel?: boolean) => void;
  onDoubleTap?: (e: MouseEvent) => void;
}

/** Keep vertical touch scrolling native unless free exploration requests full look. */
export function mountLookControls(
  el: HTMLElement,
  rotation: ReturnType<typeof createLookRotation>,
  onTap: (e: PointerEvent) => void,
  enabled: () => boolean = () => true,
  orbiting: () => boolean = () => false,
  onPinch: (ratio: number) => void = () => {},
  fullTouchLook: () => boolean = () => false,
  onTwist: (deltaDeg: number) => void = () => {},
  explorePan?: ExplorePanHandlers,
) {
  let drag: {
    id: number;
    x: number;
    y: number;
    lastX: number;
    lastY: number;
    time: number;
    touch: boolean;
    pin: boolean;
    mode: 'look' | 'pan' | 'orbit';
    moved: boolean;
  } | null = null;
  let suppressClick = false;
  let suppressContextMenu = false;
  const touches = new Map<number, { x: number; y: number }>();
  let pinching = false;
  let twoFingerExplore = false;
  let twoFingerTime = 0;
  let startDist = 0;
  let twistAccum = 0;
  let twistActive = false;
  let tiltAccum = 0;
  let midXAccum = 0;
  let tiltActive = false;
  const distance = () => {
    const [a, b] = [...touches.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  const angle = () => {
    const [a, b] = [...touches.values()];
    return a && b ? Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI : 0;
  };
  const midpoint = () => {
    const [a, b] = [...touches.values()];
    return a && b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : { x: 0, y: 0 };
  };
  const resetTwoFinger = () => {
    twistAccum = 0;
    twistActive = false;
    tiltAccum = 0;
    midXAccum = 0;
    tiltActive = false;
    startDist = 0;
  };
  const clear = () => {
    const ids = new Set([...touches.keys(), ...(drag ? [drag.id] : [])]);
    if (drag?.moved) {
      if (drag.mode === 'pan') explorePan?.onPanEnd(true);
      else if (drag.mode === 'orbit') explorePan?.onOrbitEnd?.(true);
    }
    if (twoFingerExplore) {
      explorePan?.onTwoFingerEnd?.(true);
      twoFingerExplore = false;
    }
    drag = null;
    touches.clear();
    pinching = false;
    resetTwoFinger();
    rotation.stop();
    el.classList.remove('is-dragging');
    for (const id of ids) if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
  };
  const interactive = (e: PointerEvent) => (e.target as Element).closest('button, a, input, select, textarea, [role="slider"]');
  el.addEventListener('pointerdown', (e) => {
    const pin = !!(e.target as Element).closest('.pin-trigger');
    const panMode = !!explorePan?.active();
    const rightButton = panMode && e.pointerType === 'mouse' && e.button === 2;
    if (!enabled() || (!rightButton && e.button !== 0) || (!pin && interactive(e))) return;
    if (e.pointerType === 'touch') {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size > 1) {
        if (drag?.moved) {
          if (drag.mode === 'pan') explorePan?.onPanEnd(true);
          else if (drag.mode === 'orbit') explorePan?.onOrbitEnd?.(true);
        }
        pinching = suppressClick = true;
        resetTwoFinger();
        startDist = distance();
        twoFingerTime = e.timeStamp;
        twoFingerExplore = panMode && !!explorePan?.onTwoFinger;
        if (twoFingerExplore) explorePan?.onTwoFingerStart?.();
        drag = null;
        rotation.stop();
        el.classList.remove('is-dragging');
        for (const id of touches.keys()) el.setPointerCapture(id);
        return;
      }
    } else if (!e.isPrimary) return;
    suppressClick = false;
    rotation.stop();
    let mode: 'look' | 'pan' | 'orbit' = 'look';
    if (panMode) {
      if (e.pointerType === 'mouse') {
        if (e.button === 2 || e.shiftKey || e.ctrlKey) {
          mode = explorePan?.onOrbit ? 'orbit' : 'look';
        } else {
          mode = 'pan';
        }
      } else {
        mode = 'pan';
      }
    }
    if (rightButton || (panMode && e.ctrlKey)) suppressContextMenu = true;
    else suppressContextMenu = false;
    drag = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      time: e.timeStamp,
      touch: e.pointerType !== 'mouse',
      pin,
      mode,
      moved: false,
    };
    // Leave short pin taps with their button; a swipe takes capture after the threshold.
    if (!drag.touch && !pin) el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (touches.has(e.pointerId)) {
      const before = distance();
      const beforeAngle = angle();
      const beforeMid = midpoint();
      const countBefore = touches.size;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinching) {
        const after = distance();
        const afterMid = midpoint();
        if (twoFingerExplore && explorePan?.onTwoFinger) {
          const ratio = before > 4 && after > 4 ? after / before : 1;
          let dTwist = 0;
          let dTiltY = 0;
          if (countBefore >= 2 && touches.size >= 2) {
            const afterAngle = angle();
            const dAngle = ((afterAngle - beforeAngle + 540) % 360) - 180;
            if (Math.abs(dAngle) < 45) {
              if (!twistActive) {
                twistAccum += dAngle;
                if (Math.abs(twistAccum) >= 4) twistActive = true;
              }
              if (twistActive) dTwist = dAngle;
            }
            const dMidY = afterMid.y - beforeMid.y;
            const dMidX = afterMid.x - beforeMid.x;
            tiltAccum += dMidY;
            midXAccum += dMidX;
            if (
              !tiltActive &&
              Math.abs(tiltAccum) >= 8 &&
              Math.abs(tiltAccum) >= Math.abs(after - startDist) * 0.55 &&
              Math.abs(tiltAccum) >= Math.abs(midXAccum) * 0.55
            ) {
              tiltActive = true;
            }
            if (tiltActive) dTiltY = dMidY;
          }
          const dt = Math.max(1 / 120, (e.timeStamp - twoFingerTime) / 1000);
          twoFingerTime = e.timeStamp;
          explorePan.onTwoFinger(ratio, dTwist, dTiltY, afterMid.x, afterMid.y, dt);
          return;
        }
        if (before > 4 && after > 4) onPinch(after / before);
        if (countBefore >= 2 && touches.size >= 2) {
          const afterAngle = angle();
          const dAngle = ((afterAngle - beforeAngle + 540) % 360) - 180;
          if (Math.abs(dAngle) < 45) {
            if (!twistActive) {
              twistAccum += dAngle;
              if (Math.abs(twistAccum) >= 4) twistActive = true;
            }
            if (twistActive && dAngle !== 0) onTwist(dAngle);
          }
        }
        return;
      }
    }
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      if (drag.touch && drag.mode === 'look' && !fullTouchLook() && Math.abs(dy) >= Math.abs(dx)) {
        drag = null;
        rotation.stop();
        return;
      }
      drag.moved = true;
      if (drag.mode === 'pan') explorePan?.onPanStart?.(drag.x, drag.y);
      else if (drag.mode === 'orbit') explorePan?.onOrbitStart?.();
      else rotation.state.dragging = true;
      el.setPointerCapture(e.pointerId);
      el.classList.add('is-dragging');
    }
    const dt = Math.max(1 / 120, (e.timeStamp - drag.time) / 1000);
    if (drag.mode === 'pan') {
      explorePan?.onPan(e.clientX - drag.lastX, e.clientY - drag.lastY, dt, e.clientX, e.clientY);
    } else if (drag.mode === 'orbit') {
      explorePan?.onOrbit?.(e.clientX - drag.lastX, e.clientY - drag.lastY, dt);
    } else {
      const r = el.getBoundingClientRect();
      const horizontal = e.clientX - drag.lastX;
      // Turning at a viewpoint and moving around an object need opposite yaw to
      // keep the scenery following the hand, on both mouse and touch screens.
      rotation.move(orbiting() ? -horizontal : horizontal, drag.touch && !fullTouchLook() ? 0 : e.clientY - drag.lastY, r.width, r.height, (e.timeStamp - drag.time) / 1000);
    }
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    drag.time = e.timeStamp;
  });
  const finish = (e: PointerEvent) => {
    // Touch starts with implicit capture on the canvas. Transferring capture to
    // the stage bubbles the canvas's loss here without ending the stage's drag.
    if (e.type === 'lostpointercapture' && e.target !== el) return;
    if (touches.has(e.pointerId)) {
      if (e.type !== 'pointerup') { clear(); return; }
      touches.delete(e.pointerId);
      if (pinching) {
        // Ignore the remaining finger until it lifts; a pinch must never turn
        // into a pin click, a shooting star, or a sudden camera rotation.
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        if (touches.size < 2) {
          if (twoFingerExplore) {
            explorePan?.onTwoFingerEnd?.(e.type !== 'pointerup' || e.timeStamp - twoFingerTime > 80);
            twoFingerExplore = false;
          }
          resetTwoFinger();
        }
        if (!touches.size) pinching = false;
        return;
      }
    }
    if (!drag || drag.id !== e.pointerId) return;
    const previous = drag;
    drag = null;
    rotation.state.dragging = false;
    el.classList.remove('is-dragging');
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    suppressClick = previous.moved;
    const cancel = e.type !== 'pointerup' || e.timeStamp - previous.time > 80;
    if (previous.mode === 'pan') {
      if (previous.moved) explorePan?.onPanEnd(cancel);
    } else if (previous.mode === 'orbit') {
      if (previous.moved) explorePan?.onOrbitEnd?.(cancel);
    } else if (cancel) {
      rotation.stop();
    }
    const r = el.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.left + r.width && e.clientY >= r.top && e.clientY <= r.top + r.height;
    if (!previous.pin && inside && e.type === 'pointerup' && e.button === 0 && (e.detail ?? 1) < 2 && !previous.moved && Math.hypot(e.clientX - previous.x, e.clientY - previous.y) < 6) onTap(e);
  };
  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);
  el.addEventListener('lostpointercapture', finish);
  el.addEventListener('contextmenu', (e) => {
    if (explorePan?.active() || suppressContextMenu) {
      e.preventDefault();
      suppressContextMenu = false;
    }
  });
  el.addEventListener('dblclick', (e) => {
    if (!enabled() || !explorePan?.active() || interactive(e as unknown as PointerEvent)) return;
    e.preventDefault();
    explorePan.onDoubleTap?.(e);
  });
  el.addEventListener('click', (e) => {
    if (suppressClick) { e.preventDefault(); e.stopPropagation(); suppressClick = false; }
  }, true);
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
  return () => {
    clear();
    rotation.reset();
  };
}

/** Optical zoom keeps every viewpoint's terrain clearance unchanged. */
export function createViewZoom() {
  let scale = 1;
  return {
    get scale() { return scale; },
    set(value: number) { if (Number.isFinite(value) && value > 0) scale = Math.max(.7, Math.min(3, value)); },
    pinch(ratio:number) { if (Number.isFinite(ratio) && ratio > 0) scale = Math.max(.7,Math.min(3,scale*ratio)); },
    reset() { scale = 1; },
    fov(base:number) { return 2*Math.atan(Math.tan(base*Math.PI/360)/scale)*180/Math.PI; },
  };
}

/** Wheel pixels, lines and pages have the same optical direction and bounded speed. */
export function wheelZoomRatio(deltaY:number, deltaMode:number, pageHeight:number) {
  const pixels=deltaY*(deltaMode===1?16:deltaMode===2?pageHeight:1);
  return Math.exp(-Math.max(-240,Math.min(240,pixels))*.003);
}
