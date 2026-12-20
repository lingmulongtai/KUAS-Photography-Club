/** Let paint and input run without nested setTimeout's minimum-delay clamp. */
export function yieldTask(): Promise<void> {
  const scheduler = (globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

const STARTUP_SLICE_MS = 3;
const STARTUP_PAINT_INTERVAL_MS = 90;
const LIVE_FRAME_BUDGET_MS = 2.2;
const MIN_LIVE_BUDGET_MS = 0.6;

let liveScene = false;
let lastStartupPaintAt = 0;
let frameSpentMs = 0;
let renderCpuMs = 0;
let rafScheduled = false;
let activeTurn = false;
let frontWaiters: (() => void)[] = [];
let deferredWaiters: (() => void)[] = [];

function currentLiveBudget() {
  return Math.max(MIN_LIVE_BUDGET_MS, LIVE_FRAME_BUDGET_MS - Math.max(0, renderCpuMs - 3) * 0.5);
}

function scheduleNextFrame() {
  if (rafScheduled || (!frontWaiters.length && !deferredWaiters.length)) return;
  rafScheduled = true;
  const wake = () => {
    rafScheduled = false;
    frameSpentMs = 0;
    pumpQueue();
  };
  if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
    requestAnimationFrame(wake);
  } else {
    void yieldTask().then(wake);
  }
}

function pumpQueue() {
  if (activeTurn) return;
  if (!liveScene) {
    rafScheduled = false;
    frameSpentMs = 0;
    const list = frontWaiters.length ? frontWaiters.concat(deferredWaiters) : deferredWaiters;
    frontWaiters = [];
    deferredWaiters = [];
    for (const resolve of list) resolve();
    return;
  }
  if (!frontWaiters.length && !deferredWaiters.length) return;
  if (frameSpentMs >= currentLiveBudget()) {
    scheduleNextFrame();
    return;
  }
  const next = frontWaiters.shift() ?? deferredWaiters.shift();
  if (!next) return;
  activeTurn = true;
  next();
  queueMicrotask(() => {
    activeTurn = false;
    pumpQueue();
  });
}

/** Switch between fast startup slicing (behind the intro modal) and live-frame budget pacing. */
export function setLiveScene(live: boolean) {
  liveScene = live;
  if (!live) {
    renderCpuMs = 0;
    lastStartupPaintAt = typeof performance !== 'undefined' ? performance.now() : 0;
    pumpQueue();
  }
}

export function isLiveScene(): boolean {
  return liveScene;
}

/** Feed recent frame render CPU time so low-end devices tighten background work automatically. */
export function recordRenderCpu(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return;
  const clamped = Math.min(24, ms);
  renderCpuMs = renderCpuMs > 0 ? renderCpuMs * 0.8 + clamped * 0.2 : clamped;
}

/** Wait for the next animation frame (falling back to yieldTask if the tab hides or rAF stalls). */
export function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function' || (typeof document !== 'undefined' && document.hidden)) {
    return yieldTask();
  }
  return new Promise<void>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) finish();
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      resolve();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    timer = setTimeout(finish, 250);
    requestAnimationFrame(finish);
  });
}

/** True while a background builder still has shared CPU budget in the current frame. */
export function hasFrameBudget(elapsedMs: number): boolean {
  if (!liveScene) return elapsedMs < STARTUP_SLICE_MS;
  return frameSpentMs + elapsedMs < currentLiveBudget();
}

/**
 * Charge elapsed CPU time to the shared per-frame budget and yield until the next frame once
 * the budget is exhausted. Waiters run one turn at a time in round-robin order so concurrent
 * builders never stack their CPU slices into the same frame.
 */
export function yieldFrameWork(elapsedMs = 0, pause?: () => Promise<void>, highPriority = false): Promise<void> {
  if (elapsedMs > 0) frameSpentMs += elapsedMs;
  if (!liveScene) {
    if (pause) return pause();
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    if (now - lastStartupPaintAt >= STARTUP_PAINT_INTERVAL_MS) {
      lastStartupPaintAt = now;
      return nextAnimationFrame();
    }
    return yieldTask();
  }
  const enqueue = () => new Promise<void>(resolve => {
    (elapsedMs > 0 && !highPriority ? deferredWaiters : frontWaiters).push(resolve);
    if (frameSpentMs >= currentLiveBudget()) scheduleNextFrame();
    else pumpQueue();
  });
  if (!pause) return enqueue();
  return pause().then(() => {
    if (!liveScene || frameSpentMs < currentLiveBudget()) return;
    return enqueue();
  });
}

/** Consume unchanged geometry/traffic recipes either for synchronous callers or in short live-scene slices. */
export function finishSteps<T>(steps:Generator<void,T>){
  for(;;){const step=steps.next();if(step.done)return step.value;}
}

export async function prepareSteps<T>(steps:Generator<void,T>,pause?:()=>Promise<void>){
  try{
    for(;;){
      const start=performance.now();
      do{const step=steps.next();if(step.done)return step.value;}while(hasFrameBudget(performance.now()-start));
      await yieldFrameWork(performance.now()-start,pause);
    }
  }finally{steps.return(undefined as T);}
}
