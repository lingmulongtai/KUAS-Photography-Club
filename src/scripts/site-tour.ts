import {
  MAP_TOUR_STORAGE_KEY,
  computeStep2Placement,
  type TourRect,
  type TourViewport,
} from './hero/map-tour.ts';

export const SITE_TOUR_SESSION_KEY = 'kuas-site-tour-v1';
export const SITE_TOUR_SEEN_KEY = MAP_TOUR_STORAGE_KEY;
export const BOTTOM_SHEET_MAX_WIDTH = 599;

export type TourLang = 'ja' | 'en';
export type TourPage = 'home' | 'gallery' | 'activities';
export type TourDirection = 'next' | 'back';
export type TourStepId =
  | 'map'
  | 'explore'
  | 'activity'
  | 'gallery'
  | 'activities'
  | 'instagram'
  | 'join';

export type TourPlacementMode = 'hero-map' | 'below-target' | 'above-or-below' | 'header-cta';

export interface TourStepCopy {
  title: string;
  body: string;
  live: string;
}

export interface TourStepDef {
  readonly index: number;
  readonly number: number;
  readonly id: TourStepId;
  readonly page: TourPage;
  readonly heroStep: boolean;
  readonly targetSelectors: readonly string[];
  readonly scrollToTarget: boolean;
  readonly placement: TourPlacementMode;
  readonly copy: Record<TourLang, TourStepCopy>;
}

export interface SiteTourState {
  stepIndex: number;
  lang: TourLang;
  direction?: TourDirection;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type StepResolution =
  | { kind: 'show'; stepIndex: number }
  | { kind: 'navigate'; stepIndex: number; url: string }
  | { kind: 'done' };

export interface AnchoredPlacement {
  left: number;
  top: number;
  tailX: number;
  tailSide: 'top' | 'bottom' | 'none';
  docked: boolean;
}

export const SITE_TOUR_STEPS: readonly TourStepDef[] = [
  {
    index: 0,
    number: 1,
    id: 'map',
    page: 'home',
    heroStep: true,
    targetSelectors: [],
    scrollToTarget: false,
    placement: 'hero-map',
    copy: {
      ja: {
        title: '3Dマップの使い方',
        body: 'Google マップと同じ感覚で、京都・大阪・奈良・滋賀・兵庫を見て回れます。',
        live: 'サイトツアー 1 / 7：3Dマップの使い方。京都周辺の3Dマップを操作できます。',
      },
      en: {
        title: '3D Kyoto map',
        body: 'Explore Kyoto, Osaka, Nara, Shiga and Hyogo just like Google Maps.',
        live: 'Site tour 1 of 7: 3D Kyoto map. How to move around the 3D map.',
      },
    },
  },
  {
    index: 1,
    number: 2,
    id: 'explore',
    page: 'home',
    heroStep: true,
    targetSelectors: ['.site-header .nav', '.site-header button.menu-btn'],
    scrollToTarget: false,
    placement: 'below-target',
    copy: {
      ja: {
        title: 'メニューと自由散策',
        body: '上のメニューから各ページへ進めます。このままツアーを続けるか、3Dマップを自由に見て回ることもできます。',
        live: 'サイトツアー 2 / 7：メニューと自由散策。次へ進むか、自由に見て回れます。',
      },
      en: {
        title: 'Menu & Free Explore',
        body: 'Open site sections from the menu above, continue the tour, or jump straight into free explore.',
        live: 'Site tour 2 of 7: Menu and free explore. Continue the tour or explore the map freely.',
      },
    },
  },
  {
    index: 2,
    number: 3,
    id: 'activity',
    page: 'home',
    heroStep: false,
    targetSelectors: ['#activity'],
    scrollToTarget: true,
    placement: 'above-or-below',
    copy: {
      ja: {
        title: '最近の撮影会',
        body: '部員で出かけた撮影会の写真がここに並びます。左右にドラッグやスワイプで回して見られます。',
        live: 'サイトツアー 3 / 7：最近の撮影会。部員で出かけた撮影会の写真が並びます。',
      },
      en: {
        title: 'Recent photo outings',
        body: 'Photos from our club outings appear here. Drag or swipe left and right to spin through the reel.',
        live: 'Site tour 3 of 7: Recent photo outings. Photos from our club outings appear here.',
      },
    },
  },
  {
    index: 3,
    number: 4,
    id: 'gallery',
    page: 'gallery',
    heroStep: false,
    targetSelectors: ['.gw-wall', '[data-gallery-wall]'],
    scrollToTarget: true,
    placement: 'above-or-below',
    copy: {
      ja: {
        title: 'フォトギャラリー',
        body: '撮影会や部員の個人撮影を一覧で楽しめます。写真をタップすると拡大表示や 3D 表示も試せます。',
        live: 'サイトツアー 4 / 7：フォトギャラリー。撮影会や部員の写真を一覧で見られます。',
      },
      en: {
        title: 'Photo gallery',
        body: 'Browse photos from club outings and members’ personal shoots. Tap any photo to enlarge it or try the 3D view.',
        live: 'Site tour 4 of 7: Photo gallery. Browse photos from outings and personal shoots.',
      },
    },
  },
  {
    index: 4,
    number: 5,
    id: 'activities',
    page: 'activities',
    heroStep: false,
    targetSelectors: ['.act-list', '.act-year'],
    scrollToTarget: true,
    placement: 'above-or-below',
    copy: {
      ja: {
        title: '写真部の軌跡',
        body: 'これまでの撮影会や学園祭での展示など、写真部の歩みを年表でたどれます。',
        live: 'サイトツアー 5 / 7：写真部の軌跡。これまでの活動を年表でご覧いただけます。',
      },
      en: {
        title: 'Our club’s journey',
        body: 'Follow the club’s timeline of photo outings, campus festival exhibitions, and events.',
        live: 'Site tour 5 of 7: Our club’s journey. A timeline of club activities and exhibitions.',
      },
    },
  },
  {
    index: 5,
    number: 6,
    id: 'instagram',
    page: 'home',
    heroStep: false,
    targetSelectors: ['#instagram'],
    scrollToTarget: true,
    placement: 'above-or-below',
    copy: {
      ja: {
        title: '公式 Instagram',
        body: '最新の活動写真やお知らせを投稿しています。気になることがあれば DM から気軽に声をかけてください。',
        live: 'サイトツアー 6 / 7：公式 Instagram。最新の投稿やお問い合わせ先をご案内しています。',
      },
      en: {
        title: 'Official Instagram',
        body: 'See our latest photos and club updates here. Feel free to send us a DM anytime if you have questions.',
        live: 'Site tour 6 of 7: Official Instagram. See the club’s latest posts and updates.',
      },
    },
  },
  {
    index: 6,
    number: 7,
    id: 'join',
    page: 'home',
    heroStep: false,
    targetSelectors: ['.site-header .nav .cta', '.site-header button.menu-btn', '.hero .ctas .btn--primary'],
    scrollToTarget: false,
    placement: 'header-cta',
    copy: {
      ja: {
        title: '見学・入部のご案内',
        body: '少しでも気になったら、まずは見学からどうぞ。カメラがなくてもスマホだけで参加できます。',
        live: 'サイトツアー 7 / 7：見学・入部のご案内。見学・入部の案内や公式 Instagram を開けます。',
      },
      en: {
        title: 'Visit or join us',
        body: 'Curious about the club? Come visit a meeting first—no camera needed, a smartphone is plenty.',
        live: 'Site tour 7 of 7: Visit or join us. Open the visit guide or our official Instagram.',
      },
    },
  },
] as const;

export const SITE_TOUR_TOTAL_STEPS = SITE_TOUR_STEPS.length;

export function getTourStep(stepIndex: number): TourStepDef | null {
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= SITE_TOUR_STEPS.length) {
    return null;
  }
  return SITE_TOUR_STEPS[stepIndex];
}

export function isHeroTourStep(stepIndex: number): boolean {
  const step = getTourStep(stepIndex);
  return step ? step.heroStep : false;
}

export function formatTourProgress(stepIndex: number): string {
  const clamped = Math.max(0, Math.min(SITE_TOUR_STEPS.length - 1, Math.trunc(stepIndex)));
  return `${clamped + 1} / ${SITE_TOUR_STEPS.length}`;
}

export function tourUrlForPage(page: TourPage, lang: TourLang): string {
  const prefix = lang === 'en' ? '/en' : '';
  if (page === 'home') return lang === 'en' ? '/en/' : '/';
  if (page === 'gallery') return `${prefix}/gallery/`;
  return `${prefix}/activities/`;
}

export function tourJoinUrl(lang: TourLang): string {
  return lang === 'en' ? '/en/join/' : '/join/';
}

export function tourStepUrl(stepIndex: number, lang: TourLang): string {
  const step = getTourStep(stepIndex) ?? SITE_TOUR_STEPS[0];
  return tourUrlForPage(step.page, lang);
}

export function tourPageFromPath(pathname: string): TourPage | null {
  const clean = pathname.replace(/^\/en(?=\/|$)/, '').replace(/^\/+|\/+$/g, '');
  if (clean === '') return 'home';
  if (clean === 'gallery') return 'gallery';
  if (clean === 'activities') return 'activities';
  return null;
}

export function stepNextIndex(currentIndex: number): number | null {
  if (!Number.isInteger(currentIndex)) return null;
  const next = currentIndex + 1;
  return next >= 0 && next < SITE_TOUR_STEPS.length ? next : null;
}

export function stepPrevIndex(currentIndex: number): number | null {
  if (!Number.isInteger(currentIndex)) return null;
  const prev = currentIndex - 1;
  return prev >= 0 && prev < SITE_TOUR_STEPS.length ? prev : null;
}

/**
 * Resolve the next displayable step starting from `startIndex` in `direction`.
 * If a step on `currentPage` has no matching target element in the DOM, it is skipped
 * automatically instead of showing a broken bubble. Steps belonging to another page
 * return `{ kind: 'navigate', stepIndex, url }` so the runtime can transition there.
 */
export function resolveAvailableStep(
  startIndex: number,
  direction: TourDirection,
  currentPage: TourPage | null,
  lang: TourLang,
  hasTarget: (step: TourStepDef) => boolean,
): StepResolution {
  const delta = direction === 'back' ? -1 : 1;
  let idx = startIndex;

  while (idx >= 0 && idx < SITE_TOUR_STEPS.length) {
    const step = SITE_TOUR_STEPS[idx];
    if (step.page !== currentPage) {
      return { kind: 'navigate', stepIndex: idx, url: tourUrlForPage(step.page, lang) };
    }
    if (step.targetSelectors.length === 0 || hasTarget(step)) {
      return { kind: 'show', stepIndex: idx };
    }
    idx += delta;
  }

  return { kind: 'done' };
}

export function serializeTourState(state: SiteTourState): string {
  const payload: SiteTourState = {
    stepIndex: state.stepIndex,
    lang: state.lang,
  };
  if (state.direction === 'next' || state.direction === 'back') {
    payload.direction = state.direction;
  }
  return JSON.stringify(payload);
}

export function parseTourState(raw: string | null): SiteTourState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SiteTourState> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.stepIndex !== 'number' || !getTourStep(parsed.stepIndex)) return null;
    const lang: TourLang = parsed.lang === 'en' ? 'en' : 'ja';
    const direction: TourDirection | undefined =
      parsed.direction === 'back' ? 'back' : parsed.direction === 'next' ? 'next' : undefined;
    return direction ? { stepIndex: parsed.stepIndex, lang, direction } : { stepIndex: parsed.stepIndex, lang };
  } catch {
    return null;
  }
}

function defaultSessionStorage(): StorageLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readTourSession(storage: StorageLike | null = defaultSessionStorage()): SiteTourState | null {
  if (!storage) return null;
  try {
    return parseTourState(storage.getItem(SITE_TOUR_SESSION_KEY));
  } catch {
    return null;
  }
}

export function writeTourSession(
  state: SiteTourState,
  storage: StorageLike | null = defaultSessionStorage(),
): void {
  if (!storage || !getTourStep(state.stepIndex)) return;
  try {
    storage.setItem(SITE_TOUR_SESSION_KEY, serializeTourState(state));
  } catch {
    // Session storage may be blocked; single-page steps still work.
  }
}

export function clearTourSession(storage: StorageLike | null = defaultSessionStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(SITE_TOUR_SESSION_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function finishTourState(
  session: StorageLike | null = defaultSessionStorage(),
  local: StorageLike | null = defaultLocalStorage(),
): void {
  clearTourSession(session);
  if (!local) return;
  try {
    local.setItem(SITE_TOUR_SEEN_KEY, '1');
  } catch {
    // Ignore storage errors.
  }
}

export function skipTourState(
  session: StorageLike | null = defaultSessionStorage(),
  local: StorageLike | null = defaultLocalStorage(),
): void {
  finishTourState(session, local);
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function shouldDockBottomSheet(viewportWidth: number): boolean {
  return viewportWidth <= BOTTOM_SHEET_MAX_WIDTH;
}

/**
 * Compute viewport-clamped bubble placement for steps 2–7.
 * On narrow screens (< 600 px) docks as a bottom sheet; on wider screens anchors
 * cleanly below/above the target or floats unobtrusively over tall sections.
 */
export function computeAnchoredPlacement(
  viewport: TourViewport,
  bubble: { width: number; height: number },
  target: TourRect,
  options: { mode?: TourPlacementMode; headerBottom?: number; avoid?: TourRect | null } = {},
): AnchoredPlacement {
  const padL = Math.max(12, viewport.insetLeft ?? 0);
  const padR = Math.max(12, viewport.insetRight ?? 0);
  const padT = Math.max(12, viewport.insetTop ?? 0);
  const padB = Math.max(12, viewport.insetBottom ?? 0);

  if (shouldDockBottomSheet(viewport.width)) {
    const dockedWidth = Math.max(0, viewport.width - padL - padR);
    return {
      left: padL,
      top: Math.max(padT, viewport.height - bubble.height - padB),
      tailX: dockedWidth / 2,
      tailSide: 'none',
      docked: true,
    };
  }

  const mode = options.mode ?? 'above-or-below';
  const headerBottom = Math.max(padT, options.headerBottom ?? 72);
  const maxLeft = Math.max(padL, viewport.width - bubble.width - padR);
  const maxTop = Math.max(padT, viewport.height - bubble.height - padB);
  const tailMargin = Math.min(28, Math.max(18, bubble.width * 0.14));

  if (mode === 'below-target' || mode === 'header-cta') {
    const placed = computeStep2Placement(
      { width: viewport.width, height: viewport.height, insetLeft: padL, insetRight: padR, insetTop: padT, insetBottom: padB },
      bubble,
      target,
    );
    const extraGap = mode === 'header-cta' ? 4 : 0;
    return {
      left: placed.left,
      top: clamp(placed.top + extraGap, padT, maxTop),
      tailX: placed.tailX,
      tailSide: 'top',
      docked: false,
    };
  }

  const targetCenterX = target.left + target.width / 2;
  const targetBottom = target.top + target.height;
  const gap = 14;

  // 1. Prefer directly below the target if there is room inside the viewport.
  if (targetBottom + gap + bubble.height <= viewport.height - padB && targetBottom >= headerBottom) {
    const left = clamp(targetCenterX - bubble.width / 2, padL, maxLeft);
    const top = clamp(targetBottom + gap, headerBottom + 8, maxTop);
    const tailX = clamp(targetCenterX - left, tailMargin, Math.max(tailMargin, bubble.width - tailMargin));
    return { left, top, tailX, tailSide: 'top', docked: false };
  }

  // 2. Otherwise try directly above the target (below the sticky header).
  if (target.top - gap - bubble.height >= headerBottom + 8 && target.top <= viewport.height - padB) {
    const left = clamp(targetCenterX - bubble.width / 2, padL, maxLeft);
    const top = clamp(target.top - gap - bubble.height, headerBottom + 8, maxTop);
    const tailX = clamp(targetCenterX - left, tailMargin, Math.max(tailMargin, bubble.width - tailMargin));
    return { left, top, tailX, tailSide: 'bottom', docked: false };
  }

  // 3. Tall section filling the viewport (e.g. reel, gallery grid, timeline, Instagram):
  // float cleanly in the lower-right corner, stepping above an optional bottom-right control bar.
  let floatLeft = clamp(viewport.width - bubble.width - Math.max(padR, 24), padL, maxLeft);
  let floatTop = clamp(viewport.height - bubble.height - Math.max(padB, 24), headerBottom + 8, maxTop);
  const avoid = options.avoid;
  if (avoid && avoid.width > 0 && avoid.height > 0) {
    const overlapsAvoid =
      floatLeft < avoid.left + avoid.width &&
      floatLeft + bubble.width > avoid.left &&
      floatTop < avoid.top + avoid.height &&
      floatTop + bubble.height > avoid.top;
    if (overlapsAvoid) {
      const aboveTop = avoid.top - bubble.height - 14;
      if (aboveTop >= headerBottom + 8) {
        floatTop = aboveTop;
      } else if (avoid.left - bubble.width - 16 >= padL) {
        floatLeft = avoid.left - bubble.width - 16;
      }
    }
  }
  return {
    left: floatLeft,
    top: floatTop,
    tailX: bubble.width / 2,
    tailSide: 'none',
    docked: false,
  };
}
