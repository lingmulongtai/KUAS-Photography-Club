import { computePercentiles, type FramePercentileSummary } from './gpu-budget.ts';

interface RecordedFrame {
  elapsedMs: number;
  segmentStartMs: number;
  intervalMs: number;
  width: number;
  height: number;
  tagIndex: number;
}

interface RecordedSegmentTag {
  name: string;
  startedElapsedMs: number;
}

export interface FrameSegmentSummary extends FramePercentileSummary {
  name: string;
}

/** Keep the render callback numeric; format the CSV or segment summaries only after stopping. */
export function createFrameRecording(startedAt: number) {
  const frames: RecordedFrame[] = [];
  const tags: RecordedSegmentTag[] = [];
  let segmentStartMs = 0;
  let lastElapsedMs = 0;
  let currentTagIndex = -1;

  return {
    frame(now: number, intervalMs: number | undefined, width: number, height: number) {
      const elapsedMs = now - startedAt;
      lastElapsedMs = elapsedMs;
      if (intervalMs === undefined) segmentStartMs = elapsedMs;
      else frames.push({ elapsedMs, segmentStartMs, intervalMs, width, height, tagIndex: currentTagIndex });
    },
    markSegment(name: string, now?: number) {
      const elapsedMs = now !== undefined ? now - startedAt : lastElapsedMs;
      lastElapsedMs = elapsedMs;
      tags.push({ name, startedElapsedMs: elapsedMs });
      currentTagIndex = tags.length - 1;
    },
    summarize(): FramePercentileSummary {
      const intervals = new Array<number>(frames.length);
      for (let i = 0; i < frames.length; i++) intervals[i] = frames[i].intervalMs;
      return computePercentiles(intervals);
    },
    summarizeSegments(): FrameSegmentSummary[] {
      if (tags.length === 0) {
        if (frames.length === 0) return [];
        const intervals = new Array<number>(frames.length);
        for (let i = 0; i < frames.length; i++) intervals[i] = frames[i].intervalMs;
        return [{ name: 'default', ...computePercentiles(intervals) }];
      }
      const buckets: number[][] = tags.map(() => []);
      for (let i = 0; i < frames.length; i++) {
        const idx = frames[i].tagIndex;
        if (idx >= 0 && idx < buckets.length) {
          buckets[idx].push(frames[i].intervalMs);
        }
      }
      return tags.map((tag, idx) => ({
        name: tag.name,
        ...computePercentiles(buckets[idx]),
      }));
    },
    csv() {
      const rows = ['frame,elapsed_ms,active_ms,frame_time_ms,fps_1s,avg_fps,over_33_33_ms,width_px,height_px'];
      let activeMs = 0, oldest = 0;
      for (const [index, frame] of frames.entries()) {
        activeMs += frame.intervalMs;
        while (oldest < index && (frames[oldest].segmentStartMs !== frame.segmentStartMs ||
            frames[oldest].elapsedMs <= frame.elapsedMs - 1000)) oldest++;
        const windowMs = Math.min(1000, frame.elapsedMs - frame.segmentStartMs);
        rows.push([
          index + 1, frame.elapsedMs.toFixed(3), activeMs.toFixed(3), frame.intervalMs.toFixed(3),
          ((index - oldest + 1) * 1000 / windowMs).toFixed(2), ((index + 1) * 1000 / activeMs).toFixed(2),
          Number(frame.intervalMs > 1000 / 30), frame.width, frame.height,
        ].join(','));
      }
      return rows.join('\r\n') + '\r\n';
    },
  };
}
