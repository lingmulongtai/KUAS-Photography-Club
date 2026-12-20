export interface HeroLoadingCallbacks {
  onProgress?: (progress: number) => void;
  onReady?: () => void;
  onError?: (error: unknown) => void;
}

/** Count completed startup jobs, reserving the last step for cleanly rendered scene frames. */
export function createHeroLoading(callbacks: HeroLoadingCallbacks, jobs: number, requiredFrames = 1) {
  const maxPreReady = jobs > 0 ? jobs / (jobs + 1) : 0;
  let completed = 0;
  let reported = 0;
  let built = false;
  let rendered = 0;
  let settled = false;
  const emit = (fraction: number) => {
    if (settled || !Number.isFinite(fraction)) return;
    const next = Math.min(maxPreReady, Math.max(0, fraction));
    if (next <= reported) return;
    reported = next;
    callbacks.onProgress?.(reported);
  };
  const advance = (weight = 1) => {
    if (settled) return;
    const delta = Number.isFinite(weight) ? Math.max(0, weight) : 0;
    completed = Math.min(jobs, completed + delta);
    emit(completed / (jobs + 1));
  };
  return {
    /** A complete scene can be drawn for the first-frame readiness check. */
    get canDraw() { return built; },
    async track<T>(job: Promise<T>, weight = 1): Promise<T> {
      const value = await job;
      advance(weight);
      return value;
    },
    /** Report completion of a synchronous or grouped build milestone. */
    step(weight = 1) { advance(weight); },
    /** Monotonically nudge progress within the pre-ready budget without ever moving backward. */
    setProgress(fraction: number) { emit(fraction); },
    built() { built = true; },
    frame() {
      if (!built || settled) return;
      if (++rendered < requiredFrames) return;
      settled = true;
      reported = 1;
      callbacks.onProgress?.(1);
      callbacks.onReady?.();
    },
    fail(error: unknown) {
      if (settled) return;
      settled = true;
      callbacks.onError?.(error);
    },
  };
}
