/**
 * Non-blocking per-frame GPU time sampler using WebGL2 EXT_disjoint_timer_query_webgl2.
 * Keeps a small ring of in-flight queries and reads only completed results so it never stalls the pipeline.
 */
interface DisjointTimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export interface GpuFrameTimer {
  readonly supported: boolean;
  /** Exponential moving average of GPU frame time in milliseconds, or null until enough samples arrive. */
  readonly gpuMs: number | null;
  readonly sampleCount: number;
  begin(): void;
  end(): void;
  restored(): void;
  dispose(): void;
}

const MAX_IN_FLIGHT = 4;

export function createGpuFrameTimer(gl: WebGLRenderingContext | WebGL2RenderingContext): GpuFrameTimer {
  const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  const gl2 = isWebGL2 ? gl : null;
  const ext = (gl2?.getExtension('EXT_disjoint_timer_query_webgl2') as DisjointTimerExt | null) ?? null;

  if (!gl2 || !ext) {
    return {
      supported: false,
      gpuMs: null,
      sampleCount: 0,
      begin() {},
      end() {},
      restored() {},
      dispose() {},
    };
  }

  const pending: WebGLQuery[] = [];
  let activeQuery: WebGLQuery | null = null;
  let emaMs: number | null = null;
  let sampleCount = 0;

  function pollCompleted() {
    while (pending.length > 0) {
      const oldest = pending[0];
      const available = gl2!.getQueryParameter(oldest, gl2!.QUERY_RESULT_AVAILABLE);
      if (!available) break;
      pending.shift();
      const disjoint = gl2!.getParameter(ext!.GPU_DISJOINT_EXT);
      if (!disjoint) {
        const ns = Number(gl2!.getQueryParameter(oldest, gl2!.QUERY_RESULT));
        if (Number.isFinite(ns) && ns > 0 && ns < 500_000_000) {
          const ms = ns / 1e6;
          emaMs = emaMs === null ? ms : emaMs * 0.85 + ms * 0.15;
          sampleCount++;
        }
      }
      gl2!.deleteQuery(oldest);
    }
  }

  function clearAll() {
    activeQuery = null;
    while (pending.length > 0) {
      const q = pending.pop()!;
      try { gl2!.deleteQuery(q); } catch { /* Context may already be lost. */ }
    }
    emaMs = null;
    sampleCount = 0;
  }

  return {
    supported: true,
    get gpuMs() { return sampleCount >= 6 ? emaMs : null; },
    get sampleCount() { return sampleCount; },
    begin() {
      if (gl2.isContextLost()) return;
      pollCompleted();
      if (activeQuery || pending.length >= MAX_IN_FLIGHT) return;
      const q = gl2.createQuery();
      if (!q) return;
      try {
        gl2.beginQuery(ext.TIME_ELAPSED_EXT, q);
        activeQuery = q;
      } catch {
        gl2.deleteQuery(q);
      }
    },
    end() {
      if (!activeQuery) return;
      const q = activeQuery;
      activeQuery = null;
      if (gl2.isContextLost()) return;
      try {
        gl2.endQuery(ext.TIME_ELAPSED_EXT);
        pending.push(q);
      } catch {
        gl2.deleteQuery(q);
      }
    },
    restored() {
      clearAll();
    },
    dispose() {
      clearAll();
    },
  };
}
