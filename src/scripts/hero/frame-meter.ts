const WINDOW_MS = 1000;
const BUDGET_30FPS_MS = 1000 / 30;
const SUMMARY_RING_SIZE = 600;

export interface FrameMeterRead {
  fps: number | null;
  averageFps: number | null;
  p95Ms: number | null;
  overBudgetPercent: number | null;
}

export interface FrameMeterSummary {
  submittedFrames: number;
  intervals: number;
  rollingFps: number | null;
  averageFps: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  over33ms: number;
  over50ms: number;
  over100ms: number;
  over250ms: number;
  overBudgetPercent: number | null;
}

function ringPercentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}

/** Intervals between submitted hero frames. A pause starts a fresh interval on resume. */
export function createFrameMeter() {
  let previous: number | undefined;
  let first: number | undefined;
  let submittedFrames = 0;
  let intervals = 0, elapsed = 0, overBudget = 0;
  let over50 = 0, over100 = 0, over250 = 0, maxMs = 0;
  let recent: { at: number; ms: number }[] = [];
  // Pre-allocated ring buffer avoids per-frame allocations while keeping recent percentile accuracy.
  const ring = new Float64Array(SUMMARY_RING_SIZE);
  let ringHead = 0;
  let ringCount = 0;

  const read = (now: number): FrameMeterRead => {
    recent = recent.filter(frame => frame.at > now - WINDOW_MS);
    const span = first === undefined ? 0 : Math.min(now - first, WINDOW_MS);
    const sorted = recent.map(frame => frame.ms).sort((a, b) => a - b);
    return {
      fps: span > 0 ? recent.length * 1000 / span : null,
      averageFps: intervals ? intervals * 1000 / elapsed : null,
      p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * .95) - 1] : null,
      overBudgetPercent: intervals ? overBudget * 100 / intervals : null,
    };
  };

  return {
    frame(now: number) {
      if (previous === undefined) {
        submittedFrames++;
        first = previous = now;
        return;
      }
      const ms = now - previous;
      if (ms <= 0) return;
      submittedFrames++;
      previous = now;
      elapsed += ms;
      intervals++;
      if (ms > BUDGET_30FPS_MS) overBudget++;
      if (ms > 50) over50++;
      if (ms > 100) over100++;
      if (ms > 250) over250++;
      if (ms > maxMs) maxMs = ms;
      ring[ringHead] = ms;
      ringHead = (ringHead + 1) % SUMMARY_RING_SIZE;
      if (ringCount < SUMMARY_RING_SIZE) ringCount++;
      recent.push({ at: now, ms });
      return ms;
    },
    pause() {
      first = previous = undefined;
      recent = [];
    },
    read,
    getSummary(now?: number): FrameMeterSummary {
      let p50Ms: number | null = null;
      let p95Ms: number | null = null;
      let p99Ms: number | null = null;
      if (ringCount > 0) {
        const sample = new Array<number>(ringCount);
        for (let i = 0; i < ringCount; i++) sample[i] = ring[i];
        sample.sort((a, b) => a - b);
        p50Ms = ringPercentile(sample, 0.5);
        p95Ms = ringPercentile(sample, 0.95);
        p99Ms = ringPercentile(sample, 0.99);
      }
      return {
        submittedFrames,
        intervals,
        rollingFps: now !== undefined ? read(now).fps : null,
        averageFps: intervals ? intervals * 1000 / elapsed : null,
        p50Ms,
        p95Ms,
        p99Ms,
        maxMs: intervals ? maxMs : null,
        over33ms: overBudget,
        over50ms: over50,
        over100ms: over100,
        over250ms: over250,
        overBudgetPercent: intervals ? overBudget * 100 / intervals : null,
      };
    },
  };
}
