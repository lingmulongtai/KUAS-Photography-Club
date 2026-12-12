import tourCssText from '../styles/site-tour.css?inline';
import { club } from '../data/club';
import {
  computeStep1Placement,
  computeStep2Placement,
  markTourSeen,
  readTourSeen,
  type TourRect,
} from './hero/map-tour';
import {
  clearTourSession,
  computeAnchoredPlacement,
  finishTourState,
  formatTourProgress,
  getTourStep,
  isHeroTourStep,
  readTourSession,
  resolveAvailableStep,
  shouldDockBottomSheet,
  skipTourState,
  stepNextIndex,
  stepPrevIndex,
  tourJoinUrl,
  tourPageFromPath,
  writeTourSession,
  type TourDirection,
  type TourLang,
  type TourStepDef,
} from './site-tour';

export interface HeroStep1Layout {
  avoid: TourRect[];
  topBandBottom: number;
  skyTop: number;
  skyBottom: number;
  skyLeft?: number;
}

export interface HeroTourHooks {
  hero: HTMLElement;
  tourEl: HTMLElement;
  card1: HTMLElement;
  card2: HTMLElement;
  getLang: () => TourLang;
  getStep1Layout: () => HeroStep1Layout;
  canAutoOpen: () => boolean;
  onBeforeOpen: () => void;
  onEnterExplore: () => void;
  onOpenChange: (open: boolean, stepIndex: number) => void;
  onInvalidateLabels: () => void;
  getRestoreFocusTarget: () => HTMLElement | null;
}

export interface HeroTourHandle {
  open: (stepIndex?: number, manual?: boolean) => void;
  openFirstVisit: () => boolean;
  close: (restoreFocus?: boolean, options?: { clearSession?: boolean; markSeen?: boolean }) => void;
  isOpen: () => boolean;
  getStepIndex: () => number;
  getActiveBubbleRect: () => DOMRect | null;
  reposition: () => void;
  setLanguage: (lang: TourLang) => void;
  onHeroScrolledOut: () => void;
  handleEscape: () => boolean;
}

function detectDocumentLang(): TourLang {
  return document.documentElement.lang === 'en' ? 'en' : 'ja';
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function visibleRect(node: Element | null, ignoreOpacity = false): TourRect | null {
  if (!node) return null;
  const cs = getComputedStyle(node);
  if (
    cs.display === 'none' ||
    cs.visibility === 'hidden' ||
    (!ignoreOpacity && parseFloat(cs.opacity) < 0.05)
  ) {
    return null;
  }
  const r = node.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function isElementAvailable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function createDynamicBubble(idPrefix: string): HTMLElement {
  const bubble = document.createElement('div');
  bubble.className = 'tour-bubble tour-bubble--page';
  bubble.dataset.tourCard = 'dynamic';
  bubble.setAttribute('role', 'dialog');
  bubble.setAttribute('aria-modal', 'false');
  bubble.setAttribute('aria-labelledby', `${idPrefix}-title`);
  bubble.hidden = true;
  bubble.innerHTML = `
    <svg class="tour-tail" viewBox="0 0 36 22" aria-hidden="true">
      <path class="tour-tail-fill" d="M2 22 L4 17 C 11 12.5, 15 6, 18 2 C 21 7, 25 12.5, 32 17 L34 22 Z" />
      <path class="tour-tail-stroke" d="M4 17 C 11 12.5, 15 6, 18 2 C 21 7, 25 12.5, 32 17" />
    </svg>
    <svg class="tour-frame" viewBox="0 0 340 210" preserveAspectRatio="none" aria-hidden="true">
      <path class="tour-paper" d="M 22 9 C 112 4, 228 11, 318 8 C 331 9, 336 22, 334 36 C 337 90, 333 142, 335 180 C 334 196, 325 203, 312 202 C 216 206, 120 199, 24 203 C 11 202, 5 192, 7 178 C 4 130, 8 82, 6 32 C 6 18, 12 10, 22 9 Z" />
      <path class="tour-sketch" d="M 26 12 C 118 8, 224 13, 315 11 C 327 12, 332 23, 331 38 C 333 92, 330 140, 331 178 C 331 192, 322 199, 309 198 C 214 201, 122 196, 26 199 C 14 198, 10 189, 11 176 C 9 128, 12 80, 10 34 C 10 21, 16 13, 26 12 Z" />
    </svg>
    <div class="tour-content">
      <div class="tour-head">
        <span class="tour-badge">
          <svg class="tour-sparkle" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path d="M8 1.5 Q8.5 7.3 14.5 8 Q8.5 8.7 8 14.5 Q7.5 8.7 1.5 8 Q7.5 7.3 8 1.5 Z" />
          </svg>
          <span class="tour-step-num" data-tour-progress></span>
        </span>
        <button type="button" class="tour-close" data-tour-close>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M3.5 3.5 Q8 8.2 12.5 12.5 M12.5 3.5 Q7.8 8.2 3.5 12.5" />
          </svg>
        </button>
      </div>
      <div class="tour-copy">
        <p class="tour-headline" id="${idPrefix}-title" data-tour-title></p>
        <svg class="tour-wave" viewBox="0 0 140 8" preserveAspectRatio="none" aria-hidden="true">
          <path d="M2 5 Q20 1.5 38 5 T74 5 T110 5 T138 4.5" />
        </svg>
        <p class="tour-body" data-tour-body></p>
      </div>
      <div class="tour-actions" data-tour-actions></div>
    </div>
  `;
  return bubble;
}

class SiteTourRuntime {
  private container: HTMLElement | null = null;
  private liveEl: HTMLElement | null = null;
  private card1: HTMLElement | null = null;
  private card2: HTMLElement | null = null;
  private dynamicCard: HTMLElement | null = null;
  private heroHooks: HeroTourHooks | null = null;
  private targetEl: HTMLElement | null = null;
  private openState = false;
  private stepIndex = 0;
  private lang: TourLang = detectDocumentLang();
  private hideTimer = 0;
  private scrollRepositionTimer = 0;
  private scrollRaf = 0;
  private suppressHeroCloseUntil = 0;
  private autoTried = false;
  private wired = false;
  private heroCardsWired = false;
  private headerObserver: MutationObserver | null = null;

  private ensureGlobalListeners(): void {
    if (this.wired) return;
    this.wired = true;

    window.addEventListener('resize', () => {
      if (!this.openState) return;
      this.reposition();
      requestAnimationFrame(() => {
        if (this.openState) this.reposition();
      });
    });

    window.addEventListener(
      'scroll',
      () => {
        if (!this.openState) return;
        if (this.scrollRaf) return;
        this.scrollRaf = requestAnimationFrame(() => {
          this.scrollRaf = 0;
          if (this.openState) this.reposition();
        });
      },
      { passive: true },
    );

    document.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      if (this.openState && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.dismiss(true, { clearSession: true, markSeen: true });
      }
    });

    document.addEventListener('home:language', () => {
      this.setLanguage(detectDocumentLang());
    });

    const siteHeader = document.querySelector<HTMLElement>('.site-header');
    if (siteHeader && typeof MutationObserver !== 'undefined') {
      this.headerObserver = new MutationObserver(() => {
        if (this.openState && isHeroTourStep(this.stepIndex) && siteHeader.classList.contains('open')) {
          this.dismiss(false, { clearSession: true, markSeen: false });
        }
      });
      this.headerObserver.observe(siteHeader, { attributes: true, attributeFilter: ['class'] });
    }
  }

  private ensureStyles(): void {
    // Home imports site-tour.css statically via KyotoHero; non-home pages inject it lazily on demand.
    if (document.querySelector('[data-map-tour]') || document.querySelector('style[data-site-tour-style]')) {
      return;
    }
    const style = document.createElement('style');
    style.dataset.siteTourStyle = '';
    style.textContent = tourCssText;
    document.head.appendChild(style);
  }

  private ensureContainer(): HTMLElement {
    this.ensureStyles();
    const existingHeroTour = document.querySelector<HTMLElement>('[data-map-tour]');
    if (existingHeroTour) {
      // Portal out of .hero's stacking context onto document.body so later isolated sections
      // (e.g. #activity ReelHero, .instagram-button, sticky header) never paint over tour bubbles.
      if (existingHeroTour.parentElement !== document.body) {
        document.body.appendChild(existingHeroTour);
      }
      this.container = existingHeroTour;
      this.liveEl = existingHeroTour.querySelector<HTMLElement>('[data-tour-live]');
      this.card1 = existingHeroTour.querySelector<HTMLElement>('[data-tour-card="1"]');
      this.card2 = existingHeroTour.querySelector<HTMLElement>('[data-tour-card="2"]');
      this.wireHeroStaticCards();
    } else if (!this.container || !document.body.contains(this.container)) {
      const aside = document.createElement('aside');
      aside.id = 'site-tour';
      aside.className = 'map-tour';
      aside.dataset.siteTour = '';
      aside.hidden = true;
      aside.setAttribute('aria-label', this.lang === 'en' ? 'Site tour' : 'サイトツアー');

      const live = document.createElement('p');
      live.className = 'visually-hidden';
      live.setAttribute('role', 'status');
      live.setAttribute('aria-live', 'polite');
      live.dataset.tourLive = '';
      aside.appendChild(live);

      document.body.appendChild(aside);
      this.container = aside;
      this.liveEl = live;
    }

    if (!this.dynamicCard || !this.container.contains(this.dynamicCard)) {
      const existing = this.container.querySelector<HTMLElement>('[data-tour-card="dynamic"]');
      this.dynamicCard = existing ?? createDynamicBubble('site-tour-step');
      if (!existing) {
        this.container.appendChild(this.dynamicCard);
      }
      const closeBtn = this.dynamicCard.querySelector<HTMLButtonElement>('[data-tour-close]');
      closeBtn?.addEventListener('click', () => this.dismiss(true, { clearSession: true, markSeen: true }));
    }

    this.ensureGlobalListeners();
    return this.container;
  }

  private wireHeroStaticCards(): void {
    if (this.heroCardsWired || !this.container) return;
    this.heroCardsWired = true;

    const card1Next = this.card1?.querySelector<HTMLButtonElement>('[data-tour-next]');
    card1Next?.addEventListener('click', () => this.goNext(true));

    const card2Next = this.card2?.querySelector<HTMLButtonElement>('[data-tour-next]');
    card2Next?.addEventListener('click', () => this.goNext(true));

    const card2Back = this.card2?.querySelector<HTMLButtonElement>('[data-tour-back]');
    card2Back?.addEventListener('click', () => this.goBack(true));

    const card2Explore = this.card2?.querySelector<HTMLButtonElement>('[data-tour-start]');
    card2Explore?.addEventListener('click', () => {
      skipTourState();
      this.dismiss(false, { clearSession: true, markSeen: true });
      this.heroHooks?.onEnterExplore();
    });

    const closeAndSkip = Array.from(
      this.container.querySelectorAll<HTMLButtonElement>('[data-tour-card="1"] [data-tour-skip], [data-tour-card="1"] [data-tour-close], [data-tour-card="2"] [data-tour-skip], [data-tour-card="2"] [data-tour-close]'),
    );
    for (const btn of closeAndSkip) {
      btn.addEventListener('click', () => this.dismiss(true, { clearSession: true, markSeen: true }));
    }
  }

  connectHero(hooks: HeroTourHooks): HeroTourHandle {
    this.heroHooks = hooks;
    this.lang = hooks.getLang();
    this.container = hooks.tourEl;
    this.card1 = hooks.card1;
    this.card2 = hooks.card2;
    this.liveEl = hooks.tourEl.querySelector<HTMLElement>('[data-tour-live]');
    this.ensureContainer();

    if (this.openState) {
      hooks.onOpenChange(true, this.stepIndex);
      this.reposition();
    }

    return {
      open: (stepIndex = 0, manual = false) => this.open(stepIndex, manual, 'next', manual),
      openFirstVisit: () => this.openFirstVisit(),
      close: (restoreFocus = false, options = {}) => this.dismiss(restoreFocus, options),
      isOpen: () => this.openState,
      getStepIndex: () => this.stepIndex,
      getActiveBubbleRect: () => this.getActiveBubbleRect(),
      reposition: () => this.reposition(),
      setLanguage: (lang: TourLang) => this.setLanguage(lang),
      onHeroScrolledOut: () => this.onHeroScrolledOut(),
      handleEscape: () => {
        if (!this.openState) return false;
        this.dismiss(true, { clearSession: true, markSeen: true });
        return true;
      },
    };
  }

  bootFromSession(): void {
    const saved = readTourSession();
    if (!saved) return;

    const currentPage = tourPageFromPath(location.pathname);
    const step = getTourStep(saved.stepIndex);
    if (!step || !currentPage || currentPage !== step.page) {
      clearTourSession();
      return;
    }

    this.lang = detectDocumentLang();
    this.ensureContainer();
    const direction = saved.direction ?? 'next';
    this.open(saved.stepIndex, true, direction, true);
  }

  openFirstVisit(): boolean {
    if (this.autoTried || this.openState) return false;
    if (readTourSession()) {
      this.autoTried = true;
      return false;
    }
    if (!this.heroHooks || !this.heroHooks.canAutoOpen()) return false;
    this.autoTried = true;
    if (readTourSeen()) return false;
    markTourSeen();
    const idleFocus =
      !document.activeElement ||
      document.activeElement === document.body ||
      document.activeElement === document.documentElement;
    this.open(0, idleFocus, 'next', false);
    return true;
  }

  open(
    requestedIndex: number,
    focusPrimary: boolean,
    direction: TourDirection = 'next',
    persistSession = true,
  ): void {
    const currentPage = tourPageFromPath(location.pathname);
    const resolution = resolveAvailableStep(
      requestedIndex,
      direction,
      currentPage,
      this.lang,
      (step) => this.findStepTarget(step) !== null,
    );

    if (resolution.kind === 'done') {
      finishTourState();
      this.dismiss(false, { clearSession: true, markSeen: true });
      return;
    }

    if (resolution.kind === 'navigate') {
      writeTourSession({ stepIndex: resolution.stepIndex, lang: this.lang, direction });
      location.assign(resolution.url);
      return;
    }

    const stepIndex = resolution.stepIndex;
    const step = getTourStep(stepIndex);
    if (!step) return;

    const wasOpen = this.openState;
    const prevStepIndex = this.stepIndex;

    if (isHeroTourStep(stepIndex) && this.heroHooks) {
      this.heroHooks.onBeforeOpen();
    }

    const container = this.ensureContainer();
    clearTimeout(this.hideTimer);
    this.hideTimer = 0;
    clearTimeout(this.scrollRepositionTimer);
    this.scrollRepositionTimer = 0;

    this.openState = true;
    this.stepIndex = stepIndex;
    document.documentElement.classList.add('is-site-tour-open');

    if (persistSession || stepIndex > 0) {
      writeTourSession({ stepIndex, lang: this.lang, direction });
    }

    // Returning from a scrolled home section (step 3) back to the hero (step 2):
    // smoothly return to top and suppress the hero scroll-out close until settled.
    if (wasOpen && !isHeroTourStep(prevStepIndex) && isHeroTourStep(stepIndex)) {
      this.suppressHeroCloseUntil = performance.now() + 950;
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    }

    container.hidden = false;
    container.dataset.step = String(step.number);
    this.heroHooks?.hero.classList.toggle('is-tour-step-2', stepIndex === 1 || stepIndex === 6);

    this.renderCurrentStep(step, focusPrimary);
    this.heroHooks?.onOpenChange(true, stepIndex);

    // Flush layout before adding .is-shown so the CSS entrance transition runs reliably even if rAF is throttled.
    void container.offsetWidth;
    this.reposition();
    container.classList.add('is-shown');
    requestAnimationFrame(() => {
      if (this.openState) this.reposition();
    });
  }

  private renderCurrentStep(step: TourStepDef, focusPrimary: boolean): void {
    const useHeroCard1 = step.index === 0 && Boolean(this.card1);
    const useHeroCard2 = step.index === 1 && Boolean(this.card2);

    if (this.card1) this.card1.hidden = !useHeroCard1;
    if (this.card2) this.card2.hidden = !useHeroCard2;
    if (this.dynamicCard) this.dynamicCard.hidden = useHeroCard1 || useHeroCard2;

    if (useHeroCard1 && this.card1) {
      const badge = this.card1.querySelector<HTMLElement>('.tour-step-num');
      if (badge) badge.textContent = formatTourProgress(0);
    } else if (useHeroCard2 && this.card2) {
      const badge = this.card2.querySelector<HTMLElement>('.tour-step-num');
      if (badge) badge.textContent = formatTourProgress(1);
    } else if (this.dynamicCard) {
      this.populateDynamicCard(step);
    }

    this.scrollTargetIfNeeded(step);
    this.reposition();
    this.announce(step);

    if (focusPrimary) {
      this.focusPrimaryControl(step);
    }
  }

  private populateDynamicCard(step: TourStepDef): void {
    if (!this.dynamicCard) return;
    const en = this.lang === 'en';
    const copy = step.copy[this.lang];
    const isFinish = step.id === 'join';

    this.dynamicCard.classList.toggle('tour-bubble--finish', isFinish);
    this.dynamicCard.classList.toggle('tour-bubble--page', !isFinish);

    const progress = this.dynamicCard.querySelector<HTMLElement>('[data-tour-progress]');
    if (progress) progress.textContent = formatTourProgress(step.index);

    const closeBtn = this.dynamicCard.querySelector<HTMLButtonElement>('[data-tour-close]');
    if (closeBtn) {
      closeBtn.setAttribute('aria-label', en ? 'Close tour' : 'ツアーを閉じる');
    }

    const titleEl = this.dynamicCard.querySelector<HTMLElement>('[data-tour-title]');
    if (titleEl) titleEl.textContent = copy.title;

    const bodyEl = this.dynamicCard.querySelector<HTMLElement>('[data-tour-body]');
    if (bodyEl) bodyEl.textContent = copy.body;

    const actions = this.dynamicCard.querySelector<HTMLElement>('[data-tour-actions]');
    if (!actions) return;
    actions.classList.toggle('tour-actions--finish', isFinish);
    actions.textContent = '';

    if (isFinish) {
      const joinLink = document.createElement('a');
      joinLink.className = 'tour-btn tour-btn--primary';
      joinLink.href = tourJoinUrl(this.lang);
      joinLink.dataset.tourPrimary = '';
      joinLink.innerHTML = `${en ? 'Visit &amp; join guide' : '見学・入部の案内を見る'} <span aria-hidden="true">→</span>`;
      joinLink.addEventListener('click', () => {
        finishTourState();
        this.clearTarget();
        document.documentElement.classList.remove('is-site-tour-open');
      });
      actions.appendChild(joinLink);

      const igLink = document.createElement('a');
      igLink.className = 'tour-btn tour-btn--secondary';
      igLink.href = club.instagram.url;
      igLink.target = '_blank';
      igLink.rel = 'noopener noreferrer';
      igLink.innerHTML = `${en ? 'Open Instagram' : 'Instagram を見る'} <span aria-hidden="true">↗</span>`;
      actions.appendChild(igLink);

      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'tour-btn tour-btn--quiet';
      backBtn.dataset.tourBack = '';
      backBtn.innerHTML = `<span aria-hidden="true">←</span> ${en ? 'Back' : '戻る'}`;
      backBtn.addEventListener('click', () => this.goBack(true));
      actions.appendChild(backBtn);

      const finishBtn = document.createElement('button');
      finishBtn.type = 'button';
      finishBtn.className = 'tour-btn tour-btn--quiet';
      finishBtn.dataset.tourFinish = '';
      finishBtn.textContent = en ? 'Finish tour' : 'ツアーを終える';
      finishBtn.addEventListener('click', () => this.dismiss(true, { clearSession: true, markSeen: true }));
      actions.appendChild(finishBtn);
    } else {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'tour-btn tour-btn--primary';
      nextBtn.dataset.tourPrimary = '';
      nextBtn.dataset.tourNext = '';
      nextBtn.innerHTML = `${en ? 'Next' : '次へ'} <span aria-hidden="true">→</span>`;
      nextBtn.addEventListener('click', () => this.goNext(true));
      actions.appendChild(nextBtn);

      if (step.index > 0) {
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'tour-btn tour-btn--quiet';
        backBtn.dataset.tourBack = '';
        backBtn.innerHTML = `<span aria-hidden="true">←</span> ${en ? 'Back' : '戻る'}`;
        backBtn.addEventListener('click', () => this.goBack(true));
        actions.appendChild(backBtn);
      }

      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = 'tour-btn tour-btn--quiet';
      skipBtn.dataset.tourSkip = '';
      skipBtn.textContent = en ? 'Skip' : 'スキップ';
      skipBtn.addEventListener('click', () => this.dismiss(true, { clearSession: true, markSeen: true }));
      actions.appendChild(skipBtn);
    }
  }

  private scrollTargetIfNeeded(step: TourStepDef): void {
    if (!step.scrollToTarget) return;
    const target = this.findStepTarget(step);
    if (!target) return;

    this.setTarget(target);
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'instant' : 'smooth';
    const narrow = shouldDockBottomSheet(window.innerWidth);
    const block: ScrollLogicalPosition =
      narrow || step.id === 'gallery' || step.id === 'activities' ? 'start' : 'center';
    target.scrollIntoView({ behavior, block });

    clearTimeout(this.scrollRepositionTimer);
    this.scrollRepositionTimer = window.setTimeout(() => {
      if (this.openState) this.reposition();
    }, prefersReducedMotion() ? 0 : 420);
  }

  private findStepTarget(step: TourStepDef): HTMLElement | null {
    if (step.index === 1) {
      return this.resolveStep2Target().el;
    }
    if (step.id === 'join') {
      return this.resolveHeaderCtaTarget().el;
    }
    for (const selector of step.targetSelectors) {
      const candidate = document.querySelector<HTMLElement>(selector);
      if (isElementAvailable(candidate)) return candidate;
    }
    return null;
  }

  private resolveStep2Target(): { el: HTMLElement | null; rect: TourRect } {
    const siteHeader = document.querySelector<HTMLElement>('.site-header');
    const headerNav = siteHeader?.querySelector<HTMLElement>('.nav') ?? null;
    const headerMenuBtn = siteHeader?.querySelector<HTMLButtonElement>('button.menu-btn') ?? null;
    const compactHeader = window.matchMedia('(max-width: 1120px)').matches;
    const menuRect = visibleRect(headerMenuBtn, true);
    if (headerMenuBtn && menuRect && (compactHeader || getComputedStyle(headerMenuBtn).display !== 'none')) {
      return { el: headerMenuBtn, rect: menuRect };
    }
    const navRect = !compactHeader ? visibleRect(headerNav) : null;
    if (headerNav && navRect) return { el: headerNav, rect: navRect };
    return {
      el: null,
      rect: { left: Math.max(12, window.innerWidth - 64), top: 12, width: 48, height: 48 },
    };
  }

  private resolveHeaderCtaTarget(): { el: HTMLElement | null; rect: TourRect } {
    const siteHeader = document.querySelector<HTMLElement>('.site-header');
    const headerCta = siteHeader?.querySelector<HTMLElement>('.nav .cta') ?? null;
    const headerMenuBtn = siteHeader?.querySelector<HTMLButtonElement>('button.menu-btn') ?? null;
    const compactHeader = window.matchMedia('(max-width: 1120px)').matches;

    if (!compactHeader && headerCta) {
      const ctaRect = visibleRect(headerCta);
      if (ctaRect) return { el: headerCta, rect: ctaRect };
    }
    if (headerMenuBtn) {
      const menuRect = visibleRect(headerMenuBtn, true);
      if (menuRect) return { el: headerMenuBtn, rect: menuRect };
    }
    const heroCta = document.querySelector<HTMLElement>('.hero .ctas .btn--primary');
    const heroCtaRect = visibleRect(heroCta);
    if (heroCta && heroCtaRect) return { el: heroCta, rect: heroCtaRect };

    return {
      el: null,
      rect: { left: Math.max(12, window.innerWidth - 150), top: 12, width: 130, height: 42 },
    };
  }

  private clearTarget(): void {
    if (this.targetEl) {
      this.targetEl.classList.remove('is-tour-target');
      this.targetEl = null;
    }
  }

  private setTarget(el: HTMLElement | null): void {
    if (this.targetEl === el) return;
    this.clearTarget();
    this.targetEl = el;
    this.targetEl?.classList.add('is-tour-target');
  }

  private getActiveBubble(): HTMLElement | null {
    if (!this.openState) return null;
    if (this.stepIndex === 0 && this.card1 && !this.card1.hidden) return this.card1;
    if (this.stepIndex === 1 && this.card2 && !this.card2.hidden) return this.card2;
    if (this.dynamicCard && !this.dynamicCard.hidden) return this.dynamicCard;
    return null;
  }

  getActiveBubbleRect(): DOMRect | null {
    const active = this.getActiveBubble();
    return active ? active.getBoundingClientRect() : null;
  }

  reposition(): void {
    if (!this.openState) return;
    const step = getTourStep(this.stepIndex);
    if (!step) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const docked = shouldDockBottomSheet(vw);
    const siteHeader = document.querySelector<HTMLElement>('.site-header');
    const headerR = visibleRect(siteHeader, true);
    const headerBottom = headerR ? headerR.top + headerR.height : 72;

    if (step.index === 0 && this.card1 && !this.card1.hidden) {
      this.clearTarget();
      this.card1.classList.toggle('is-docked', docked);
      if (docked) {
        this.card1.style.removeProperty('--tour-left');
        this.card1.style.removeProperty('--tour-top');
      } else {
        const bw = this.card1.offsetWidth || Math.min(432, vw - 24);
        const bh = this.card1.offsetHeight || 220;
        const layout = this.heroHooks?.getStep1Layout();
        const placed = computeStep1Placement(
          { width: vw, height: vh, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
          { width: bw, height: bh },
          layout?.avoid ?? [],
          layout
            ? {
                topBandBottom: layout.topBandBottom,
                skyTop: layout.skyTop,
                skyBottom: layout.skyBottom,
                skyLeft: layout.skyLeft,
              }
            : { topBandBottom: headerBottom },
        );
        this.card1.style.setProperty('--tour-left', `${Math.round(placed.left)}px`);
        this.card1.style.setProperty('--tour-top', `${Math.round(placed.top)}px`);
      }
      this.heroHooks?.onInvalidateLabels();
      return;
    }

    if (step.index === 1 && this.card2 && !this.card2.hidden) {
      const { el, rect } = this.resolveStep2Target();
      this.setTarget(el);
      this.card2.classList.toggle('is-docked', docked);
      if (docked) {
        this.card2.dataset.tailSide = 'none';
        this.card2.style.removeProperty('--tour-left');
        this.card2.style.removeProperty('--tour-top');
      } else {
        this.card2.dataset.tailSide = 'top';
        const bw = this.card2.offsetWidth || Math.min(372, vw - 24);
        const bh = this.card2.offsetHeight || 200;
        const placed = computeStep2Placement(
          { width: vw, height: vh, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
          { width: bw, height: bh },
          rect,
        );
        this.card2.style.setProperty('--tour-left', `${Math.round(placed.left)}px`);
        this.card2.style.setProperty('--tour-top', `${Math.round(placed.top)}px`);
        this.card2.style.setProperty('--tour-tail-x', `${Math.round(placed.tailX)}px`);
      }
      this.heroHooks?.onInvalidateLabels();
      return;
    }

    if (!this.dynamicCard || this.dynamicCard.hidden) return;

    const targetInfo =
      step.id === 'join'
        ? this.resolveHeaderCtaTarget()
        : (() => {
            const el = this.findStepTarget(step);
            const rect = visibleRect(el, true) ?? { left: 16, top: headerBottom + 12, width: vw - 32, height: 320 };
            return { el, rect };
          })();

    this.setTarget(targetInfo.el);
    this.dynamicCard.classList.toggle('is-docked', docked);

    if (docked) {
      this.dynamicCard.dataset.tailSide = 'none';
      this.dynamicCard.style.removeProperty('--tour-left');
      this.dynamicCard.style.removeProperty('--tour-top');
      this.dynamicCard.style.removeProperty('--tour-tail-x');
    } else {
      const bw = this.dynamicCard.offsetWidth || Math.min(380, vw - 24);
      const bh = this.dynamicCard.offsetHeight || 210;
      const avoidRect =
        step.id === 'activity'
          ? visibleRect(document.querySelector('#activity .controls'), true)
          : null;
      const placed = computeAnchoredPlacement(
        { width: vw, height: vh, insetTop: 12, insetRight: 12, insetBottom: 12, insetLeft: 12 },
        { width: bw, height: bh },
        targetInfo.rect,
        { mode: step.placement, headerBottom, avoid: avoidRect },
      );
      this.dynamicCard.dataset.tailSide = placed.tailSide;
      this.dynamicCard.style.setProperty('--tour-left', `${Math.round(placed.left)}px`);
      this.dynamicCard.style.setProperty('--tour-top', `${Math.round(placed.top)}px`);
      this.dynamicCard.style.setProperty('--tour-tail-x', `${Math.round(placed.tailX)}px`);
    }

    this.heroHooks?.onInvalidateLabels();
  }

  private announce(step: TourStepDef): void {
    if (!this.liveEl) return;
    const message = step.copy[this.lang].live;
    this.liveEl.textContent = '';
    window.setTimeout(() => {
      if (this.liveEl && this.openState) {
        this.liveEl.textContent = message;
      }
    }, 30);
  }

  private focusPrimaryControl(step: TourStepDef): void {
    let primary: HTMLElement | null = null;
    if (step.index === 0 && this.card1) {
      primary = this.card1.querySelector<HTMLElement>('[data-tour-next]');
    } else if (step.index === 1 && this.card2) {
      primary = this.card2.querySelector<HTMLElement>('[data-tour-next]');
    } else if (this.dynamicCard) {
      primary = this.dynamicCard.querySelector<HTMLElement>('[data-tour-primary]');
    }
    primary?.focus({ preventScroll: true });
  }

  private goNext(focusPrimary: boolean): void {
    const next = stepNextIndex(this.stepIndex);
    if (next === null) {
      finishTourState();
      this.dismiss(true, { clearSession: true, markSeen: true });
      return;
    }
    this.open(next, focusPrimary, 'next', true);
  }

  private goBack(focusPrimary: boolean): void {
    const prev = stepPrevIndex(this.stepIndex);
    if (prev === null) return;
    this.open(prev, focusPrimary, 'back', true);
  }

  setLanguage(lang: TourLang): void {
    this.lang = lang;
    if (this.container && !this.heroHooks) {
      this.container.setAttribute('aria-label', lang === 'en' ? 'Site tour' : 'サイトツアー');
    }
    if (!this.openState) return;
    const step = getTourStep(this.stepIndex);
    if (!step) return;
    if (readTourSession()) {
      writeTourSession({ stepIndex: this.stepIndex, lang });
    }
    if (step.index >= 2 && this.dynamicCard) {
      this.populateDynamicCard(step);
    }
    this.announce(step);
    requestAnimationFrame(() => this.reposition());
  }

  onHeroScrolledOut(): void {
    if (!this.openState) return;
    if (!isHeroTourStep(this.stepIndex)) return;
    if (performance.now() < this.suppressHeroCloseUntil) return;
    this.dismiss(false, { clearSession: true, markSeen: false });
  }

  dismiss(
    restoreFocus = false,
    options: { clearSession?: boolean; markSeen?: boolean } = {},
  ): void {
    const { clearSession = true, markSeen = false } = options;
    if (markSeen) skipTourState();
    else if (clearSession) clearTourSession();

    if (!this.openState || !this.container) return;

    const hadFocus = Boolean(this.container.contains(document.activeElement));
    this.openState = false;
    document.documentElement.classList.remove('is-site-tour-open');
    this.heroHooks?.hero.classList.remove('is-tour-step-2');
    this.clearTarget();
    this.container.classList.remove('is-shown');
    if (this.liveEl) this.liveEl.textContent = '';
    clearTimeout(this.scrollRepositionTimer);
    this.scrollRepositionTimer = 0;

    this.heroHooks?.onOpenChange(false, this.stepIndex);

    clearTimeout(this.hideTimer);
    const hideAll = () => {
      if (this.openState || !this.container) return;
      this.container.hidden = true;
      if (this.card1) this.card1.hidden = true;
      if (this.card2) this.card2.hidden = true;
      if (this.dynamicCard) this.dynamicCard.hidden = true;
    };

    if (prefersReducedMotion()) {
      hideAll();
    } else {
      this.hideTimer = window.setTimeout(hideAll, 280);
    }

    if (restoreFocus || hadFocus) {
      const target = this.heroHooks?.getRestoreFocusTarget();
      if (target && !target.hidden && !(target as HTMLButtonElement).disabled) {
        target.focus({ preventScroll: true });
      }
    }

    this.heroHooks?.onInvalidateLabels();
  }
}

let runtimeSingleton: SiteTourRuntime | null = null;

function getRuntime(): SiteTourRuntime {
  runtimeSingleton ??= new SiteTourRuntime();
  return runtimeSingleton;
}

export function connectHeroTour(hooks: HeroTourHooks): HeroTourHandle {
  return getRuntime().connectHero(hooks);
}

export function bootSiteTourFromSession(): void {
  getRuntime().bootFromSession();
}
