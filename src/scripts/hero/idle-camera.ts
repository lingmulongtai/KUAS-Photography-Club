// Integrate a two-second linear acceleration so the path is independent of frame rate.
function easedTime(seconds: number) {
  if (seconds <= 0) return 0;
  return seconds < 2 ? seconds * seconds / 4 : seconds - 1;
}

/** Degrees per second at the middle of a sweep, where it moves fastest. */
const SWEEP_SPEED = 2.2;

// Level a tilted look like a pan head settling: steady while far, then slowing into the horizon.
function level(pitch: number, step: number) {
  const far = Math.abs(pitch);
  const near = far > 5 ? far - Math.min(far - 5, 3 * step) : far * Math.exp(-.6 * step);
  return near < 1e-3 ? 0 : Math.sign(pitch) * near;
}

/** Move the same angles that the drag controls edit, so grabbing the scene never changes its pose. */
export function createIdleCamera() {
  const wait = 4;
  let elapsed = 0;
  let phase: number | undefined;
  let forward = true;
  let center = 0;
  // While a look left outside the sector glides back: the direction it travels, else 0.
  let gliding = 0;

  return {
    pause() {
      elapsed = 0;
      phase = undefined;
      gliding = 0;
    },
    step(dt: number, look: { yaw: number; pitch: number }, sweep?: readonly [number, number], immediate = false) {
      if (dt <= 0 || !Number.isFinite(dt)) return;
      elapsed += dt;
      const moving = immediate ? elapsed : elapsed - wait;
      if (moving <= 0) return;
      let step = easedTime(moving) - easedTime(Math.max(0, moving - dt));
      if (!sweep) {
        look.yaw += 2.4 * step;
        return;
      }

      look.pitch = level(look.pitch, step);
      const radius = (sweep[1] - sweep[0]) / 2;
      if (phase === undefined) {
        if (!gliding) {
          const mid = (sweep[0] + sweep[1]) / 2;
          center = mid + 360 * Math.round((look.yaw - mid) / 360);
          const offset = look.yaw - center;
          if (Math.abs(offset) > radius) gliding = -Math.sign(offset);
          else {
            const angle = Math.asin(offset / radius);
            phase = forward ? angle : Math.PI - angle;
          }
        }
        if (gliding) {
          // Head for the middle a little faster from far away, and slow to the sweep's own speed
          // there, so the camera hands over to the sweep without ever stopping.
          const left = Math.abs(look.yaw - center);
          const speed = SWEEP_SPEED + Math.min(1.8, .12 * left);
          if (left > speed * step) {
            look.yaw += gliding * speed * step;
            return;
          }
          step -= left / speed;
          phase = gliding > 0 ? 0 : Math.PI;
          forward = gliding > 0;
          gliding = 0;
        }
      }
      // Start slowing well before each end and reverse without pausing or snapping.
      phase = (phase! + step * SWEEP_SPEED / radius) % (2 * Math.PI);
      look.yaw = center + radius * Math.sin(phase);
      forward = Math.cos(phase) >= 0;
    },
  };
}
