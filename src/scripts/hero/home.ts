import type { HeroMode, HeroStatus, HeroTelemetry, HeroView } from './scene';
import { detectHeroQuality, parseQualityPreset, QUALITY_PRESET_KEY, type QualityPreset } from './adaptive-quality';
import { createLook, kelvin, lookAt, phaseName } from './palette';
import { compassPoint, jstDateFromYMD, jstMinutes, jstParts, moonPhaseName, moonPosition, moonTimes, sunPosition } from './astro';
import { createSkyTime, wrapDay } from './sky-time';
import { mountGlassRefraction } from './glisse-refraction';
import { createExploreButtons } from './explore-touch';
import { enhanceSelect } from './custom-select';
import type { AltitudePreset } from './free-explore';
import { BIRD_SPEED_DEFAULT, clampBirdSpeed } from './bird-flight';
import { computeStep1Placement, computeStep2Placement, markTourSeen, readTourSeen, type TourRect } from './map-tour';
import { SPOTS, type SpotId } from '../../data/spots';
import { REGIONAL_PLACES, EXTRA_LANDMARKS, PANORAMA_VIEWS, VIEWS, spotDestination } from './views';
import type { ViewShareState } from './view-share';
import type { CinemaCut } from './cinema-mode';
import type { HeroTrip } from './labels';
import type {Season} from './seasons';
import type { LiveKyotoWeather } from '../../lib/jma-weather';
import type { RideSeat, RideSnapshot } from './ride-mode';
import type { SpaceMouseCap, SpaceMouseStatus } from './spacemouse-input';
import { DEFAULT_SPACEMOUSE_SETTINGS, type SpaceMouseSettings } from './spacemouse-camera';
import { canConnectDriverWithoutPrompt } from './spacemouse-navlib';
import { toLocal } from './geo';
import { mountMinimap, type MinimapController } from './minimap';

const RIDE_SPEEDS = [0.5, 1, 2, 4] as const;
const RIDE_UI_ENABLED = false;

interface SceneDriver {
  mountStage: typeof import('../gl/stage').mountStage;
  createHero: typeof import('./scene').createHero;
}

export async function startHome(driver?: SceneDriver) {
  const stage = document.querySelector<HTMLElement>('.stage[data-demo="hero"]');
  const hero = stage?.closest<HTMLElement>('.hero');
  if (!stage || !hero) return;
  let en = hero.dataset.lang === 'en';
  const hasShareHash = location.hash.startsWith('#v=');
  const initialShare: ViewShareState | null = hasShareHash
    ? (await import('./view-share')).decodeViewHash(location.hash)
    : null;
  if (hasShareHash && typeof history !== 'undefined') {
    history.replaceState(history.state, '', location.pathname + location.search);
  }
  const framePanel = hero.querySelector<HTMLElement>('[data-frame-panel]')!;
  let onFrameSubmitted: (() => void) | undefined;
  let stopFramePanel: (() => void) | undefined;
  const toggleFramePanel = async () => {
    framePanel.hidden = !framePanel.hidden;
    if (framePanel.hidden) {
      stopFramePanel?.();
      stopFramePanel = undefined;
      return;
    }
    try {
      const { observeFramePanel } = await import('./frame-panel');
      if (!framePanel.hidden && !stopFramePanel) {
        stopFramePanel = observeFramePanel(framePanel, stage, frame => { onFrameSubmitted = frame; });
      }
    } catch (error) {
      framePanel.hidden = true;
      console.warn('Frame statistics unavailable', error);
    }
  };
  framePanel.querySelector('[data-frame-close]')!.addEventListener('click', toggleFramePanel);
  document.addEventListener('keydown', event => {
    if (event.code !== 'KeyP' || !event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
        event.repeat || event.isComposing || event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
    event.preventDefault();
    void toggleFramePanel();
  });
  if (new URLSearchParams(location.search).get('fps') === '1') void toggleFramePanel();
  const out = {
    status: hero.querySelector('[data-status]'),
    clock: hero.querySelector<HTMLElement>('[data-clock]'),
    clockMini: hero.querySelector('[data-clock-mini]'),
    phase: hero.querySelector('[data-phase]'),
    solar: hero.querySelector('[data-solar-info]'),
    moon: hero.querySelector('[data-moon]'),
    moonTimes: hero.querySelector('[data-moon-times]'),
  };
  let selectedYmd: { year: number; month: number; day: number } | null = (() => {
    const m = initialShare?.d ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(initialShare.d) : null;
    return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
  })();
  const activeYmd = () => selectedYmd ?? jstParts(new Date());
  const activeRefDate = () => {
    const { year, month, day } = activeYmd();
    return jstDateFromYMD(year, month, day, 720);
  };
  const formatYmd = (d: { year: number; month: number; day: number }) =>
    `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
  // moonrise and moonset for active JST date, worked out once per day selection
  let moonDay = '';
  let moonDayText = '';
  const moonTimesText = () => {
    const ref = activeRefDate();
    const { year, month, day } = activeYmd();
    const key = `${year}-${month}-${day}-${en}`;
    if (key !== moonDay) {
      moonDay = key;
      const { rise, set } = moonTimes(ref);
      const t = (m: number) => (Number.isNaN(m) ? '—' : hhmm(m));
      moonDayText = en ? `Moonrise ${t(rise)} · set ${t(set)}` : `月の出 ${t(rise)}・月の入り ${t(set)}`;
    }
    return moonDayText;
  };
  const card = hero.querySelector<HTMLElement>('.campus-card')!;
  const back = card.querySelector<HTMLButtonElement>('.back')!;
  const spotCard = hero.querySelector<HTMLElement>('[data-spot-card]')!;
  const spotBack = spotCard.querySelector<HTMLButtonElement>('[data-spot-back]')!;
  const spotMore = spotCard.querySelector<HTMLAnchorElement>('[data-spot-more]')!;
  const spotMoreLabel = spotCard.querySelector<HTMLElement>('[data-spot-more-label]')!;
  const spotEdge = spotCard.querySelector<HTMLElement>('[data-spot-edge]')!;
  const spotTitle = spotCard.querySelector<HTMLElement>('[data-spot-title]')!;
  const spotMeta = spotCard.querySelector<HTMLElement>('[data-spot-meta]')!;
  const spotThumbs = spotCard.querySelector<HTMLElement>('[data-spot-thumbs]')!;
  let currentAtSpot = false;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const cameraButton = hero.querySelector<HTMLButtonElement>('.camera-motion')!;
  let qualityPreset: QualityPreset = 'auto';
  try { qualityPreset = parseQualityPreset(localStorage.getItem(QUALITY_PRESET_KEY)); } catch { /* Storage is optional. */ }
  const qualityLabel = hero.querySelector<HTMLElement>('[data-quality-label]');
  const qualityGroup = hero.querySelector<HTMLElement>('.sky-quality-pills');
  const qualityButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-quality-preset]'));
  const syncQualityUi = () => {
    if (qualityLabel) qualityLabel.textContent = en ? 'Quality' : '画質';
    qualityGroup?.setAttribute('aria-label', en ? 'Rendering quality' : '画質設定');
    const labels: Record<QualityPreset, string> = en
      ? { auto: 'Auto', light: 'Light', standard: 'Standard', high: 'High' }
      : { auto: '自動', light: '軽量', standard: '標準', high: '高画質' };
    for (const btn of qualityButtons) {
      const preset = parseQualityPreset(btn.dataset.qualityPreset);
      btn.textContent = labels[preset];
      btn.setAttribute('aria-pressed', String(preset === qualityPreset));
    }
  };
  syncQualityUi();
  const applyQualityPreset = (next: QualityPreset) => {
    qualityPreset = parseQualityPreset(next);
    syncQualityUi();
    try {
      if (qualityPreset === 'auto') localStorage.removeItem(QUALITY_PRESET_KEY);
      else localStorage.setItem(QUALITY_PRESET_KEY, qualityPreset);
    } catch { /* Preference still applies to this visit. */ }
    demo?.setQualityPreset(qualityPreset);
  };
  qualityButtons.forEach((btn) => btn.addEventListener('click', () => applyQualityPreset(parseQualityPreset(btn.dataset.qualityPreset))));
  const pauseKey = 'kuas-camera-paused';
  let cameraPaused = false;
  try { cameraPaused = localStorage.getItem(pauseKey) === '1'; } catch { /* Storage is optional. */ }
  function updateCameraButton() {
    const label = cameraPaused ? cameraButton.dataset.resume! : cameraButton.dataset.pause!;
    cameraButton.classList.toggle('is-paused', cameraPaused);
    cameraButton.title = label;
    cameraButton.setAttribute('aria-label', label);
  }
  updateCameraButton();
  cameraButton.addEventListener('click', () => {
    cameraPaused = !cameraPaused;
    updateCameraButton();
    try {
      if (cameraPaused) localStorage.setItem(pauseKey, '1');
      else localStorage.removeItem(pauseKey);
    } catch { /* The preference still applies to this visit. */ }
  });
  const exploreGuide=hero.querySelector<HTMLElement>('.explore-guide')!;
  const exploreHelp=hero.querySelector<HTMLButtonElement>('.explore-help')!;
  const exploreGuideTourBtn=hero.querySelector<HTMLButtonElement>('[data-tour-reopen]');
  const mobileExplore=matchMedia('(max-width: 900px)');
  let exploreGuideOpen = false;
  let tourOpen = false;
  const updateExploreGuide = () => {
    const exploring = hero.classList.contains('is-exploring');
    const visible = exploring && exploreGuideOpen;
    exploreGuide.hidden = !visible;
    exploreHelp.hidden = hero.classList.contains('no-3d');
    exploreHelp.textContent = en ? 'Guide' : '使い方';
    exploreHelp.setAttribute('aria-controls', exploring ? 'explore-guide' : 'map-tour');
    exploreHelp.setAttribute('aria-expanded', String(exploring ? visible : tourOpen));
    if (visible) stage.setAttribute('aria-describedby', 'explore-guide');
    else stage.removeAttribute('aria-describedby');
    demo?.invalidateLabels?.();
  };
  const exploreTouch=hero.querySelector<HTMLElement>('.explore-touch')!;
  const exploreTime=hero.querySelector<HTMLButtonElement>('.explore-time')!;
  const skyToggle=hero.querySelector<HTMLButtonElement>('.sky-toggle')!;
  const skyChip=hero.querySelector<HTMLElement>('.sky-chip')!;
  const skyClose=hero.querySelector<HTMLButtonElement>('.sky-close')!;
  let skyOpen = false;
  const setSkyOpen = (open: boolean) => {
    skyOpen = open;
    hero.classList.toggle('is-sky-open', skyOpen);
    skyToggle.setAttribute('aria-expanded', String(skyOpen));
    exploreTime.setAttribute('aria-expanded', String(skyOpen));
    if (skyOpen && mobileExplore.matches && !hero.classList.contains('is-exploring') && window.scrollY > 40) {
      window.scrollTo({ top: 0, behavior: motion.matches ? 'instant' : 'smooth' });
    }
    demo?.invalidateLabels?.();
  };
  exploreHelp.addEventListener('click', () => {
    if (hero.classList.contains('is-exploring')) {
      exploreGuideOpen = !exploreGuideOpen;
      if (exploreGuideOpen) setSpaceMousePanelOpen(false);
      updateExploreGuide();
      return;
    }
    if (tourOpen) closeTour(false);
    else openTour(1, true);
  });
  exploreGuideTourBtn?.addEventListener('click', () => {
    exploreGuideOpen = false;
    updateExploreGuide();
    openTour(1, true);
  });
  mobileExplore.addEventListener('change', () => {
    updateExploreGuide();
  });
  new IntersectionObserver(([entry])=>{
    hero.classList.toggle('explore-stage-visible',entry.isIntersecting);
    if (!entry.isIntersecting && skyOpen) setSkyOpen(false);
    if (!entry.isIntersecting && tourOpen) closeTour(false);
  },{rootMargin:'-64px 0px'}).observe(stage);
  skyToggle.addEventListener('click',()=>setSkyOpen(!skyOpen));
  exploreTime.addEventListener('click',()=>setSkyOpen(!skyOpen));
  skyClose.addEventListener('click',()=>{
    setSkyOpen(false);
    (hero.classList.contains('is-exploring') && mobileExplore.matches ? exploreTime : skyToggle).focus({preventScroll:true});
  });
  const spotSelect=hero.querySelector<HTMLSelectElement>('.spot-select')!;
  const spotCustom = enhanceSelect(spotSelect, {
    className: 'cs-spot',
    onClose: () => { if (minimalActive && dockSheet === 'spot') setDockSheet(null); },
  });
  const spotReturn=hero.querySelector<HTMLButtonElement>('.spot-return')!;
  const spotRecords=hero.querySelector<HTMLAnchorElement>('.spot-records')!;
  const placeStatus=hero.querySelector('[data-place-status]')!;
  const areaStatus=hero.querySelector<HTMLElement>('[data-area-status]')!;
  const exploreToggle=hero.querySelector<HTMLButtonElement>('.explore-toggle')!;
  const viewButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('button[data-view]'));
  const viewBar = hero.querySelector<HTMLElement>('.views')!;
  const viewOptions = hero.querySelector<HTMLElement>('.view-options')!;
  const viewLens = hero.querySelector<HTMLElement>('.view-lens')!;
  const moveLens = (button: HTMLButtonElement | undefined, immediate = false) => {
    viewLens.hidden = !button;
    if (!button) return;
    if (immediate) viewLens.classList.add('no-motion');
    viewLens.style.width = `${button.offsetWidth}px`;
    viewLens.style.transform = `translateX(${button.offsetLeft}px)`;
    if (immediate) requestAnimationFrame(() => viewLens.classList.remove('no-motion'));
  };
  const revealView = (button: HTMLButtonElement | undefined, immediate=false) => {
    if (!button) return;
    const view = button.getBoundingClientRect(), bar = viewBar.getBoundingClientRect();
    const offset = view.right > bar.right ? view.right - bar.right + 8 : view.left < bar.left ? view.left - bar.left - 8 : 0;
    if (offset) viewBar.scrollBy({ left: offset, behavior: immediate || motion.matches ? 'instant' : 'smooth' });
  };
  viewOptions.classList.add('is-enhanced');
  moveLens(undefined,true);
  new ResizeObserver(() => moveLens(viewButtons.find(b => b.getAttribute('aria-pressed') === 'true'), true)).observe(viewOptions);
  let panorama: HeroView='shogunzuka';
  const openingKey='kuas-last-opening-view';
  let previousOpening:string|null=null;
  try { previousOpening=localStorage.getItem(openingKey); } catch { /* Storage is optional. */ }

  const hhmm = (m: number) => {
    const v = ((Math.floor(m) % 1440) + 1440) % 1440;
    return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
  };
  /* the sky follows the real time unless someone picks another time of today */
  const sky = createSkyTime();
  const shown = () => sky.shown(jstMinutes(new Date()), performance.now());
  let disableLiveWeather = () => {};
  const timeSlider = hero.querySelector<HTMLInputElement>('#sky-time')!;
  const timeTrack = hero.querySelector<HTMLElement>('.time-slider')!;
  const nowButton = hero.querySelector<HTMLButtonElement>('[data-time="now"]')!;
  const playButton = hero.querySelector<HTMLButtonElement>('[data-time-play]');
  const speedButton = hero.querySelector<HTMLButtonElement>('[data-time-speed]');
  const dateInput = hero.querySelector<HTMLInputElement>('[data-sky-date]');
  const liveWeatherToggle = hero.querySelector<HTMLButtonElement>('[data-live-weather-toggle]');
  const liveWeatherLabel = hero.querySelector<HTMLElement>('[data-live-weather-label]');
  const liveWeatherMeta = hero.querySelector<HTMLElement>('[data-live-weather-meta]');
  const contextNotice = hero.querySelector<HTMLElement>('[data-context-lost]');
  const cinemaToggle = hero.querySelector<HTMLButtonElement>('[data-cinema-toggle]');
  const cinemaCurtain = hero.querySelector<HTMLElement>('[data-cinema-curtain]');
  const cinemaHud = hero.querySelector<HTMLElement>('[data-cinema-hud]');
  const cinemaBadge = hero.querySelector<HTMLElement>('.cinema-badge');
  const cinemaTitle = hero.querySelector<HTMLElement>('[data-cinema-title]');
  const cinemaSub = hero.querySelector<HTMLElement>('[data-cinema-sub]');
  const cinemaPrev = hero.querySelector<HTMLButtonElement>('[data-cinema-prev]');
  const cinemaNext = hero.querySelector<HTMLButtonElement>('[data-cinema-next]');
  const cinemaExit = hero.querySelector<HTMLButtonElement>('[data-cinema-exit]');
  const minimalToggle = hero.querySelector<HTMLButtonElement>('[data-minimal-toggle]');
  const smToggle = hero.querySelector<HTMLButtonElement>('[data-sm-toggle]');
  const smPanel = hero.querySelector<HTMLElement>('[data-sm-panel]');
  const smToggleLabel = smToggle?.querySelector<HTMLElement>('[data-sm-toggle-label]');
  const smTitleEl = smPanel?.querySelector<HTMLElement>('[data-sm-title]');
  const smStatusBadge = smPanel?.querySelector<HTMLElement>('[data-sm-status]');
  const smDeviceEl = smPanel?.querySelector<HTMLElement>('[data-sm-device]');
  const smDiagEl = smPanel?.querySelector<HTMLElement>('[data-sm-diag]');
  const smErrorEl = smPanel?.querySelector<HTMLElement>('[data-sm-error]');
  const smActionsEl = smPanel?.querySelector<HTMLElement>('[data-sm-actions]');
  const smConnectDriverBtn = smPanel?.querySelector<HTMLButtonElement>('[data-sm-connect-driver]');
  const smConnectUsbBtn = smPanel?.querySelector<HTMLButtonElement>('[data-sm-connect-usb]');
  const smDisconnectBtn = smPanel?.querySelector<HTMLButtonElement>('[data-sm-disconnect]');
  const smResetBtn = smPanel?.querySelector<HTMLButtonElement>('[data-sm-reset]');
  const smRawRows = smPanel ? Array.from(smPanel.querySelectorAll<HTMLElement>('[data-sm-raw-row]')) : [];
  const smNoHidEl = smPanel?.querySelector<HTMLElement>('[data-sm-nohid]');
  const smCloseBtn = smPanel?.querySelector<HTMLButtonElement>('[data-sm-close]');
  const smNavLabel = smPanel?.querySelector<HTMLElement>('[data-sm-nav-label]');
  const smNavGroup = smPanel?.querySelector<HTMLElement>('[data-sm-nav-group]');
  const smDirLabel = smPanel?.querySelector<HTMLElement>('[data-sm-dir-label]');
  const smDirGroup = smPanel?.querySelector<HTMLElement>('[data-sm-dir-group]');
  const smSpeedLabel = smPanel?.querySelector<HTMLElement>('[data-sm-speed-label]');
  const smHorizonLabel = smPanel?.querySelector<HTMLElement>('[data-sm-horizon-label]');
  const smDominantLabel = smPanel?.querySelector<HTMLElement>('[data-sm-dominant-label]');
  const smGuideEl = smPanel?.querySelector<HTMLElement>('[data-sm-guide]');
  const smTipEl = smPanel?.querySelector<HTMLElement>('[data-sm-tip]');
  const smModeButtons = smPanel ? Array.from(smPanel.querySelectorAll<HTMLButtonElement>('[data-sm-mode]')) : [];
  const smDirButtons = smPanel ? Array.from(smPanel.querySelectorAll<HTMLButtonElement>('[data-sm-dir]')) : [];
  const smSpeedInput = smPanel?.querySelector<HTMLInputElement>('[data-sm-speed]');
  const smSpeedVal = smPanel?.querySelector<HTMLElement>('[data-sm-speed-val]');
  const smHorizonInput = smPanel?.querySelector<HTMLInputElement>('[data-sm-horizon]');
  const smDominantInput = smPanel?.querySelector<HTMLInputElement>('[data-sm-dominant]');
  const smBars = new Map<keyof SpaceMouseCap, HTMLElement>(
    smPanel
      ? Array.from(smPanel.querySelectorAll<HTMLElement>('[data-sm-bar]')).map((el) => [
          el.dataset.smBar as keyof SpaceMouseCap,
          el,
        ])
      : [],
  );

  const SM_STORAGE_KEY = 'kuas-spacemouse-v1';
  let smDriverOptIn = false;
  let smDriverConnecting = false;
  const loadSpaceMouseSettings = (): Partial<SpaceMouseSettings> => {
    try {
      const raw = localStorage.getItem(SM_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Partial<SpaceMouseSettings> = {};
      if (parsed.mode === 'earth' || parsed.mode === 'drone') out.mode = parsed.mode;
      if (parsed.direction === 'camera' || parsed.direction === 'grab') out.direction = parsed.direction;
      if (typeof parsed.speed === 'number' && Number.isFinite(parsed.speed)) {
        out.speed = Math.max(0.25, Math.min(3, parsed.speed));
      }
      if (typeof parsed.horizonLock === 'boolean') out.horizonLock = parsed.horizonLock;
      if (typeof parsed.dominant === 'boolean') out.dominant = parsed.dominant;
      if (typeof parsed.driverOptIn === 'boolean') smDriverOptIn = parsed.driverOptIn;
      return out;
    } catch {
      return {};
    }
  };
  const saveSpaceMouseSettings = (settings: SpaceMouseSettings) => {
    try {
      localStorage.setItem(SM_STORAGE_KEY, JSON.stringify({ ...settings, driverOptIn: smDriverOptIn }));
    } catch {
      // Storage is optional.
    }
  };
  let smSettingsLoaded = false;
  const savedSpaceMouseSettings = loadSpaceMouseSettings();
  let smMeterRaf = 0;

  const formatSpaceMouseDiag = (status: SpaceMouseStatus): { text: string; warn: boolean } | null => {
    if (status.transport === 'webhid') {
      if (status.reportCount === 0) {
        return {
          warn: true,
          text: en
            ? '0 input packets received — while 3DxWare is running, disconnect and use "Connect 3DxWare", or quit 3DxWare.'
            : '入力信号 0件 — 3DxWare起動中は「3DxWare 接続」を使うか、3DxWareを終了して再試行してください。',
        };
      }
      return {
        warn: false,
        text: en
          ? `${status.reportCount} reports${status.lastReportInfo ? ` · ${status.lastReportInfo}` : ''}`
          : `受信 ${status.reportCount}件${status.lastReportInfo ? ` · ${status.lastReportInfo}` : ''}`,
      };
    }
    if (status.transport === '3dxware') {
      return {
        warn: false,
        text: en
          ? `Driven by 3DxWare${status.reportCount > 0 ? ` · ${status.reportCount} frames` : ''} (speed & axis direction follow 3Dconnexion Settings).`
          : `3DxWare経由で操作中${status.reportCount > 0 ? ` · ${status.reportCount}フレーム` : ''}（速度・反転は3Dconnexion設定を使用）`,
      };
    }
    return null;
  };

  let lastDiagText = '';
  let lastDiagWarn = false;
  const applyDiagEl = (status: SpaceMouseStatus) => {
    if (!smDiagEl) return;
    const diag = formatSpaceMouseDiag(status);
    if (!diag) {
      if (!smDiagEl.hidden) {
        smDiagEl.hidden = true;
        smDiagEl.classList.remove('sm-warn');
      }
      lastDiagText = '';
      lastDiagWarn = false;
      return;
    }
    if (diag.text !== lastDiagText) {
      smDiagEl.textContent = diag.text;
      lastDiagText = diag.text;
    }
    if (diag.warn !== lastDiagWarn) {
      smDiagEl.classList.toggle('sm-warn', diag.warn);
      lastDiagWarn = diag.warn;
    }
    smDiagEl.hidden = false;
  };

  const renderSpaceMouseMeter = () => {
    smMeterRaf = 0;
    if (!smPanel || smPanel.hidden || !demo) return;
    const status = demo.spaceMouse.getStatus();
    const cap = status.cap;
    smBars.forEach((bar, axis) => {
      const v = Math.max(-1, Math.min(1, cap[axis] ?? 0));
      const mag = Math.abs(v) * 50;
      bar.style.left = v >= 0 ? '50%' : `${50 - mag}%`;
      bar.style.width = `${mag}%`;
    });
    applyDiagEl(status);
    smMeterRaf = requestAnimationFrame(renderSpaceMouseMeter);
  };

  const setSpaceMousePanelOpen = (open: boolean) => {
    if (!smPanel || !smToggle) return;
    if (open && !hero.classList.contains('is-exploring')) open = false;
    smPanel.hidden = !open;
    smToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      if (exploreGuideOpen) {
        exploreGuideOpen = false;
        updateExploreGuide();
      }
      if (!smMeterRaf) smMeterRaf = requestAnimationFrame(renderSpaceMouseMeter);
    } else if (smMeterRaf) {
      cancelAnimationFrame(smMeterRaf);
      smMeterRaf = 0;
    }
    demo?.invalidateLabels?.();
  };

  const syncSpaceMouseVisibility = () => {
    const exploring = hero.classList.contains('is-exploring');
    const supported = Boolean(demo?.spaceMouse.getStatus().supported);
    if (smToggle) smToggle.hidden = !(exploring && supported && sceneReady && !hero.classList.contains('no-3d'));
    if (!exploring) setSpaceMousePanelOpen(false);
  };

  const syncSpaceMouseLabels = () => {
    if (smToggleLabel) smToggleLabel.textContent = en ? '3D Mouse' : '3Dマウス';
    if (smPanel) smPanel.setAttribute('aria-label', en ? '3Dconnexion SpaceMouse controls' : '3Dマウス操作設定');
    if (smTitleEl) smTitleEl.textContent = en ? 'SpaceMouse' : '3Dマウス';
    if (smCloseBtn) smCloseBtn.setAttribute('aria-label', en ? 'Close settings' : '設定を閉じる');
    if (smConnectDriverBtn) {
      smConnectDriverBtn.textContent = smDriverConnecting
        ? (en ? 'Connecting…' : '接続中…')
        : (en ? 'Connect 3DxWare' : '3DxWare 接続');
    }
    if (smConnectUsbBtn) smConnectUsbBtn.textContent = en ? 'Direct USB' : 'USB直接';
    if (smDisconnectBtn) smDisconnectBtn.textContent = en ? 'Disconnect' : '切断';
    if (smResetBtn) smResetBtn.textContent = en ? 'Reset view' : '視点リセット';
    if (smNoHidEl) {
      smNoHidEl.textContent = en
        ? 'WebHID is unavailable in this browser; 3DxWare and Gamepad API are still supported.'
        : 'このブラウザではWebHID非対応ですが、3DxWare接続とGamepad APIを利用できます。';
    }
    if (smNavLabel) smNavLabel.textContent = en ? 'Navigation' : '操作モード';
    if (smNavGroup) smNavGroup.setAttribute('aria-label', en ? 'Navigation mode' : '操作モード');
    smModeButtons.forEach((b) => {
      b.textContent = b.dataset.smMode === 'earth' ? (en ? 'Earth (Pivot)' : 'Earth (ピボット)') : (en ? 'Drone (Fly)' : 'Drone (飛行)');
    });
    if (smDirLabel) smDirLabel.textContent = en ? 'Direction' : '操作方向';
    if (smDirGroup) smDirGroup.setAttribute('aria-label', en ? 'Control direction' : '操作方向');
    smDirButtons.forEach((b) => {
      b.textContent = b.dataset.smDir === 'camera' ? (en ? 'Camera' : 'カメラ操作') : (en ? 'Grab map' : '地図を掴む');
    });
    if (smSpeedLabel) smSpeedLabel.textContent = en ? 'Speed' : '速度';
    if (smHorizonLabel) smHorizonLabel.textContent = en ? 'Horizon lock' : '水平ロック';
    if (smDominantLabel) smDominantLabel.textContent = en ? 'Dominant axis' : '単軸優先';
    if (smGuideEl) {
      smGuideEl.textContent = en
        ? 'Slide: pan · Up/down: zoom · Tilt/twist: orbit · L btn: mode · R btn: reset.'
        : '前後左右:移動 · 上下押引:ズーム · 傾け/ひねり:回転 · 左ボタン:切替 · 右ボタン:リセット';
    }
    if (smTipEl) {
      smTipEl.textContent = en
        ? 'Use "Connect 3DxWare" while 3DxWare is running, or "Direct USB" without 3DxWare.'
        : '3DxWare起動中は「3DxWare 接続」がおすすめ。WebHID直接接続は3DxWare終了後に使用できます。';
    }
  };

  const syncSpaceMouseUI = (status: SpaceMouseStatus, settings: SpaceMouseSettings) => {
    if (smToggle) {
      smToggle.classList.toggle('is-connected', status.connected);
      smToggle.classList.toggle('is-moving', status.active);
    }
    if (smStatusBadge) {
      if (status.connected) {
        smStatusBadge.textContent =
          status.transport === '3dxware'
            ? (en ? 'Connected (3DxWare)' : '接続中 (3DxWare)')
            : status.transport === 'webhid'
              ? (en ? 'Connected (WebHID)' : '接続中 (WebHID)')
              : (en ? 'Connected (Gamepad)' : '接続中 (Gamepad)');
        smStatusBadge.dataset.state = 'connected';
      } else {
        smStatusBadge.textContent = en ? 'Disconnected' : '未接続';
        smStatusBadge.dataset.state = 'idle';
      }
    }
    if (smDeviceEl) {
      if (status.deviceName) {
        smDeviceEl.textContent =
          status.transport === 'webhid' && status.vidPid
            ? `${status.deviceName} (${status.vidPid})`
            : status.deviceName;
        smDeviceEl.hidden = false;
      } else {
        smDeviceEl.hidden = true;
      }
    }
    applyDiagEl(status);
    if (smErrorEl) {
      if (status.error) {
        smErrorEl.textContent = status.error;
        smErrorEl.hidden = false;
      } else {
        smErrorEl.hidden = true;
      }
    }
    if (smNoHidEl) smNoHidEl.hidden = status.hidSupported;
    const activelyBound = status.transport === '3dxware' || status.transport === 'webhid';
    if (smConnectDriverBtn) {
      smConnectDriverBtn.hidden = activelyBound || !status.driverSupported;
      smConnectDriverBtn.disabled = smDriverConnecting;
      smConnectDriverBtn.textContent = smDriverConnecting
        ? (en ? 'Connecting…' : '接続中…')
        : (en ? 'Connect 3DxWare' : '3DxWare 接続');
    }
    if (smConnectUsbBtn) {
      smConnectUsbBtn.hidden = activelyBound || !status.hidSupported;
    }
    if (smDisconnectBtn) {
      smDisconnectBtn.hidden = !activelyBound;
    }
    if (smActionsEl) {
      const visibleCount = [smConnectDriverBtn, smConnectUsbBtn, smDisconnectBtn, smResetBtn].filter(
        (btn) => btn && !btn.hidden,
      ).length;
      smActionsEl.dataset.count = String(visibleCount);
    }
    const driverManaged = status.transport === '3dxware';
    smRawRows.forEach((row) => row.classList.toggle('is-driver-managed', driverManaged));
    smModeButtons.forEach((b) => {
      b.disabled = driverManaged;
      b.setAttribute('aria-pressed', String(b.dataset.smMode === settings.mode));
    });
    smDirButtons.forEach((b) => {
      b.disabled = driverManaged;
      b.setAttribute('aria-pressed', String(b.dataset.smDir === settings.direction));
    });
    if (smSpeedInput) {
      smSpeedInput.disabled = driverManaged;
      smSpeedInput.value = settings.speed.toFixed(2);
    }
    if (smSpeedVal) smSpeedVal.textContent = `${settings.speed.toFixed(2)}×`;
    if (smHorizonInput) smHorizonInput.checked = settings.horizonLock;
    if (smDominantInput) {
      smDominantInput.disabled = driverManaged;
      smDominantInput.checked = settings.dominant;
    }
    if (smSettingsLoaded) saveSpaceMouseSettings(settings);
  };
  const minimalDock = hero.querySelector<HTMLElement>('[data-minimal-dock]');
  const dockSpotBtn = hero.querySelector<HTMLButtonElement>('[data-dock-sheet="spot"]');
  const dockSkyBtn = hero.querySelector<HTMLButtonElement>('[data-dock-sheet="sky"]');
  const dockExploreBtn = hero.querySelector<HTMLButtonElement>('[data-dock-explore]');
  const dockCinemaBtn = hero.querySelector<HTMLButtonElement>('[data-dock-cinema]');
  const dockRideBtn = hero.querySelector<HTMLButtonElement>('[data-dock-ride]');
  const dockExitBtn = hero.querySelector<HTMLButtonElement>('[data-dock-exit]');
  const rideToggle = hero.querySelector<HTMLButtonElement>('[data-ride-toggle]');
  const rideHud = hero.querySelector<HTMLElement>('[data-ride-hud]');
  const rideRouteSelect = hero.querySelector<HTMLSelectElement>('[data-ride-route]')!;
  const rideRouteCustom = enhanceSelect(rideRouteSelect, { className: 'cs-ride' });
  const rideSeatBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-ride-seat]'));
  const rideExitBtn = hero.querySelector<HTMLButtonElement>('[data-ride-exit]');
  const ridePlayBtn = hero.querySelector<HTMLButtonElement>('[data-ride-play]');
  const rideSpeedBtn = hero.querySelector<HTMLButtonElement>('[data-ride-speed]');
  const rideSeek = hero.querySelector<HTMLInputElement>('[data-ride-seek]');
  const rideCallout = hero.querySelector<HTMLElement>('[data-ride-callout]');
  const rideMeta = hero.querySelector<HTMLElement>('[data-ride-meta]');
  let rideActive = false;
  let rideStarting = false;
  let rideSeeking = false;
  let rideSpeedIdx = 1;
  let lastRideSnap: RideSnapshot | null = null;
  const availableRailways = new Set<string>();
  const presetBar = hero.querySelector<HTMLElement>('[data-preset-bar]');
  /* --- bird flight UI state --- */
  const birdToggle = hero.querySelector<HTMLButtonElement>('[data-bird-toggle]');
  const birdHud = hero.querySelector<HTMLElement>('[data-bird-hud]');
  const birdSpeedLabel = hero.querySelector<HTMLElement>('[data-bird-speed-label]');
  const birdSpeedInput = hero.querySelector<HTMLInputElement>('[data-bird-speed]');
  const birdSpeedVal = hero.querySelector<HTMLElement>('[data-bird-speed-val]');
  const birdExitBtn = hero.querySelector<HTMLButtonElement>('[data-bird-exit]');
  const birdBoostBtn = hero.querySelector<HTMLButtonElement>('[data-bird-boost]');
  const BIRD_SPEED_KEY = 'kuas-bird-speed-v1';
  let birdActive = false;
  let birdSpeed = (() => {
    try {
      const raw = localStorage.getItem(BIRD_SPEED_KEY);
      if (raw !== null) return clampBirdSpeed(Number(raw));
    } catch { /* Storage is optional. */ }
    return BIRD_SPEED_DEFAULT;
  })();
  const syncBirdSpeedUi = () => {
    if (birdSpeedInput) birdSpeedInput.value = birdSpeed.toFixed(1);
    if (birdSpeedVal) birdSpeedVal.textContent = `×${birdSpeed.toFixed(1)}`;
  };
  const syncBirdLabels = () => {
    if (birdToggle) birdToggle.textContent = en ? 'Fly as a bird' : '鳥になって飛ぶ';
    if (birdHud) birdHud.setAttribute('aria-label', en ? 'Bird flight controls' : '鳥フライト操作');
    if (birdSpeedLabel) birdSpeedLabel.textContent = en ? 'Speed' : '速度';
    if (birdSpeedInput) birdSpeedInput.setAttribute('aria-label', en ? 'Flight speed multiplier' : '飛行速度倍率');
    if (birdExitBtn) birdExitBtn.textContent = en ? 'Land' : '降りる';
    if (birdBoostBtn) {
      birdBoostBtn.textContent = en ? 'Boost' : '加速';
      birdBoostBtn.setAttribute('aria-label', en ? 'Hold to boost' : '押している間は加速');
    }
  };
  syncBirdSpeedUi();
  /* --- end bird flight UI state --- */
  const altPresetsGroup = hero.querySelector<HTMLElement>('[data-alt-presets]');
  const anglePresetBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-angle-preset]'));
  const altPresetBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-alt-preset]'));
  const telemetryLeft = hero.querySelector<HTMLElement>('[data-telemetry-left]');
  const telemetryRight = hero.querySelector<HTMLElement>('[data-telemetry-right]');
  let cinemaMod: typeof import('./cinema-mode') | null = null;
  let cinema: ReturnType<typeof import('./cinema-mode').createCinemaController> | null = null;
  let cinemaStarting = false;
  let cinemaActive = false;
  let minimalActive = false;
  let dockSheet: 'spot' | 'sky' | null = null;
  let easeKickRaf = 0;
  let easeKickUntil = 0;
  let cinemaCut: CinemaCut | null = null;
  let cinemaGen = 0;
  let cinemaRaf = 0;
  let cinemaLastMs = 0;
  let cinemaLastMinute = -1;
  let consecutiveCutFailures = 0;
  let wakeLock: WakeLockSentinel | null = null;
  let wakeLockPending = false;
  let invalidateStage: (() => void) | null = null;
  const TIMELAPSE_SPEEDS = [60, 180, 360] as const;
  let speedIndex = 0;
  let playRaf = 0;
  const syncDateInput = () => {
    if (dateInput) dateInput.value = formatYmd(activeYmd());
  };
  syncDateInput();
  const syncPlayUi = () => {
    if (playButton) {
      playButton.setAttribute('aria-pressed', String(sky.playing));
      playButton.textContent = sky.playing ? (en ? 'Pause' : '停止') : (en ? 'Play' : '再生');
    }
    if (speedButton) {
      const rate = TIMELAPSE_SPEEDS[speedIndex];
      speedButton.textContent = `${Math.round(rate / 60)}h/s`;
    }
  };
  syncPlayUi();
  const stopTimelapse = () => {
    if (playRaf) cancelAnimationFrame(playRaf);
    playRaf = 0;
    if (sky.playing) sky.stopPlay(jstMinutes(new Date()), performance.now());
    syncPlayUi();
  };
  const stepPlay = () => {
    if (!sky.playing) { playRaf = 0; syncPlayUi(); return; }
    const minutes = wrapDay(shown());
    updateSlider(minutes);
    showTimeStatus(minutes);
    playRaf = requestAnimationFrame(stepPlay);
  };
  const startTimelapse = () => {
    cancelAnimationFrame(timeAnimation); timeAnimation = 0;
    sky.play(TIMELAPSE_SPEEDS[speedIndex], jstMinutes(new Date()), performance.now());
    syncNowButtons(false);
    syncPlayUi();
    if (!playRaf) playRaf = requestAnimationFrame(stepPlay);
  };
  playButton?.addEventListener('click', () => {
    if (sky.playing) stopTimelapse();
    else startTimelapse();
  });
  speedButton?.addEventListener('click', () => {
    speedIndex = (speedIndex + 1) % TIMELAPSE_SPEEDS.length;
    sky.setSpeed(TIMELAPSE_SPEEDS[speedIndex], jstMinutes(new Date()), performance.now());
    syncPlayUi();
  });
  dateInput?.addEventListener('change', () => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateInput.value);
    if (!m) { selectedYmd = null; syncDateInput(); }
    else {
      const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
      selectedYmd = { year, month, day };
      if (formatYmd(selectedYmd) !== formatYmd(jstParts(new Date()))) disableLiveWeather();
    }
    if (sky.live) {
      sky.scrub(wrapDay(shown()), jstMinutes(new Date()), performance.now());
      syncNowButtons(false);
    }
    showTimeStatus(shown());
  });
  let clockDrag: { id: number; startX: number; startMin: number } | null = null;
  out.clock?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || timeSlider.disabled) return;
    stopTimelapse();
    cancelAnimationFrame(timeAnimation); timeAnimation = 0;
    clockDrag = { id: e.pointerId, startX: e.clientX, startMin: wrapDay(shown()) };
    adjustingTime = true;
    out.clock?.setPointerCapture?.(e.pointerId);
  });
  out.clock?.addEventListener('pointermove', (e) => {
    if (!clockDrag || e.pointerId !== clockDrag.id) return;
    const next = wrapDay(clockDrag.startMin + (e.clientX - clockDrag.startX) * 1.5);
    sky.scrub(next, jstMinutes(new Date()), performance.now());
    syncNowButtons(false);
    updateSlider(next);
    showTimeStatus(next);
  });
  const endClockDrag = (e: PointerEvent) => {
    if (!clockDrag || e.pointerId !== clockDrag.id) return;
    clockDrag = null;
    adjustingTime = false;
  };
  out.clock?.addEventListener('pointerup', endClockDrag);
  out.clock?.addEventListener('pointercancel', endClockDrag);
  const cardClocks = Array.from(hero.querySelectorAll<HTMLElement>('[data-card-clock]'));
  const cardSkyClocks = Array.from(hero.querySelectorAll<HTMLElement>('[data-card-sky-clock]'));
  const cardSkyPhases = Array.from(hero.querySelectorAll<HTMLElement>('[data-card-sky-phase]'));
  const cardTimeSliders = Array.from(hero.querySelectorAll<HTMLInputElement>('input[data-card-sky-time]'));
  const cardTimeTracks = Array.from(hero.querySelectorAll<HTMLElement>('.card-time-slider'));
  const cardNowButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('button[data-card-time="now"]'));
  const allNowButtons = [nowButton, ...cardNowButtons];
  let adjustingTime = false;
  let timeAnimation = 0;
  const syncNowButtons = (pressed: boolean) => {
    const val = String(pressed);
    for (const btn of allNowButtons) btn.setAttribute('aria-pressed', val);
  };
  const updateSlider = (minutes: number) => {
    const value = Math.min(1439, Math.floor(wrapDay(minutes)));
    const str = String(value);
    const label = hhmm(value);
    const progress = String(value / 1439);
    timeSlider.value = str;
    timeSlider.setAttribute('aria-valuetext', label);
    timeTrack.style.setProperty('--progress', progress);
    for (const slider of cardTimeSliders) {
      slider.value = str;
      slider.setAttribute('aria-valuetext', label);
    }
    for (const track of cardTimeTracks) track.style.setProperty('--progress', progress);
  };
  const bindTimeSlider = (slider: HTMLInputElement, track: HTMLElement) => {
    slider.addEventListener('pointerdown', () => { adjustingTime = true; track.classList.add('is-held'); });
    const release = () => { adjustingTime = false; track.classList.remove('is-held'); };
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) slider.addEventListener(event, release);
    slider.addEventListener('input', () => {
      stopTimelapse();
      cancelAnimationFrame(timeAnimation); timeAnimation = 0;
      const value = Number(slider.value);
      sky.scrub(value, jstMinutes(new Date()), performance.now());
      syncNowButtons(false);
      updateSlider(value);
      showTimeStatus(value);
    });
  };
  bindTimeSlider(timeSlider, timeTrack);
  cardTimeSliders.forEach((slider, index) => {
    const track = cardTimeTracks[index];
    if (track) bindTimeSlider(slider, track);
  });
  const releaseAllTime = () => {
    adjustingTime = false;
    timeTrack.classList.remove('is-held');
    cardTimeTracks.forEach(track => track.classList.remove('is-held'));
  };
  window.addEventListener('pointerup', releaseAllTime);
  window.addEventListener('blur', releaseAllTime);
  const activateNow = () => {
    stopTimelapse();
    selectedYmd = null;
    syncDateInput();
    const real = jstMinutes(new Date());
    cancelAnimationFrame(timeAnimation);
    sky.select(real, true, real, performance.now(), motion.matches);
    syncNowButtons(true);
    let lastMinute = -1;
    const animateTime = () => {
      const minutes = sky.shown(jstMinutes(new Date()), performance.now());
      const minute = Math.floor(wrapDay(minutes));
      if (minute !== lastMinute) { showTimeStatus(minutes); lastMinute = minute; }
      timeAnimation = sky.transitioning ? requestAnimationFrame(animateTime) : 0;
    };
    animateTime();
  };
  for (const btn of allNowButtons) btn.addEventListener('click', activateNow);
  if (initialShare?.t !== undefined) {
    sky.scrub(initialShare.t, jstMinutes(new Date()), performance.now());
    syncNowButtons(false);
    updateSlider(initialShare.t);
  }

  const onStatus = (s: HeroStatus) => {
    const timeText = hhmm(s.minutes);
    if (out.clock) out.clock.textContent = timeText;
    if (out.clockMini) out.clockMini.textContent = timeText;
    for (const el of cardClocks) el.textContent = timeText;
    for (const el of cardSkyClocks) el.textContent = timeText;
    if (!adjustingTime) updateSlider(s.minutes);
    const phase = en
      ? (s.altitude < -12 ? 'Night' : s.altitude < -4 ? 'Blue hour' : s.altitude < 6 ? 'Magic hour' : s.altitude < 20 ? (wrapDay(s.minutes) < 720 ? 'Morning light' : 'Evening light') : 'Day')
      : s.phase;
    if (out.phase) out.phase.textContent = phase;
    for (const el of cardSkyPhases) el.textContent = phase;
    if (out.solar) {
      const altRound = Math.round(s.altitude);
      const sign = altRound >= 0 ? `+${altRound}` : `${altRound}`;
      const dir = compassPoint((s.azimuth * Math.PI) / 180);
      out.solar.textContent = s.kelvin
        ? `${en ? 'Sun' : '太陽'} ${sign}° ${dir} · ${s.kelvin}K`
        : `${en ? 'Sun' : '太陽'} ${sign}° · ${en ? 'Night sky' : '夜空'}`;
    }
    if (out.moon) out.moon.textContent = `${en ? 'Moon age' : '月齢'} ${s.moonAge.toFixed(1)} ${moonPhaseName(s.moonAge, en)}`;
    if (out.moonTimes) out.moonTimes.textContent = moonTimesText();
    if (out.status) out.status.textContent = `${sky.live && !selectedYmd ? (en ? 'Now' : 'いま') : (en ? 'Viewing' : '表示中')} ${hhmm(s.minutes)} · ${phase}`;
  };
  // The canvas pauses when it is offscreen, but its controls can still be visible on a phone.
  const showTimeStatus = (minutes: number) => {
    const { year, month, day } = activeYmd();
    const date = jstDateFromYMD(year, month, day, wrapDay(minutes));
    const sun = sunPosition(date);
    const altitude = (sun.altitude * 180) / Math.PI;
    const azimuth = (((sun.azimuth * 180) / Math.PI) % 360 + 360) % 360;
    onStatus({ minutes, altitude, azimuth, phase: phaseName(altitude, minutes), kelvin: kelvin(altitude), moonAge: moonPosition(date).age });
  };
  showTimeStatus(shown());
  // Keep the visible clock live even when the scene has paused outside the viewport.
  window.setInterval(() => {
    if (!sky.live || sky.playing || sky.transitioning || selectedYmd || document.hidden) return;
    const rect = hero.getBoundingClientRect();
    if (rect.bottom >= 0 && rect.top <= window.innerHeight) showTimeStatus(jstMinutes(new Date()));
  }, 30_000);

  const stageTrips = JSON.parse(stage.dataset.trips ?? '[]') as HeroTrip[];
  let viewArrived = false;
  const describeView = (mode: HeroMode, arrived: boolean) => {
    const viewId = mode === 'campus' ? 'campus' : demo?.view;
    const atPanorama = mode === 'city' && PANORAMA_VIEWS.some((id) => id === demo?.view);
    const atSpot = mode === 'city' && !atPanorama;
    currentAtSpot = atSpot;
    const selected = SPOTS.find((spot) => spotDestination(spot.id) === viewId);
    const pinId = viewId?.startsWith('region-')
      ? viewId.slice(7)
      : EXTRA_LANDMARKS.some((m) => m.id === viewId)
        ? viewId
        : undefined;
    const activeSpotId = selected?.id ?? pinId;
    const realTrips = activeSpotId ? stageTrips.filter((t) => t.spot === activeSpotId && !t.sample) : [];
    const totalPhotos = realTrips.reduce((sum, t) => sum + (t.photoCount ?? (t.src ? 1 : 0)), 0);
    const galleryHref =
      realTrips.length === 1 && realTrips[0].dedicated
        ? realTrips[0].href
        : realTrips.length >= 1 && activeSpotId
          ? `/trips/spots/${encodeURIComponent(activeSpotId)}/`
          : en
            ? '/en/gallery/'
            : '/gallery/';
    if (selected || realTrips.length) spotRecords.href = en && !realTrips.length ? '/en/gallery/' : galleryHref;
    const placeName = selected?.[en ? 'en' : 'ja'] ?? VIEWS[demo?.view ?? 'shogunzuka'][en ? 'en' : 'ja'];
    placeStatus.textContent = arrived
      ? en
        ? `Now viewing ${placeName}.`
        : `${placeName}を表示しています。`
      : en
        ? 'Moving to the selected place.'
        : '選んだ地点へ移動しています。';
    if (atSpot) {
      spotEdge.textContent = totalPhotos > 0 ? (en ? `PHOTO SPOT ▸ ${totalPhotos} PHOTOS` : `PHOTO SPOT ▸ 全${totalPhotos}枚`) : 'PHOTO SPOT';
      spotTitle.textContent = placeName;
      spotMeta.textContent =
        realTrips.length === 1
          ? realTrips[0].title
          : realTrips.length > 1
            ? en
              ? `${realTrips.length} photo records`
              : `${realTrips.length}件の写真記録`
            : en
              ? 'No published photos for this spot yet.'
              : 'この場所の写真はまだ掲載されていません。';
      const previews = realTrips
        .flatMap((t) => (t.photos?.length ? t.photos : t.src ? [{ src: t.src, alt: t.alt, credit: t.credit }] : []))
        .slice(0, 6);
      spotThumbs.replaceChildren(
        ...previews.map((p) => {
          const link = document.createElement('a');
          link.className = 'spot-thumb';
          link.href = galleryHref;
          link.setAttribute('aria-label', `${placeName} · ${p.alt}`);
          const im = document.createElement('img');
          im.src = p.src;
          im.alt = p.alt;
          im.loading = 'lazy';
          im.decoding = 'async';
          link.appendChild(im);
          return link;
        }),
      );
      spotThumbs.hidden = previews.length === 0;
      spotThumbs.classList.toggle('is-single', previews.length === 1);
      spotMore.href = galleryHref;
      spotMoreLabel.textContent = realTrips.length > 0 ? (en ? 'View gallery' : '詳しく見る') : en ? 'Photo gallery' : 'ギャラリーへ';
      spotBack.textContent = en ? '← Back to view' : '← 街の眺めに戻る';
    }
    return { selected, hasRecords: Boolean(selected || realTrips.length), atPanorama, atSpot };
  };
  const cardTabButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('button[data-card-tab]'));
  const cardPanes = Array.from(hero.querySelectorAll<HTMLElement>('[data-card-pane]'));
  const cardInfoOnly = Array.from(hero.querySelectorAll<HTMLElement>('[data-card-info-only]'));
  let cardTab: 'info' | 'sky' = 'info';
  let lastCardTarget: string | null = null;
  const setCardTab = (tab: 'info' | 'sky') => {
    cardTab = tab;
    for (const btn of cardTabButtons) btn.setAttribute('aria-pressed', String(btn.dataset.cardTab === tab));
    for (const pane of cardPanes) pane.hidden = pane.dataset.cardPane !== tab;
    for (const el of cardInfoOnly) el.hidden = tab !== 'info';
    demo?.invalidateLabels?.();
  };
  for (const btn of cardTabButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.cardTab === 'sky' ? 'sky' : 'info';
      if (next === cardTab) return;
      setCardTab(next);
    });
  }
  const setView = (mode: HeroMode, arrived: boolean, opening = false) => {
    const { selected, hasRecords, atPanorama, atSpot } = describeView(mode, arrived);
    hero.dataset.view = mode === 'campus' ? 'campus' : atSpot ? 'spot' : 'city';
    if (atPanorama && demo) panorama = demo.view;
    viewArrived = arrived;
    const targetKey = mode === 'campus' ? 'campus' : atSpot ? (demo?.view ?? 'spot') : null;
    if (targetKey !== lastCardTarget) {
      lastCardTarget = targetKey;
      if (cardTab !== 'info') setCardTab('info');
    }
    spotSelect.value = atPanorama ? '' : selected?.id ?? (demo?.view.startsWith('region-') || EXTRA_LANDMARKS.some((m) => m.id === demo?.view) ? demo?.view ?? '' : '');
    spotReturn.hidden = mode === 'campus' || atPanorama;
    spotRecords.hidden = spotReturn.hidden || !hasRecords;
    viewButtons.forEach((b) => b.setAttribute('aria-pressed', String(mode === 'city' && b.dataset.view === demo?.view)));
    const activeView = viewButtons.find((b) => b.getAttribute('aria-pressed') === 'true');
    moveLens(activeView, opening);
    revealView(activeView, opening);
    const exploring = hero.classList.contains('is-exploring');
    if ((mode === 'campus' || atSpot) && !exploring && skyOpen) setSkyOpen(false);
    card.hidden = mode !== 'campus' || exploring || cinemaActive || minimalActive || birdActive;
    spotCard.hidden = !atSpot || exploring || cinemaActive || minimalActive || birdActive;
    spotCustom.sync();
    syncPresetBar();
    demo?.invalidateLabels?.();
    const focusedInCard = card.contains(document.activeElement) || spotCard.contains(document.activeElement);
    if (mode === 'campus' && arrived && !exploring && !cinemaActive && !minimalActive && !focusedInCard) back.focus({ preventScroll: true });
    if (opening || cinemaActive || minimalActive) return;
    if (arrived && !atPanorama && mode === 'city' && !focusedInCard) spotCustom.trigger.focus({ preventScroll: true });
    if (arrived && atPanorama && !hero.querySelector('.time-control')?.contains(document.activeElement))
      viewButtons.find((b) => b.dataset.view === panorama)?.focus({ preventScroll: true });
  };

  const labelExplore = (enabled: boolean) => {
    exploreToggle.textContent = enabled ? (en ? 'Exit exploration' : '散策を終了') : (en ? 'Explore freely ↗' : '自由散策を始める ↗');
  };

  const coarse = matchMedia('(pointer: coarse)').matches;

  /* first-visit hand-drawn tutorial: shown once after intro closes and 3D scene is ready */
  const tourEl = hero.querySelector<HTMLElement>('[data-map-tour]');
  const tourCard1 = tourEl?.querySelector<HTMLElement>('[data-tour-card="1"]') ?? null;
  const tourCard2 = tourEl?.querySelector<HTMLElement>('[data-tour-card="2"]') ?? null;
  const tourLive = tourEl?.querySelector<HTMLElement>('[data-tour-live]') ?? null;
  const tourNextBtn = tourEl?.querySelector<HTMLButtonElement>('[data-tour-next]') ?? null;
  const tourStartBtn = tourEl?.querySelector<HTMLButtonElement>('[data-tour-start]') ?? null;
  const tourSkipBtns = Array.from(tourEl?.querySelectorAll<HTMLButtonElement>('[data-tour-skip]') ?? []);
  const tourCloseBtns = Array.from(tourEl?.querySelectorAll<HTMLButtonElement>('[data-tour-close]') ?? []);
  const siteHeader = document.querySelector<HTMLElement>('.site-header');
  const headerNav = siteHeader?.querySelector<HTMLElement>('.nav') ?? null;
  const headerMenuBtn = siteHeader?.querySelector<HTMLButtonElement>('button.menu-btn') ?? null;

  const intro = document.querySelector<HTMLDialogElement>('dialog.hero-intro');
  let introGone = !intro || (!intro.open && !intro.classList.contains('is-leaving'));
  let sceneReady = false;
  let tourAutoTried = false;
  let tourStep: 1 | 2 = 1;
  let tourTargetEl: HTMLElement | null = null;
  let tourHideTimer = 0;
  if (introGone && driver) hero.classList.add('is-finishing-3d');

  const clearTourTarget = () => {
    if (tourTargetEl) {
      tourTargetEl.classList.remove('is-tour-target');
      tourTargetEl = null;
    }
  };
  const visibleRect = (node: Element | null, ignoreOpacity = false): TourRect | null => {
    if (!node) return null;
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden' || (!ignoreOpacity && parseFloat(cs.opacity) < 0.05)) return null;
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const resolveStep2Target = (): { el: HTMLElement | null; rect: TourRect } => {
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
  };
  const positionTour = () => {
    if (!tourEl || !tourOpen) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (tourStep === 1 && tourCard1 && !tourCard1.hidden) {
      clearTourTarget();
      const bw = tourCard1.offsetWidth || Math.min(432, vw - 24);
      const bh = tourCard1.offsetHeight || 220;
      const viewsR = visibleRect(viewBar, true);
      const spotR = visibleRect(hero.querySelector('.spot-nav'), true);
      const skyToggleR = visibleRect(skyToggle, true);
      const skyChipR = visibleRect(skyChip, true);
      const headerR = visibleRect(siteHeader, true);
      const heroTitleR = vw > 900 ? visibleRect(hero.querySelector('.copy h1'), true) : null;
      const avoid = [headerR, viewsR, spotR, skyToggleR, skyChipR, heroTitleR].filter((r): r is TourRect => !!r);
      const topBandBottom = Math.max(
        headerR ? headerR.top + headerR.height : 72,
        viewsR ? viewsR.top + viewsR.height : 0,
        spotR ? spotR.top + spotR.height : 0,
      );
      const skyBox = skyToggleR ?? skyChipR;
      const placed = computeStep1Placement(
        { width: vw, height: vh, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
        { width: bw, height: bh },
        avoid,
        {
          topBandBottom,
          skyTop: skyBox ? skyBox.top : vh - 12,
          skyBottom: skyBox ? skyBox.top + skyBox.height : vh - 12,
          skyLeft: skyChipR?.left,
        },
      );
      tourCard1.style.setProperty('--tour-left', `${Math.round(placed.left)}px`);
      tourCard1.style.setProperty('--tour-top', `${Math.round(placed.top)}px`);
    } else if (tourStep === 2 && tourCard2 && !tourCard2.hidden) {
      clearTourTarget();
      const { el: target, rect } = resolveStep2Target();
      tourTargetEl = target;
      tourTargetEl?.classList.add('is-tour-target');
      const bw = tourCard2.offsetWidth || Math.min(360, vw - 24);
      const bh = tourCard2.offsetHeight || 190;
      const placed = computeStep2Placement(
        { width: vw, height: vh, insetTop: 10, insetRight: 10, insetBottom: 10, insetLeft: 10 },
        { width: bw, height: bh },
        rect,
      );
      tourCard2.style.setProperty('--tour-left', `${Math.round(placed.left)}px`);
      tourCard2.style.setProperty('--tour-top', `${Math.round(placed.top)}px`);
      tourCard2.style.setProperty('--tour-tail-x', `${Math.round(placed.tailX)}px`);
    }
    demo?.invalidateLabels?.();
  };
  const announceTour = (step: 1 | 2) => {
    if (!tourLive) return;
    tourLive.textContent =
      step === 1
        ? en
          ? 'Guide step 1 of 2: how to move around the 3D map.'
          : '使い方ガイド 1/2：3Dマップの動かし方をご案内しています。'
        : en
          ? 'Guide step 2 of 2: header links to the gallery, activities and schedule.'
          : '使い方ガイド 2/2：上のメニューからギャラリーやスケジュールへ進めます。';
  };
  const showTourStep = (step: 1 | 2, focusPrimary = false) => {
    if (!tourEl || !tourCard1 || !tourCard2) return;
    tourStep = step;
    tourEl.dataset.step = String(step);
    hero.classList.toggle('is-tour-step-2', tourOpen && step === 2);
    tourCard1.hidden = step !== 1;
    tourCard2.hidden = step !== 2;
    positionTour();
    announceTour(step);
    if (focusPrimary) {
      (step === 1 ? tourNextBtn : tourStartBtn)?.focus({ preventScroll: true });
    }
  };
  const openTour = (step: 1 | 2 = 1, manual = false) => {
    if (!tourEl || !tourCard1 || !tourCard2 || hero.classList.contains('no-3d')) return;
    if (birdActive) demo?.setBirdFlight(false, false);
    clearTimeout(tourHideTimer);
    tourHideTimer = 0;
    tourOpen = true;
    tourEl.hidden = false;
    showTourStep(step, manual);
    updateExploreGuide();
    requestAnimationFrame(() => {
      if (!tourOpen || !tourEl) return;
      positionTour();
      tourEl.classList.add('is-shown');
    });
  };
  const closeTour = (restoreFocus = false) => {
    if (!tourEl || !tourOpen) return;
    const hadFocus = Boolean(tourEl.contains(document.activeElement));
    tourOpen = false;
    hero.classList.remove('is-tour-step-2');
    clearTourTarget();
    tourEl.classList.remove('is-shown');
    if (tourLive) tourLive.textContent = '';
    updateExploreGuide();
    clearTimeout(tourHideTimer);
    if (motion.matches) {
      tourEl.hidden = true;
      if (tourCard1) tourCard1.hidden = true;
      if (tourCard2) tourCard2.hidden = true;
    } else {
      tourHideTimer = window.setTimeout(() => {
        if (!tourOpen && tourEl) {
          tourEl.hidden = true;
          if (tourCard1) tourCard1.hidden = true;
          if (tourCard2) tourCard2.hidden = true;
        }
      }, 280);
    }
    if ((restoreFocus || hadFocus) && !exploreHelp.hidden && !exploreHelp.disabled) {
      exploreHelp.focus({ preventScroll: true });
    }
    demo?.invalidateLabels?.();
  };
  const offerFirstVisitTour = () => {
    if (
      tourAutoTried ||
      !tourEl ||
      !introGone ||
      !sceneReady ||
      hero.classList.contains('no-3d') ||
      document.documentElement.classList.contains('screenshot-preview') ||
      initialShare ||
      birdActive ||
      rideActive ||
      cinemaActive ||
      minimalActive ||
      demo?.exploring ||
      siteHeader?.classList.contains('open') ||
      window.scrollY > hero.offsetHeight / 3 ||
      hero.getBoundingClientRect().bottom <= 120
    ) {
      return;
    }
    tourAutoTried = true;
    if (readTourSeen()) return;
    markTourSeen();
    // Auto-appearance never steals keyboard focus.
    openTour(1, false);
  };
  tourNextBtn?.addEventListener('click', () => {
    const inside = Boolean(tourEl?.contains(document.activeElement));
    showTourStep(2, inside);
  });
  tourStartBtn?.addEventListener('click', () => {
    closeTour(false);
    if (demo && !demo.exploring) demo.setExploring(true);
  });
  for (const btn of [...tourSkipBtns, ...tourCloseBtns]) {
    btn.addEventListener('click', () => closeTour(true));
  }
  window.addEventListener('resize', () => {
    if (!tourOpen) return;
    positionTour();
    requestAnimationFrame(() => {
      if (tourOpen) positionTour();
    });
  });
  if (siteHeader && typeof MutationObserver !== 'undefined') {
    new MutationObserver(() => {
      if (tourOpen && siteHeader.classList.contains('open')) closeTour(false);
    }).observe(siteHeader, { attributes: true, attributeFilter: ['class'] });
  }

  document.addEventListener('hero:intro-done', () => {
    introGone = true;
    if (!sceneReady && !hero.classList.contains('no-3d') && driver) hero.classList.add('is-finishing-3d');
    offerFirstVisitTour();
  }, { once: true });
  const cores = navigator.hardwareConcurrency || 4;
  const quality = detectHeroQuality({
    coarse,
    cores,
    memoryGb: (navigator as { deviceMemory?: number }).deviceMemory,
    width: window.innerWidth,
  });

  let demo: ReturnType<SceneDriver['createHero']> | null = null;
  const touchControls = createExploreButtons(exploreTouch, movement => demo?.setTouchMove(movement.forward,movement.side,movement.up,movement.fast));
  let stopRefraction: (() => void)[] = [];
  const removeRefraction = () => { stopRefraction.forEach(stop => stop()); stopRefraction = []; };
  window.addEventListener('pagehide', event => { if (!event.persisted) removeRefraction(); });
  const fallback = () => {
    closeTour(false);
    hero.classList.remove('is-finishing-3d');
    removeRefraction();
    setSkyOpen(false);
    hero.classList.remove('is-exploring', 'is-flying');
    birdActive = false;
    if (birdHud) birdHud.hidden = true;
    if (birdBoostBtn) birdBoostBtn.hidden = true;
    hero.classList.add('is-ready', 'no-3d');
    syncSpaceMouseVisibility();
    exploreHelp.disabled = true;
    updateExploreGuide();
    exploreTouch.hidden = true;
    touchControls.reset();
    const look = lookAt((sunPosition(new Date()).altitude * 180) / Math.PI, createLook());
    stage.style.setProperty('--fb', `linear-gradient(${look.zenith.getStyle()}, ${look.mid.getStyle()} 55%, ${look.horizon.getStyle()} 85%, #05070c)`);
    document.dispatchEvent(new Event('hero:error'));
  };
  let mounted = null;
  try { mounted = driver?.mountStage(
    stage,
    (renderer, el, invalidate) => {
      invalidateStage = invalidate;
      const h = driver.createHero(renderer, el, {
        previousOpening, requestedOpening:new URLSearchParams(location.search).get('view'),
        initialShare,
        now: () => {
          if (sky.live && !sky.transitioning && !sky.playing && !selectedYmd) return new Date();
          const { year, month, day } = activeYmd();
          return jstDateFromYMD(year, month, day, wrapDay(shown()));
        },
        cloudTravelMinutes: () => sky.clouds(performance.now()),
        quality,
        qualityPreset,
        lang: en?'en':'ja',
        trips: JSON.parse(stage.dataset.trips ?? '[]'),
        get reducedMotion() { return motion.matches; },
        get cameraPaused() { return cameraPaused; },
        onStatus,
        onTelemetry: (t) => renderTelemetry(t),
        get onFrameSubmitted() { return onFrameSubmitted; },
        onProgress: progress => document.dispatchEvent(new CustomEvent('hero:progress', {detail:progress})),
        onBuilt: invalidate,
        onContextLost: () => { if (contextNotice) contextNotice.hidden = false; },
        onContextRestored: () => { if (contextNotice) contextNotice.hidden = true; },
        onSpaceMouse: (status, settings) => syncSpaceMouseUI(status, settings),
        onRailwaysReady: (routeIds) => {
          for (const id of routeIds) availableRailways.add(id);
          for (const opt of Array.from(rideRouteSelect.options)) {
            if (availableRailways.has(opt.value)) opt.disabled = false;
          }
          rideRouteCustom.sync();
        },
        onRideState: (snap) => {
          if (!snap) {
            if (rideActive) stopRideUI(false, false, false);
            return;
          }
          renderRideState(snap);
        },
        onReady: () => {
          hero.classList.remove('is-finishing-3d');
          hero.classList.add('is-ready'); spotSelect.disabled=false;exploreToggle.disabled=false;exploreHelp.disabled=false;timeSlider.disabled=false;skyToggle.disabled=false;
          if (liveWeatherToggle) liveWeatherToggle.disabled = false;
          if (cinemaToggle) cinemaToggle.disabled = false;
          if (minimalToggle) minimalToggle.disabled = false;
          if (birdToggle) birdToggle.disabled = false;
          if (RIDE_UI_ENABLED && rideToggle) rideToggle.disabled = false;
          const smStatus = demo?.spaceMouse.getStatus();
          if (smStatus?.supported && smToggle) {
            smToggle.disabled = false;
            syncSpaceMouseUI(smStatus, demo?.spaceMouse.getSettings() ?? { ...DEFAULT_SPACEMOUSE_SETTINGS });
          }
          rideRouteSelect.disabled = false;
          rideRouteCustom.sync();
          if (playButton) playButton.disabled = false;
          if (speedButton) speedButton.disabled = false;
          if (dateInput) dateInput.disabled = false;
          cardTimeSliders.forEach(s => { s.disabled = false; });
          cameraButton.disabled=false;
          viewButtons.forEach(b=>b.disabled=false);
          spotCustom.sync();
          seasonCustom.sync();
          invalidate();
          setView('city',true,true);
          try { localStorage.setItem(openingKey,panorama); } catch { /* Random selection still works. */ }
          if (!stopRefraction.length) stopRefraction = [mountGlassRefraction(viewBar), mountGlassRefraction(hero.querySelector<HTMLElement>('.time-thumb')!)];
          document.dispatchEvent(new Event('hero:ready'));
          sceneReady=true; syncSpaceMouseVisibility(); updateExploreGuide(); offerFirstVisitTour();
        },
        onError: fallback,
        onAreaLoading: loading=>{areaStatus.hidden=!loading;},
        onExplore: enabled=>{
          if (enabled) closeTour(false);
          hero.classList.toggle('is-exploring',enabled);exploreToggle.setAttribute('aria-pressed',String(enabled));
          labelExplore(enabled);
          dockExploreBtn?.setAttribute('aria-pressed', String(enabled));
          exploreGuideOpen = false;
          syncSpaceMouseVisibility();
          updateExploreGuide();
          exploreTouch.hidden=!enabled;
          if (!enabled) touchControls.reset();
          else if (mobileExplore.matches) hero.scrollIntoView({block:'start',behavior:'instant'});
          card.hidden=enabled||demo?.mode!=='campus'||minimalActive||birdActive;
          spotCard.hidden=enabled||!currentAtSpot||minimalActive||birdActive;
          syncPresetBar();
          if (enabled) { const t = demo?.getTelemetry(); if (t) renderTelemetry(t); }
          else if (!minimalActive && !cinemaActive && !birdActive) clearTelemetry();
          demo?.invalidateLabels?.();
        },
        onBirdFlight: (flying) => {
          birdActive = flying;
          if (flying) closeTour(false);
          hero.classList.toggle('is-flying', flying);
          birdToggle?.setAttribute('aria-pressed', String(flying));
          if (birdHud) birdHud.hidden = !flying;
          if (birdBoostBtn) {
            birdBoostBtn.hidden = !flying;
            birdBoostBtn.classList.remove('is-held');
          }
          if (flying) {
            exploreGuideOpen = false;
            setSpaceMousePanelOpen(false);
            updateExploreGuide();
            exploreTouch.hidden = true;
            touchControls.reset();
            card.hidden = true;
            spotCard.hidden = true;
            if (mobileExplore.matches) hero.scrollIntoView({ block: 'start', behavior: 'instant' });
            const t = demo?.getTelemetry();
            if (t) renderTelemetry(t);
          } else {
            card.hidden = demo?.exploring || demo?.mode !== 'campus' || minimalActive || cinemaActive;
            spotCard.hidden = demo?.exploring || !currentAtSpot || minimalActive || cinemaActive;
            if (!minimalActive && !cinemaActive && !rideActive && !demo?.exploring) clearTelemetry();
          }
          syncPresetBar();
          demo?.invalidateLabels?.();
        },
        onAction: (target) => demo?.flyTo(target),
        onMode: setView,
        avoid: () => {
          const base = stage.getBoundingClientRect();
          if (cinemaActive) return [];
          const isExploring = hero.classList.contains('is-exploring');
          const isFlying = hero.classList.contains('is-flying');
          const isCampus = hero.dataset.view === 'campus';
          const isSpot = hero.dataset.view === 'spot';
          const copyVisible = !isExploring && !isFlying && !isCampus && !isSpot;
          const skyVisible = (!isCampus && !isSpot) || isExploring || isFlying;
          const rectOf = (el: Element | null, tightText = false) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return null;
            let r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            if (tightText) {
              const range = document.createRange();
              range.selectNodeContents(el);
              const tr = range.getBoundingClientRect();
              if (tr.width > 0 && tr.height > 0) r = tr;
            }
            return { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height };
          };
          // Only avoid visible HUD elements, hugging copy text tightly so empty grid track space never hides centre landmarks.
          const boxes = [
            ...(copyVisible
              ? [
                  rectOf(hero.querySelector('.copy .next-chip')),
                  rectOf(hero.querySelector('.copy .eyebrow'), true),
                  rectOf(hero.querySelector('.copy h1'), true),
                  rectOf(hero.querySelector('.copy .lead-full'), true),
                  rectOf(hero.querySelector('.copy .lead-short'), true),
                  rectOf(hero.querySelector('.copy .traits')),
                  ...Array.from(hero.querySelectorAll('.copy .ctas > *')).map((n) => rectOf(n)),
                ]
              : []),
            skyVisible ? rectOf(skyChip) : null,
            rectOf(skyToggle),
            exploreGuide.hidden ? null : rectOf(exploreGuide),
            presetBar?.hidden ? null : rectOf(presetBar),
            minimalDock?.hidden ? null : rectOf(minimalDock),
            rideHud?.hidden ? null : rectOf(rideHud),
            birdHud?.hidden ? null : rectOf(birdHud),
            birdBoostBtn?.hidden ? null : rectOf(birdBoostBtn),
            card.hidden ? null : rectOf(card),
            spotCard.hidden ? null : rectOf(spotCard),
            rectOf(document.querySelector('.site-header')),
            rectOf(hero.querySelector('.views')),
            rectOf(hero.querySelector('.spot-nav')),
            tourOpen && tourCard1 && !tourCard1.hidden ? rectOf(tourCard1) : null,
            tourOpen && tourCard2 && !tourCard2.hidden ? rectOf(tourCard2) : null,
            smPanel && !smPanel.hidden ? rectOf(smPanel) : null,
            hero.querySelector('[data-minimap].is-visible') ? rectOf(hero.querySelector('[data-minimap]')) : null,
            ...(exploreTouch.hidden ? [] : Array.from(exploreTouch.children).map((n) => rectOf(n))),
          ];
          return boxes.filter((r): r is { x: number; y: number; w: number; h: number } => !!r);
        },
      });
      h.spaceMouse.setSettings(savedSpaceMouseSettings);
      h.setBirdSpeed(birdSpeed);
      smSettingsLoaded = true;
      syncSpaceMouseUI(h.spaceMouse.getStatus(), h.spaceMouse.getSettings());
      if (smDriverOptIn && h.spaceMouse.getStatus().driverSupported) {
        void canConnectDriverWithoutPrompt().then((allowed) => {
          if (allowed) void h.spaceMouse.connectDriver(2000);
        });
      }
      return (demo = h);
    },
    // The scene already uses a multisampled HDR target. Its final full-screen quad
    // needs no second antialiasing buffer on the default framebuffer.
    { maxDpr: quality < 0.75 ? 1.5 : coarse ? 2.0 : 2.25, alwaysOn: false, antialias: false },
  ) ?? null; } catch (error) { console.warn('Kyoto scene unavailable', error); }

  const renderTelemetry = (t: HeroTelemetry) => {
    const autoBtn = anglePresetBtns.find((b) => b.dataset.anglePreset === 'auto');
    if (autoBtn) autoBtn.setAttribute('aria-pressed', String(Boolean(demo?.autoOrbit && !motion.matches)));
    const active = minimalActive || cinemaActive || rideActive || birdActive || hero.classList.contains('is-exploring');
    if (!active) return;
    if (telemetryLeft) {
      const dir = compassPoint((t.headingDeg * Math.PI) / 180);
      telemetryLeft.textContent = `ALT ${Math.round(t.altitudeM)}m · ${t.lat.toFixed(3)}°N ${t.lon.toFixed(3)}°E · ${String(Math.round(t.headingDeg)).padStart(3, '0')}° ${dir}`;
    }
    if (telemetryRight) {
      const sunAlt = `${t.sunAltDeg >= 0 ? '+' : ''}${Math.round(t.sunAltDeg)}°`;
      telemetryRight.textContent = t.kelvin ? `SUN ${sunAlt} · ${t.kelvin}K` : `NIGHT · SUN ${sunAlt}`;
    }
  };
  const clearTelemetry = () => {
    if (telemetryLeft) telemetryLeft.textContent = '';
    if (telemetryRight) telemetryRight.textContent = '';
  };
  const syncPresetBar = () => {
    const mobileCardOpen = mobileExplore.matches && (!card.hidden || !spotCard.hidden);
    const show = Boolean(demo && sceneReady && !cinemaActive && !rideActive && !birdActive && !mobileCardOpen && (minimalActive || demo.exploring || demo.orbiting || demo.mode === 'campus'));
    if (presetBar) presetBar.hidden = !show;
    if (altPresetsGroup) altPresetsGroup.hidden = !(demo?.exploring || minimalActive);
    const autoBtn = anglePresetBtns.find((b) => b.dataset.anglePreset === 'auto');
    if (autoBtn) {
      autoBtn.disabled = motion.matches;
      autoBtn.setAttribute('aria-pressed', String(Boolean(demo?.autoOrbit && !motion.matches)));
    }
  };
  mobileExplore.addEventListener('change', syncPresetBar);
  motion.addEventListener?.('change', () => {
    syncPresetBar();
    if (lastRideSnap) renderRideState(lastRideSnap);
  });
  const kickPresetEase = (ms = 550) => {
    easeKickUntil = performance.now() + ms;
    if (easeKickRaf) return;
    const tick = (now: number) => {
      invalidateStage?.();
      if (now < easeKickUntil && !motion.matches) easeKickRaf = requestAnimationFrame(tick);
      else easeKickRaf = 0;
    };
    easeKickRaf = requestAnimationFrame(tick);
  };
  const setDockSheet = (next: 'spot' | 'sky' | null) => {
    if (next === null && dockSheet === null) return;
    dockSheet = dockSheet === next ? null : next;
    hero.classList.toggle('is-dock-spot', minimalActive && dockSheet === 'spot');
    hero.classList.toggle('is-dock-sky', minimalActive && dockSheet === 'sky');
    dockSpotBtn?.setAttribute('aria-expanded', String(minimalActive && dockSheet === 'spot'));
    dockSkyBtn?.setAttribute('aria-expanded', String(minimalActive && dockSheet === 'sky'));
    if (minimalActive && dockSheet === 'spot') {
      spotCustom.open();
      spotCustom.trigger.focus({ preventScroll: true });
    } else {
      spotCustom.close();
    }
  };
  const setMinimal = (enabled: boolean, restoreFocus = false) => {
    if (!demo || !sceneReady || minimalActive === enabled) return;
    minimalActive = enabled;
    hero.classList.toggle('is-minimal', enabled);
    minimalToggle?.setAttribute('aria-pressed', String(enabled));
    if (minimalDock) minimalDock.hidden = !enabled;
    setDockSheet(null);
    if (enabled) {
      closeTour(false);
      if (birdActive) demo.setBirdFlight(false, false);
      if (skyOpen) setSkyOpen(false);
      setSpaceMousePanelOpen(false);
      if (exploreGuideOpen) {
        exploreGuideOpen = false;
        updateExploreGuide();
      }
      card.hidden = true;
      spotCard.hidden = true;
      const t = demo.getTelemetry();
      renderTelemetry(t);
    } else {
      setView(demo.mode, true, true);
      if (!demo.exploring && !cinemaActive) clearTelemetry();
    }
    syncPresetBar();
    demo.invalidateLabels();
    invalidateStage?.();
    if (restoreFocus) minimalToggle?.focus({ preventScroll: true });
    else if (enabled) dockExitBtn?.focus({ preventScroll: true });
  };

  const releaseWakeLock = () => {
    const lock = wakeLock;
    wakeLock = null;
    if (lock) void lock.release().catch(() => {});
  };
  const requestWakeLock = async () => {
    if (!cinemaActive || wakeLock || wakeLockPending || typeof navigator === 'undefined' || !navigator.wakeLock?.request) return;
    wakeLockPending = true;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!cinemaActive) {
        void sentinel.release().catch(() => {});
        return;
      }
      wakeLock = sentinel;
      sentinel.addEventListener?.('release', () => {
        if (wakeLock === sentinel) wakeLock = null;
      });
    } catch { /* Wake Lock is optional. */ } finally {
      wakeLockPending = false;
    }
  };
  const renderCinemaCaption = (cut: CinemaCut | null) => {
    if (cinemaTitle) cinemaTitle.textContent = cut ? (en ? cut.en : cut.ja) : '';
    if (cinemaSub) cinemaSub.textContent = cut ? (en ? cut.subtitleEn : cut.subtitleJa) : '';
  };
  const syncCinemaLabels = () => {
    if (cinemaToggle) {
      cinemaToggle.textContent = en ? 'Cinema' : 'おまかせ';
      cinemaToggle.title = en ? 'Automated Kyoto cinema tour' : '京都の名所を自動で巡るおまかせ鑑賞モード';
    }
    if (cinemaBadge) cinemaBadge.textContent = en ? 'CINEMA TOUR' : 'おまかせ鑑賞';
    if (cinemaExit) cinemaExit.textContent = en ? 'Exit' : '終了';
    if (cinemaHud) cinemaHud.setAttribute('aria-label', en ? 'Cinema tour' : 'おまかせ鑑賞モード');
    if (cinemaPrev) cinemaPrev.setAttribute('aria-label', en ? 'Previous scene' : '前の景色');
    if (cinemaNext) cinemaNext.setAttribute('aria-label', en ? 'Next scene' : '次の景色');
    renderCinemaCaption(cinemaCut);
  };
  const applyCinemaCut = (cut: CinemaCut) => {
    if (!cinema || !cinemaMod) return;
    const mod = cinemaMod;
    cinemaCut = cut;
    renderCinemaCaption(cut);
    const startMinutes = mod.resolveCutStartMinutes(cut, activeYmd());
    const now = performance.now();
    sky.scrub(startMinutes, jstMinutes(new Date()), now);
    syncNowButtons(false);
    updateSlider(startMinutes);
    showTimeStatus(startMinutes);
    cinemaLastMinute = Math.floor(wrapDay(startMinutes));
    const gen = ++cinemaGen;
    if (demo) {
      void demo.cutTo(cut.target, { yaw: cut.yawOffset, pitch: cut.pitchOffset })
        .catch(() => false)
        .then((ok) => {
          if (!cinemaActive || !cinema || gen !== cinemaGen) return;
          if (ok) {
            consecutiveCutFailures = 0;
            cinema.notifyReady();
            return;
          }
          consecutiveCutFailures++;
          if (consecutiveCutFailures >= mod.CINEMA_CUTS.length) stopCinema(true);
          else cinema.skipFailed();
        });
    }
  };
  const stepCinema = (now: number) => {
    if (!cinemaActive || !cinema || !cinemaMod) {
      cinemaRaf = 0;
      return;
    }
    const dt = cinemaLastMs ? Math.min(0.1, Math.max(0, (now - cinemaLastMs) / 1000)) : 0;
    cinemaLastMs = now;
    const { year, month, day } = activeYmd();
    const minutesNow = wrapDay(shown());
    const altDeg = sunPosition(jstDateFromYMD(year, month, day, minutesNow)).altitude / (Math.PI / 180);
    const step = cinema.step(dt, altDeg);
    if (step.timedOut) {
      demo?.cancelPendingCut();
      ++cinemaGen;
      consecutiveCutFailures++;
      if (consecutiveCutFailures >= cinemaMod.CINEMA_CUTS.length) {
        stopCinema(true);
        return;
      }
      cinema.skipFailed();
      if (cinemaCurtain) cinemaCurtain.style.opacity = '1';
      invalidateStage?.();
      cinemaRaf = requestAnimationFrame(stepCinema);
      return;
    }
    if (cinemaCurtain) cinemaCurtain.style.opacity = String(step.fadeOpacity);
    if (step.prefetchCut) demo?.prefetchView(step.prefetchCut.target);
    if (step.switchCut) applyCinemaCut(step.switchCut);
    else if (step.phase !== 'loading-cut') {
      sky.scrub(step.minutes, jstMinutes(new Date()), now);
      updateSlider(step.minutes);
      const m = Math.floor(wrapDay(step.minutes));
      if (m !== cinemaLastMinute) {
        cinemaLastMinute = m;
        showTimeStatus(step.minutes);
      }
    }
    invalidateStage?.();
    cinemaRaf = requestAnimationFrame(stepCinema);
  };
  const stopCinema = (restoreFocus = false) => {
    if (!cinemaActive) return;
    const hudFocused = Boolean(cinemaHud?.contains(document.activeElement));
    cinemaActive = false;
    ++cinemaGen;
    cinemaCut = null;
    consecutiveCutFailures = 0;
    cinema?.stop();
    if (cinemaRaf) cancelAnimationFrame(cinemaRaf);
    cinemaRaf = 0;
    cinemaLastMs = 0;
    cinemaLastMinute = -1;
    releaseWakeLock();
    hero.classList.remove('is-cinema');
    cinemaToggle?.setAttribute('aria-pressed', 'false');
    if (cinemaCurtain) cinemaCurtain.style.opacity = '0';
    if (cinemaHud) cinemaHud.hidden = true;
    renderCinemaCaption(null);
    demo?.setCinemaActive(false);
    if (demo) setView(demo.mode, true, true);
    if (!minimalActive && !demo?.exploring) clearTelemetry();
    syncPresetBar();
    if (restoreFocus || hudFocused) cinemaToggle?.focus({ preventScroll: true });
  };
  const renderRideState = (snap: RideSnapshot | null) => {
    lastRideSnap = snap;
    if (!snap) return;
    if (rideRouteSelect.value !== snap.route.id) {
      rideRouteSelect.value = snap.route.id;
      rideRouteCustom.sync();
    }
    for (const btn of rideSeatBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset.rideSeat === snap.seat));
    }
    if (ridePlayBtn) {
      const paused = snap.paused || motion.matches;
      ridePlayBtn.disabled = motion.matches;
      ridePlayBtn.setAttribute('aria-pressed', String(!paused));
      ridePlayBtn.textContent = paused ? (en ? 'Play' : '再生') : (en ? 'Pause' : '一時停止');
    }
    if (rideSpeedBtn) {
      rideSpeedBtn.disabled = motion.matches;
      rideSpeedBtn.textContent = `${snap.speedMult}×`;
    }
    if (rideSeek && !rideSeeking) {
      rideSeek.value = String(Math.round(snap.progress * 1000));
    }
    if (rideCallout) rideCallout.textContent = en ? snap.calloutEn : snap.calloutJa;
    if (rideMeta) {
      rideMeta.textContent = motion.matches
        ? (en ? 'Reduced motion' : '省モーション')
        : `${snap.speedKmh} km/h`;
    }
  };
  const syncRideLabels = () => {
    if (rideToggle) {
      rideToggle.textContent = en ? 'Ride' : '車窓';
      rideToggle.title = en ? 'Train window & Kyoto scenic flight' : '電車の車窓・京都遊覧フライト';
    }
    if (dockRideBtn) {
      const label = en ? 'Train & scenic flight' : '車窓・遊覧フライト';
      dockRideBtn.setAttribute('aria-label', label);
      dockRideBtn.title = label;
    }
    if (rideHud) rideHud.setAttribute('aria-label', en ? 'Kyoto Ride & scenic flight controls' : '車窓・遊覧フライト操作');
    if (rideExitBtn) rideExitBtn.textContent = en ? 'Exit' : '降りる';
    if (rideSeek) rideSeek.setAttribute('aria-label', en ? 'Route progress' : '走行位置');
    for (const btn of rideSeatBtns) {
      const s = btn.dataset.rideSeat as RideSeat;
      btn.textContent = s === 'front' ? (en ? 'Cab' : '先頭') : s === 'left' ? (en ? 'Left' : '左窓') : (en ? 'Right' : '右窓');
    }
    rideRouteCustom.sync();
    if (lastRideSnap) renderRideState(lastRideSnap);
    else if (ridePlayBtn) ridePlayBtn.textContent = en ? 'Pause' : '一時停止';
  };
  const stopRideUI = (flyBack = false, restoreFocus = false, reapplyView = !flyBack) => {
    if (!rideActive) return;
    const hudFocused = Boolean(rideHud?.contains(document.activeElement));
    rideActive = false;
    lastRideSnap = null;
    hero.classList.remove('is-riding');
    rideToggle?.setAttribute('aria-pressed', 'false');
    dockRideBtn?.setAttribute('aria-pressed', 'false');
    rideRouteCustom.close();
    if (rideHud) rideHud.hidden = true;
    demo?.stopRide(flyBack);
    if (demo && !flyBack && reapplyView) setView(demo.mode, true, true);
    if (!minimalActive && !cinemaActive && !demo?.exploring) clearTelemetry();
    syncPresetBar();
    demo?.invalidateLabels();
    invalidateStage?.();
    if (restoreFocus || hudFocused) rideToggle?.focus({ preventScroll: true });
  };
  const startRideUI = async (routeId?: string) => {
    if (!RIDE_UI_ENABLED || !demo || !sceneReady || rideStarting) return;
    closeTour(false);
    if (birdActive) demo.setBirdFlight(false, false);
    if (cinemaActive) stopCinema(false);
    if (minimalActive) setMinimal(false);
    setSpaceMousePanelOpen(false);
    rideStarting = true;
    let ok = false;
    try {
      ok = await demo.startRide(routeId ?? (rideRouteSelect.value || undefined));
    } finally {
      rideStarting = false;
    }
    if (!ok) return;
    rideActive = true;
    rideSpeedIdx = 1;
    demo.setRideSpeed(RIDE_SPEEDS[1]);
    if (ridePlayBtn) ridePlayBtn.disabled = motion.matches;
    if (rideSpeedBtn) rideSpeedBtn.disabled = motion.matches;
    hero.classList.add('is-riding');
    rideToggle?.setAttribute('aria-pressed', 'true');
    dockRideBtn?.setAttribute('aria-pressed', 'true');
    if (rideHud) rideHud.hidden = false;
    card.hidden = true;
    spotCard.hidden = true;
    syncPresetBar();
    renderTelemetry(demo.getTelemetry());
    demo.invalidateLabels();
    invalidateStage?.();
    rideRouteCustom.trigger.focus({ preventScroll: true });
  };

  const startCinema = async () => {
    if (!demo || !sceneReady || cinemaActive || cinemaStarting) return;
    closeTour(false);
    if (birdActive) demo.setBirdFlight(false, false);
    if (rideActive) stopRideUI(false);
    if (minimalActive) setMinimal(false);
    setSpaceMousePanelOpen(false);
    if (exploreGuideOpen) {
      exploreGuideOpen = false;
      updateExploreGuide();
    }
    if (sky.playing) stopTimelapse();
    if (skyOpen) setSkyOpen(false);
    cinemaStarting = true;
    try {
      cinemaMod ??= await import('./cinema-mode');
      cinema ??= cinemaMod.createCinemaController(
        cinemaMod.CINEMA_CUTS,
        (cut) => cinemaMod!.resolveCutStartMinutes(cut, activeYmd()),
      );
    } finally {
      cinemaStarting = false;
    }
    if (cinemaActive || rideActive) return;
    cinemaActive = true;
    consecutiveCutFailures = 0;
    hero.classList.add('is-cinema');
    cinemaToggle?.setAttribute('aria-pressed', 'true');
    if (cinemaHud) cinemaHud.hidden = false;
    card.hidden = true;
    spotCard.hidden = true;
    demo.setCinemaActive(true);
    syncPresetBar();
    const initialTel = demo.getTelemetry();
    renderTelemetry(initialTel);
    cinema.start(0);
    applyCinemaCut(cinemaMod.CINEMA_CUTS[0]);
    if (cinemaCurtain) cinemaCurtain.style.opacity = '1';
    void requestWakeLock();
    cinemaLastMs = performance.now();
    cinemaExit?.focus({ preventScroll: true });
    if (!cinemaRaf) cinemaRaf = requestAnimationFrame(stepCinema);
  };
  document.addEventListener('visibilitychange', () => {
    if (cinemaActive && !document.hidden) void requestWakeLock();
    else if (document.hidden) releaseWakeLock();
  });
  window.addEventListener('pagehide', releaseWakeLock);

  document.addEventListener('home:language', () => {
    en = hero.dataset.lang === 'en';
    demo?.setLanguage(en ? 'en' : 'ja');
    updateCameraButton();
    labelExplore(demo?.exploring ?? false);
    updateExploreGuide();
    if (tourOpen) {
      announceTour(tourStep);
      requestAnimationFrame(positionTour);
    }
    syncPlayUi();
    syncCinemaLabels();
    if (minimalToggle) {
      minimalToggle.textContent = en ? 'View' : '鑑賞';
      minimalToggle.title = en ? 'Minimal viewer mode (hide page copy)' : '見出しを隠して風景だけを楽しむ鑑賞モード';
    }
    spotCustom.sync();
    seasonCustom.sync();
    syncRideLabels();
    syncBirdLabels();
    syncSpaceMouseLabels();
    if (demo) syncSpaceMouseUI(demo.spaceMouse.getStatus(), demo.spaceMouse.getSettings());
    if (sceneReady && demo) describeView(demo.mode, viewArrived);
    showTimeStatus(shown());
    syncLiveWeatherUi();
    syncQualityUi();
    demo?.invalidateLabels?.();
  });

  let scrollRaf = 0;
  window.addEventListener('scroll', () => {
    if (tourOpen && hero.getBoundingClientRect().bottom <= 120) closeTour(false);
    if (scrollRaf || !demo) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (tourOpen) positionTour();
      demo?.invalidateLabels?.();
    });
  }, { passive: true });

  const returnToPanorama=()=>demo?.flyTo(panorama);
  const seasonSelect=hero.querySelector<HTMLSelectElement>('[data-season]')!;
  const seasonCustom = enhanceSelect(seasonSelect, { className: 'cs-season', align: 'right' });
  const seasonPills=Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-season-pill]'));
  const applySeason=(value: Season)=>{
    seasonSelect.value=value;
    seasonPills.forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.seasonPill===value)));
    seasonCustom.sync();
    demo?.setSeason(value);
  };
  seasonSelect.addEventListener('change',()=>applySeason(seasonSelect.value as Season));
  seasonPills.forEach(btn=>btn.addEventListener('click',()=>applySeason(btn.dataset.seasonPill as Season)));
  if (initialShare?.s) {
    seasonSelect.value = initialShare.s;
    seasonPills.forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.seasonPill===initialShare.s)));
    seasonCustom.sync();
  }

  let liveWeather: LiveKyotoWeather | null = null;
  let liveWeatherState: 'off' | 'loading' | 'on' | 'error' = 'off';
  let liveWeatherAbort: AbortController | null = null;
  const syncLiveWeatherUi = () => {
    const active = liveWeatherState === 'on' || liveWeatherState === 'loading';
    liveWeatherToggle?.setAttribute('aria-pressed', String(active));
    if (liveWeatherLabel) {
      liveWeatherLabel.textContent = en ? 'Live Kyoto weather (JMA)' : 'きょうの気象（気象庁）';
    }
    if (!liveWeatherMeta) return;
    if (liveWeatherState === 'loading') {
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = en ? 'Fetching JMA Kyoto weather…' : '気象庁の京都気象を取得中…';
    } else if (liveWeatherState === 'error') {
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = en ? 'JMA weather unavailable; using seasonal sky' : '取得失敗のため標準の空を表示しています';
    } else if (liveWeatherState === 'on' && liveWeather) {
      const parts = [en ? liveWeather.summaryEn : liveWeather.summaryJa];
      if (liveWeather.tempC !== null) parts.push(en ? `${liveWeather.tempC.toFixed(1)}°C` : `${liveWeather.tempC.toFixed(1)}℃`);
      if (liveWeather.humidityPct !== null) parts.push(`${Math.round(liveWeather.humidityPct)}%`);
      parts.push(en ? 'JMA' : '気象庁');
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = parts.join(' · ');
    } else {
      liveWeatherMeta.hidden = true;
      liveWeatherMeta.textContent = '';
    }
  };
  syncLiveWeatherUi();
  disableLiveWeather = () => {
    if (liveWeatherState === 'off') return;
    liveWeatherAbort?.abort();
    liveWeatherAbort = null;
    liveWeatherState = 'off';
    liveWeather = null;
    demo?.setLiveWeather(null);
    syncLiveWeatherUi();
    invalidateStage?.();
  };
  liveWeatherToggle?.addEventListener('click', async () => {
    if (liveWeatherState === 'on' || liveWeatherState === 'loading') {
      disableLiveWeather();
      return;
    }
    liveWeatherAbort?.abort();
    const ctrl = new AbortController();
    liveWeatherAbort = ctrl;
    const timer = window.setTimeout(() => ctrl.abort(), 9000);
    liveWeatherState = 'loading';
    syncLiveWeatherUi();
    try {
      const res = await fetch('/api/kyoto-weather.json', { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as LiveKyotoWeather;
      if (liveWeatherAbort !== ctrl || data?.source !== 'jma') return;
      liveWeather = data;
      liveWeatherState = 'on';
      demo?.setLiveWeather(data);
    } catch {
      if (liveWeatherAbort !== ctrl) return;
      liveWeather = null;
      liveWeatherState = 'error';
      demo?.setLiveWeather(null);
    } finally {
      window.clearTimeout(timer);
      if (liveWeatherAbort === ctrl) liveWeatherAbort = null;
      syncLiveWeatherUi();
      invalidateStage?.();
    }
  });
  exploreToggle.addEventListener('click',()=>demo?.setExploring(!demo.exploring));
  const hasScrollableAncestorY = (start: Element | null, deltaY: number): boolean => {
    if (deltaY === 0) return false;
    for (let el: Element | null = start; el && el !== hero; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll') continue;
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      if (deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) {
        return true;
      }
    }
    return false;
  };
  hero.addEventListener('wheel', (e) => {
    // Sideways swipes keep scrolling horizontal chip rows; only vertical wheel scrolls the page.
    if ((!hero.classList.contains('is-exploring') && !hero.classList.contains('is-flying')) || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const target = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
    if (target?.closest('input, select, textarea')) return;
    if (hasScrollableAncestorY(target, e.deltaY)) return;
    e.preventDefault();
  }, { capture: true, passive: false });
  smToggle?.addEventListener('click', () => setSpaceMousePanelOpen(smPanel?.hidden ?? false));
  smCloseBtn?.addEventListener('click', () => {
    setSpaceMousePanelOpen(false);
    smToggle?.focus({ preventScroll: true });
  });
  smPanel?.addEventListener('pointerdown', (e) => e.stopPropagation());
  smPanel?.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  smPanel?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setSpaceMousePanelOpen(false);
      smToggle?.focus({ preventScroll: true });
      return;
    }
    e.stopPropagation();
  });
  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Node;
    if (smPanel && !smPanel.hidden && !smPanel.contains(target) && !smToggle?.contains(target)) {
      setSpaceMousePanelOpen(false);
    }
    if (skyOpen && !mobileExplore.matches && !skyChip.contains(target) && !skyToggle.contains(target) && !exploreTime.contains(target)) {
      setSkyOpen(false);
    }
  });
  smConnectDriverBtn?.addEventListener('click', async () => {
    if (!demo || smDriverConnecting) return;
    smDriverConnecting = true;
    syncSpaceMouseUI(demo.spaceMouse.getStatus(), demo.spaceMouse.getSettings());
    try {
      const ok = await demo.spaceMouse.connectDriver();
      if (ok) {
        smDriverOptIn = true;
        saveSpaceMouseSettings(demo.spaceMouse.getSettings());
      }
    } finally {
      smDriverConnecting = false;
      if (demo) syncSpaceMouseUI(demo.spaceMouse.getStatus(), demo.spaceMouse.getSettings());
    }
  });
  smConnectUsbBtn?.addEventListener('click', async () => {
    if (!demo) return;
    const ok = await demo.spaceMouse.connect();
    if (ok) {
      smDriverOptIn = false;
      saveSpaceMouseSettings(demo.spaceMouse.getSettings());
    }
  });
  smDisconnectBtn?.addEventListener('click', async () => {
    if (!demo) return;
    smDriverOptIn = false;
    saveSpaceMouseSettings(demo.spaceMouse.getSettings());
    await demo.spaceMouse.disconnect();
  });
  smResetBtn?.addEventListener('click', () => returnToPanorama());
  smModeButtons.forEach((b) =>
    b.addEventListener('click', () => demo?.spaceMouse.setSettings({ mode: b.dataset.smMode as 'earth' | 'drone' })),
  );
  smDirButtons.forEach((b) =>
    b.addEventListener('click', () => demo?.spaceMouse.setSettings({ direction: b.dataset.smDir as 'camera' | 'grab' })),
  );
  smSpeedInput?.addEventListener('input', () => {
    const val = Number(smSpeedInput.value);
    if (Number.isFinite(val)) demo?.spaceMouse.setSettings({ speed: val });
  });
  smHorizonInput?.addEventListener('change', () => demo?.spaceMouse.setSettings({ horizonLock: smHorizonInput.checked }));
  smDominantInput?.addEventListener('change', () => demo?.spaceMouse.setSettings({ dominant: smDominantInput.checked }));
  cinemaToggle?.addEventListener('click', () => {
    if (cinemaActive) stopCinema(true);
    else void startCinema();
  });
  cinemaPrev?.addEventListener('click', () => cinema?.prev());
  cinemaNext?.addEventListener('click', () => cinema?.next());
  cinemaExit?.addEventListener('click', () => stopCinema(true));
  stage.addEventListener('pointerdown', (e) => {
    syncPresetBar();
    if (!cinemaActive) return;
    if ((e.target as Element | null)?.closest('.cinema-hud')) return;
    stopCinema(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const t = e.target;
    if (tourOpen && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeTour(true);
      return;
    }
    if (!cinemaActive && !rideActive && birdActive && e.key === 'Escape') {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (skyOpen) {
        setSkyOpen(false);
        return;
      }
      demo?.setBirdFlight(false, true);
      return;
    }
    if (!cinemaActive && !rideActive && e.key === 'Escape' && skyOpen) {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setSkyOpen(false);
      (demo?.exploring && mobileExplore.matches ? exploreTime : skyToggle).focus({ preventScroll: true });
      return;
    }
    if (!cinemaActive && !rideActive && e.key === 'Escape' && exploreGuideOpen && hero.classList.contains('is-exploring')) {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      exploreGuideOpen = false;
      updateExploreGuide();
      exploreHelp.focus({ preventScroll: true });
      return;
    }
    if (!cinemaActive && rideActive && e.key === 'Escape') {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      if (dockSheet) {
        const prevSheet = dockSheet;
        setDockSheet(null);
        (prevSheet === 'spot' ? dockSpotBtn : dockSkyBtn)?.focus({ preventScroll: true });
        return;
      }
      if (skyOpen) {
        setSkyOpen(false);
        (demo?.exploring ? exploreTime : skyToggle).focus({ preventScroll: true });
        return;
      }
      e.stopImmediatePropagation();
      stopRideUI(false, true);
      return;
    }
    if (!cinemaActive) return;
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select'))) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      stopCinema(true);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cinema?.next();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cinema?.prev();
    }
  }, { capture: true });
  back.addEventListener('click', returnToPanorama);
  spotBack.addEventListener('click', returnToPanorama);
  spotReturn.addEventListener('click', returnToPanorama);
  spotSelect.addEventListener('change',()=>{
    if (minimalActive && dockSheet === 'spot') setDockSheet(null);
    if (REGIONAL_PLACES.some(p=>'region-'+p.id===spotSelect.value) || EXTRA_LANDMARKS.some(m=>m.id===spotSelect.value)) demo?.flyTo(spotSelect.value as HeroView);
    else if (SPOTS.some(spot=>spot.id===spotSelect.value)) demo?.flyTo(spotDestination(spotSelect.value as SpotId));
  });
  minimalToggle?.addEventListener('click', () => setMinimal(!minimalActive, minimalActive));
  dockSpotBtn?.addEventListener('click', () => setDockSheet('spot'));
  dockSkyBtn?.addEventListener('click', () => setDockSheet('sky'));
  dockExploreBtn?.addEventListener('click', () => {
    setDockSheet(null);
    demo?.setExploring(!demo.exploring);
  });
  dockCinemaBtn?.addEventListener('click', () => void startCinema());
  if (RIDE_UI_ENABLED) {
    dockRideBtn?.addEventListener('click', () => {
      setDockSheet(null);
      if (rideActive) stopRideUI(false, true);
      else void startRideUI();
    });
    rideToggle?.addEventListener('click', () => {
      if (rideActive) stopRideUI(false, true);
      else void startRideUI();
    });
  }
  /* --- bird flight UI events --- */
  birdToggle?.addEventListener('click', () => {
    if (!demo || !sceneReady) return;
    if (birdActive) {
      demo.setBirdFlight(false, true);
      return;
    }
    if (cinemaActive) stopCinema(false);
    if (minimalActive) setMinimal(false);
    if (rideActive) stopRideUI(false);
    demo.setBirdFlight(true);
  });
  birdExitBtn?.addEventListener('click', () => {
    demo?.setBirdFlight(false, true);
  });
  birdSpeedInput?.addEventListener('input', () => {
    const next = clampBirdSpeed(Number(birdSpeedInput.value));
    birdSpeed = next;
    syncBirdSpeedUi();
    demo?.setBirdSpeed(next);
    try { localStorage.setItem(BIRD_SPEED_KEY, next.toFixed(1)); } catch { /* Storage is optional. */ }
  });
  birdSpeedInput?.addEventListener('pointerup', () => { birdSpeedInput.blur(); });
  birdSpeedInput?.addEventListener('change', () => { birdSpeedInput.blur(); });
  birdHud?.addEventListener('pointerdown', (e) => e.stopPropagation());
  if (birdBoostBtn) {
    const releaseBoost = (e?: Event) => {
      birdBoostBtn.classList.remove('is-held');
      demo?.setBirdBoost(false);
      if (e instanceof PointerEvent && birdBoostBtn.hasPointerCapture(e.pointerId)) {
        birdBoostBtn.releasePointerCapture(e.pointerId);
      }
    };
    birdBoostBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { birdBoostBtn.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      birdBoostBtn.classList.add('is-held');
      demo?.setBirdBoost(true);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
      birdBoostBtn.addEventListener(ev, releaseBoost);
    }
  }
  /* --- end bird flight UI events --- */

  dockExitBtn?.addEventListener('click', () => setMinimal(false, true));
  rideExitBtn?.addEventListener('click', () => stopRideUI(false, true));
  rideRouteSelect.addEventListener('change', () => {
    if (!demo || !rideRouteSelect.value) return;
    demo.setRideRoute(rideRouteSelect.value);
    invalidateStage?.();
  });
  rideSeatBtns.forEach((btn) =>
    btn.addEventListener('click', () => {
      if (!demo) return;
      demo.setRideSeat(btn.dataset.rideSeat as RideSeat);
      invalidateStage?.();
    }),
  );
  ridePlayBtn?.addEventListener('click', () => {
    if (!demo || !lastRideSnap) return;
    demo.setRidePaused(!lastRideSnap.paused);
    invalidateStage?.();
  });
  rideSpeedBtn?.addEventListener('click', () => {
    if (!demo) return;
    rideSpeedIdx = (rideSpeedIdx + 1) % RIDE_SPEEDS.length;
    demo.setRideSpeed(RIDE_SPEEDS[rideSpeedIdx]);
    invalidateStage?.();
  });
  rideSeek?.addEventListener('pointerdown', () => { rideSeeking = true; });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    rideSeek?.addEventListener(ev, () => { rideSeeking = false; });
  }
  rideSeek?.addEventListener('input', () => {
    if (!demo || !rideSeek) return;
    demo.setRideProgress(Number(rideSeek.value) / 1000);
    invalidateStage?.();
  });
  anglePresetBtns.forEach((btn) =>
    btn.addEventListener('click', () => {
      if (!demo) return;
      const preset = btn.dataset.anglePreset as 'top' | 'oblique' | 'auto';
      demo.setAnglePreset(preset);
      syncPresetBar();
      if (preset !== 'auto') kickPresetEase();
    }),
  );
  altPresetBtns.forEach((btn) =>
    btn.addEventListener('click', () => {
      if (!demo) return;
      demo.setAltitudePreset(btn.dataset.altPreset as AltitudePreset);
      syncPresetBar();
      kickPresetEase();
    }),
  );
  hero.addEventListener('keydown', (e) => {
    if (cinemaActive) return;
    if (e.key === 'Escape' && dockSheet) {
      const prevSheet = dockSheet;
      setDockSheet(null);
      (prevSheet === 'spot' ? dockSpotBtn : dockSkyBtn)?.focus({ preventScroll: true });
    }
    else if (e.key === 'Escape' && skyOpen) { setSkyOpen(false); (demo?.exploring && mobileExplore.matches ? exploreTime : skyToggle).focus({preventScroll:true}); }
    else if (e.key === 'Escape' && smPanel && !smPanel.hidden) { setSpaceMousePanelOpen(false); smToggle?.focus({ preventScroll: true }); }
    else if (e.key === 'Escape' && rideActive) stopRideUI(false, true);
    else if(e.key==='Escape'&&demo?.exploring){demo.setExploring(false);(minimalActive ? dockExploreBtn : exploreToggle)?.focus({preventScroll:true});}
    else if (e.key === 'Escape' && minimalActive) setMinimal(false, true);
    else if (e.key === 'Escape' && (demo?.mode === 'campus'||demo?.orbiting)) returnToPanorama();
  });

  viewButtons.forEach((b) =>
    b.addEventListener('click', () => {
      if (!demo) return;
      demo.flyTo(b.dataset.view as HeroView);
    }),
  );
  // Like Glisse's tab bar, the selected lens can be dragged as well as clicked.
  let viewDrag: { id: number; x: number; moved: boolean; target: HTMLButtonElement } | null = null;
  let suppressViewClick = false;
  const nearestView = (x: number) => viewButtons.reduce((nearest, button) => {
    const r = button.getBoundingClientRect();
    const distance = Math.abs(x - (r.left + r.width / 2));
    return distance < nearest.distance ? { button, distance } : nearest;
  }, { button: viewButtons[0], distance: Infinity }).button;
  viewOptions.addEventListener('pointerdown', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-view]');
    if (!button || button.disabled || event.button !== 0) return;
    viewDrag = { id: event.pointerId, x: event.clientX, moved: false, target: button };
    viewOptions.classList.add('is-held');
  });
  window.addEventListener('pointermove', event => {
    if (!viewDrag || event.pointerId !== viewDrag.id) return;
    if (!viewDrag.moved && Math.abs(event.clientX - viewDrag.x) > 6) {
      viewDrag.moved = true;
      viewOptions.setPointerCapture(event.pointerId);
      viewLens.hidden = false;
      viewOptions.classList.add('is-dragging');
    }
    if (!viewDrag.moved) return;
    const bounds = viewBar.getBoundingClientRect();
    if (event.clientX > bounds.right - 28) viewBar.scrollLeft += 12;
    else if (event.clientX < bounds.left + 28) viewBar.scrollLeft -= 12;
    viewDrag.target = nearestView(event.clientX);
    const width = viewDrag.target.offsetWidth;
    const left = Math.max(0, Math.min(viewOptions.scrollWidth - width, event.clientX - viewOptions.getBoundingClientRect().left - width / 2));
    viewLens.style.width = `${width}px`;
    viewLens.style.transform = `translateX(${left}px)`;
  });
  const finishViewDrag = (event: PointerEvent) => {
    if (!viewDrag || event.pointerId !== viewDrag.id) return;
    const { moved, target } = viewDrag;
    viewDrag = null;
    viewOptions.classList.remove('is-held', 'is-dragging');
    if (moved && event.type === 'pointerup') {
      suppressViewClick = true;
      target.click();
      setTimeout(() => { suppressViewClick = false; }, 0);
    } else if (moved) moveLens(viewButtons.find(b => b.getAttribute('aria-pressed') === 'true'));
  };
  window.addEventListener('pointerup', finishViewDrag);
  window.addEventListener('pointercancel', finishViewDrag);
  window.addEventListener('blur', () => {
    if (!viewDrag) return;
    viewDrag = null;
    viewOptions.classList.remove('is-held', 'is-dragging');
    moveLens(viewButtons.find(b => b.getAttribute('aria-pressed') === 'true'));
  });
  viewOptions.addEventListener('click', event => {
    if (suppressViewClick && event.isTrusted && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); }
  }, true);
  viewOptions.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const current = viewButtons.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? viewButtons.length - 1
      : Math.max(0, Math.min(viewButtons.length - 1, current + (event.key === 'ArrowRight' ? 1 : -1)));
    if (viewButtons[next].disabled) return;
    event.preventDefault();
    viewButtons[next].click();
    viewButtons[next].focus({ preventScroll: true });
  });

  if (!mounted) {
    stage.classList.add('no-gl');
    fallback();
  }

  /* ── Minimap HUD (free explore / flight) ───────────────────────────────── */
  const minimapEl = hero.querySelector<HTMLElement>('[data-minimap]');
  if (minimapEl) {
    const MINIMAP_HIDDEN_KEY = 'kuas-minimap-hidden';
    let minimapUserHidden = false;
    try {
      minimapUserHidden = localStorage.getItem(MINIMAP_HIDDEN_KEY) === '1';
    } catch { /* Storage is optional. */ }

    const minimap: MinimapController = mountMinimap(minimapEl, {
      lang: en ? 'en' : 'ja',
      reducedMotion: () => motion.matches,
    });
    let minimapTimer = 0;

    const pushMinimapPose = () => {
      if (!demo || document.hidden) return;
      const t = demo.getTelemetry();
      const loc = toLocal(t.lat, t.lon);
      minimap.update({ x: loc.x, z: loc.z, headingDeg: t.headingDeg });
    };

    const canToggleMinimap = () =>
      Boolean(
        demo &&
        hero.classList.contains('is-ready') &&
        !hero.classList.contains('no-3d') &&
        !hero.classList.contains('is-cinema') &&
        !hero.classList.contains('is-minimal') &&
        (hero.classList.contains('is-exploring') || hero.classList.contains('is-flying')),
      );

    const syncMinimapMobileTop = () => {
      if (!mobileExplore.matches) {
        minimapEl.style.removeProperty('--minimap-mobile-top');
        return;
      }
      const nav = hero.querySelector<HTMLElement>('.spot-nav');
      if (!nav) return;
      const heroRect = hero.getBoundingClientRect();
      const navRect = nav.getBoundingClientRect();
      if (navRect.height > 0) {
        const topPx = Math.max(120, Math.round(navRect.bottom - heroRect.top + 12));
        minimapEl.style.setProperty('--minimap-mobile-top', `${topPx}px`);
      }
    };

    const syncMinimapVisibility = () => {
      const show = canToggleMinimap() && !minimapUserHidden;
      if (show) {
        syncMinimapMobileTop();
        pushMinimapPose();
        minimap.setVisible(true);
        if (!minimapTimer) minimapTimer = window.setInterval(pushMinimapPose, 100);
      } else {
        if (minimapTimer) {
          window.clearInterval(minimapTimer);
          minimapTimer = 0;
        }
        minimap.setVisible(false);
      }
      demo?.invalidateLabels?.();
    };

    window.addEventListener('resize', () => {
      if (minimapEl.classList.contains('is-visible')) syncMinimapMobileTop();
    });

    const minimapClassObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(syncMinimapVisibility)
        : null;
    minimapClassObserver?.observe(hero, { attributes: true, attributeFilter: ['class'] });

    document.addEventListener('home:language', () => {
      minimapEl.setAttribute('aria-label', hero.dataset.lang === 'en' ? 'Current location minimap' : '現在地ミニマップ');
      minimap.setLanguage(hero.dataset.lang === 'en' ? 'en' : 'ja');
    });

    document.addEventListener('keydown', (e) => {
      if (
        e.code !== 'KeyM' ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.repeat ||
        e.isComposing ||
        e.defaultPrevented ||
        !canToggleMinimap()
      ) {
        return;
      }
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) {
        return;
      }
      e.preventDefault();
      minimapUserHidden = !minimapUserHidden;
      try {
        if (minimapUserHidden) localStorage.setItem(MINIMAP_HIDDEN_KEY, '1');
        else localStorage.removeItem(MINIMAP_HIDDEN_KEY);
      } catch { /* Preference still applies for this session. */ }
      syncMinimapVisibility();
    });

    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      if (minimapTimer) {
        window.clearInterval(minimapTimer);
        minimapTimer = 0;
      }
      minimapClassObserver?.disconnect();
      minimap.destroy();
    });

    syncMinimapVisibility();
  }
}
