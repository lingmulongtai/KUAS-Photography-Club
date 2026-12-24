export interface HeroLoadingCallbacks {
  onProgress?: (progress: number) => void;
  onReady?: () => void;
  onError?: (error: unknown) => void;
}

interface InFlightTrackedJob {
  weight: number;
  credited: number;
}

const IN_FLIGHT_CEILING_RATIO = 0.78;
const IN_FLIGHT_TICK_MS = 140;
const IN_FLIGHT_IDLE_BEFORE_CREEP_MS = 140;
const IN_FLIGHT_STEP_RATIO = 0.16;

/** Count completed startup jobs, reserving the last step for cleanly rendered scene frames. */
export function createHeroLoading(callbacks: HeroLoadingCallbacks, jobs: number, requiredFrames = 1) {
  const maxPreReady = jobs > 0 ? jobs / (jobs + 1) : 0;
  let completed = 0;
  let reported = 0;
  let built = false;
  let rendered = 0;
  let settled = false;
  let lastEmitAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const subSteps = new Map<string, number>();
  const inFlight = new Set<InFlightTrackedJob>();
  let creepTimer: ReturnType<typeof setInterval> | null = null;

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const stopCreep = () => {
    if (creepTimer !== null) {
      clearInterval(creepTimer);
      creepTimer = null;
    }
  };

  const emit = (fraction: number) => {
    if (settled || !Number.isFinite(fraction)) return;
    const next = Math.min(maxPreReady, Math.max(0, fraction));
    if (next <= reported) return;
    reported = next;
    lastEmitAt = nowMs();
    callbacks.onProgress?.(reported);
  };

  const advance = (weight = 1) => {
    if (settled) return;
    const delta = Number.isFinite(weight) ? Math.max(0, weight) : 0;
    completed = Math.min(jobs, completed + delta);
    emit(completed / (jobs + 1));
  };

  const ensureCreep = () => {
    if (settled || creepTimer !== null || inFlight.size === 0) return;
    creepTimer = setInterval(() => {
      if (settled || inFlight.size === 0) {
        stopCreep();
        return;
      }
      if (nowMs() - lastEmitAt < IN_FLIGHT_IDLE_BEFORE_CREEP_MS) return;
      let deltaTotal = 0;
      for (const entry of inFlight) {
        const cap = entry.weight * IN_FLIGHT_CEILING_RATIO;
        const remaining = cap - entry.credited;
        if (remaining > 0.02) {
          const step = Math.max(0.02, remaining * IN_FLIGHT_STEP_RATIO);
          const actual = Math.min(remaining, step);
          entry.credited += actual;
          deltaTotal += actual;
        }
      }
      if (deltaTotal > 0) advance(deltaTotal);
    }, IN_FLIGHT_TICK_MS);
    const maybeNodeTimer = creepTimer as unknown as { unref?: () => void };
    maybeNodeTimer.unref?.();
  };

  return {
    /** A complete scene can be drawn for the first-frame readiness check. */
    get canDraw() { return built; },
    async track<T>(job: Promise<T>, weight = 1): Promise<T> {
      const safeWeight = Number.isFinite(weight) ? Math.max(0, weight) : 0;
      const entry: InFlightTrackedJob = { weight: safeWeight, credited: 0 };
      if (!settled && safeWeight > 0) {
        inFlight.add(entry);
        ensureCreep();
      }
      try {
        const value = await job;
        const remainder = Math.max(0, entry.weight - entry.credited);
        entry.credited = entry.weight;
        inFlight.delete(entry);
        if (inFlight.size === 0) stopCreep();
        if (remainder > 0) advance(remainder);
        return value;
      } catch (err) {
        inFlight.delete(entry);
        if (inFlight.size === 0) stopCreep();
        throw err;
      }
    },
    /** Report completion of a synchronous or grouped build milestone. */
    step(weight = 1) { advance(weight); },
    /**
     * Smoothly report fractional progress (0..1) for a named weighted task without double-counting
     * or stepping backward across repeated updates.
     */
    subStep(key: string, fraction: number, weight = 1) {
      if (settled || !key || !Number.isFinite(fraction) || !Number.isFinite(weight) || weight <= 0) return;
      const clamped = Math.min(1, Math.max(0, fraction));
      const prev = subSteps.get(key) ?? 0;
      const target = clamped * weight;
      if (target <= prev) return;
      subSteps.set(key, target);
      advance(target - prev);
    },
    /**
     * Allocate a smooth fractional progress reporter (0..1 -> 0..weight) for a continuous phase
     * such as shader compilation or multi-tile region streaming.
     */
    trackProgress(weight = 1): (fraction: number) => void {
      const safeWeight = Number.isFinite(weight) ? Math.max(0, weight) : 0;
      let credited = 0;
      return (fraction: number) => {
        if (settled || safeWeight <= 0 || !Number.isFinite(fraction)) return;
        const clamped = Math.min(1, Math.max(0, fraction));
        const target = clamped * safeWeight;
        if (target <= credited) return;
        const delta = target - credited;
        credited = target;
        advance(delta);
      };
    },
    /** Monotonically nudge progress within the pre-ready budget without ever moving backward. */
    setProgress(fraction: number) { emit(fraction); },
    built() { built = true; },
    frame() {
      if (!built || settled) return;
      if (++rendered < requiredFrames) return;
      settled = true;
      inFlight.clear();
      stopCreep();
      reported = 1;
      callbacks.onProgress?.(1);
      callbacks.onReady?.();
    },
    fail(error: unknown) {
      if (settled) return;
      settled = true;
      inFlight.clear();
      stopCreep();
      callbacks.onError?.(error);
    },
  };
}
