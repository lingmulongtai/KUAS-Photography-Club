export interface FullscreenDocumentLike {
  readonly fullscreenElement?: Element | null;
  readonly documentElement?: {
    requestFullscreen?: () => Promise<void> | void;
  } | null;
  exitFullscreen?: () => Promise<void> | void;
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface MinimalFullscreenSync {
  /** Called right after minimal mode transitions to `enabled`. Only requests fullscreen on explicit user gesture. */
  sync(enabled: boolean, fromUserGesture?: boolean): void;
  /** Whether fullscreen was entered by this minimal viewer controller and is still owned by it. */
  isFullscreenOwned(): boolean;
  /** Disconnect the `fullscreenchange` listener. */
  destroy(): void;
}

/**
 * Synchronize minimal viewer mode with the browser Fullscreen API:
 * - Entering minimal mode from a user click attempts `requestFullscreen()`, ignoring unsupported/rejected calls.
 * - Leaving minimal mode calls `exitFullscreen()` only if we entered fullscreen ourselves.
 * - Leaving fullscreen externally (Esc / system UI) exits minimal mode as well.
 */
export function createMinimalFullscreenSync(opts: {
  doc?: FullscreenDocumentLike | null;
  isMinimalActive: () => boolean;
  onExternalExit: () => void;
}): MinimalFullscreenSync {
  const doc = opts.doc ?? (typeof document !== 'undefined' ? (document as FullscreenDocumentLike) : null);
  let ownedFullscreen = false;
  let requestToken = 0;

  const onFullscreenChange = () => {
    if (!doc) return;
    if (doc.fullscreenElement) return;
    ownedFullscreen = false;
    if (opts.isMinimalActive()) {
      opts.onExternalExit();
    }
  };

  doc?.addEventListener?.('fullscreenchange', onFullscreenChange);

  return {
    sync(enabled: boolean, fromUserGesture = false) {
      if (!doc) return;
      if (enabled) {
        if (!fromUserGesture || doc.fullscreenElement) return;
        const req = doc.documentElement?.requestFullscreen;
        if (typeof req !== 'function') return;
        const token = ++requestToken;
        ownedFullscreen = true;
        try {
          const result = req.call(doc.documentElement);
          if (result && typeof (result as Promise<void>).catch === 'function') {
            void (result as Promise<void>).catch(() => {
              if (token === requestToken && !doc.fullscreenElement) {
                ownedFullscreen = false;
              }
            });
          }
        } catch {
          ownedFullscreen = false;
        }
      } else {
        requestToken++;
        const shouldExit = ownedFullscreen && Boolean(doc.fullscreenElement);
        ownedFullscreen = false;
        if (shouldExit && typeof doc.exitFullscreen === 'function') {
          try {
            const result = doc.exitFullscreen();
            if (result && typeof (result as Promise<void>).catch === 'function') {
              void (result as Promise<void>).catch(() => {});
            }
          } catch {
            // Ignore fullscreen exit errors on browsers with partial support.
          }
        }
      }
    },

    isFullscreenOwned() {
      return ownedFullscreen;
    },

    destroy() {
      ownedFullscreen = false;
      doc?.removeEventListener?.('fullscreenchange', onFullscreenChange);
    },
  };
}
