import type { PhotoVantageSpec } from '../../data/livecams';
import type { HeroTrip, HeroTripPhoto } from './labels';

export type SyncPipTab = 'photo' | 'live';

export interface SyncPipState {
  readonly open: boolean;
  readonly tab: SyncPipTab;
  readonly spotId: string | null;
  readonly spotLabel: string;
  readonly vantage: PhotoVantageSpec | null;
  readonly photos: readonly HeroTripPhoto[];
  readonly photoIndex: number;
  readonly overlayOpacity: number;
}

export interface SyncPipCallbacks {
  onMatch3dView(vantage: PhotoVantageSpec): void;
  onVisibilityChange?(open: boolean): void;
  onFovLockChange?(vantage: PhotoVantageSpec | null): void;
}

export interface SyncPipController {
  setContext(ctx: {
    spotId: string | null;
    spotJa: string;
    spotEn: string;
    vantage: PhotoVantageSpec | null;
    trips: readonly HeroTrip[];
  }): void;
  open(tab?: SyncPipTab): void;
  close(): void;
  toggle(): void;
  setLanguage(lang: 'ja' | 'en'): void;
  getState(): SyncPipState;
  hasContent(): boolean;
  dispose(): void;
}

function compassLabel(deg: number, en: boolean): string {
  const dirsJa = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
  const dirsEn = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return en ? dirsEn[idx] : dirsJa[idx];
}

/**
 * Compact KUAS-styled Picture-in-Picture drawer for comparing real club photos
 * and official Kyoto livecam vantages against the live 3D simulation.
 * Zero third-party scripts/iframes load automatically; external live streams open only on explicit click.
 */
export function createSyncPipController(
  root: HTMLElement,
  overlayRoot: HTMLElement | null,
  initialLang: 'ja' | 'en',
  callbacks: SyncPipCallbacks,
): SyncPipController {
  let lang: 'ja' | 'en' = initialLang;
  let isOpen = false;
  let activeTab: SyncPipTab = 'photo';
  let spotId: string | null = null;
  let spotJa = '';
  let spotEn = '';
  let vantage: PhotoVantageSpec | null = null;
  let photos: HeroTripPhoto[] = [];
  let photoIndex = 0;
  let overlayOpacity = 0;

  const titleEl = root.querySelector<HTMLElement>('[data-sync-title]');
  const closeBtn = root.querySelector<HTMLButtonElement>('[data-sync-close]');
  const tabPhotoBtn = root.querySelector<HTMLButtonElement>('[data-sync-tab="photo"]');
  const tabLiveBtn = root.querySelector<HTMLButtonElement>('[data-sync-tab="live"]');
  const photoPane = root.querySelector<HTMLElement>('[data-sync-pane="photo"]');
  const livePane = root.querySelector<HTMLElement>('[data-sync-pane="live"]');

  const photoStage = root.querySelector<HTMLElement>('[data-sync-photo-stage]');
  const photoImg = root.querySelector<HTMLImageElement>('[data-sync-photo-img]');
  const photoCredit = root.querySelector<HTMLElement>('[data-sync-photo-credit]');
  const photoEmpty = root.querySelector<HTMLElement>('[data-sync-photo-empty]');
  const photoPrevBtn = root.querySelector<HTMLButtonElement>('[data-sync-photo-prev]');
  const photoNextBtn = root.querySelector<HTMLButtonElement>('[data-sync-photo-next]');
  const photoCounter = root.querySelector<HTMLElement>('[data-sync-photo-counter]');
  const photoNavRow = root.querySelector<HTMLElement>('[data-sync-photo-nav]');
  const tabsWrap = root.querySelector<HTMLElement>('.sync-pip-tabs');
  const overlayControl = root.querySelector<HTMLElement>('[data-sync-overlay-wrap]');
  const overlayLabel = root.querySelector<HTMLElement>('[data-sync-overlay-label]');
  const overlaySlider = root.querySelector<HTMLInputElement>('[data-sync-overlay-slider]');
  const overlayValue = root.querySelector<HTMLElement>('[data-sync-overlay-value]');

  const liveName = root.querySelector<HTMLElement>('[data-sync-live-name]');
  const liveMeta = root.querySelector<HTMLElement>('[data-sync-live-meta]');
  const liveCredit = root.querySelector<HTMLElement>('[data-sync-live-credit]');
  const liveMatchBtn = root.querySelector<HTMLButtonElement>('[data-sync-match-btn]');
  const liveOpenLink = root.querySelector<HTMLAnchorElement>('[data-sync-live-link]');
  const liveEmpty = root.querySelector<HTMLElement>('[data-sync-live-empty]');

  const overlayImg = overlayRoot?.querySelector<HTMLImageElement>('[data-sync-overlay-img]') ?? null;

  const syncOverlay = () => {
    const activePhoto = photos[photoIndex] ?? null;
    const showOverlay = isOpen && activeTab === 'photo' && Boolean(activePhoto) && overlayOpacity > 0.01;
    if (overlayRoot) {
      overlayRoot.hidden = !showOverlay;
      overlayRoot.style.opacity = showOverlay ? String(overlayOpacity) : '0';
    }
    if (overlayImg && activePhoto && overlayImg.getAttribute('src') !== activePhoto.src) {
      overlayImg.src = activePhoto.src;
      overlayImg.alt = '';
    }
    if (overlayValue) {
      overlayValue.textContent = `${Math.round(overlayOpacity * 100)}%`;
    }
    if (overlaySlider) {
      overlaySlider.value = String(Math.round(overlayOpacity * 100));
    }
  };

  const render = () => {
    const en = lang === 'en';
    root.hidden = !isOpen;
    root.setAttribute(
      'aria-label',
      en ? 'Real-world photo & livecam comparison' : '実世界写真・ライブ画角シンクロ',
    );
    closeBtn?.setAttribute(
      'aria-label',
      en ? 'Close comparison drawer' : '実世界シンクロを閉じる',
    );
    tabsWrap?.setAttribute('aria-label', en ? 'Comparison mode' : '比較モード');
    photoPrevBtn?.setAttribute('aria-label', en ? 'Previous photo' : '前の写真');
    photoNextBtn?.setAttribute('aria-label', en ? 'Next photo' : '次の写真');
    if (overlayLabel) overlayLabel.textContent = en ? '3D Overlay' : '3D透過重ね合わせ';
    if (titleEl) {
      titleEl.textContent = (en ? spotEn : spotJa) || (en ? 'Real-World Sync' : '実世界シンクロ');
    }
    if (tabPhotoBtn) {
      tabPhotoBtn.textContent = en ? `Club Photos (${photos.length})` : `部員写真 (${photos.length})`;
      tabPhotoBtn.setAttribute('aria-pressed', String(activeTab === 'photo'));
    }
    if (tabLiveBtn) {
      tabLiveBtn.textContent = vantage?.liveUrl
        ? (en ? 'Live & FOV' : 'ライブ・画角')
        : (en ? 'Lens & FOV' : '撮影画角');
      tabLiveBtn.setAttribute('aria-pressed', String(activeTab === 'live'));
    }
    if (photoPane) photoPane.hidden = activeTab !== 'photo';
    if (livePane) livePane.hidden = activeTab !== 'live';

    // Photo compare pane
    const activePhoto = photos[photoIndex] ?? null;
    if (photoStage) photoStage.hidden = !activePhoto;
    if (photoEmpty) {
      photoEmpty.hidden = Boolean(activePhoto);
      photoEmpty.textContent = en
        ? 'No published club photos for this spot yet. Switch to Lens & FOV to match the 3D framing.'
        : 'この場所の部員写真はまだ未掲載です。「ライブ・画角」タブで3D画角を再現できます。';
    }
    if (activePhoto && photoImg) {
      if (photoImg.getAttribute('src') !== activePhoto.src) photoImg.src = activePhoto.src;
      photoImg.alt = activePhoto.alt;
    }
    if (photoCredit) {
      photoCredit.textContent = activePhoto ? activePhoto.credit : '';
      photoCredit.hidden = !activePhoto || !activePhoto.credit;
    }
    if (photoNavRow) photoNavRow.hidden = photos.length <= 1;
    if (photoCounter) photoCounter.textContent = photos.length > 0 ? `${photoIndex + 1} / ${photos.length}` : '0 / 0';
    if (overlayControl) overlayControl.hidden = !activePhoto;

    // Livecam & 3D FOV pane
    const hasVantage = Boolean(vantage);
    if (liveEmpty) {
      liveEmpty.hidden = hasVantage;
      liveEmpty.textContent = en
        ? 'Select a Kyoto landmark to inspect its 3D lens cone and live vantage.'
        : '京都の名所を選ぶと3D撮影画角とライブ視点を表示します。';
    }
    if (liveName) {
      liveName.hidden = !hasVantage;
      liveName.textContent = vantage ? (en ? vantage.en : vantage.ja) : '';
    }
    if (liveMeta) {
      liveMeta.hidden = !hasVantage;
      if (vantage) {
        const dir = compassLabel(vantage.bearingDeg, en);
        const pitchSign = vantage.pitchDeg > 0 ? '+' : '';
        liveMeta.textContent = en
          ? `${vantage.focalMm}mm · ${Math.round(vantage.bearingDeg)}° ${dir} · AGL ${Math.round(vantage.aglM)}m · Pitch ${pitchSign}${Math.round(vantage.pitchDeg)}°`
          : `${vantage.focalMm}mm相当 · 方位 ${Math.round(vantage.bearingDeg)}°（${dir}）· 地上高 ${Math.round(vantage.aglM)}m · 俯仰 ${pitchSign}${Math.round(vantage.pitchDeg)}°`;
      } else {
        liveMeta.textContent = '';
      }
    }
    if (liveCredit) {
      liveCredit.hidden = !hasVantage;
      liveCredit.textContent = vantage ? (en ? vantage.creditEn : vantage.creditJa) : '';
    }
    if (liveMatchBtn) {
      liveMatchBtn.hidden = !hasVantage;
      liveMatchBtn.textContent = en ? 'Match 3D Lens View' : '3D画角を合わせる';
    }
    if (liveOpenLink) {
      const hasLive = Boolean(vantage?.liveUrl);
      liveOpenLink.hidden = !hasLive;
      if (hasLive && vantage?.liveUrl) {
        liveOpenLink.href = vantage.liveUrl;
        liveOpenLink.textContent = en
          ? `${vantage.liveLabelEn ?? 'Official Live Stream'} ↗`
          : `${vantage.liveLabelJa ?? '公式ライブ映像を開く'} ↗`;
      }
    }
    syncOverlay();
  };

  const onClose = () => controller.close();
  const onPhotoTab = () => {
    activeTab = 'photo';
    render();
  };
  const onLiveTab = () => {
    activeTab = 'live';
    render();
    if (isOpen && vantage) callbacks.onFovLockChange?.(vantage);
  };
  const onPrevPhoto = () => {
    if (photos.length <= 1) return;
    photoIndex = (photoIndex - 1 + photos.length) % photos.length;
    render();
  };
  const onNextPhoto = () => {
    if (photos.length <= 1) return;
    photoIndex = (photoIndex + 1) % photos.length;
    render();
  };
  const onOverlayInput = () => {
    if (!overlaySlider) return;
    const raw = Number(overlaySlider.value);
    overlayOpacity = Number.isFinite(raw) ? Math.max(0, Math.min(0.7, raw / 100)) : 0;
    syncOverlay();
  };
  const onMatch = () => {
    if (!vantage) return;
    callbacks.onMatch3dView(vantage);
  };

  closeBtn?.addEventListener('click', onClose);
  tabPhotoBtn?.addEventListener('click', onPhotoTab);
  tabLiveBtn?.addEventListener('click', onLiveTab);
  photoPrevBtn?.addEventListener('click', onPrevPhoto);
  photoNextBtn?.addEventListener('click', onNextPhoto);
  overlaySlider?.addEventListener('input', onOverlayInput);
  liveMatchBtn?.addEventListener('click', onMatch);

  const controller: SyncPipController = {
    setContext(ctx) {
      const changed = ctx.spotId !== spotId;
      spotId = ctx.spotId;
      spotJa = ctx.spotJa;
      spotEn = ctx.spotEn;
      vantage = ctx.vantage;
      photos = ctx.trips
        .filter((t) => !t.sample)
        .flatMap((t) => (t.photos?.length ? t.photos : t.src ? [{ src: t.src, alt: t.alt, credit: t.credit }] : []))
        .slice(0, 8);
      if (changed) {
        photoIndex = 0;
        overlayOpacity = 0;
        activeTab = photos.length > 0 ? 'photo' : 'live';
      } else if (photoIndex >= photos.length) {
        photoIndex = 0;
      }
      if (!photos.length && !vantage && isOpen) {
        controller.close();
        return;
      }
      render();
      if (isOpen) callbacks.onFovLockChange?.(vantage);
    },
    open(tab) {
      if (!photos.length && !vantage) return;
      if (tab) activeTab = tab;
      else activeTab = photos.length > 0 ? 'photo' : 'live';
      const wasOpen = isOpen;
      isOpen = true;
      render();
      if (vantage) callbacks.onFovLockChange?.(vantage);
      if (!wasOpen) callbacks.onVisibilityChange?.(true);
    },
    close() {
      const wasOpen = isOpen;
      isOpen = false;
      overlayOpacity = 0;
      render();
      callbacks.onFovLockChange?.(null);
      if (wasOpen) callbacks.onVisibilityChange?.(false);
    },
    toggle() {
      if (isOpen) controller.close();
      else controller.open();
    },
    setLanguage(nextLang) {
      lang = nextLang;
      render();
    },
    getState() {
      return {
        open: isOpen,
        tab: activeTab,
        spotId,
        spotLabel: lang === 'en' ? spotEn : spotJa,
        vantage,
        photos,
        photoIndex,
        overlayOpacity,
      };
    },
    hasContent() {
      return photos.length > 0 || Boolean(vantage);
    },
    dispose() {
      closeBtn?.removeEventListener('click', onClose);
      tabPhotoBtn?.removeEventListener('click', onPhotoTab);
      tabLiveBtn?.removeEventListener('click', onLiveTab);
      photoPrevBtn?.removeEventListener('click', onPrevPhoto);
      photoNextBtn?.removeEventListener('click', onNextPhoto);
      overlaySlider?.removeEventListener('input', onOverlayInput);
      liveMatchBtn?.removeEventListener('click', onMatch);
      isOpen = false;
      overlayOpacity = 0;
      root.hidden = true;
      if (overlayRoot) overlayRoot.hidden = true;
    },
  };

  render();
  return controller;
}
