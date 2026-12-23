/**
 * Pure, zero-Three.js navigation planning, request-gate isolation, and missing-elevation safety
 * helpers for hero viewpoint transitions (`scene.ts`) and nationwide terrain/airport stabilization.
 */

/** Distance threshold (metres) above which nationwide targets trigger one DEM/city preload phase. */
export const NATIONWIDE_PRELOAD_DIST_M = 25_000;

/** Distance threshold (metres) above which nationwide targets cut/teleport instead of arc-flying. */
export const NATIONWIDE_TELEPORT_DIST_M = 60_000;

/** Default safe AGL ceiling (metres) below which aircraft/eagle descent holds over unloaded DEM. */
export const DEFAULT_UNLOADED_MIN_SAFE_AGL_M = 350;

export type FlyToTransitionKind = 'fly' | 'teleport';

export interface NationwideFlyToPlanInput {
  fromX: number;
  fromZ: number;
  destX: number;
  destZ: number;
  hasNationwide: boolean;
  isNationwideTarget: boolean;
  alreadyPreloaded?: boolean;
}

export interface NationwideFlyToPlan {
  readonly distM: number;
  readonly needsPreload: boolean;
  readonly transition: FlyToTransitionKind;
}

/**
 * Purely separates preloading from camera transition choice so the 25 km – 60 km distance band
 * preloads AT MOST ONCE and never recurses back into preload before flying.
 */
export function planNationwideFlyTo(input: NationwideFlyToPlanInput): NationwideFlyToPlan {
  const dx = input.destX - input.fromX;
  const dz = input.destZ - input.fromZ;
  const distM = Number.isFinite(dx) && Number.isFinite(dz) ? Math.hypot(dx, dz) : 0;
  const alreadyPreloaded = Boolean(input.alreadyPreloaded);
  const needsPreload = Boolean(
    input.isNationwideTarget &&
      !alreadyPreloaded &&
      (!input.hasNationwide || distM > NATIONWIDE_PRELOAD_DIST_M),
  );
  const transition: FlyToTransitionKind =
    input.isNationwideTarget && distM > NATIONWIDE_TELEPORT_DIST_M ? 'teleport' : 'fly';

  return { distM, needsPreload, transition };
}

export interface NavigationGateOptions {
  onAreaLoading?: (loading: boolean) => void;
}

export interface NavigationGate {
  readonly currentRequestId: number;
  readonly waiting: boolean;
  /** Allocate a new monotonic request ID, invalidating all earlier in-flight requests. */
  nextRequest(): number;
  /** True only when `requestId` is still the active latest request. */
  isCurrent(requestId: number): boolean;
  /** Enter the waiting/loading state for `requestId` if it is still current. */
  beginWait(requestId: number): boolean;
  /**
   * Clear the waiting/loading state ONLY when `requestId === currentRequestId`,
   * preventing stale cancelled requests from prematurely hiding a newer request's spinner.
   */
  endWait(requestId: number): boolean;
  /** Invalidate any active request and immediately clear any active loading state. */
  cancel(): number;
}

/**
 * Single-request-ID isolation controller preventing stuck `waitingForGround` spinners and
 * stale-request races across rapid clicks, failed loads, or share cancellations.
 */
export function createNavigationGate(options: NavigationGateOptions = {}): NavigationGate {
  const { onAreaLoading } = options;
  let currentRequestId = 0;
  let waiting = false;

  const isCurrent = (requestId: number): boolean =>
    requestId > 0 && requestId === currentRequestId;

  const nextRequest = (): number => {
    currentRequestId += 1;
    return currentRequestId;
  };

  const beginWait = (requestId: number): boolean => {
    if (!isCurrent(requestId)) return false;
    if (!waiting) {
      waiting = true;
      onAreaLoading?.(true);
    }
    return true;
  };

  const endWait = (requestId: number): boolean => {
    if (!isCurrent(requestId) || !waiting) return false;
    waiting = false;
    onAreaLoading?.(false);
    return true;
  };

  const cancel = (): number => {
    currentRequestId += 1;
    if (waiting) {
      waiting = false;
      onAreaLoading?.(false);
    }
    return currentRequestId;
  };

  return {
    get currentRequestId() {
      return currentRequestId;
    },
    get waiting() {
      return waiting;
    },
    nextRequest,
    isCurrent,
    beginWait,
    endWait,
    cancel,
  };
}

export interface GuardedNavigationContext {
  readonly requestId: number;
  readonly isCurrent: () => boolean;
  readonly beginWait: () => boolean;
  readonly endWait: () => boolean;
}

export interface GuardedNavigationResult<T> {
  readonly requestId: number;
  readonly stale: boolean;
  readonly value?: T;
  readonly error?: unknown;
}

/**
 * Runs an async or sync navigation step with single-request-ID isolation and a guaranteed
 * `finally` cleanup that clears the loading spinner iff this request is still current.
 */
export async function runGuardedNavigation<T>(
  gate: NavigationGate,
  run: (ctx: GuardedNavigationContext) => Promise<T> | T,
  opts?: { wait?: boolean },
): Promise<GuardedNavigationResult<T>> {
  const requestId = gate.nextRequest();
  const ctx: GuardedNavigationContext = {
    requestId,
    isCurrent: () => gate.isCurrent(requestId),
    beginWait: () => gate.beginWait(requestId),
    endWait: () => gate.endWait(requestId),
  };

  try {
    if (opts?.wait) {
      gate.beginWait(requestId);
    }
    const value = await run(ctx);
    return { requestId, stale: !gate.isCurrent(requestId), value };
  } catch (error) {
    return { requestId, stale: !gate.isCurrent(requestId), error };
  } finally {
    gate.endWait(requestId);
  }
}

export interface FlyToTargetDescriptor {
  readonly isNationwideTarget: boolean;
  readonly destX: number;
  readonly destZ: number;
  /** True when a non-nationwide regional target still needs regional ground loaded first. */
  readonly needsRegionalGround?: boolean;
  /** True when a non-nationwide return cut (e.g. >80 km) should snap instead of arc-flying. */
  readonly forceInstantCut?: boolean;
}

export interface FlyToPreloadContext {
  readonly requestId: number;
  readonly plan: NationwideFlyToPlan;
  readonly isCancelled: () => boolean;
}

export interface FlyToTransitionContext<TNw = unknown> {
  readonly requestId: number;
  readonly plan: NationwideFlyToPlan;
  readonly preloaded: boolean;
  readonly reducedMotion: boolean;
  readonly instant: boolean;
  readonly preserveShare: boolean;
  readonly nw: TNw | null;
}

export interface FlyToCoordinatorDeps<TTarget = string, TNw = unknown> {
  readonly gate?: NavigationGate;
  readonly onAreaLoading?: (loading: boolean) => void;
  readonly resolveTarget: (target: TTarget) => FlyToTargetDescriptor;
  readonly getFromPosition: () => { readonly x: number; readonly z: number };
  readonly hasNationwide: () => boolean;
  readonly ensureNationwide: () => Promise<TNw | null>;
  readonly preloadNationwideArea: (
    nw: TNw,
    target: TTarget,
    ctx: FlyToPreloadContext,
  ) => Promise<void> | void;
  readonly ensureRegionalGround?: () => Promise<boolean>;
  readonly isShareCancelled?: () => boolean;
  readonly isReducedMotion?: () => boolean;
  readonly onStart?: (
    target: TTarget,
    meta: { readonly requestId: number; readonly preserveShare: boolean },
  ) => void;
  readonly teleport: (target: TTarget, ctx: FlyToTransitionContext<TNw>) => void;
  readonly fly: (target: TTarget, ctx: FlyToTransitionContext<TNw>) => void;
  readonly onError?: (error: unknown, target: TTarget, requestId: number) => void;
}

export interface FlyToOptions {
  readonly preserveShare?: boolean;
}

export type FlyToFailureReason =
  | 'stale'
  | 'share-cancelled'
  | 'nationwide-unavailable'
  | 'regional-unavailable'
  | 'error';

export interface FlyToOutcome<TTarget = string> {
  readonly target: TTarget;
  readonly requestId: number;
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly reason?: FlyToFailureReason;
  readonly plan: NationwideFlyToPlan;
  readonly preloaded: boolean;
  readonly preloadCount: number;
  readonly transition: FlyToTransitionKind | null;
  readonly instant: boolean;
  readonly preserveShare: boolean;
  readonly error?: unknown;
}

export interface FlyToCoordinator<TTarget = string> {
  readonly gate: NavigationGate;
  flyTo(target: TTarget, options?: FlyToOptions): Promise<FlyToOutcome<TTarget>>;
  cancel(): number;
}

/**
 * Non-recursive `flyTo` orchestrator that:
 * 1. Allocates one monotonic request ID per user action.
 * 2. Preloads nationwide DEM/city (or regional ground) AT MOST ONCE without recursing into `flyTo`.
 * 3. Guarantees `waiting` / `onAreaLoading(false)` clears cleanly in `finally` on `null` or thrown
 *    preload failures while preserving the current scene for retry.
 * 4. Ignores stale superseded requests and cancelled share-link restorations.
 * 5. Commits ONCE via `teleport` (> 60 km nationwide) or `fly` (<= 60 km, including 25–60 km).
 */
export function createFlyToCoordinator<TTarget = string, TNw = unknown>(
  deps: FlyToCoordinatorDeps<TTarget, TNw>,
): FlyToCoordinator<TTarget> {
  const gate = deps.gate ?? createNavigationGate({ onAreaLoading: deps.onAreaLoading });

  async function flyTo(
    target: TTarget,
    options: FlyToOptions = {},
  ): Promise<FlyToOutcome<TTarget>> {
    const preserveShare = Boolean(options.preserveShare);
    const requestId = gate.nextRequest();
    deps.onStart?.(target, { requestId, preserveShare });

    const desc = deps.resolveTarget(target);
    const from = deps.getFromPosition();
    const reducedMotion = Boolean(deps.isReducedMotion?.());
    const initialPlan = planNationwideFlyTo({
      fromX: from.x,
      fromZ: from.z,
      destX: desc.destX,
      destZ: desc.destZ,
      hasNationwide: deps.hasNationwide(),
      isNationwideTarget: desc.isNationwideTarget,
      alreadyPreloaded: false,
    });

    const cancellationReason = (): 'stale' | 'share-cancelled' | null => {
      if (!gate.isCurrent(requestId)) return 'stale';
      if (preserveShare && deps.isShareCancelled?.()) return 'share-cancelled';
      return null;
    };

    const isCancelled = (): boolean => cancellationReason() !== null;

    let preloadCount = 0;
    let nw: TNw | null = null;
    let activePlan = initialPlan;

    if (initialPlan.needsPreload) {
      gate.beginWait(requestId);
      try {
        nw = await deps.ensureNationwide();
        const cancelBeforePreload = cancellationReason();
        if (cancelBeforePreload) {
          return {
            target,
            requestId,
            status: 'cancelled',
            reason: cancelBeforePreload,
            plan: initialPlan,
            preloaded: false,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
          };
        }
        if (!nw) {
          return {
            target,
            requestId,
            status: 'failed',
            reason: 'nationwide-unavailable',
            plan: initialPlan,
            preloaded: false,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
          };
        }

        preloadCount += 1;
        await deps.preloadNationwideArea(nw, target, {
          requestId,
          plan: initialPlan,
          isCancelled,
        });

        const cancelAfterPreload = cancellationReason();
        if (cancelAfterPreload) {
          return {
            target,
            requestId,
            status: 'cancelled',
            reason: cancelAfterPreload,
            plan: initialPlan,
            preloaded: true,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
          };
        }

        // Re-plan once with `alreadyPreloaded: true` so preload can NEVER re-trigger.
        activePlan = planNationwideFlyTo({
          fromX: from.x,
          fromZ: from.z,
          destX: desc.destX,
          destZ: desc.destZ,
          hasNationwide: true,
          isNationwideTarget: desc.isNationwideTarget,
          alreadyPreloaded: true,
        });
      } catch (error) {
        const cancelReason = cancellationReason();
        if (cancelReason) {
          return {
            target,
            requestId,
            status: 'cancelled',
            reason: cancelReason,
            plan: initialPlan,
            preloaded: preloadCount > 0,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
            error,
          };
        }
        deps.onError?.(error, target, requestId);
        return {
          target,
          requestId,
          status: 'failed',
          reason: 'error',
          plan: initialPlan,
          preloaded: preloadCount > 0,
          preloadCount,
          transition: null,
          instant: false,
          preserveShare,
          error,
        };
      } finally {
        gate.endWait(requestId);
      }
    } else if (!desc.isNationwideTarget && desc.needsRegionalGround && deps.ensureRegionalGround) {
      gate.beginWait(requestId);
      try {
        const ready = await deps.ensureRegionalGround();
        const cancelReason = cancellationReason();
        if (cancelReason) {
          return {
            target,
            requestId,
            status: 'cancelled',
            reason: cancelReason,
            plan: initialPlan,
            preloaded: false,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
          };
        }
        if (!ready) {
          return {
            target,
            requestId,
            status: 'failed',
            reason: 'regional-unavailable',
            plan: initialPlan,
            preloaded: false,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
          };
        }
        preloadCount += 1;
      } catch (error) {
        const cancelReason = cancellationReason();
        if (cancelReason) {
          return {
            target,
            requestId,
            status: 'cancelled',
            reason: cancelReason,
            plan: initialPlan,
            preloaded: false,
            preloadCount,
            transition: null,
            instant: false,
            preserveShare,
            error,
          };
        }
        deps.onError?.(error, target, requestId);
        return {
          target,
          requestId,
          status: 'failed',
          reason: 'error',
          plan: initialPlan,
          preloaded: false,
          preloadCount,
          transition: null,
          instant: false,
          preserveShare,
          error,
        };
      } finally {
        gate.endWait(requestId);
      }
    } else {
      // Non-waiting navigation clears any spinner left by a superseded earlier wait.
      gate.endWait(requestId);
      const cancelReason = cancellationReason();
      if (cancelReason) {
        return {
          target,
          requestId,
          status: 'cancelled',
          reason: cancelReason,
          plan: initialPlan,
          preloaded: false,
          preloadCount,
          transition: null,
          instant: false,
          preserveShare,
        };
      }
    }

    const finalReducedMotion = Boolean(deps.isReducedMotion?.()) || reducedMotion;
    const transition = activePlan.transition;
    const instant =
      transition === 'teleport' || finalReducedMotion || Boolean(desc.forceInstantCut);
    const transitionCtx: FlyToTransitionContext<TNw> = {
      requestId,
      plan: activePlan,
      preloaded: preloadCount > 0,
      reducedMotion: finalReducedMotion,
      instant,
      preserveShare,
      nw,
    };

    if (transition === 'teleport') {
      deps.teleport(target, transitionCtx);
    } else {
      deps.fly(target, transitionCtx);
    }

    return {
      target,
      requestId,
      status: 'completed',
      plan: activePlan,
      preloaded: preloadCount > 0,
      preloadCount,
      transition,
      instant,
      preserveShare,
    };
  }

  return {
    gate,
    flyTo,
    cancel: () => gate.cancel(),
  };
}

// ---------------------------------------------------------------------------
// Missing-Elevation Safety (Roadmap D.2)
// ---------------------------------------------------------------------------

export type ElevationSource = 'kansai' | 'nationwide' | 'airport-ledger' | 'unloaded';

export interface GroundElevationSample {
  readonly y: number;
  readonly loaded: boolean;
  readonly source: ElevationSource;
}

export interface SafeElevationInput {
  readonly inKansai: boolean;
  readonly kansaiY: number | null | undefined;
  readonly nationwideY: number | null | undefined;
  readonly airportElevationM?: number | null | undefined;
}

const isFiniteNumber = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/**
 * Classifies ground elevation with explicit loaded/unloaded provenance so true 0 m sea level
 * stays distinguishable from unloaded mountain DEM, and airports like Hiroshima (331 m) anchor
 * cleanly to AIP ledger elevation before DEM tiles arrive.
 */
export function sampleSafeElevation(input: SafeElevationInput): GroundElevationSample {
  if (input.inKansai && isFiniteNumber(input.kansaiY)) {
    return { y: input.kansaiY, loaded: true, source: 'kansai' };
  }
  if (isFiniteNumber(input.nationwideY)) {
    return { y: input.nationwideY, loaded: true, source: 'nationwide' };
  }
  if (isFiniteNumber(input.airportElevationM)) {
    return { y: input.airportElevationM, loaded: true, source: 'airport-ledger' };
  }
  return { y: 0, loaded: false, source: 'unloaded' };
}

/**
 * Returns `true` when terrain elevation is not yet loaded and AGL is below the safe minimum
 * floor (`minSafeAglM`, default 350 m), signalling flight controllers to hold altitude instead
 * of descending into unloaded 0 m mountain terrain.
 */
export function shouldHoldLowAltitudeDescent(
  sample: GroundElevationSample,
  aglM: number,
  minSafeAglM = DEFAULT_UNLOADED_MIN_SAFE_AGL_M,
): boolean {
  if (sample.loaded) return false;
  if (!Number.isFinite(aglM)) return true;
  return aglM < minSafeAglM;
}
