/** Move the same angles that the drag controls edit, so grabbing the scene never changes its pose. */
export function createIdleCamera() {
  const wait = 4;
  let elapsed = 0;
  let phase: number | undefined;
  let forward = true;
  let center = 0;

  return {
    pause() {
      elapsed = 0;
      phase = undefined;
    },
    step(dt: number, look: { yaw: number; pitch: number }, sweep?: readonly [number, number]) {
      if (dt <= 0 || !Number.isFinite(dt)) return;
      elapsed += dt;
      const moving = elapsed - wait;
      if (moving <= 0) return;
      // Ease into motion for two seconds after arrival or release.
      const step = Math.min(dt, moving) * Math.min(1, moving / 2);
      if (!sweep) {
        look.yaw += 2.4 * step;
        return;
      }

      look.pitch -= Math.sign(look.pitch) * Math.min(Math.abs(look.pitch), 3 * step);
      const radius = (sweep[1] - sweep[0]) / 2;
      if (phase === undefined) {
        const mid = (sweep[0] + sweep[1]) / 2;
        center = mid + 360 * Math.round((look.yaw - mid) / 360);
        const offset = look.yaw - center;
        // Return from a manual look outside the sector along the shorter arc.
        if (Math.abs(offset) > radius) {
          const excess = Math.abs(offset) - radius;
          look.yaw = excess <= 8 * step ? center + Math.sign(offset) * radius : look.yaw - Math.sign(offset) * 8 * step;
          return;
        }
        const angle = Math.asin(Math.max(-1, Math.min(1, offset / radius)));
        phase = forward ? angle : Math.PI - angle;
      }
      // Start slowing well before each end and reverse without pausing or snapping.
      phase = (phase + step * 2.2 / radius) % (2 * Math.PI);
      look.yaw = center + radius * Math.sin(phase);
      forward = Math.cos(phase) >= 0;
    },
  };
}
