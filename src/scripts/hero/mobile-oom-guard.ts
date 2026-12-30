/**
 * Mobile & in-app browser (X / Instagram / LINE / TikTok / Facebook / WKWebView) OOM crash-loop
 * auto-detection and lightweight fallback guard (inspired by Zurich Live's mobile resilience).
 *
 * How it works:
 * - While the 3D hero is visible on a coarse-pointer mobile browser or mobile in-app WebView,
 *   a 3-second heartbeat writes the active timestamp to `localStorage` and removes it cleanly
 *   on `pagehide` or hidden `visibilitychange`.
 * - If the OS silently OOM-kills and auto-reloads the tab before `pagehide` fires, the next boot
 *   sees a fresh unclosed heartbeat (< 45 s old) and steps up recovery:
 *     - `again === 1` -> `'safe-lite'` (force lowest quality preset + low DPR 1.25x so WebView survives)
 *     - `again >= 2`  -> `'manual-gate'` (pause automatic WebGL boot and show a one-tap safe-lite retry button)
 * - After 18 s of healthy continuous rendering, the recovery counter resets automatically.
 * - Supports explicit `?again=1` / `?again=2` / `?again=0` query parameter overrides for QA testing.
 */

export const MOBILE_OOM_ALIVE_KEY = 'kuas_hero_mobile_alive_v1';
export const MOBILE_OOM_COUNT_KEY = 'kuas_hero_mobile_oom_v1';

export type MobileOomMode = 'normal' | 'safe-lite' | 'manual-gate';

export interface MobileOomDecision {
  readonly mode: MobileOomMode;
  readonly crashCount: number;
  readonly inAppBrowser: boolean;
  readonly forcedByQuery: boolean;
}

const STALE_HEARTBEAT_MS = 45_000;
const HEARTBEAT_INTERVAL_MS = 3_000;
const HEALTHY_RESET_MS = 18_000;

const IN_APP_UA_RE = /\b(Instagram|FBAN|FBAV|FB_IAB|Line\/|Twitter|MicroMessenger|KAKAOTALK|BytedanceWebview|musical_ly|TikTok|Snapchat|LinkedInApp)\b/i;

export function isInAppBrowser(userAgent: string | null | undefined): boolean {
  if (!userAgent) return false;
  return IN_APP_UA_RE.test(userAgent);
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DetectMobileOomOptions {
  coarse: boolean;
  userAgent?: string;
  search?: string;
  storage?: StorageLike | null;
  nowMs?: number;
}

/**
 * Evaluate whether the previous mobile WebView session was OOM-killed without clean `pagehide`,
 * returning `'normal'`, `'safe-lite'`, or `'manual-gate'`.
 */
export function detectMobileOomRecovery(opts: DetectMobileOomOptions): MobileOomDecision {
  const inApp = isInAppBrowser(opts.userAgent);
  const nowMs = opts.nowMs ?? Date.now();

  // Explicit `?again=0|1|2` query override for deterministic automated & manual QA
  if (opts.search) {
    try {
      const params = new URLSearchParams(opts.search.startsWith('?') ? opts.search.slice(1) : opts.search);
      const rawAgain = params.get('again');
      if (rawAgain !== null) {
        const n = Number(rawAgain);
        if (n === 0) return { mode: 'normal', crashCount: 0, inAppBrowser: inApp, forcedByQuery: true };
        if (n === 1) return { mode: 'safe-lite', crashCount: 1, inAppBrowser: inApp, forcedByQuery: true };
        if (Number.isFinite(n) && n >= 2) {
          return { mode: 'manual-gate', crashCount: Math.floor(n), inAppBrowser: inApp, forcedByQuery: true };
        }
      }
    } catch {
      /* ignore malformed query string */
    }
  }

  // Desktop browsers never trigger mobile WebView crash-loop throttling
  if (!opts.coarse && !inApp) {
    return { mode: 'normal', crashCount: 0, inAppBrowser: false, forcedByQuery: false };
  }

  const storage = opts.storage;
  if (!storage) {
    return { mode: 'normal', crashCount: 0, inAppBrowser: inApp, forcedByQuery: false };
  }

  try {
    const prevAliveRaw = storage.getItem(MOBILE_OOM_ALIVE_KEY);
    const prevCountRaw = storage.getItem(MOBILE_OOM_COUNT_KEY);
    const prevAlive = prevAliveRaw ? Number(prevAliveRaw) : NaN;
    const prevCount = prevCountRaw ? Math.max(0, Math.floor(Number(prevCountRaw) || 0)) : 0;

    // A recent timestamp still present on startup means the previous tab died before `pagehide`
    const wasAbruptKill = Number.isFinite(prevAlive) && nowMs >= prevAlive && nowMs - prevAlive <= STALE_HEARTBEAT_MS;
    if (wasAbruptKill) {
      const nextCount = prevCount + 1;
      storage.setItem(MOBILE_OOM_COUNT_KEY, String(nextCount));
      storage.removeItem(MOBILE_OOM_ALIVE_KEY);
      return {
        mode: nextCount >= 2 ? 'manual-gate' : 'safe-lite',
        crashCount: nextCount,
        inAppBrowser: inApp,
        forcedByQuery: false,
      };
    }

    // Clean shutdown or stale leftover (> 45 s): clear stale marker and decay count
    if (prevAliveRaw !== null) storage.removeItem(MOBILE_OOM_ALIVE_KEY);
    if (prevCount > 0) {
      return {
        mode: prevCount >= 2 ? 'manual-gate' : 'safe-lite',
        crashCount: prevCount,
        inAppBrowser: inApp,
        forcedByQuery: false,
      };
    }
  } catch {
    /* Storage disabled (private mode / blocked third-party storage) */
  }

  return { mode: 'normal', crashCount: 0, inAppBrowser: inApp, forcedByQuery: false };
}

/** Clear saved mobile OOM recovery state (e.g. when user explicitly taps "Retry in lightweight mode"). */
export function clearMobileOomRecovery(storage?: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.removeItem(MOBILE_OOM_ALIVE_KEY);
    storage.removeItem(MOBILE_OOM_COUNT_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Start a lightweight 3-second heartbeat on mobile / in-app browsers that removes its marker on
 * clean `pagehide` / `visibilitychange(hidden)` and clears any prior crash counter after 18 s of healthy uptime.
 */
export function startMobileOomHeartbeat(opts: {
  coarse: boolean;
  userAgent?: string;
  storage?: StorageLike | null;
}): () => void {
  const inApp = isInAppBrowser(opts.userAgent);
  const storage = opts.storage;
  if ((!opts.coarse && !inApp) || !storage || typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let stopped = false;
  const writeAlive = () => {
    if (stopped || document.visibilityState === 'hidden') return;
    try {
      storage.setItem(MOBILE_OOM_ALIVE_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
  };
  const clearAlive = () => {
    try {
      storage.removeItem(MOBILE_OOM_ALIVE_KEY);
    } catch {
      /* ignore */
    }
  };

  writeAlive();
  const beatTimer = window.setInterval(writeAlive, HEARTBEAT_INTERVAL_MS);
  const healthyTimer = window.setTimeout(() => {
    if (stopped) return;
    try {
      storage.removeItem(MOBILE_OOM_COUNT_KEY);
    } catch {
      /* ignore */
    }
  }, HEALTHY_RESET_MS);

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') clearAlive();
    else writeAlive();
  };
  const onPageHide = () => {
    clearAlive();
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  return () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(beatTimer);
    window.clearTimeout(healthyTimer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    clearAlive();
  };
}
