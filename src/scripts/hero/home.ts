import type { FlightHudSnapshot, FlightVehicle, HeroMode, HeroStatus, HeroTelemetry, HeroView } from './scene';
import {
  detectHeroQuality,
  parseQualityPreset,
  QUALITY_PRESET_KEY,
  readSustainedTier0,
  writeSustainedTier0,
  type QualityPreset,
  type QualityTier,
} from './adaptive-quality';
import { createLook, kelvin, lookAt, phaseName } from './palette';
import { parseTaaMode } from './taa.ts';
import { compassPoint, jstDateFromYMD, jstMinutes, jstParts, moonPhaseName, moonPosition, moonTimes, sunPosition } from './astro';
import { createSkyTime, wrapDay } from './sky-time';
import { mountGlassRefraction } from './glisse-refraction';
import { enhanceSelect } from './custom-select';
import { refreshCustomScrollbars } from '../custom-scrollbar';
import { BIRD_SPEED_DEFAULT, SCENIC_FLIGHT_PLANS, clampBirdSpeed, projectCockpitHgs } from './flight-prefs';
import {
  AIRLINER_CAMERA_SPECS,
  deriveExposureMeter,
  deriveFlightPhaseChip,
  findAirlinerCameraSpec,
  formatTouchdownCard,
  getAirlinerCameraHint,
} from './flight-hud-viewfinder';
import { parseWeatherChoice, WEATHER_STORAGE_KEY, type WeatherChoice } from './cloud-weather';
import {
  compassLabel,
  formatAtmosphereSummary,
  type AtmosphereOverride,
  type AtmosphereSnapshot,
} from './atmosphere-sim';
import { parseSoundMode, SOUND_STORAGE_KEY, type SoundMode } from './sound-prefs';
import type { TourRect } from './map-tour';
import type { HeroTourHandle } from '../site-tour-runtime';
import { SPOTS, type SpotId } from '../../data/spots';
import { findVantageForSpot, getVantageForView } from '../../data/livecams';
import { createSyncPipController } from './livecam-panel';
import type { PickedTrainInfo } from './train-spotting';
import { REGIONAL_PLACES, EXTRA_LANDMARKS, NATIONWIDE_LANDMARKS, HERO_SPOT_GROUPS, PANORAMA_VIEWS, VIEWS, VIEW_SUGGESTED_TIME_MIN, isNationwideView, spotDestination } from './views';
import { AIRPORTS_CATALOG, getAirportApproachRunways } from './airports-data';
import type { ViewShareState } from './view-share';
import type { NearbySpotWorksMatch } from './spot-works';
import type { CinemaCut } from './cinema-mode';
import type { HeroTrip } from './labels';
import type {Season} from './seasons';
import type { LiveKyotoWeather } from '../../lib/jma-weather';
import { fetchLiveLocalWeather, liveWeatherBucketKey } from './live-weather';
import { resolveQuickModeKey } from './quick-mode-switch';
import {
  armMobileOomSafeLiteRetry,
  detectMobileOomRecovery,
  startMobileOomHeartbeat,
} from './mobile-oom-guard';
import type { RideSeat, RideSnapshot } from './ride-mode';
import type { SpaceMouseCap, SpaceMouseStatus } from './spacemouse-input';
import type { SpaceMouseSettings } from './spacemouse-camera';
import {
  DEFAULT_GAMEPAD_SETTINGS,
  type GamepadAxes,
  type GamepadSettings,
  type GamepadStatus,
} from './gamepad-input';
import type { StratosphericStatus } from './stratospheric-travel';
import {
  PHOTO_QUESTS,
  evaluatePhotoQuests,
  loadPhotoQuestProgress,
  resetPhotoQuestProgress,
  savePhotoQuestProgress,
  type PhotoQuestDef,
  type PhotoQuestProgress,
} from './photo-quests';
import { fromLocal, toLocal } from './geo';
import type { MinimapData } from './place-name';
import {
  createArrivalTracker,
  loadArrivalBannerEnabled,
  sampleAreaWithCoastalFallback,
  saveArrivalBannerEnabled,
  type AreaSample,
} from './arrival-banner';
import {
  clearTravelSave,
  createTravelAutoSaver,
  formatSavedTripLabel,
  loadTravelSave,
  type SavedTravelState,
  type TravelSaveMode,
} from './travel-save';
import type { AtlasRegionPresetId, MinimapController, MinimapFlightPlan, MinimapHitResult, MinimapMarkerCategory, MinimapPose, MinimapZoomMode } from './minimap';
import { createMinimalFullscreenSync } from './minimal-fullscreen';
import {
  APERTURE_STOPS,
  EV_COMP_MAX,
  EV_COMP_MIN,
  EV_COMP_STEP,
  buildCaptureFilename,
  clampEvComp,
  composeGalleryPrintBlob,
  formatApertureStop,
  formatEvComp,
  getFilmLookMeta,
  parseFilmLook,
  parseFocalLengthMm,
  type ApertureStop,
  type FilmLookId,
  type FocalLengthMm,
} from './film-look';

const RIDE_SPEEDS = [0.5, 1, 2, 4] as const;
const RIDE_UI_ENABLED = false;
const DEFAULT_SPACEMOUSE_FALLBACK: Readonly<SpaceMouseSettings> = {
  mode: 'earth',
  direction: 'camera',
  speed: 1,
  horizonLock: true,
  dominant: false,
};

interface SceneDriver {
  mountStage: typeof import('../gl/stage').mountStage;
  createHero: typeof import('./scene').createHero;
}

export async function startHome(driver?: SceneDriver) {
  const stage = document.querySelector<HTMLElement>('.stage[data-demo="hero"]');
  const hero = stage?.closest<HTMLElement>('.hero');
  if (!stage || !hero) return;
  let en = hero.dataset.lang === 'en';
  let viewShareMod: typeof import('./view-share') | null = null;
  let viewSharePromise: Promise<typeof import('./view-share')> | null = null;
  const loadViewShare = () => {
    if (viewShareMod) return Promise.resolve(viewShareMod);
    viewSharePromise ??= import('./view-share').then((m) => {
      viewShareMod = m;
      return m;
    });
    return viewSharePromise;
  };
  let spotWorksMod: typeof import('./spot-works') | null = null;
  let spotWorksPromise: Promise<typeof import('./spot-works')> | null = null;
  const loadSpotWorks = () => {
    if (spotWorksMod) return Promise.resolve(spotWorksMod);
    spotWorksPromise ??= import('./spot-works').then((m) => {
      spotWorksMod = m;
      return m;
    });
    return spotWorksPromise;
  };
  const hasShareHash = location.hash.startsWith('#v=');
  const initialShare: ViewShareState | null = hasShareHash
    ? (await loadViewShare()).decodeViewHash(location.hash)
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
  const spotSuggestedTime = spotCard.querySelector<HTMLButtonElement>('[data-spot-suggested-time]');
  const spotSyncBtn = spotCard.querySelector<HTMLButtonElement>('[data-spot-sync-btn]');
  const campusSyncBtn = card.querySelector<HTMLButtonElement>('[data-campus-sync-btn]');
  const campusSyncLabel = campusSyncBtn?.querySelector<HTMLElement>('[data-campus-sync-label]') ?? null;
  const syncPipEl = hero.querySelector<HTMLElement>('[data-sync-pip]');
  const syncOverlayEl = hero.querySelector<HTMLElement>('[data-sync-overlay]');
  const trainCardEl = hero.querySelector<HTMLElement>('[data-train-card]');
  const trainDotEl = trainCardEl?.querySelector<HTMLElement>('[data-train-dot]') ?? null;
  const trainLineEl = trainCardEl?.querySelector<HTMLElement>('[data-train-line]') ?? null;
  const trainOpEl = trainCardEl?.querySelector<HTMLElement>('[data-train-operator]') ?? null;
  const trainDirEl = trainCardEl?.querySelector<HTMLElement>('[data-train-dir]') ?? null;
  const trainSpeedEl = trainCardEl?.querySelector<HTMLElement>('[data-train-speed]') ?? null;
  const trainMetaEl = trainCardEl?.querySelector<HTMLElement>('[data-train-meta]') ?? null;
  const trainRideBtn = trainCardEl?.querySelector<HTMLButtonElement>('[data-train-ride]') ?? null;
  const trainFollowBtn = trainCardEl?.querySelector<HTMLButtonElement>('[data-train-follow]') ?? null;
  const trainCloseBtn = trainCardEl?.querySelector<HTMLButtonElement>('[data-train-close]') ?? null;
  const spotSyncLabel = spotSyncBtn?.querySelector<HTMLElement>('[data-spot-sync-label]') ?? null;
  let selectedTrainService: number | null = null;
  let selectedTrainInfo: PickedTrainInfo | null = null;
  let trainPollTimer: number | null = null;

  const syncTrainFollowButton = (followingIdx: number | null) => {
    if (!trainFollowBtn) return;
    const isFollowing = selectedTrainService !== null && followingIdx === selectedTrainService;
    trainFollowBtn.setAttribute('aria-pressed', String(isFollowing));
    trainFollowBtn.textContent = isFollowing
      ? (en ? 'Stop following' : '追従を終了')
      : (en ? 'Follow train' : '列車を追う');
  };

  const renderTrainCard = (info: PickedTrainInfo) => {
    if (!trainCardEl) return;
    trainCardEl.style.setProperty('--train-color', info.colorHex);
    if (trainDotEl) trainDotEl.style.background = info.colorHex;
    if (trainLineEl) trainLineEl.textContent = en ? info.lineEn : info.lineJa;
    if (trainOpEl) trainOpEl.textContent = en ? info.operatorEn : info.operatorJa;
    if (trainDirEl) trainDirEl.textContent = en ? info.directionEn : info.directionJa;
    if (trainSpeedEl) trainSpeedEl.textContent = `${info.speedKmh} km/h`;
    if (trainMetaEl) {
      trainMetaEl.textContent = en
        ? `${info.cars}-car · ${info.elevated ? 'Viaduct' : 'Surface'}`
        : `${info.cars}両編成 · ${info.elevated ? '高架' : '地上'}`;
    }
    if (trainRideBtn) {
      const canRide = Boolean(info.rideRouteId);
      trainRideBtn.hidden = !canRide;
      trainRideBtn.textContent = en ? 'Ride this line' : 'この路線に乗る';
    }
    syncTrainFollowButton(demo?.followingTrainIndex ?? null);
  };

  const closeTrainCard = (stopFollow = true, restoreFocus = false) => {
    if (trainPollTimer !== null) {
      window.clearInterval(trainPollTimer);
      trainPollTimer = null;
    }
    const hadFocus = Boolean(trainCardEl?.contains(document.activeElement));
    const wasOpen = selectedTrainService !== null;
    selectedTrainService = null;
    selectedTrainInfo = null;
    if (trainCardEl) trainCardEl.hidden = true;
    if (stopFollow && demo && demo.followingTrainIndex !== null) {
      demo.followTrain(null);
    }
    if (wasOpen) {
      demo?.invalidateLabels?.();
      if (restoreFocus || hadFocus) (demo?.exploring ? exploreToggle : viewBar)?.focus({ preventScroll: true });
    }
  };

  const openTrainCard = (info: PickedTrainInfo) => {
    if (!trainCardEl) return;
    if (syncPip?.getState().open) syncPip.close();
    selectedTrainService = info.serviceIndex;
    selectedTrainInfo = info;
    renderTrainCard(info);
    trainCardEl.hidden = false;
    if (trainPollTimer !== null) window.clearInterval(trainPollTimer);
    trainPollTimer = window.setInterval(() => {
      if (selectedTrainService === null || !demo) {
        closeTrainCard(false);
        return;
      }
      const fresh = demo.getTrainSnapshot(selectedTrainService);
      if (!fresh) {
        closeTrainCard(true);
        return;
      }
      selectedTrainInfo = fresh;
      renderTrainCard(fresh);
    }, 250);
    demo?.invalidateLabels?.();
  };

  const syncPip = syncPipEl
    ? createSyncPipController(syncPipEl, syncOverlayEl, en ? 'en' : 'ja', {
        onMatch3dView: (vantage) => {
          if (!demo || !sceneReady) return;
          if (skyOpen) setSkyOpen(false);
          demo.showPhotoFovCone(vantage, { lock: true, pulse: true });
          void demo.flyToVantage({
            lat: vantage.lat,
            lon: vantage.lon,
            aglM: vantage.aglM,
            bearingDeg: vantage.bearingDeg,
            pitchDeg: vantage.pitchDeg,
            focalMm: vantage.focalMm,
            labelJa: vantage.ja,
            labelEn: vantage.en,
          });
        },
        onFovLockChange: (vantage) => {
          if (!demo) return;
          if (vantage) demo.showPhotoFovCone(vantage, { lock: true });
          else demo.showPhotoFovCone(null);
        },
        onVisibilityChange: (open) => {
          spotSyncBtn?.setAttribute('aria-expanded', String(open));
          campusSyncBtn?.setAttribute('aria-expanded', String(open));
          if (open) {
            if (selectedTrainService !== null) closeTrainCard(false);
            if (skyOpen && hero.classList.contains('is-exploring')) setSkyOpen(false);
          } else {
            demo?.cancelVantageFlight();
            if (!cameraActive) demo?.setCameraFocalLength(null);
            if (syncPipEl.contains(document.activeElement)) {
              const targetBtn = !spotCard.hidden && spotSyncBtn && !spotSyncBtn.hidden
                ? spotSyncBtn
                : !card.hidden && campusSyncBtn
                  ? campusSyncBtn
                  : exploreToggle;
              targetBtn?.focus({ preventScroll: true });
            }
          }
          demo?.invalidateLabels?.();
        },
      })
    : null;

  spotSyncBtn?.addEventListener('click', () => {
    if (!syncPip) return;
    syncPip.toggle();
  });
  campusSyncBtn?.addEventListener('click', () => {
    if (!syncPip) return;
    syncPip.toggle();
  });
  syncPipEl?.addEventListener('pointerdown', (e) => e.stopPropagation());
  trainCardEl?.addEventListener('pointerdown', (e) => e.stopPropagation());
  trainCloseBtn?.addEventListener('click', () => closeTrainCard(true, true));
  trainRideBtn?.addEventListener('click', () => {
    const routeId = selectedTrainInfo?.rideRouteId;
    if (!routeId) return;
    closeTrainCard(true);
    void startRideUI(routeId, true);
  });
  trainFollowBtn?.addEventListener('click', () => {
    if (!demo || selectedTrainService === null) return;
    const isFollowing = demo.followingTrainIndex === selectedTrainService;
    if (isFollowing) {
      demo.followTrain(null);
    } else {
      const ok = demo.followTrain(selectedTrainService);
      if (!ok) closeTrainCard(true);
    }
  });

  const scoutingLayersState = { fov: true, pins: true, rail: true, street: true };
  const canPickTrains = () => {
    const inScoutingMode = hero.classList.contains('is-exploring') || hero.classList.contains('is-flying');
    const railMuted = !scoutingLayersState.rail && inScoutingMode;
    return Boolean(demo && sceneReady && !railMuted && !cinemaActive && !minimalActive && !birdActive && !rideActive && !cameraActive && !stratActive);
  };
  let lastTrainHoverMs = 0;
  let trainTapDown: { id: number; x: number; y: number } | null = null;
  stage.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || e.buttons !== 0 || !canPickTrains()) {
      stage.classList.remove('has-train-hover');
      return;
    }
    const target = e.target as Element | null;
    if (target?.closest('.hero-pin, .spot-card, .campus-card, .sync-pip, .train-spot-card, button, a, input, select')) {
      stage.classList.remove('has-train-hover');
      return;
    }
    const now = performance.now();
    if (now - lastTrainHoverMs < 95) return;
    lastTrainHoverMs = now;
    const hit = demo?.pickTrainAt(e.clientX, e.clientY, 26);
    stage.classList.toggle('has-train-hover', Boolean(hit));
  });
  stage.addEventListener('pointerleave', () => {
    stage.classList.remove('has-train-hover');
  });
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !canPickTrains()) {
      trainTapDown = null;
      return;
    }
    const target = e.target as Element | null;
    if (target?.closest('.hero-pin, .spot-card, .campus-card, .sync-pip, .train-spot-card, button, a, input, select')) {
      trainTapDown = null;
      return;
    }
    trainTapDown = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  stage.addEventListener('pointerup', (e) => {
    if (!trainTapDown || e.pointerId !== trainTapDown.id) return;
    const moved = Math.hypot(e.clientX - trainTapDown.x, e.clientY - trainTapDown.y);
    trainTapDown = null;
    if (moved >= 6 || !canPickTrains() || !demo) return;
    const hit = demo.pickTrainAt(e.clientX, e.clientY, e.pointerType === 'mouse' ? 32 : 42);
    if (hit) {
      openTrainCard(hit);
    } else if (selectedTrainService !== null && demo.followingTrainIndex === null) {
      closeTrainCard(false);
    }
  });
  stage.addEventListener('pointercancel', () => {
    trainTapDown = null;
  });
  let activeSuggestedMinute: number | null = null;
  const spotMore = spotCard.querySelector<HTMLAnchorElement>('[data-spot-more]')!;
  const spotMoreLabel = spotCard.querySelector<HTMLElement>('[data-spot-more-label]')!;
  const spotEdge = spotCard.querySelector<HTMLElement>('[data-spot-edge]')!;
  const spotTitle = spotCard.querySelector<HTMLElement>('[data-spot-title]')!;
  const spotMeta = spotCard.querySelector<HTMLElement>('[data-spot-meta]')!;
  const spotThumbs = spotCard.querySelector<HTMLElement>('[data-spot-thumbs]')!;
  const spotThumbsBar = spotCard.querySelector<HTMLElement>('[data-custom-scroll-bar="x"]');
  let currentAtSpot = false;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  // One-time cleanup so visitors who previously paused auto camera are never left frozen.
  try { localStorage.removeItem('kuas-camera-paused'); } catch { /* Storage is optional. */ }
  const taaMode = parseTaaMode(new URLSearchParams(location.search).get('taa'));
  const urlQualityParam = new URLSearchParams(location.search).get('quality');
  let qualityPreset: QualityPreset = 'auto';
  if (urlQualityParam !== null) {
    qualityPreset = parseQualityPreset(urlQualityParam);
  } else {
    try { qualityPreset = parseQualityPreset(localStorage.getItem(QUALITY_PRESET_KEY)); } catch { /* Storage is optional. */ }
  }
  let activeQualityTier: QualityTier | null = null;
  let qualityDegradedFromPreset = false;
  const qualityLabel = hero.querySelector<HTMLElement>('[data-quality-label]');
  const qualitySelect = hero.querySelector<HTMLSelectElement>('[data-quality-select]');
  const QUALITY_TIER_LABELS_JA = ['最軽量', '軽量', '標準', '高画質', '最高画質'] as const;
  const QUALITY_TIER_LABELS_EN = ['Lowest', 'Low', 'Medium', 'High', 'Ultra'] as const;
  const qualityCustom = qualitySelect
    ? enhanceSelect(qualitySelect, {
        className: 'cs-quality',
        align: 'right',
        preferUp: true,
        formatLabel: (opt) => {
          const base = opt?.textContent ?? '';
          if (activeQualityTier !== null) {
            const tierLabel = en ? QUALITY_TIER_LABELS_EN[activeQualityTier] : QUALITY_TIER_LABELS_JA[activeQualityTier];
            if (opt?.value === 'auto') {
              return en ? `${base} (${tierLabel})` : `${base}（${tierLabel}）`;
            }
            if (qualityDegradedFromPreset) {
              return en ? `${base} (auto: ${tierLabel})` : `${base}（自動降格: ${tierLabel}）`;
            }
          }
          return base;
        },
      })
    : null;
  const QUALITY_OPTION_COPY: Record<QualityPreset, { ja: [string, string]; en: [string, string] }> = {
    auto: { ja: ['自動', '端末に合わせて自動調整'], en: ['Auto', 'Adapts automatically to your device'] },
    lowest: { ja: ['最軽量', '最軽量・省電力（古い端末・省エネ向け）'], en: ['Lowest', 'Fastest · lowest GPU & battery use'] },
    low: { ja: ['軽量', '軽快動作・基本的な影と光'], en: ['Low', 'Smooth framerate with basic shadows'] },
    medium: { ja: ['標準', '画質と軽さのバランス'], en: ['Medium', 'Balanced detail & smoothness'] },
    high: { ja: ['高画質', 'くっきり影・高精細な雲と街並み'], en: ['High', 'Sharp shadows, rich clouds & city detail'] },
    ultra: { ja: ['最高画質', 'フル解像度の雲・最高品質（高性能GPU）'], en: ['Ultra', 'Full-res clouds & max detail (high-end GPU)'] },
  };
  const syncQualityUi = () => {
    if (qualityLabel) qualityLabel.textContent = en ? 'Quality' : '画質';
    if (qualitySelect) {
      qualitySelect.setAttribute('aria-label', en ? 'Rendering quality' : '画質設定');
      for (const opt of Array.from(qualitySelect.options)) {
        const entry = QUALITY_OPTION_COPY[parseQualityPreset(opt.value)];
        if (entry) {
          const [title, desc] = en ? entry.en : entry.ja;
          opt.textContent = title;
          opt.dataset.desc = desc;
        }
      }
      if (qualitySelect.value !== qualityPreset) qualitySelect.value = qualityPreset;
    }
    qualityCustom?.sync();
  };
  syncQualityUi();
  const applyQualityPreset = (next: QualityPreset) => {
    qualityPreset = parseQualityPreset(next);
    qualityDegradedFromPreset = false;
    syncQualityUi();
    try {
      if (qualityPreset === 'auto') localStorage.removeItem(QUALITY_PRESET_KEY);
      else localStorage.setItem(QUALITY_PRESET_KEY, qualityPreset);
      if (qualityPreset === 'low' || qualityPreset === 'medium' || qualityPreset === 'high' || qualityPreset === 'ultra') {
        writeSustainedTier0(localStorage, false);
      }
    } catch { /* Preference still applies to this visit. */ }
    demo?.setQualityPreset(qualityPreset);
  };
  qualitySelect?.addEventListener('change', () => {
    applyQualityPreset(parseQualityPreset(qualitySelect.value));
    if (birdActive) qualityCustom?.trigger.blur();
  });
  let soundMode: SoundMode = 'on';
  try { soundMode = parseSoundMode(localStorage.getItem(SOUND_STORAGE_KEY)); } catch { /* Storage is optional. */ }
  const soundLabel = hero.querySelector<HTMLElement>('[data-sound-label]');
  const soundGroup = hero.querySelector<HTMLElement>('.sky-sound-pills');
  const soundButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-sound-mode]'));
  const syncSoundUi = () => {
    if (soundLabel) soundLabel.textContent = en ? 'Sound' : 'サウンド';
    soundGroup?.setAttribute('aria-label', en ? 'Sound settings' : 'サウンド設定');
    const labels: Record<SoundMode, string> = en
      ? { off: 'Off', soft: 'Soft', on: 'On' }
      : { off: 'OFF', soft: '控えめ', on: 'ON' };
    for (const btn of soundButtons) {
      const m = parseSoundMode(btn.dataset.soundMode);
      btn.textContent = labels[m];
      btn.setAttribute('aria-pressed', String(m === soundMode));
    }
  };
  syncSoundUi();
  const applySoundMode = (next: SoundMode, preview = false) => {
    soundMode = parseSoundMode(next);
    syncSoundUi();
    try {
      if (soundMode === 'on') localStorage.removeItem(SOUND_STORAGE_KEY);
      else localStorage.setItem(SOUND_STORAGE_KEY, soundMode);
    } catch { /* Preference still applies to this visit. */ }
    demo?.setSoundMode(soundMode, preview);
  };
  soundButtons.forEach((btn) =>
    btn.addEventListener('click', (e) => {
      applySoundMode(parseSoundMode(btn.dataset.soundMode), true);
      if (birdActive && e.detail > 0) btn.blur();
    }),
  );
  let arrivalBannerEnabled = loadArrivalBannerEnabled();
  let areaLoadingActive = false;
  let activeArrivalSample: AreaSample | null = null;
  let arrivalHideTimer = 0;
  let arrivalUnmountTimer = 0;
  let arrivalEnterRaf1 = 0;
  let arrivalEnterRaf2 = 0;
  const arrivalTracker = createArrivalTracker();
  const arrivalBannerEl = hero.querySelector<HTMLElement>('[data-arrival-banner]');
  const arrivalEyebrowEl = hero.querySelector<HTMLElement>('[data-arrival-eyebrow]');
  const arrivalTitleEl = hero.querySelector<HTMLElement>('[data-arrival-title]');
  const arrivalCaptionEl = hero.querySelector<HTMLElement>('[data-arrival-caption]');
  const arrivalLabelEl = hero.querySelector<HTMLElement>('[data-arrival-label]');
  const arrivalGroupEl = hero.querySelector<HTMLElement>('.sky-arrival-pills');
  const arrivalButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-arrival-toggle]'));
  const cancelArrivalEnterRafs = () => {
    if (arrivalEnterRaf1) {
      cancelAnimationFrame(arrivalEnterRaf1);
      arrivalEnterRaf1 = 0;
    }
    if (arrivalEnterRaf2) {
      cancelAnimationFrame(arrivalEnterRaf2);
      arrivalEnterRaf2 = 0;
    }
  };
  const renderArrivalBannerCopy = (sample: AreaSample) => {
    if (arrivalEyebrowEl) {
      const eyebrow = en ? sample.secondaryEn : sample.secondaryJa;
      arrivalEyebrowEl.textContent = eyebrow;
      arrivalEyebrowEl.hidden = !eyebrow;
    }
    if (arrivalTitleEl) arrivalTitleEl.textContent = en ? sample.primaryEn : sample.primaryJa;
    if (arrivalCaptionEl) {
      const cap = en ? sample.captionEn : sample.captionJa;
      arrivalCaptionEl.textContent = cap;
      arrivalCaptionEl.hidden = !cap;
    }
  };
  const hideArrivalBanner = (immediate = false) => {
    cancelArrivalEnterRafs();
    if (arrivalHideTimer) {
      window.clearTimeout(arrivalHideTimer);
      arrivalHideTimer = 0;
    }
    if (arrivalUnmountTimer) {
      window.clearTimeout(arrivalUnmountTimer);
      arrivalUnmountTimer = 0;
    }
    activeArrivalSample = null;
    if (!arrivalBannerEl) return;
    arrivalBannerEl.classList.remove('is-visible');
    if (immediate) {
      arrivalBannerEl.hidden = true;
    } else {
      const fadeMs = motion.matches ? 180 : 340;
      arrivalUnmountTimer = window.setTimeout(() => {
        arrivalUnmountTimer = 0;
        if (!arrivalBannerEl.classList.contains('is-visible')) arrivalBannerEl.hidden = true;
      }, fadeMs);
    }
  };
  const showArrivalBanner = (sample: AreaSample) => {
    if (!arrivalBannerEl || !arrivalBannerEnabled) return;
    cancelArrivalEnterRafs();
    if (arrivalHideTimer) {
      window.clearTimeout(arrivalHideTimer);
      arrivalHideTimer = 0;
    }
    if (arrivalUnmountTimer) {
      window.clearTimeout(arrivalUnmountTimer);
      arrivalUnmountTimer = 0;
    }
    activeArrivalSample = sample;
    arrivalBannerEl.classList.remove('is-visible');
    arrivalBannerEl.hidden = false;
    arrivalEnterRaf1 = requestAnimationFrame(() => {
      arrivalEnterRaf1 = 0;
      if (activeArrivalSample !== sample || !arrivalBannerEnabled || arrivalBannerEl.hidden) return;
      renderArrivalBannerCopy(sample);
      arrivalEnterRaf2 = requestAnimationFrame(() => {
        arrivalEnterRaf2 = 0;
        if (activeArrivalSample === sample && arrivalBannerEnabled && !arrivalBannerEl.hidden) {
          arrivalBannerEl.classList.add('is-visible');
        }
      });
    });
    arrivalHideTimer = window.setTimeout(() => {
      arrivalHideTimer = 0;
      hideArrivalBanner(false);
    }, 4200);
  };
  const syncArrivalUi = () => {
    if (arrivalLabelEl) arrivalLabelEl.textContent = en ? 'Area Banner' : '地名バナー';
    arrivalGroupEl?.setAttribute('aria-label', en ? 'Area arrival banner' : '地名バナー表示');
    for (const btn of arrivalButtons) {
      const isOn = btn.dataset.arrivalToggle === 'on';
      btn.textContent = isOn ? (en ? 'On' : 'ON') : (en ? 'Off' : 'OFF');
      btn.setAttribute('aria-pressed', String(isOn === arrivalBannerEnabled));
    }
    if (activeArrivalSample) renderArrivalBannerCopy(activeArrivalSample);
  };
  syncArrivalUi();
  const applyArrivalBannerEnabled = (next: boolean) => {
    arrivalBannerEnabled = next;
    saveArrivalBannerEnabled(next);
    syncArrivalUi();
    if (!next) {
      hideArrivalBanner(true);
      arrivalTracker.reset(true);
    } else {
      arrivalTracker.reset(true);
    }
  };
  arrivalButtons.forEach((btn) =>
    btn.addEventListener('click', (e) => {
      applyArrivalBannerEnabled(btn.dataset.arrivalToggle === 'on');
      if (birdActive && e.detail > 0) btn.blur();
    }),
  );
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    hideArrivalBanner(true);
    arrivalTracker.reset();
  });
  const exploreGuide=hero.querySelector<HTMLElement>('.explore-guide')!;
  const exploreHelp=hero.querySelector<HTMLButtonElement>('.explore-help')!;
  const exploreHelpLabel=exploreHelp.querySelector<HTMLElement>('[data-explore-help-label]');
  const exploreGuideTourBtn=hero.querySelector<HTMLButtonElement>('[data-tour-reopen]');
  const mobileExplore=matchMedia('(max-width: 900px)');
  let exploreGuideOpen = false;
  let heroTour: HeroTourHandle | null = null;
  let ensureHeroTour: () => Promise<HeroTourHandle | null> = async () => null;
  // Declared before the tour hookup: a tour resumed from session calls onOpenChange during connectHeroTour.
  let demo: ReturnType<SceneDriver['createHero']> | null = null;
  let syncResumeTripOffer: () => void = () => {};
  const updateExploreGuide = () => {
    const exploring = hero.classList.contains('is-exploring');
    const visible = exploring && exploreGuideOpen;
    exploreGuide.hidden = !visible;
    exploreHelp.hidden = hero.classList.contains('no-3d');
    const guideText = en ? 'Guide' : '使い方';
    if (exploreHelpLabel) exploreHelpLabel.textContent = guideText;
    else exploreHelp.textContent = guideText;
    exploreHelp.setAttribute('aria-controls', exploring ? 'explore-guide' : 'map-tour');
    exploreHelp.setAttribute('aria-expanded', String(exploring ? visible : (heroTour?.isOpen() ?? false)));
    if (visible) stage.setAttribute('aria-describedby', 'explore-guide');
    else stage.removeAttribute('aria-describedby');
    demo?.invalidateLabels?.();
  };
  const skyToggle=hero.querySelector<HTMLButtonElement>('.sky-toggle')!;
  const skyChip=hero.querySelector<HTMLElement>('.sky-chip')!;
  const skyClose=hero.querySelector<HTMLButtonElement>('.sky-close')!;
  let skyOpen = false;
  let syncAtmosphereTelemetry = () => {};
  const setSkyOpen = (open: boolean) => {
    skyOpen = open;
    hero.classList.toggle('is-sky-open', skyOpen);
    skyToggle.setAttribute('aria-expanded', String(skyOpen));
    if (skyOpen && mobileExplore.matches && !hero.classList.contains('is-exploring') && !hero.classList.contains('is-flying') && window.scrollY > 40) {
      window.scrollTo({ top: 0, behavior: motion.matches ? 'instant' : 'smooth' });
    }
    if (skyOpen) {
      setLayersPanelOpen(false);
      if (hero.classList.contains('is-exploring') && syncPip?.getState().open) syncPip.close();
      syncAtmosphereTelemetry();
      refreshCustomScrollbars(skyChip);
      requestAnimationFrame(() => refreshCustomScrollbars(skyChip));
    }
    syncResumeTripOffer();
    demo?.invalidateLabels?.();
  };
  exploreHelp.addEventListener('click', () => {
    if (hero.classList.contains('is-exploring')) {
      exploreGuideOpen = !exploreGuideOpen;
      if (exploreGuideOpen) {
        setSpaceMousePanelOpen(false);
        setLayersPanelOpen(false);
      }
      updateExploreGuide();
      return;
    }
    if (heroTour?.isOpen()) {
      heroTour.close(false, { clearSession: true, markSeen: true });
      return;
    }
    void ensureHeroTour().then((t) => {
      if (!t || hero.classList.contains('is-exploring') || hero.classList.contains('no-3d')) return;
      if (t.isOpen()) t.close(false, { clearSession: true, markSeen: true });
      else t.open(0, true);
    });
  });
  exploreGuideTourBtn?.addEventListener('click', () => {
    exploreGuideOpen = false;
    updateExploreGuide();
    void ensureHeroTour().then((t) => {
      if (!t || hero.classList.contains('no-3d')) return;
      t.open(0, true);
    });
  });
  mobileExplore.addEventListener('change', () => {
    updateExploreGuide();
  });
  let heroVisible = true;
  new IntersectionObserver(([entry])=>{
    heroVisible = entry.isIntersecting;
    hero.classList.toggle('explore-stage-visible',entry.isIntersecting);
    if (!entry.isIntersecting && skyOpen) setSkyOpen(false);
    if (!entry.isIntersecting) heroTour?.onHeroScrolledOut();
  },{rootMargin:'-64px 0px'}).observe(stage);
  skyToggle.addEventListener('click', (e) => {
    setSkyOpen(!skyOpen);
    if (birdActive && e.detail > 0) skyToggle.blur();
  });
  skyClose.addEventListener('click', (e) => {
    setSkyOpen(false);
    if (birdActive && e.detail > 0) {
      skyClose.blur();
      return;
    }
    skyToggle.focus({preventScroll:true});
  });
  const spotSelect=hero.querySelector<HTMLSelectElement>('.spot-select')!;
  const spotCustom = enhanceSelect(spotSelect, {
    className: 'cs-spot',
    searchable: true,
    lang: en ? 'en' : 'ja',
    icon: {
      src: '/icons/hero/hero-icon-spot-48.webp',
      srcset: '/icons/hero/hero-icon-spot-48.webp 1x, /icons/hero/hero-icon-spot-96.webp 2x',
      width: 20,
      height: 20,
    },
    onClose: () => { if (minimalActive && dockSheet === 'spot') setDockSheet(null); },
  });
  const syncSpotSelectLabels = () => {
    const langKey = en ? 'en' : 'ja';
    const groupById = new Map(HERO_SPOT_GROUPS.map((g) => [g.id, g]));
    const optByVal = new Map(HERO_SPOT_GROUPS.flatMap((g) => g.options.map((o) => [o.value, o] as const)));
    for (const og of Array.from(spotSelect.querySelectorAll<HTMLOptGroupElement>('optgroup'))) {
      const g = og.dataset.groupId ? groupById.get(og.dataset.groupId) : undefined;
      if (g) og.label = g[langKey];
    }
    for (const opt of Array.from(spotSelect.options)) {
      if (opt.value === '') {
        opt.textContent = en ? 'Search or pick a spot…' : 'スポットを検索して移動…';
        continue;
      }
      const entry = optByVal.get(opt.value);
      if (entry) opt.textContent = entry[langKey];
    }
    spotCustom.setLanguage(langKey);
    spotCustom.sync();
  };
  const spotReturn=hero.querySelector<HTMLButtonElement>('.spot-return')!;
  const spotRecords=hero.querySelector<HTMLAnchorElement>('.spot-records')!;
  const placeStatus=hero.querySelector('[data-place-status]')!;
  const areaStatus=hero.querySelector<HTMLElement>('[data-area-status]')!;
  const exploreToggle=hero.querySelector<HTMLButtonElement>('.explore-toggle')!;
  const exploreLabelFull=exploreToggle.querySelector<HTMLElement>('[data-explore-label-full]');
  const exploreLabelShort=exploreToggle.querySelector<HTMLElement>('[data-explore-label-short]');
  const atlasToggle=hero.querySelector<HTMLButtonElement>('[data-atlas-open]');
  const atlasLabelFull=atlasToggle?.querySelector<HTMLElement>('[data-atlas-label-full]');
  const atlasLabelShort=atlasToggle?.querySelector<HTMLElement>('[data-atlas-label-short]');
  let isAtlasOpen = () => false;
  let setAtlasOpen = (_open: boolean, _restoreFocus = false, _opts?: { preserveFrame?: boolean }) => {};
  let syncMinimapFlightPlan = (_snap: FlightHudSnapshot | null) => {};
  let getMinimapRegionData = (): MinimapData | null => null;
  let prefetchMinimapRegionData = (_x?: number, _z?: number) => {};
  const syncAtlasToggleLabels = () => {
    if (!atlasToggle) return;
    const full = en ? 'Japan Atlas' : '全国マップ';
    const short = en ? 'Atlas' : '全国マップ';
    if (atlasLabelFull) atlasLabelFull.textContent = full;
    if (atlasLabelShort) atlasLabelShort.textContent = short;
    atlasToggle.setAttribute('aria-label', en ? 'Open Japan Atlas map' : '日本全国マップを開く');
    atlasToggle.title = en ? 'Open interactive 47-prefecture Japan Atlas' : '47都道府県の全国マップを開く';
  };
  const viewButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('button[data-view]'));
  const viewSelect = hero.querySelector<HTMLSelectElement>('#hero-view')!;
  const viewCustom = enhanceSelect(viewSelect, {
    className: 'cs-view',
    icon: {
      src: '/icons/hero/hero-icon-view-48.webp',
      srcset: '/icons/hero/hero-icon-view-48.webp 1x, /icons/hero/hero-icon-view-96.webp 2x',
      width: 20,
      height: 20,
    },
  });
  const heroControls = hero.querySelector<HTMLElement>('.hero-controls');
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
  const nowButton = hero.querySelector<HTMLButtonElement>('[data-time="now"]');
  const playButton = hero.querySelector<HTMLButtonElement>('[data-time-play]');
  const speedButton = hero.querySelector<HTMLButtonElement>('[data-time-speed]');
  const dateInput = hero.querySelector<HTMLInputElement>('[data-sky-date]');
  const weatherLabel = hero.querySelector<HTMLElement>('[data-weather-label]');
  const weatherGroup = hero.querySelector<HTMLElement>('.sky-weather-pills');
  const weatherButtons = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-weather-preset]'));
  const liveWeatherMeta = hero.querySelector<HTMLElement>('[data-live-weather-meta]');
  const atmoControl = hero.querySelector<HTMLDetailsElement>('[data-atmo-control]');
  const atmoTitle = hero.querySelector<HTMLElement>('[data-atmo-title]');
  const atmoReadout = hero.querySelector<HTMLElement>('[data-atmo-readout]');
  const atmoHint = hero.querySelector<HTMLElement>('[data-atmo-hint]');
  const atmoResetBtn = hero.querySelector<HTMLButtonElement>('[data-atmo-reset]');
  const atmoLabelEls = {
    pressure: hero.querySelector<HTMLLabelElement>('[data-atmo-label="pressure"]'),
    humidity: hero.querySelector<HTMLLabelElement>('[data-atmo-label="humidity"]'),
    windMs: hero.querySelector<HTMLLabelElement>('[data-atmo-label="windMs"]'),
    windFromDeg: hero.querySelector<HTMLLabelElement>('[data-atmo-label="windFromDeg"]'),
  };
  const atmoInputs = {
    pressure: hero.querySelector<HTMLInputElement>('[data-atmo-input="pressure"]'),
    humidity: hero.querySelector<HTMLInputElement>('[data-atmo-input="humidity"]'),
    windMs: hero.querySelector<HTMLInputElement>('[data-atmo-input="windMs"]'),
    windFromDeg: hero.querySelector<HTMLInputElement>('[data-atmo-input="windFromDeg"]'),
  };
  const atmoValEls = {
    pressure: hero.querySelector<HTMLElement>('[data-atmo-val="pressure"]'),
    humidity: hero.querySelector<HTMLElement>('[data-atmo-val="humidity"]'),
    windMs: hero.querySelector<HTMLElement>('[data-atmo-val="windMs"]'),
    windFromDeg: hero.querySelector<HTMLElement>('[data-atmo-val="windFromDeg"]'),
  };
  const atmoInputList = [
    atmoInputs.pressure,
    atmoInputs.humidity,
    atmoInputs.windMs,
    atmoInputs.windFromDeg,
  ].filter((el): el is HTMLInputElement => Boolean(el));
  let atmoOverride: AtmosphereOverride = {};
  let weatherChoice: WeatherChoice = 'auto';
  try {
    weatherChoice = parseWeatherChoice(sessionStorage.getItem(WEATHER_STORAGE_KEY));
  } catch { /* Storage is optional. */ }
  let liveWeather: LiveKyotoWeather | null = null;
  let liveWeatherState: 'off' | 'loading' | 'on' | 'error' = 'off';
  let liveWeatherAbort: AbortController | null = null;
  const contextNotice = hero.querySelector<HTMLElement>('[data-context-lost]');
  const cinemaToggle = hero.querySelector<HTMLButtonElement>('[data-cinema-toggle]');
  const cinemaToggleLabel = cinemaToggle?.querySelector<HTMLElement>('[data-cinema-toggle-label]');
  const cinemaCurtain = hero.querySelector<HTMLElement>('[data-cinema-curtain]');
  const cinemaHud = hero.querySelector<HTMLElement>('[data-cinema-hud]');
  const cinemaBadge = hero.querySelector<HTMLElement>('.cinema-badge');
  const cinemaTitle = hero.querySelector<HTMLElement>('[data-cinema-title]');
  const cinemaSub = hero.querySelector<HTMLElement>('[data-cinema-sub]');
  const cinemaPrev = hero.querySelector<HTMLButtonElement>('[data-cinema-prev]');
  const cinemaNext = hero.querySelector<HTMLButtonElement>('[data-cinema-next]');
  const cinemaExit = hero.querySelector<HTMLButtonElement>('[data-cinema-exit]');
  const minimalToggle = hero.querySelector<HTMLButtonElement>('[data-minimal-toggle]');
  const cameraToggle = hero.querySelector<HTMLButtonElement>('[data-camera-toggle]');
  const dockCameraBtn = hero.querySelector<HTMLButtonElement>('[data-dock-camera]');
  const cameraViewfinder = hero.querySelector<HTMLElement>('[data-camera-viewfinder]');
  const cameraFlash = hero.querySelector<HTMLElement>('[data-camera-flash]');
  const cameraReadout = hero.querySelector<HTMLElement>('[data-camera-readout]');
  const cameraToast = hero.querySelector<HTMLElement>('[data-camera-toast]');
  const cameraShutterBtn = hero.querySelector<HTMLButtonElement>('[data-camera-shutter]');
  const cameraCloseBtn = hero.querySelector<HTMLButtonElement>('[data-camera-close]');
  const cameraFocalBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-camera-focal]'));
  const cameraApertureBtn = hero.querySelector<HTMLButtonElement>('[data-camera-aperture]');
  const cameraEvDownBtn = hero.querySelector<HTMLButtonElement>('[data-camera-ev-down]');
  const cameraEvResetBtn = hero.querySelector<HTMLButtonElement>('[data-camera-ev-reset]');
  const cameraEvUpBtn = hero.querySelector<HTMLButtonElement>('[data-camera-ev-up]');
  const cameraFrameBtn = hero.querySelector<HTMLButtonElement>('[data-camera-frame]');
  const cameraFreezeBtn = hero.querySelector<HTMLButtonElement>('[data-camera-freeze]');
  const filmLookBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-film-look]'));
  let cameraActive = false;
  let activeFilmLook: FilmLookId = 'natural';
  let activeFocalMm: FocalLengthMm = 35;
  let activeAperture: ApertureStop = 8;
  let activeEvComp = 0;
  let exifFrameEnabled = false;
  let worldFrozen = false;
  let frozenClockSnapshot: Date | null = null;
  let timelapsePausedByFreeze = false;
  let cameraToastTimer: number | null = null;
  const smToggle = hero.querySelector<HTMLButtonElement>('[data-sm-toggle]');
  const smPanel = hero.querySelector<HTMLElement>('[data-sm-panel]');
  const layersToggle = hero.querySelector<HTMLButtonElement>('[data-layers-toggle]');
  const layersPanel = hero.querySelector<HTMLElement>('[data-layers-panel]');
  const layersCloseBtn = layersPanel?.querySelector<HTMLButtonElement>('[data-layers-close]');
  const layersToggleLabel = layersToggle?.querySelector<HTMLElement>('[data-layers-toggle-label]');
  const layersTitleEl = layersPanel?.querySelector<HTMLElement>('[data-layers-title]');
  const layerRowBtns = layersPanel ? Array.from(layersPanel.querySelectorAll<HTMLButtonElement>('[data-scouting-layer]')) : [];
  const setLayersPanelOpen = (open: boolean) => {
    if (!layersPanel || !layersToggle) return;
    const canShow = hero.classList.contains('is-exploring') || hero.classList.contains('is-flying');
    if (open && !canShow) open = false;
    layersPanel.hidden = !open;
    layersToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      setSpaceMousePanelOpen(false);
      if (exploreGuideOpen) {
        exploreGuideOpen = false;
        updateExploreGuide();
      }
    }
    demo?.invalidateLabels();
  };
  const syncScoutingLayersUi = () => {
    const anyHidden = !scoutingLayersState.fov || !scoutingLayersState.pins || !scoutingLayersState.rail || !scoutingLayersState.street;
    layersToggle?.classList.toggle('has-hidden-layers', anyHidden);
    if (layersToggleLabel) layersToggleLabel.textContent = en ? 'Layers' : 'レイヤー';
    if (layersPanel) layersPanel.setAttribute('aria-label', en ? 'Photo scouting layers' : '撮影ロケハンレイヤー');
    if (layersTitleEl) layersTitleEl.textContent = en ? 'Scouting Layers' : '撮影ロケハン表示';
    if (layersCloseBtn) layersCloseBtn.setAttribute('aria-label', en ? 'Close layers' : 'レイヤー設定を閉じる');
    const copy: Record<'fov' | 'pins' | 'rail' | 'street', { ja: [string, string]; en: [string, string] }> = {
      fov: { ja: ['撮影画角コーン', 'ピンホバー時の3D焦点距離ガイド'], en: ['Photo FOV Cone', '3D lens frustum on pin hover'] },
      pins: { ja: ['スポットピン', 'ランドマーク・撮影地のピン'], en: ['Spot Pins', 'Landmark & photo spot markers'] },
      rail: { ja: ['鉄道ガイド', '3D列車クリックで路線確認・追尾'], en: ['Rail Spotting', 'Click 3D trains to inspect & follow'] },
      street: { ja: ['道路標示・電柱', '電柱・架線・青看板・路面標示'], en: ['Street Props & Poles', 'Utility poles, signs & road stencils'] },
    };
    for (const btn of layerRowBtns) {
      const id = btn.dataset.scoutingLayer as 'fov' | 'pins' | 'rail' | 'street' | undefined;
      if (!id) continue;
      const on = scoutingLayersState[id];
      btn.setAttribute('aria-pressed', String(on));
      const stateEl = btn.querySelector<HTMLElement>('.layer-pill-state');
      if (stateEl) stateEl.textContent = on ? 'ON' : 'OFF';
      const lbl = btn.querySelector<HTMLElement>(`[data-layer-label="${id}"]`);
      const sub = btn.querySelector<HTMLElement>(`[data-layer-sub="${id}"]`);
      const pair = en ? copy[id].en : copy[id].ja;
      if (lbl) lbl.textContent = pair[0];
      if (sub) sub.textContent = pair[1];
    }
  };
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
  const ctrlTabsEl = smPanel?.querySelector<HTMLElement>('[data-ctrl-tabs]');
  const ctrlTabs = smPanel ? Array.from(smPanel.querySelectorAll<HTMLButtonElement>('[data-ctrl-tab]')) : [];
  const ctrlPanes = smPanel ? Array.from(smPanel.querySelectorAll<HTMLElement>('[data-ctrl-pane]')) : [];
  const gpDeviceEl = smPanel?.querySelector<HTMLElement>('[data-gp-device]');
  const gpSensLabel = smPanel?.querySelector<HTMLElement>('[data-gp-sens-label]');
  const gpSensInput = smPanel?.querySelector<HTMLInputElement>('[data-gp-sens]');
  const gpSensVal = smPanel?.querySelector<HTMLElement>('[data-gp-sens-val]');
  const gpDeadzoneLabel = smPanel?.querySelector<HTMLElement>('[data-gp-deadzone-label]');
  const gpDeadzoneInput = smPanel?.querySelector<HTMLInputElement>('[data-gp-deadzone]');
  const gpDeadzoneVal = smPanel?.querySelector<HTMLElement>('[data-gp-deadzone-val]');
  const gpInvertYInput = smPanel?.querySelector<HTMLInputElement>('[data-gp-invert-y]');
  const gpInvertYLabel = smPanel?.querySelector<HTMLElement>('[data-gp-invert-y-label]');
  const gpResetBtn = smPanel?.querySelector<HTMLButtonElement>('[data-gp-reset]');
  const gpGuideEl = smPanel?.querySelector<HTMLElement>('[data-gp-guide]');
  const gpBars = new Map<keyof GamepadAxes, HTMLElement>(
    smPanel
      ? Array.from(smPanel.querySelectorAll<HTMLElement>('[data-gp-bar]')).map((el) => [
          el.dataset.gpBar as keyof GamepadAxes,
          el,
        ])
      : [],
  );
  let activeCtrlTab: 'gamepad' | 'spacemouse' = 'gamepad';
  let latestSmStatus: SpaceMouseStatus | null = null;
  let latestGpStatus: GamepadStatus | null = null;

  const stratHud = hero.querySelector<HTMLElement>('[data-strat-hud]');
  const stratBadgeEl = stratHud?.querySelector<HTMLElement>('[data-strat-badge]');
  const stratMetaEl = stratHud?.querySelector<HTMLElement>('[data-strat-meta]');
  const stratSkipBtn = stratHud?.querySelector<HTMLButtonElement>('[data-strat-skip]');
  const stratProgressEl = stratHud?.querySelector<HTMLElement>('[data-strat-progress]');
  let stratActive = false;

  const questsToggle = hero.querySelector<HTMLButtonElement>('[data-quests-toggle]');
  const questsToggleLabel = questsToggle?.querySelector<HTMLElement>('[data-quests-toggle-label]');
  const questsCountEl = questsToggle?.querySelector<HTMLElement>('[data-quests-count]');
  const questsDrawer = hero.querySelector<HTMLElement>('[data-quests-drawer]');
  const questsTitleEl = questsDrawer?.querySelector<HTMLElement>('[data-quests-title]');
  const questsCloseBtn = questsDrawer?.querySelector<HTMLButtonElement>('[data-quests-close]');
  const questsBarFill = questsDrawer?.querySelector<HTMLElement>('[data-quests-bar-fill]');
  const questsListEl = questsDrawer?.querySelector<HTMLElement>('[data-quests-list]');
  const questsSummaryEl = questsDrawer?.querySelector<HTMLElement>('[data-quests-summary]');
  const questsResetBtn = questsDrawer?.querySelector<HTMLButtonElement>('[data-quests-reset]');
  let questProgress: PhotoQuestProgress = loadPhotoQuestProgress();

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

  const syncControllerHeaderBadge = () => {
    const smConn = Boolean(latestSmStatus?.connected);
    const gpConn = Boolean(latestGpStatus?.connected);
    const anyConn = smConn || gpConn;
    const anyMoving = Boolean(latestSmStatus?.active || latestGpStatus?.active);
    if (smToggle) {
      smToggle.classList.toggle('is-connected', anyConn);
      smToggle.classList.toggle('is-moving', anyMoving);
    }
    if (!smStatusBadge) return;
    if (activeCtrlTab === 'gamepad') {
      if (gpConn) {
        smStatusBadge.textContent = en ? 'Connected (Gamepad)' : '接続中 (PAD)';
        smStatusBadge.dataset.state = 'connected';
      } else {
        smStatusBadge.textContent = en ? 'Disconnected' : '未接続';
        smStatusBadge.dataset.state = 'idle';
      }
      return;
    }
    if (latestSmStatus?.connected) {
      smStatusBadge.textContent =
        latestSmStatus.transport === '3dxware'
          ? (en ? 'Connected (3DxWare)' : '接続中 (3DxWare)')
          : latestSmStatus.transport === 'webhid'
            ? (en ? 'Connected (WebHID)' : '接続中 (WebHID)')
            : (en ? 'Connected (Gamepad)' : '接続中 (Gamepad)');
      smStatusBadge.dataset.state = 'connected';
    } else {
      smStatusBadge.textContent = en ? 'Disconnected' : '未接続';
      smStatusBadge.dataset.state = 'idle';
    }
  };

  const setCtrlTab = (tab: 'gamepad' | 'spacemouse', focusTab = false) => {
    activeCtrlTab = tab;
    ctrlTabs.forEach((btn) => {
      const selected = btn.dataset.ctrlTab === tab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) btn.focus({ preventScroll: true });
    });
    ctrlPanes.forEach((pane) => {
      pane.hidden = pane.dataset.ctrlPane !== tab;
    });
    syncControllerHeaderBadge();
  };

  const syncGamepadUI = (status: GamepadStatus, settings: GamepadSettings) => {
    const wasConnected = Boolean(latestGpStatus?.connected);
    latestGpStatus = status;
    if (status.connected && !wasConnected) {
      setCtrlTab('gamepad');
    }
    if (gpDeviceEl) {
      gpDeviceEl.textContent = status.connected && status.deviceName
        ? status.deviceName
        : (en
            ? 'Connect an Xbox, PlayStation, or Switch Pro controller and press any button.'
            : 'Xbox / PlayStation / Switch Proコントローラーを接続し、いずれかのボタンを押してください。');
    }
    if (gpSensInput) gpSensInput.value = settings.sensitivity.toFixed(2);
    if (gpSensVal) gpSensVal.textContent = `${settings.sensitivity.toFixed(2)}×`;
    if (gpDeadzoneInput) gpDeadzoneInput.value = settings.deadzone.toFixed(2);
    if (gpDeadzoneVal) gpDeadzoneVal.textContent = `${Math.round(settings.deadzone * 100)}%`;
    if (gpInvertYInput) gpInvertYInput.checked = settings.invertY;
    syncControllerHeaderBadge();
  };

  let lastStratBadge = '';
  let lastStratMeta = '';
  let lastStratPct = -1;
  const renderStratosphericHud = (status: StratosphericStatus | null) => {
    if (!stratHud) return;
    if (!status || !status.active) {
      const wasActive = stratActive;
      stratActive = false;
      stratHud.hidden = true;
      lastStratBadge = '';
      lastStratMeta = '';
      lastStratPct = -1;
      if (wasActive) hero.classList.remove('is-strat-travel');
      if (areaLoadingActive) areaStatus.hidden = false;
      return;
    }
    const wasActive = stratActive;
    stratActive = true;
    if (!wasActive) {
      hero.classList.add('is-strat-travel');
      hideArrivalBanner(true);
      arrivalTracker.reset(true);
    }
    if (stratHud.hidden) stratHud.hidden = false;
    if (!areaStatus.hidden) areaStatus.hidden = true;
    const label = en ? status.labelEn : status.labelJa;
    const altKm = (status.altitudeM / 1000).toFixed(1);
    const remKm = Math.max(0, Math.round(status.remainingKm));
    const badge =
      status.phase === 'climb'
        ? (en ? 'CLIMB' : '成層圏へ上昇')
        : status.phase === 'descent'
          ? (en ? 'DESCENT' : '降下進入')
          : (en ? 'STRATOSPHERE' : '成層圏巡航');
    if (stratBadgeEl && badge !== lastStratBadge) {
      lastStratBadge = badge;
      stratBadgeEl.textContent = badge;
    }
    const meta = en
      ? `${label} · ALT ${altKm} km · ${remKm} km left`
      : `${label}へ · 高度 ${altKm} km · 残り ${remKm} km`;
    if (stratMetaEl && meta !== lastStratMeta) {
      lastStratMeta = meta;
      stratMetaEl.textContent = meta;
    }
    const pct = Math.round(Math.max(0, Math.min(1, status.progress)) * 100);
    if (stratProgressEl && pct !== lastStratPct) {
      lastStratPct = pct;
      stratProgressEl.style.width = `${pct}%`;
    }
  };

  const renderSpaceMouseMeter = () => {
    smMeterRaf = 0;
    if (!smPanel || smPanel.hidden || !demo) return;
    if (activeCtrlTab === 'gamepad') {
      const gpStatus = demo.gamepad.getStatus();
      latestGpStatus = gpStatus;
      gpBars.forEach((bar, axis) => {
        const v = Math.max(-1, Math.min(1, gpStatus.axes[axis] ?? 0));
        if (axis === 'lt' || axis === 'rt') {
          bar.style.left = '0%';
          bar.style.width = `${Math.max(0, v) * 100}%`;
        } else {
          const mag = Math.abs(v) * 50;
          bar.style.left = v >= 0 ? '50%' : `${50 - mag}%`;
          bar.style.width = `${mag}%`;
        }
      });
      syncControllerHeaderBadge();
    } else {
      const status = demo.spaceMouse.getStatus();
      latestSmStatus = status;
      const cap = status.cap;
      smBars.forEach((bar, axis) => {
        const v = Math.max(-1, Math.min(1, cap[axis] ?? 0));
        const mag = Math.abs(v) * 50;
        bar.style.left = v >= 0 ? '50%' : `${50 - mag}%`;
        bar.style.width = `${mag}%`;
      });
      applyDiagEl(status);
      syncControllerHeaderBadge();
    }
    smMeterRaf = requestAnimationFrame(renderSpaceMouseMeter);
  };

  const setSpaceMousePanelOpen = (open: boolean) => {
    if (!smPanel || !smToggle) return;
    const canShow = hero.classList.contains('is-exploring') || hero.classList.contains('is-flying');
    if (open && !canShow) open = false;
    smPanel.hidden = !open;
    smToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      if (layersPanel && !layersPanel.hidden) setLayersPanelOpen(false);
      if (exploreGuideOpen) {
        exploreGuideOpen = false;
        updateExploreGuide();
      }
      if (demo) {
        syncGamepadUI(demo.gamepad.getStatus(), demo.gamepad.getSettings());
      }
      if (!smMeterRaf) smMeterRaf = requestAnimationFrame(renderSpaceMouseMeter);
    } else if (smMeterRaf) {
      cancelAnimationFrame(smMeterRaf);
      smMeterRaf = 0;
    }
    demo?.invalidateLabels?.();
  };

  const syncSpaceMouseVisibility = () => {
    const canShow = hero.classList.contains('is-exploring') || hero.classList.contains('is-flying');
    const smSupported = Boolean(demo?.spaceMouse.getStatus().supported);
    const gpSupported = Boolean(demo?.gamepad.getStatus().supported);
    if (smToggle) smToggle.hidden = !(canShow && (smSupported || gpSupported) && sceneReady && !hero.classList.contains('no-3d'));
    if (!canShow) {
      setSpaceMousePanelOpen(false);
      setLayersPanelOpen(false);
    }
    if (layersToggle) layersToggle.disabled = !sceneReady || hero.classList.contains('no-3d');
  };

  const syncSpaceMouseLabels = () => {
    if (smToggleLabel) smToggleLabel.textContent = en ? 'Controllers' : 'コントローラー';
    if (smPanel) smPanel.setAttribute('aria-label', en ? 'Controller and 3D Mouse settings' : 'コントローラー・3Dマウス設定');
    if (smTitleEl) smTitleEl.textContent = en ? 'Controllers' : 'コントローラー';
    if (ctrlTabsEl) ctrlTabsEl.setAttribute('aria-label', en ? 'Input device settings' : '入力デバイス切替');
    ctrlTabs.forEach((btn) => {
      btn.textContent = btn.dataset.ctrlTab === 'gamepad'
        ? (en ? 'Gamepad' : 'コントローラー')
        : (en ? '3D Mouse' : '3Dマウス');
    });
    if (gpSensLabel) gpSensLabel.textContent = en ? 'Sensitivity' : 'スティック感度';
    if (gpDeadzoneLabel) gpDeadzoneLabel.textContent = en ? 'Deadzone' : 'デッドゾーン';
    if (gpInvertYLabel) gpInvertYLabel.textContent = en ? 'Invert Y axis' : '上下反転 (Y軸)';
    if (gpResetBtn) gpResetBtn.textContent = en ? 'Defaults' : '初期値に戻す';
    if (gpGuideEl) {
      gpGuideEl.textContent = en
        ? 'L-stick: move/steer · R-stick: look/orbit · LT/RT: speed/alt · Y: camera · A/B: boost/brake · LB/RB: flaps/gear or lights.'
        : '左スティック:移動/操縦 · 右スティック:視点 · LT/RT:加減速/昇降 · Y:視点切替 · A/B:加速/ブレーキ · LB/RB:フラップ/脚/ライト';
    }
    if (stratSkipBtn) stratSkipBtn.textContent = en ? 'Skip' : 'スキップ';
    if (questsToggleLabel) questsToggleLabel.textContent = en ? 'Quests' : '撮影ミッション';
    if (questsTitleEl) questsTitleEl.textContent = en ? 'KUAS Photo Quests' : 'KUAS 撮影ミッション';
    if (questsDrawer) questsDrawer.setAttribute('aria-label', en ? 'KUAS Photo Quests' : 'KUAS 撮影ミッション');
    if (questsCloseBtn) questsCloseBtn.setAttribute('aria-label', en ? 'Close quests' : '閉じる');
    if (questsResetBtn) questsResetBtn.textContent = en ? 'Reset' : 'リセット';
    renderPhotoQuests();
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
    syncControllerHeaderBadge();
  };

  const syncSpaceMouseUI = (status: SpaceMouseStatus, settings: SpaceMouseSettings) => {
    const wasSmConnected = Boolean(latestSmStatus?.connected);
    latestSmStatus = status;
    if (status.connected && !wasSmConnected && !latestGpStatus?.connected) {
      setCtrlTab('spacemouse');
    }
    syncControllerHeaderBadge();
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
  /* --- bird flight UI state --- */
  const birdToggle = hero.querySelector<HTMLButtonElement>('[data-bird-toggle]');
  const birdToggleLabel = birdToggle?.querySelector<HTMLElement>('[data-bird-toggle-label]');
  const birdHud = hero.querySelector<HTMLElement>('[data-bird-hud]');
  const birdSpeedLabel = hero.querySelector<HTMLElement>('[data-bird-speed-label]');
  const birdSpeedInput = hero.querySelector<HTMLInputElement>('[data-bird-speed]');
  const birdSpeedVal = hero.querySelector<HTMLElement>('[data-bird-speed-val]');
  const birdExitBtn = hero.querySelector<HTMLButtonElement>('[data-bird-exit]');
  const birdBoostBtn = hero.querySelector<HTMLButtonElement>('[data-bird-boost]');
  const birdBrakeBtn = hero.querySelector<HTMLButtonElement>('[data-bird-brake]');
  const vehicleBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-flight-vehicle]'));
  const eagleCtrls = hero.querySelector<HTMLElement>('[data-eagle-ctrls]');
  const airlinerCtrls = hero.querySelector<HTMLElement>('[data-airliner-ctrls]');
  const eagleLandBtn = hero.querySelector<HTMLButtonElement>('[data-eagle-land-btn]');
  const driveStyleBtn = hero.querySelector<HTMLButtonElement>('[data-drive-style-btn]');
  const driveAutopilotBtn = hero.querySelector<HTMLButtonElement>('[data-drive-autopilot-btn]');
  const driveBellBtn = hero.querySelector<HTMLButtonElement>('[data-drive-bell-btn]');
  const driveLightsBtn = hero.querySelector<HTMLButtonElement>('[data-drive-lights-btn]');
  const eagleBadge = hero.querySelector<HTMLElement>('[data-eagle-badge]');
  const resumeTripChip = hero.querySelector<HTMLElement>('[data-resume-trip]');
  const resumeTripBtn = hero.querySelector<HTMLButtonElement>('[data-resume-trip-btn]');
  const resumeTripLabel = hero.querySelector<HTMLElement>('[data-resume-trip-label]');
  const resumeTripClose = hero.querySelector<HTMLButtonElement>('[data-resume-trip-close]');
  const travelAutoSaver = createTravelAutoSaver({ minIntervalMs: 3000 });
  let savedTripOffer: SavedTravelState | null = !hasShareHash ? loadTravelSave() : null;
  let resumeTripDismissed = false;
  let resumingSavedTrip = false;
  let suppressAutoSaveFromShare = hasShareHash;
  syncResumeTripOffer = () => {
    if (!resumeTripChip) return;
    const canShow = Boolean(
      sceneReady &&
      savedTripOffer &&
      !resumeTripDismissed &&
      !hasShareHash &&
      !skyOpen &&
      !birdActive &&
      !cinemaActive &&
      !minimalActive &&
      !rideActive &&
      !cameraActive &&
      card.hidden &&
      spotCard.hidden &&
      !hero.classList.contains('is-exploring') &&
      !hero.classList.contains('no-3d') &&
      !(heroTour?.isOpen()),
    );
    if (canShow && savedTripOffer && resumeTripLabel) {
      resumeTripLabel.textContent = formatSavedTripLabel(savedTripOffer, en);
    }
    resumeTripChip.hidden = !canShow;
  };
  resumeTripBtn?.addEventListener('click', (e) => {
    if (!demo || !savedTripOffer) return;
    const trip = savedTripOffer;
    resumeTripDismissed = true;
    resumingSavedTrip = true;
    syncResumeTripOffer();
    void demo.resumeSavedTrip(trip).finally(() => {
      resumingSavedTrip = false;
    });
    if (e.detail > 0) resumeTripBtn.blur();
  });
  resumeTripClose?.addEventListener('click', () => {
    resumeTripDismissed = true;
    savedTripOffer = null;
    clearTravelSave();
    syncResumeTripOffer();
  });
  const airportApproachSelect = hero.querySelector<HTMLSelectElement>('[data-airport-approach-select]');
  const airportApproachCustom = airportApproachSelect
    ? enhanceSelect(airportApproachSelect, {
        className: 'cs-flight-rwy',
        align: 'left',
        preferUp: true,
        lang: en ? 'en' : 'ja',
        formatLabel: (opt) => opt?.dataset?.shortLabel || opt?.textContent?.split(' (')[0] || '',
      })
    : null;
  const flightPlanSelect = hero.querySelector<HTMLSelectElement>('[data-flight-plan-select]');
  const flightPlanCustom = flightPlanSelect
    ? enhanceSelect(flightPlanSelect, {
        className: 'cs-flight-plan',
        align: 'right',
        preferUp: true,
        lang: en ? 'en' : 'ja',
        formatLabel: (opt) => opt?.dataset?.shortLabel || opt?.textContent || '',
      })
    : null;
  const itamiApproachBtn = hero.querySelector<HTMLButtonElement>('[data-itami-approach]');
  const airlinerWarpBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-warp]');
  const airlinerThrottleLabel = hero.querySelector<HTMLElement>('[data-throttle-label]');
  const airlinerThrottleInput = hero.querySelector<HTMLInputElement>('[data-airliner-throttle]');
  const airlinerThrottleVal = hero.querySelector<HTMLElement>('[data-throttle-val]');
  const airlinerFlapsBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-flaps]');
  const airlinerGearBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-gear]');
  const flightCamWrap = hero.querySelector<HTMLElement>('[data-flight-cam-wrap]');
  const airlinerCamBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-cam]');
  const flightCamMenuBtn = hero.querySelector<HTMLButtonElement>('[data-flight-cam-menu-btn]');
  const flightCamPopover = hero.querySelector<HTMLElement>('[data-flight-cam-popover]');
  const flightCamPopHead = hero.querySelector<HTMLElement>('[data-flight-cam-pop-head]');
  const flightCamPickBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-flight-cam-pick]'));
  const flightShootBtn = hero.querySelector<HTMLButtonElement>('[data-flight-shoot]');
  const flightCamHintEl = hero.querySelector<HTMLElement>('[data-flight-cam-hint]');
  let flightCamMenuOpen = false;
  let flightCamHintFadeTimer: number | null = null;
  let flightCamHintHideTimer: number | null = null;
  let lastAirlinerHintCam: string | null = null;
  let lastEvPipLeft = '';
  let lastEvFillLeft = '';
  let lastEvFillWidth = '';
  const airlinerAssistBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-assist]');
  const airlinerReplayBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-replay-btn]');
  const airlinerReplayOpenBtn = hero.querySelector<HTMLButtonElement>('[data-airliner-replay-open]');
  const airlinerRetry30Btn = hero.querySelector<HTMLButtonElement>('[data-airliner-retry30]');
  const flightReplayBar = hero.querySelector<HTMLElement>('[data-flight-replay-bar]');
  const replayTagEl = hero.querySelector<HTMLElement>('[data-replay-tag]');
  const replayPlayBtn = hero.querySelector<HTMLButtonElement>('[data-replay-play]');
  const replaySpeedBtn = hero.querySelector<HTMLButtonElement>('[data-replay-speed]');
  const replayScrubInput = hero.querySelector<HTMLInputElement>('[data-replay-scrub]');
  const replayTimeEl = hero.querySelector<HTMLElement>('[data-replay-time]');
  const replayCamBtns = Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-replay-cam]'));
  const replayPhotoBtn = hero.querySelector<HTMLButtonElement>('[data-replay-photo]');
  const replayRetry30Btn = hero.querySelector<HTMLButtonElement>('[data-replay-retry30]');
  const replayExitBtn = hero.querySelector<HTMLButtonElement>('[data-replay-exit]');
  let replayScrubbing = false;
  const REPLAY_SPEED_CYCLE = [1, 0.5, 0.25] as const;
  const flightApproachHud = hero.querySelector<HTMLElement>('[data-flight-approach]');
  const flightPhaseChip = hero.querySelector<HTMLElement>('[data-flight-phase-chip]');
  const flightCamTag = hero.querySelector<HTMLElement>('[data-flight-cam-tag]');
  const flightEvMeter = hero.querySelector<HTMLElement>('[data-flight-ev-meter]');
  const evLabelEl = hero.querySelector<HTMLElement>('[data-ev-label]');
  const evFillEl = hero.querySelector<HTMLElement>('[data-ev-fill]');
  const evPipEl = hero.querySelector<HTMLElement>('[data-ev-pip]');
  const evValEl = hero.querySelector<HTMLElement>('[data-ev-val]');
  const flightStatusRow = hero.querySelector<HTMLElement>('[data-flight-status-row]');
  const flightIlsRow = hero.querySelector<HTMLElement>('[data-flight-ils]');
  const flightNavRow = hero.querySelector<HTMLElement>('[data-flight-nav]');
  const instSpdLbl = hero.querySelector<HTMLElement>('[data-inst-spd-lbl]');
  const instHdgLbl = hero.querySelector<HTMLElement>('[data-inst-hdg-lbl]');
  const instAltLbl = hero.querySelector<HTMLElement>('[data-inst-alt-lbl]');
  const instVsiLbl = hero.querySelector<HTMLElement>('[data-inst-vsi-lbl]');
  const instSpd = hero.querySelector<HTMLElement>('[data-inst-spd]');
  const instHdg = hero.querySelector<HTMLElement>('[data-inst-hdg]');
  const instAlt = hero.querySelector<HTMLElement>('[data-inst-alt]');
  const instVsi = hero.querySelector<HTMLElement>('[data-inst-vsi]');
  const instStall = hero.querySelector<HTMLElement>('[data-inst-stall]');
  const instGearWarn = hero.querySelector<HTMLElement>('[data-inst-gear-warn]');
  const instLoading = hero.querySelector<HTMLElement>('[data-inst-loading]');
  const instMach = hero.querySelector<HTMLElement>('[data-inst-mach]');
  const instGload = hero.querySelector<HTMLElement>('[data-inst-gload]');
  const instSpoilers = hero.querySelector<HTMLElement>('[data-inst-spoilers]');
  const instReverser = hero.querySelector<HTMLElement>('[data-inst-reverser]');
  const instRwy = hero.querySelector<HTMLElement>('[data-inst-rwy]');
  const instLocNeedle = hero.querySelector<HTMLElement>('[data-inst-loc]');
  const instGsNeedle = hero.querySelector<HTMLElement>('[data-inst-gs]');
  const papiDots = Array.from(hero.querySelectorAll<HTMLElement>('[data-papi-dot]'));
  const flightPfdHud = hero.querySelector<HTMLElement>('[data-flight-pfd]');
  const pfdHorizon = hero.querySelector<SVGGElement>('[data-pfd-horizon]');
  const pfdGsRef = hero.querySelector<SVGElement>('[data-pfd-gs-ref]');
  const pfdBankPtr = hero.querySelector<SVGGElement>('[data-pfd-bank-ptr]');
  const pfdFpv = hero.querySelector<SVGGElement>('[data-pfd-fpv]');
  const pfdHdg = hero.querySelector<SVGTextElement>('[data-pfd-hdg]');
  const pfdSvg = hero.querySelector<SVGSVGElement>('.flight-pfd-svg');
  const pfdRungs = Array.from(hero.querySelectorAll<SVGGElement>('[data-pfd-rung]')).map((el) => ({
    el,
    deg: Number(el.dataset.pfdRung) || 0,
  }));
  let lastPfdPxPerDeg = -1;
  const pfdSpd = hero.querySelector<SVGTextElement>('[data-pfd-spd]');
  const pfdMach = hero.querySelector<SVGTextElement>('[data-pfd-mach]');
  const pfdGload = hero.querySelector<SVGTextElement>('[data-pfd-gload]');
  const pfdAltUnit = hero.querySelector<SVGTextElement>('[data-pfd-alt-unit]');
  const pfdAlt = hero.querySelector<SVGTextElement>('[data-pfd-alt]');
  const pfdAltM = hero.querySelector<SVGTextElement>('[data-pfd-alt-m]');
  const pfdVsi = hero.querySelector<SVGTextElement>('[data-pfd-vsi]');
  const pfdRaGroup = hero.querySelector<SVGGElement>('[data-pfd-ra-group]');
  const pfdRa = hero.querySelector<SVGTextElement>('[data-pfd-ra]');
  const pfdIlsLoc = hero.querySelector<SVGGElement>('[data-pfd-ils-loc]');
  const pfdLocDiamond = hero.querySelector<SVGPolygonElement>('[data-pfd-loc-diamond]');
  const pfdIlsGs = hero.querySelector<SVGGElement>('[data-pfd-ils-gs]');
  const pfdGsDiamond = hero.querySelector<SVGPolygonElement>('[data-pfd-gs-diamond]');
  const pfdFlaps = hero.querySelector<HTMLElement>('[data-pfd-flaps]');
  const pfdGear = hero.querySelector<HTMLElement>('[data-pfd-gear]');
  const pfdSpoilers = hero.querySelector<HTMLElement>('[data-pfd-spoilers]');
  const pfdReverser = hero.querySelector<HTMLElement>('[data-pfd-reverser]');
  const pfdStall = hero.querySelector<HTMLElement>('[data-pfd-stall]');
  const navDest = hero.querySelector<HTMLElement>('[data-nav-dest]');
  const navDist = hero.querySelector<HTMLElement>('[data-nav-dist]');
  const navBrg = hero.querySelector<HTMLElement>('[data-nav-brg]');
  const navEta = hero.querySelector<HTMLElement>('[data-nav-eta]');
  const navTod = hero.querySelector<HTMLElement>('[data-nav-tod]');
  const navTodAlert = hero.querySelector<HTMLElement>('[data-nav-tod-alert]');
  const flightTouchdownCard = hero.querySelector<HTMLElement>('[data-flight-touchdown]');
  const tdRwyEl = hero.querySelector<HTMLElement>('[data-td-rwy]');
  const tdGradeEl = hero.querySelector<HTMLElement>('[data-td-grade]');
  const tdStateEl = hero.querySelector<HTMLElement>('[data-td-state]');
  const tdMetaEl = hero.querySelector<HTMLElement>('[data-td-meta]');
  const tdSinkLblEl = hero.querySelector<HTMLElement>('[data-td-sink-lbl]');
  const tdSinkEl = hero.querySelector<HTMLElement>('[data-td-sink]');
  const tdSinkSubEl = hero.querySelector<HTMLElement>('[data-td-sink-sub]');
  const tdClLblEl = hero.querySelector<HTMLElement>('[data-td-cl-lbl]');
  const tdClEl = hero.querySelector<HTMLElement>('[data-td-cl]');
  const tdTdzLblEl = hero.querySelector<HTMLElement>('[data-td-tdz-lbl]');
  const tdTdzEl = hero.querySelector<HTMLElement>('[data-td-tdz]');
  const tdActionsEl = hero.querySelector<HTMLElement>('[data-td-actions]');
  const flightTakeoffBtn = hero.querySelector<HTMLButtonElement>('[data-flight-takeoff]');
  const itamiRetryBtn = hero.querySelector<HTMLButtonElement>('[data-itami-retry]');
  const findRunwayMeta = (runwayId: string) => {
    for (const ap of AIRPORTS_CATALOG) {
      const rwy = getAirportApproachRunways(ap.id).find((r) => r.runwayId === runwayId);
      if (rwy) return { airport: ap, runway: rwy };
    }
    const fallbackAp = AIRPORTS_CATALOG.find((a) => a.id === 'itami') ?? AIRPORTS_CATALOG[0];
    return { airport: fallbackAp, runway: getAirportApproachRunways(fallbackAp.id)[0] };
  };
  const syncAirportApproachSelection = (runwayId: string) => {
    if (!airportApproachSelect || !runwayId) return;
    if (Array.from(airportApproachSelect.options).some((opt) => opt.value === runwayId)) {
      if (airportApproachSelect.value !== runwayId) {
        airportApproachSelect.value = runwayId;
      }
      airportApproachCustom?.sync();
    }
  };
  const clearMismatchedFlightPlan = (runwayId: string, clearScenePlan = false) => {
    if (!flightPlanSelect || !flightPlanSelect.value) return;
    const val = flightPlanSelect.value;
    const { airport } = findRunwayMeta(runwayId);
    let matches = false;
    if (val.startsWith('scenic:')) {
      const plan = SCENIC_FLIGHT_PLANS.find((p) => p.id === val.slice(7));
      matches = Boolean(plan && (plan.destRunwayId === runwayId || plan.destCode === airport.iata));
    } else if (val.startsWith('dest:')) {
      matches = val.slice(5) === airport.iata;
    }
    if (!matches) {
      flightPlanSelect.value = '';
      flightPlanCustom?.sync();
      if (clearScenePlan) demo?.setFlightPlan(null);
    }
  };
  const BIRD_SPEED_KEY = 'kuas-bird-speed-v1';
  let birdActive = false;
  let lastFlightSnap: FlightHudSnapshot | null = null;
  let throttleDragging = false;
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
  const setHidden = (el: HTMLElement | null | undefined, hide: boolean) => {
    if (el && el.hidden !== hide) el.hidden = hide;
  };
  const setSvgHidden = (el: SVGElement | null | undefined, hide: boolean) => {
    if (el && el.classList.contains('is-hidden') !== hide) el.classList.toggle('is-hidden', hide);
  };
  const setText = (el: Element | null | undefined, text: string) => {
    if (el && el.textContent !== text) el.textContent = text;
  };
  const setAttr = (el: Element | null | undefined, name: string, value: string) => {
    if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
  };
  const setClass = (el: Element | null | undefined, cls: string, on: boolean) => {
    if (el && el.classList.contains(cls) !== on) el.classList.toggle(cls, on);
  };
  const setTransform = (el: HTMLElement | SVGElement | null | undefined, value: string) => {
    if (el && el.style.transform !== value) el.style.transform = value;
  };
  const setFlightCamMenuOpen = (open: boolean, restoreFocus = false, focusOption: 'checked' | 'first' | 'last' | null = null) => {
    if (flightCamMenuOpen === open && !focusOption) return;
    flightCamMenuOpen = open;
    if (open && skyOpen) setSkyOpen(false);
    setHidden(flightCamPopover, !open);
    setClass(flightCamWrap, 'is-open', open);
    setAttr(flightCamMenuBtn, 'aria-expanded', String(open));
    if (open && focusOption && flightCamPickBtns.length > 0) {
      const target =
        focusOption === 'first'
          ? flightCamPickBtns[0]
          : focusOption === 'last'
            ? flightCamPickBtns[flightCamPickBtns.length - 1]
            : flightCamPickBtns.find((b) => b.getAttribute('aria-checked') === 'true') ?? flightCamPickBtns[0];
      target?.focus({ preventScroll: true });
    } else if (!open && restoreFocus) {
      flightCamMenuBtn?.focus({ preventScroll: true });
    }
  };
  const clearFlightCamHintTimers = () => {
    if (flightCamHintFadeTimer !== null) {
      window.clearTimeout(flightCamHintFadeTimer);
      flightCamHintFadeTimer = null;
    }
    if (flightCamHintHideTimer !== null) {
      window.clearTimeout(flightCamHintHideTimer);
      flightCamHintHideTimer = null;
    }
  };
  const hideFlightCamHint = () => {
    if (!flightCamHintEl) return;
    if (flightCamHintEl.hidden && flightCamHintFadeTimer === null && flightCamHintHideTimer === null) return;
    clearFlightCamHintTimers();
    flightCamHintEl.classList.remove('is-fading');
    setHidden(flightCamHintEl, true);
  };
  const isFlightTouchUi = () =>
    matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && window.innerWidth <= 1024);
  const showFlightCamHint = (camMode: string) => {
    if (!flightCamHintEl || cameraActive || lastFlightSnap?.replay?.active) return;
    clearFlightCamHintTimers();
    setText(flightCamHintEl, getAirlinerCameraHint(camMode, en, isFlightTouchUi()));
    flightCamHintEl.classList.remove('is-fading');
    setHidden(flightCamHintEl, false);
    flightCamHintFadeTimer = window.setTimeout(() => {
      flightCamHintEl.classList.add('is-fading');
      flightCamHintFadeTimer = null;
    }, 3900);
    flightCamHintHideTimer = window.setTimeout(() => {
      flightCamHintEl.classList.remove('is-fading');
      setHidden(flightCamHintEl, true);
      flightCamHintHideTimer = null;
    }, 4250);
  };
  type FlightCameraModeExt = FlightHudSnapshot['cameraMode'] | 'first-person';
  type FlightHudSnapshotExt = Omit<FlightHudSnapshot, 'cameraMode'> & {
    cameraMode?: FlightCameraModeExt;
    gearDeploy?: number;
    pitchDeg?: number;
    bankDeg?: number;
    flightPathDeg?: number;
    camYawDeg?: number;
    camPitchDeg?: number;
    camRollDeg?: number;
    camFovDeg?: number;
    gLoad?: number;
    machNumber?: number;
    spoilers?: number;
    reverser?: number;
    touchdownZoneM?: number;
  };
  const computeIsaMach = (speedMps: number, altAslM: number): number => {
    const tempK = Math.max(216.65, 288.15 - 0.0065 * Math.max(0, altAslM));
    const soundMps = 340.294 * Math.sqrt(tempK / 288.15);
    return soundMps > 1 ? speedMps / soundMps : 0;
  };
  const syncCameraViewButton = (vehicle: FlightVehicle, camMode: FlightCameraModeExt, isBike = false) => {
    if (!airlinerCamBtn) return;
    if (vehicle === 'airliner') {
      const labelMap: Record<string, string> = en
        ? { chase: 'Chase', cockpit: 'Cockpit', wing: 'Wing', flyby: 'Flyby', spotter: 'Spotter' }
        : { chase: '追尾', cockpit: 'コクピット', wing: '機窓', flyby: 'フライバイ', spotter: 'スポッター' };
      setText(airlinerCamBtn, labelMap[camMode] ?? (en ? 'Chase' : '追尾'));
      setAttr(airlinerCamBtn, 'aria-pressed', String(camMode !== 'chase'));
      const tip = en
        ? 'Cycle view: Chase / Cockpit / Wing / Flyby / Spotter (C/V · 1-5 · right-drag 360°)'
        : '視点切替: 追尾/コクピット/機窓/フライバイ/スポッター (C/V · 1-5 · 右ドラッグ360°)';
      if (airlinerCamBtn.title !== tip) airlinerCamBtn.title = tip;
      return;
    }
    if (vehicle === 'car') {
      const isHood = camMode === 'hood';
      setText(
        airlinerCamBtn,
        isBike
          ? (en ? (isHood ? 'Handlebar' : 'Chase') : (isHood ? 'ハンドル' : '追尾'))
          : (en ? (isHood ? 'Hood' : 'Chase') : (isHood ? 'ボンネット' : '追尾')),
      );
      setAttr(airlinerCamBtn, 'aria-pressed', String(isHood));
      const tip = isBike
        ? (en ? 'Toggle Chase / 1st-Person Handlebar (C/V · right-drag 360°)' : '追尾 / ハンドル視点切替 (C/V · 右ドラッグ360°)')
        : (en ? 'Toggle Chase / Hood camera (C/V · right-drag 360°)' : '追尾 / ボンネット切替 (C/V · 右ドラッグ360°)');
      if (airlinerCamBtn.title !== tip) airlinerCamBtn.title = tip;
      return;
    }
    const isFirstPerson = camMode === 'cockpit' || camMode === 'first-person';
    setText(
      airlinerCamBtn,
      vehicle === 'cat'
        ? (en ? (isFirstPerson ? 'Cat Eye' : 'Chase') : (isFirstPerson ? '猫目線' : '追尾'))
        : (en ? (isFirstPerson ? 'Eagle Eye' : 'Chase') : (isFirstPerson ? 'ワシ目線' : '追尾')),
    );
    setAttr(airlinerCamBtn, 'aria-pressed', String(isFirstPerson));
    const tip = vehicle === 'cat'
      ? (en ? 'Toggle Chase / Cat Eye (34 cm) view (V)' : '追尾 / 猫目線(34cm)切替 (V)')
      : (en ? 'Toggle Chase / Eagle Eye view (V)' : '追尾 / ワシ目線切替 (V)');
    if (airlinerCamBtn.title !== tip) airlinerCamBtn.title = tip;
  };
  const renderFlightHud = (snap: FlightHudSnapshot | null) => {
    lastFlightSnap = snap;
    const ext = snap as FlightHudSnapshotExt | null;
    const active = Boolean(snap && snap.flying);
    const isAirliner = active && snap!.vehicle === 'airliner';
    const isCat = active && snap!.vehicle === 'cat';
    const isCar = active && snap!.vehicle === 'car';
    const camMode: FlightCameraModeExt = ext?.cameraMode ?? 'chase';
    if (hero.classList.contains('is-airliner') !== isAirliner) {
      hero.classList.toggle('is-airliner', isAirliner);
    }
    if (hero.classList.contains('is-car') !== isCar) {
      hero.classList.toggle('is-car', isCar);
    }
    const nextVehicle: FlightVehicle = isAirliner ? 'airliner' : isCat ? 'cat' : isCar ? 'car' : 'eagle';
    if (birdHud && birdHud.dataset.vehicle !== nextVehicle) birdHud.dataset.vehicle = nextVehicle;
    vehicleBtns.forEach((btn) => {
      const v = btn.dataset.flightVehicle as FlightVehicle | undefined;
      setAttr(btn, 'aria-pressed', String(active ? v === snap!.vehicle : v === 'eagle'));
    });
    setHidden(eagleCtrls, isAirliner);
    setHidden(driveStyleBtn, !isCar);
    setHidden(driveAutopilotBtn, !isCar);
    setHidden(driveBellBtn, !isCar);
    setHidden(driveLightsBtn, !isCar);
    setHidden(airlinerCtrls, !isAirliner);
    setHidden(flightApproachHud, !isAirliner);
    setHidden(flightCamMenuBtn, !isAirliner);
    if (!isAirliner && flightCamMenuOpen) setFlightCamMenuOpen(false);
    if (!isAirliner) {
      lastAirlinerHintCam = null;
      hideFlightCamHint();
    }
    syncCameraViewButton(nextVehicle, active ? camMode : 'chase', Boolean(isCar && snap?.driveStyle === 'bike'));

    if (!active || !snap || !ext) {
      setClass(hero, 'is-replay', false);
      setHidden(flightReplayBar, true);
      setHidden(airlinerReplayBtn, true);
      setHidden(flightPfdHud, true);
      setHidden(instMach, true);
      setHidden(instGload, true);
      setHidden(instSpoilers, true);
      setHidden(instReverser, true);
      setHidden(eagleBadge, true);
      eagleBadge?.classList.remove('is-thermal');
      setHidden(flightTouchdownCard, true);
      setHidden(flightNavRow, true);
      if (airlinerWarpBtn) {
        airlinerWarpBtn.classList.remove('is-armed', 'is-active');
        setAttr(airlinerWarpBtn, 'aria-pressed', 'false');
        setText(airlinerWarpBtn, en ? 'Warp' : '高速巡航');
      }
      syncMinimapFlightPlan(null);
      if (birdBrakeBtn) {
        setHidden(birdBrakeBtn, true);
        birdBrakeBtn.classList.remove('is-held');
      }
      return;
    }

    if (!isAirliner) {
      setClass(hero, 'is-replay', false);
      setHidden(flightReplayBar, true);
      setHidden(airlinerReplayBtn, true);
      setHidden(flightPfdHud, true);
      setHidden(instMach, true);
      setHidden(instGload, true);
      setHidden(instSpoilers, true);
      setHidden(instReverser, true);
      setHidden(flightTouchdownCard, true);
      setHidden(flightNavRow, true);
      syncMinimapFlightPlan(null);
      if (isCat) {
        if (eagleLandBtn) {
          setText(eagleLandBtn, en ? 'Jump' : 'ジャンプ');
          setAttr(eagleLandBtn, 'aria-pressed', String(snap.eaglePhase !== 'landed'));
        }
        setText(birdBoostBtn, en ? 'Dash' : 'ダッシュ');
        if (birdBrakeBtn) setHidden(birdBrakeBtn, true);
        if (eagleBadge) {
          setText(eagleBadge, en ? 'CAT VIEW · 34cm' : '猫目線 · 地上34cm');
          eagleBadge.classList.remove('is-thermal');
          setHidden(eagleBadge, false);
        }
        return;
      }
      if (isCar) {
        const cruiseOn = Boolean(snap.driveCruise);
        const autoOn = Boolean(snap.driveAutopilot);
        const redLight = Boolean(snap.driveAtRedLight);
        const isBike = snap.driveStyle === 'bike';
        const lightsOn = Boolean(snap.driveHeadlights);
        const kmh = snap.driveKmh ?? Math.round(snap.speedMps * 3.6);
        if (eagleLandBtn) {
          setText(eagleLandBtn, en ? (cruiseOn ? 'Cruise ON' : 'Cruise') : (cruiseOn ? '巡航 ON' : 'オート巡航'));
          setAttr(eagleLandBtn, 'aria-pressed', String(cruiseOn));
          eagleLandBtn.title = en ? 'Toggle auto-cruise (K)' : 'オート巡航切替 (K)';
        }
        if (driveStyleBtn) {
          // Stable toggle label paired with aria-pressed so screen readers announce Bike ON/OFF cleanly (I8)
          setText(driveStyleBtn, en ? 'Bike' : 'バイク');
          setAttr(driveStyleBtn, 'aria-pressed', String(isBike));
          driveStyleBtn.title = en ? 'Toggle Street-Bike / Car in place (M)' : 'バイク / 車をその場で切替 (M)';
        }
        if (driveAutopilotBtn) {
          setText(
            driveAutopilotBtn,
            en
              ? (autoOn ? (redLight ? 'Auto · Red' : 'Auto ON') : 'Auto-Drive')
              : (autoOn ? (redLight ? '自動・赤信号' : '自動走行 ON') : '自動走行'),
          );
          setAttr(driveAutopilotBtn, 'aria-pressed', String(autoOn));
          driveAutopilotBtn.title = en ? 'Kyoto lane-following Auto-Drive with signals (U)' : '京都の道路を信号遵守で自動走行 (U)';
        }
        if (driveBellBtn) {
          setText(driveBellBtn, en ? (isBike ? 'Bell' : 'Horn') : (isBike ? 'ベル' : 'ホーン'));
          driveBellBtn.title = en ? (isBike ? 'Ring handlebar bell (H)' : 'Sound horn (H)') : (isBike ? 'ベルを鳴らす (H)' : 'ホーンを鳴らす (H)');
        }
        if (driveLightsBtn) {
          setText(driveLightsBtn, en ? (lightsOn ? 'Lights ON' : 'Lights') : (lightsOn ? 'ライト ON' : 'ライト'));
          setAttr(driveLightsBtn, 'aria-pressed', String(lightsOn));
        }
        setText(birdBoostBtn, en ? 'Accel' : '加速');
        if (birdBrakeBtn) {
          setHidden(birdBrakeBtn, false);
          setText(birdBrakeBtn, en ? 'Brake' : 'ブレーキ');
        }
        if (eagleBadge) {
          const parts = [isBike ? (en ? 'BIKE' : 'バイク') : (en ? 'CAR' : '車'), `${kmh} km/h`];
          if (autoOn) parts.push(redLight ? (en ? 'SIGNAL STOP' : '赤信号待機') : (en ? 'AUTO LANE' : 'レーン自動走行'));
          else if (cruiseOn) parts.push(en ? 'CRUISE' : 'オート巡航');
          if (lightsOn) parts.push(en ? 'LIGHTS' : 'ライト点灯');
          setText(eagleBadge, parts.join(' · '));
          eagleBadge.classList.remove('is-thermal');
          setHidden(eagleBadge, false);
        }
        return;
      }
      const perched = snap.eaglePhase === 'landed';
      const flaring = snap.eaglePhase === 'flaring';
      if (eagleLandBtn) {
        setText(
          eagleLandBtn,
          perched ? (en ? 'Take off' : '離陸') : (en ? 'Slow/Land' : '減速・着地'),
        );
        setAttr(eagleLandBtn, 'aria-pressed', String(flaring));
      }
      setText(birdBoostBtn, perched ? (en ? 'Take off' : '離陸') : (en ? 'Boost' : '加速'));
      if (birdBrakeBtn) {
        setHidden(birdBrakeBtn, perched);
        setText(birdBrakeBtn, en ? 'Land' : '減速');
      }
      if (eagleBadge) {
        const thermal = snap.eagleThermalLift ?? 0;
        if (perched) {
          setText(eagleBadge, en ? 'Landed · Press Space or Take off' : '着地済み · Space / 離陸で飛び立つ');
          eagleBadge.classList.remove('is-thermal');
          setHidden(eagleBadge, false);
        } else if (flaring) {
          setText(eagleBadge, en ? 'Flaring to land…' : '着地アプローチ中…');
          eagleBadge.classList.remove('is-thermal');
          setHidden(eagleBadge, false);
        } else if (thermal > 0.35) {
          setText(
            eagleBadge,
            en ? `Thermal +${thermal.toFixed(1)} m/s` : `上昇気流 +${thermal.toFixed(1)} m/s`,
          );
          eagleBadge.classList.add('is-thermal');
          setHidden(eagleBadge, false);
        } else {
          eagleBadge.classList.remove('is-thermal');
          setHidden(eagleBadge, true);
        }
      }
      return;
    }

    // Airliner HUD updates
    setHidden(eagleBadge, true);
    eagleBadge?.classList.remove('is-thermal');
    flightCamPickBtns.forEach((btn) => {
      setAttr(btn, 'aria-checked', String(btn.dataset.flightCamPick === camMode));
    });
    const phaseChip = deriveFlightPhaseChip(ext, en);
    setText(flightPhaseChip, phaseChip.label);
    setClass(flightPhaseChip, 'is-accent', phaseChip.tone === 'accent');
    setClass(flightPhaseChip, 'is-amber', phaseChip.tone === 'amber');
    const camSpec = findAirlinerCameraSpec(camMode);
    setText(flightCamTag, `B787-8 · ${en ? camSpec.labelEn : camSpec.labelJa}`);
    const ev = deriveExposureMeter(ext, en);
    setText(evLabelEl, ev.label);
    setText(evValEl, ev.readText);
    setClass(flightEvMeter, 'is-captured', ev.captured);
    setClass(flightEvMeter, 'is-caution', ev.caution);
    if (evPipEl) {
      const pipLeft = `${(50 + ev.norm * 46).toFixed(1)}%`;
      if (pipLeft !== lastEvPipLeft) {
        lastEvPipLeft = pipLeft;
        evPipEl.style.left = pipLeft;
      }
    }
    if (evFillEl) {
      const fillLeft = ev.norm >= 0 ? '50%' : `${(50 + ev.norm * 46).toFixed(1)}%`;
      const fillWidth = `${(Math.abs(ev.norm) * 46).toFixed(1)}%`;
      if (fillLeft !== lastEvFillLeft) {
        lastEvFillLeft = fillLeft;
        evFillEl.style.left = fillLeft;
      }
      if (fillWidth !== lastEvFillWidth) {
        lastEvFillWidth = fillWidth;
        evFillEl.style.width = fillWidth;
      }
    }
    syncMinimapFlightPlan(snap);
    const thrPct = Math.round(snap.throttle * 100);
    const thrStr = String(thrPct);
    if (airlinerThrottleInput && !throttleDragging && airlinerThrottleInput.value !== thrStr) {
      airlinerThrottleInput.value = thrStr;
    }
    setText(airlinerThrottleVal, `${thrPct}%`);
    if (airlinerFlapsBtn) {
      setText(airlinerFlapsBtn, `F${snap.flaps}`);
      setAttr(airlinerFlapsBtn, 'aria-pressed', String(snap.flaps > 0));
    }
    const gearDeploy =
      typeof ext.gearDeploy === 'number' && Number.isFinite(ext.gearDeploy)
        ? ext.gearDeploy
        : snap.gearDown
          ? 1
          : 0;
    const gearInTransit = gearDeploy > 0.05 && gearDeploy < 0.95;
    const gearLockedDown = gearDeploy >= 0.95;
    if (airlinerGearBtn) {
      setText(
        airlinerGearBtn,
        gearInTransit
          ? (en ? 'Gear TR' : '脚 移動中')
          : en
            ? (gearLockedDown ? 'Gear DN' : 'Gear UP')
            : (gearLockedDown ? '脚 DOWN' : '脚 UP'),
      );
      setAttr(airlinerGearBtn, 'aria-pressed', String(snap.gearDown));
    }
    setAttr(airlinerAssistBtn, 'aria-pressed', String(snap.assistEnabled));
    const warpArmed = Boolean(snap.warpArmed ?? snap.cruiseWarp);
    const warpActive = Boolean(snap.warpActive ?? (warpArmed && snap.altitudeAglM >= 1500));
    if (airlinerWarpBtn) {
      setAttr(airlinerWarpBtn, 'aria-pressed', String(warpArmed));
      airlinerWarpBtn.classList.toggle('is-armed', warpArmed && !warpActive);
      airlinerWarpBtn.classList.toggle('is-active', warpActive);
      setText(
        airlinerWarpBtn,
        warpActive
          ? (en ? 'Warp ON' : 'ワープ中')
          : warpArmed
            ? (en ? 'Warp >1.5k' : '待機1500m')
            : (en ? 'Warp' : '高速巡航'),
      );
      const warpTip = warpArmed && !warpActive
        ? (en ? 'Climb >1500m for Warp' : '1500m以上でワープ起動')
        : (en ? 'High-altitude cruise warp (×3 speed above 1,500 m AGL)' : '高高度ワープ巡航（対地1,500m以上で超高速移動）');
      if (airlinerWarpBtn.title !== warpTip) airlinerWarpBtn.title = warpTip;
    }
    setText(
      birdBoostBtn,
      snap.airlinerPhase === 'stopped'
        ? (en ? 'Take off' : '離陸')
        : (en ? 'THR+' : '出力+'),
    );
    if (birdBrakeBtn) {
      setHidden(birdBrakeBtn, snap.airlinerPhase === 'stopped');
      setText(birdBrakeBtn, en ? 'Brake' : 'ブレーキ');
    }

    const speedKtInt = Math.round(snap.speedKt);
    setText(instSpd, `${speedKtInt} kt`);
    const rawHdg = snap.headingDeg ?? demo?.getTelemetry().headingDeg ?? 0;
    const hdgDeg = Math.round(((rawHdg % 360) + 360) % 360) % 360;
    const hdgText = `${String(hdgDeg).padStart(3, '0')}°`;
    setText(instHdg, hdgText);
    const fl = snap.flightLevel ?? snap.flightPlan?.flightLevel ?? null;
    const showContextualAgl = Boolean(
      snap.gearDown &&
      snap.altitudeAglM < 260 &&
      (snap.approach?.inApproachCone || snap.approach?.overRunway || snap.airlinerPhase === 'rollout'),
    );
    if (showContextualAgl) {
      setText(instAltLbl, en ? 'AGL' : '対地');
      setText(instAlt, `${Math.max(0, Math.round(snap.altitudeAglM))} m`);
    } else {
      setText(instAltLbl, en ? 'ALT' : '高度');
      if (fl != null) {
        setText(instAlt, `FL${String(Math.round(fl)).padStart(3, '0')}`);
      } else {
        setText(instAlt, `${Math.round(snap.altitudeAslM)} m`);
      }
    }
    const fpmRounded = Math.round(snap.verticalSpeedFpm / 10) * 10;
    const fpmSign = fpmRounded >= 0 ? '+' : '';
    if (instVsi) {
      setText(instVsi, `${fpmSign}${fpmRounded} fpm`);
    }

    // Optional aerodynamic & system telemetry (gracefully handles pre-wire & wired snapshots)
    const spoilers = typeof ext.spoilers === 'number' && Number.isFinite(ext.spoilers) ? ext.spoilers : 0;
    const reverser = typeof ext.reverser === 'number' && Number.isFinite(ext.reverser) ? ext.reverser : 0;
    const gLoad = typeof ext.gLoad === 'number' && Number.isFinite(ext.gLoad) ? ext.gLoad : 1;
    const aboveFl100 = snap.altitudeAslM >= 3000 || (fl != null && fl >= 100);
    const machVal =
      typeof ext.machNumber === 'number' && Number.isFinite(ext.machNumber)
        ? ext.machNumber
        : aboveFl100
          ? computeIsaMach(snap.speedMps, snap.altitudeAslM)
          : 0;
    const showMach = aboveFl100 && machVal >= 0.25;
    const machText = `M${machVal.toFixed(2)}`;
    setHidden(instMach, !showMach);
    if (showMach) setText(instMach, machText);

    const showGload = Math.abs(gLoad - 1) > 0.25;
    const gLoadText = `${gLoad.toFixed(1)}G`;
    const gCaution = gLoad >= 2.2 || gLoad <= 0.3;
    setHidden(instGload, !showGload);
    if (showGload) {
      setText(instGload, gLoadText);
      setClass(instGload, 'is-caution', gCaution);
    }

    const showSpoilers = spoilers > 0.15;
    setHidden(instSpoilers, !showSpoilers);
    const showReverser = reverser > 0.15;
    setHidden(instReverser, !showReverser);
    if (showReverser) setClass(instReverser, 'is-transit', reverser < 0.5);

    setHidden(instStall, !snap.stallWarning);
    setHidden(instGearWarn, !snap.gearWarning);
    if (instLoading && snap.loadingItami) {
      const loadingMeta = findRunwayMeta(snap.approachRunwayId ?? (airportApproachSelect?.value || 'itm-32L'));
      setText(
        instLoading,
        en
          ? `Loading ${loadingMeta.airport.en} & surroundings…`
          : `${loadingMeta.airport.ja}と周辺の地形・街並みを読み込み中…`,
      );
    }
    setHidden(instLoading, !snap.loadingItami);
    const hasStatusBadges =
      showMach ||
      showGload ||
      showSpoilers ||
      showReverser ||
      Boolean(snap.stallWarning) ||
      Boolean(snap.gearWarning) ||
      Boolean(snap.loadingItami);
    setHidden(flightStatusRow, !hasStatusBadges);

    const app = snap.approach;
    const showIls = Boolean(app && (app.inApproachCone || app.overRunway));
    setHidden(flightIlsRow, !showIls);
    if (showIls && app) {
      if (instRwy) {
        const distTxt = app.overRunway
          ? (en ? `RWY ${Math.round(snap.runwayRemainingM)}m left` : `残 ${Math.round(snap.runwayRemainingM)}m`)
          : app.distToThresholdM >= 1000
            ? `${(app.distToThresholdM / 1000).toFixed(1)} km`
            : `${Math.round(app.distToThresholdM)} m`;
        setText(instRwy, `${app.runwayLabel} · ${distTxt}`);
      }
      if (instLocNeedle) {
        const locClamped = Math.max(-2.5, Math.min(2.5, app.localizerDots));
        const nextLeft = `${(50 - locClamped * 16.8).toFixed(1)}%`;
        if (instLocNeedle.style.left !== nextLeft) instLocNeedle.style.left = nextLeft;
      }
      if (instGsNeedle) {
        const gsClamped = Math.max(-2.5, Math.min(2.5, app.glideSlopeDots));
        const nextTop = `${(50 + gsClamped * 16.8).toFixed(1)}%`;
        if (instGsNeedle.style.top !== nextTop) instGsNeedle.style.top = nextTop;
      }
      papiDots.forEach((dot, idx) => {
        const white = Boolean(app.papiWhiteLeftToRight[idx]);
        if (dot.classList.contains('is-white') !== white) dot.classList.toggle('is-white', white);
      });
    }

    // Collimated 787 HGS / PFD overlay (cockpit view only — mathematically projected from actual camera pose & FOV)
    const showPfd = camMode === 'cockpit';
    setHidden(flightPfdHud, !showPfd);
    if (showPfd && flightPfdHud) {
      const pitchDeg =
        typeof ext.pitchDeg === 'number' && Number.isFinite(ext.pitchDeg)
          ? ext.pitchDeg
          : (demo?.getTelemetry().pitchDeg ?? 0);
      const bankDeg =
        typeof ext.bankDeg === 'number' && Number.isFinite(ext.bankDeg) ? ext.bankDeg : 0;
      const flightPathDeg =
        typeof ext.flightPathDeg === 'number' && Number.isFinite(ext.flightPathDeg)
          ? ext.flightPathDeg
          : snap.speedMps > 5
            ? Math.asin(Math.max(-1, Math.min(1, snap.verticalSpeedMps / snap.speedMps))) * (180 / Math.PI)
            : 0;
      const camYawDeg =
        typeof ext.camYawDeg === 'number' && Number.isFinite(ext.camYawDeg) ? ext.camYawDeg : rawHdg;
      const camPitchDeg =
        typeof ext.camPitchDeg === 'number' && Number.isFinite(ext.camPitchDeg)
          ? ext.camPitchDeg
          : pitchDeg - 2.6;
      const camRollDeg =
        typeof ext.camRollDeg === 'number' && Number.isFinite(ext.camRollDeg)
          ? ext.camRollDeg
          : bankDeg * 0.45;
      const camFovDeg =
        typeof ext.camFovDeg === 'number' && Number.isFinite(ext.camFovDeg) ? ext.camFovDeg : 40;
      const svgRectH = pfdSvg ? pfdSvg.getBoundingClientRect().height : 0;
      const proj = projectCockpitHgs({
        camYawDeg,
        camPitchDeg,
        camRollDeg,
        camFovDeg,
        aircraftYawDeg: rawHdg,
        flightPathDeg,
        viewportHeightPx: hero.clientHeight || window.innerHeight || 900,
        svgHeightPx: svgRectH > 20 ? svgRectH : 375,
      });

      // Reposition pitch-ladder rungs only when angular scale changes (resize/FOV) so text never stretches
      if (Math.abs(proj.pxPerDeg - lastPfdPxPerDeg) > 0.04) {
        lastPfdPxPerDeg = proj.pxPerDeg;
        for (const r of pfdRungs) {
          r.el.setAttribute('transform', `translate(0 ${(-r.deg * proj.pxPerDeg).toFixed(2)})`);
        }
      }

      setTransform(
        pfdHorizon,
        `rotate(${proj.horizonRollDeg.toFixed(2)}deg) translateY(${proj.horizonShiftY.toFixed(2)}px)`,
      );
      const bankWrapped = ((((bankDeg + 180) % 360) + 360) % 360) - 180;
      const ptrBank = Math.max(-35, Math.min(35, bankWrapped));
      setTransform(pfdBankPtr, `rotate(${(-ptrBank).toFixed(2)}deg)`);
      setTransform(pfdFpv, `translate(${proj.fpvX.toFixed(2)}px, ${proj.fpvY.toFixed(2)}px)`);

      setText(pfdHdg, hdgText);
      setText(pfdSpd, String(speedKtInt));
      setSvgHidden(pfdMach, !showMach);
      if (showMach) setText(pfdMach, machText);
      setSvgHidden(pfdGload, !showGload);
      if (showGload) {
        setText(pfdGload, gLoadText);
        setClass(pfdGload, 'is-caution', gCaution);
      }

      if (fl != null) {
        setText(pfdAltUnit, 'STD FL');
        setText(pfdAlt, `FL${String(Math.round(fl)).padStart(3, '0')}`);
      } else {
        const altFt = Math.max(0, Math.round((snap.altitudeAslM * 3.280839895) / 10) * 10);
        setText(pfdAltUnit, 'ALT FT');
        setText(pfdAlt, String(altFt));
      }
      setText(pfdAltM, `${Math.round(snap.altitudeAslM)} m`);
      setText(pfdVsi, `${fpmSign}${fpmRounded} FPM`);

      const showRa = snap.altitudeAglM < 160;
      setSvgHidden(pfdRaGroup, !showRa);
      if (showRa) {
        const rawRaFt = Math.max(0, snap.altitudeAglM * 3.280839895);
        const raFt =
          rawRaFt >= 100
            ? Math.round(rawRaFt / 10) * 10
            : rawRaFt >= 20
              ? Math.round(rawRaFt / 5) * 5
              : Math.round(rawRaFt);
        setText(pfdRa, `RA ${raFt}`);
        setClass(pfdRaGroup, 'is-caution', snap.gearWarning || (rawRaFt < 150 && !snap.gearDown));
      }

      const showPfdIls = Boolean(app?.inApproachCone);
      setSvgHidden(pfdIlsLoc, !showPfdIls);
      setSvgHidden(pfdIlsGs, !showPfdIls);
      setSvgHidden(pfdGsRef, !showPfdIls);
      if (showPfdIls && app) {
        const locDots = Math.max(-2.5, Math.min(2.5, app.localizerDots));
        const gsDots = Math.max(-2.5, Math.min(2.5, app.glideSlopeDots));
        setTransform(pfdLocDiamond, `translateX(${(-locDots * 24).toFixed(1)}px)`);
        setClass(pfdLocDiamond, 'is-captured', Math.abs(locDots) < 0.25);
        setTransform(pfdGsDiamond, `translateY(${(gsDots * 20).toFixed(1)}px)`);
        setClass(pfdGsDiamond, 'is-captured', Math.abs(gsDots) < 0.25);
      }

      const showFlapsAnn = snap.flaps > 0;
      setHidden(pfdFlaps, !showFlapsAnn);
      if (showFlapsAnn) setText(pfdFlaps, `FLAP ${snap.flaps}`);

      const showGearAnn = gearLockedDown || gearInTransit || snap.gearWarning;
      setHidden(pfdGear, !showGearAnn);
      if (showGearAnn) {
        const gearAmber = snap.gearWarning || gearInTransit;
        setText(pfdGear, snap.gearWarning ? 'GEAR' : gearInTransit ? 'GEAR TR' : 'GEAR DN');
        setClass(pfdGear, 'is-amber', gearAmber);
        setClass(pfdGear, 'is-green', !gearAmber);
      }

      setHidden(pfdSpoilers, !showSpoilers);
      setHidden(pfdReverser, !showReverser);
      if (showReverser) {
        setClass(pfdReverser, 'is-amber', reverser < 0.5);
        setClass(pfdReverser, 'is-green', reverser >= 0.5);
      }
      setHidden(pfdStall, !snap.stallWarning);
    }

    const fp = snap.flightPlan ?? null;
    const showNav = !showIls && Boolean(fp);
    setHidden(flightNavRow, !showNav);
    if (showNav && fp) {
      setText(navDest, `DEST ${fp.destCode}`);
      setText(navDist, fp.distanceKm >= 10 ? `${Math.round(fp.distanceKm)} km` : `${fp.distanceKm.toFixed(1)} km`);
      const brg = Math.round(((fp.bearingDeg % 360) + 360) % 360) % 360;
      setText(navBrg, `BRG ${String(brg).padStart(3, '0')}°`);
      const mins = Math.max(0, Math.round(fp.etaSec / 60));
      const etaText = mins >= 60
        ? `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}m`
        : fp.etaSec < 90
          ? `${Math.max(1, Math.round(fp.etaSec))}s`
          : `${mins}m`;
      setText(navEta, `ETA ${etaText}`);
      setText(navTod, `TOD ${Math.round(fp.todDistanceKm)} km`);
      setHidden(navTodAlert, !fp.todActive);
      setText(navTodAlert, en ? 'TOD' : '降下開始');
    }

    // Touchdown & rollout contact-sheet scorecard
    const td = snap.touchdown;
    const showTd = Boolean(td && (snap.airlinerPhase === 'rollout' || snap.airlinerPhase === 'stopped' || !td.gearWasDown));
    setHidden(flightTouchdownCard, !showTd);
    if (showTd && td) {
      hideFlightCamHint();
      const tdView = formatTouchdownCard(ext, en);
      if (tdView) {
        setAttr(flightTouchdownCard, 'data-grade', tdView.gradeTone);
        setText(tdRwyEl, tdView.runwayTag);
        setText(tdGradeEl, tdView.gradeTitle);
        setText(tdStateEl, tdView.stateText);
        setText(tdSinkEl, tdView.sinkMain);
        setText(tdSinkSubEl, tdView.sinkSub);
        setText(tdClEl, tdView.clText);
        setText(tdTdzEl, tdView.tdzText);
        setText(tdMetaEl, tdView.summaryMeta);
        if (itamiRetryBtn) {
          const retryMeta = findRunwayMeta(snap.lastTouchdownRunwayId ?? snap.approachRunwayId ?? (airportApproachSelect?.value || 'itm-32L'));
          const rwyShort = td.runwayLabel || retryMeta.runway.label;
          setText(itamiRetryBtn, en ? `Retry ${rwyShort}` : `もう一度${rwyShort}に着陸`);
        }
        const replayInfo = snap.replay ?? null;
        setHidden(airlinerReplayOpenBtn, !replayInfo?.canReplay);
        setHidden(airlinerRetry30Btn, !replayInfo?.canRetry30s);
        setHidden(tdActionsEl, !tdView.showActions);
      }
    } else if (camMode !== lastAirlinerHintCam && !(snap.replay?.active)) {
      if (flightCamMenuOpen) setFlightCamMenuOpen(false);
      lastAirlinerHintCam = camMode;
      showFlightCamHint(camMode);
    }

    // 30-second Replay Dock (Photography Club sketch aesthetic)
    const rp = snap.replay ?? null;
    const rpActive = Boolean(rp && rp.active);
    if (rpActive) {
      if (flightCamMenuOpen) setFlightCamMenuOpen(false);
      hideFlightCamHint();
    }
    setClass(hero, 'is-replay', rpActive);
    setHidden(airlinerReplayBtn, !rp?.canReplay || rpActive);
    setHidden(flightReplayBar, !rpActive);
    if (rpActive && rp) {
      if (replayPlayBtn) {
        setText(replayPlayBtn, rp.paused ? (en ? 'Play' : '再生') : (en ? 'Pause' : '一時停止'));
        setAttr(replayPlayBtn, 'aria-pressed', String(!rp.paused));
      }
      if (replaySpeedBtn) {
        setText(replaySpeedBtn, `${rp.speedMult.toFixed(rp.speedMult < 0.5 ? 2 : 1)}×`);
      }
      if (replayScrubInput && !replayScrubbing && rp.durationSec > 0.01) {
        const val = Math.round((rp.currentSec / rp.durationSec) * 1000);
        replayScrubInput.value = String(Math.max(0, Math.min(1000, val)));
      }
      if (replayTimeEl) {
        const remain = Math.max(0, rp.durationSec - rp.currentSec);
        setText(replayTimeEl, remain < 0.05 ? '0.0s' : `-${remain.toFixed(1)}s`);
      }
      replayCamBtns.forEach((btn) => {
        setAttr(btn, 'aria-pressed', String(btn.dataset.replayCam === camMode));
      });
      setHidden(replayRetry30Btn, !rp.canRetry30s);
    }
  };
  const syncBirdLabels = () => {
    const birdText = en ? 'Fly as a bird' : '鳥になって飛ぶ';
    if (birdToggleLabel) birdToggleLabel.textContent = birdText;
    else if (birdToggle) birdToggle.textContent = birdText;
    if (birdHud) birdHud.setAttribute('aria-label', en ? 'Flight controls' : 'フライト操作');
    if (birdSpeedLabel) birdSpeedLabel.textContent = en ? 'Speed' : '速度';
    if (birdSpeedInput) birdSpeedInput.setAttribute('aria-label', en ? 'Flight speed multiplier' : '飛行速度倍率');
    if (birdExitBtn) birdExitBtn.textContent = en ? 'Exit' : '降りる';
    if (birdBoostBtn) {
      birdBoostBtn.textContent = en ? 'Boost' : '加速';
      birdBoostBtn.setAttribute('aria-label', en ? 'Hold to boost or add thrust' : '押している間は加速・推力増加');
    }
    if (birdBrakeBtn) {
      birdBrakeBtn.textContent = en ? 'Brake' : '減速';
      birdBrakeBtn.setAttribute('aria-label', en ? 'Hold to slow, flare, or brake' : '押している間は減速・着地・ブレーキ');
    }
    vehicleBtns.forEach((btn) => {
      const v = btn.dataset.flightVehicle;
      if (v === 'eagle') btn.textContent = en ? 'Eagle' : 'ワシ';
      else if (v === 'airliner') btn.textContent = en ? 'Airliner' : '旅客機';
      else if (v === 'cat') btn.textContent = en ? 'Cat' : 'ネコ';
      else if (v === 'car') btn.textContent = en ? 'Drive' : '車';
    });
    if (driveLightsBtn) {
      driveLightsBtn.title = en ? 'Toggle headlights (L)' : 'ヘッドライト切替 (L)';
      if (lastFlightSnap?.vehicle === 'car') {
        driveLightsBtn.textContent = en
          ? (lastFlightSnap.driveHeadlights ? 'Lights ON' : 'Lights')
          : (lastFlightSnap.driveHeadlights ? 'ライト ON' : 'ライト');
      } else {
        driveLightsBtn.textContent = en ? 'Lights' : 'ライト';
      }
    }
    if (driveStyleBtn) {
      const isBike = lastFlightSnap?.driveStyle === 'bike';
      driveStyleBtn.textContent = en ? 'Bike' : 'バイク';
      driveStyleBtn.setAttribute('aria-pressed', String(isBike));
      driveStyleBtn.title = en ? 'Toggle Street-Bike / Car in place (M)' : 'バイク / 車をその場で切替 (M)';
    }
    if (driveAutopilotBtn) {
      const autoOn = Boolean(lastFlightSnap?.driveAutopilot);
      const redLight = Boolean(lastFlightSnap?.driveAtRedLight);
      driveAutopilotBtn.textContent = en
        ? (autoOn ? (redLight ? 'Auto · Red' : 'Auto ON') : 'Auto-Drive')
        : (autoOn ? (redLight ? '自動・赤信号' : '自動走行 ON') : '自動走行');
      driveAutopilotBtn.title = en ? 'Kyoto lane-following Auto-Drive with signals (U)' : '京都の道路を信号遵守で自動走行 (U)';
    }
    if (driveBellBtn) {
      const isBike = lastFlightSnap?.driveStyle === 'bike';
      driveBellBtn.textContent = en ? (isBike ? 'Bell' : 'Horn') : (isBike ? 'ベル' : 'ホーン');
      driveBellBtn.title = en ? (isBike ? 'Ring handlebar bell (H)' : 'Sound horn (H)') : (isBike ? 'ベルを鳴らす (H)' : 'ホーンを鳴らす (H)');
    }
    if (lastFlightSnap?.flying) {
      renderFlightHud(lastFlightSnap);
    }
    if (airlinerWarpBtn) {
      airlinerWarpBtn.textContent = en ? 'Warp' : '高速巡航';
      airlinerWarpBtn.setAttribute('aria-pressed', String(Boolean(lastFlightSnap?.warpArmed ?? lastFlightSnap?.cruiseWarp)));
    }
    if (airlinerAssistBtn) {
      airlinerAssistBtn.textContent = en ? 'Assist' : 'アシスト';
      airlinerAssistBtn.title = en
        ? 'Bank limit (±35°) & gentle landing assist (OFF for 360° free roll)'
        : '傾き制限(±35°)＋着陸アシスト（OFFで360°自由ロール）';
    }
    if (airportApproachSelect) {
      airportApproachSelect.setAttribute('aria-label', en ? 'Choose landing airport & runway' : '着陸する空港・滑走路を選択');
      for (const og of Array.from(airportApproachSelect.querySelectorAll<HTMLOptGroupElement>('optgroup'))) {
        const ap = AIRPORTS_CATALOG.find((a) => a.id === og.dataset.airportId);
        if (ap) og.label = `${ap.iata} · ${en ? ap.en : ap.ja}`;
      }
      airportApproachCustom?.setLanguage(en ? 'en' : 'ja');
      airportApproachCustom?.sync();
    }
    if (flightPlanSelect) {
      flightPlanSelect.setAttribute('aria-label', en ? 'Flight plan or destination' : 'フライトプラン・目的地');
      for (const og of Array.from(flightPlanSelect.querySelectorAll<HTMLOptGroupElement>('optgroup'))) {
        if (og.dataset.planGroup === 'scenic') og.label = en ? 'Scenic Routes' : 'おすすめ遊覧ルート';
        else if (og.dataset.planGroup === 'dest') og.label = en ? 'Destination Airport' : '目的地空港';
      }
      for (const opt of Array.from(flightPlanSelect.options)) {
        if (opt.value === '') {
          opt.textContent = en ? 'None (Clear route)' : '解除（航路なし）';
          opt.dataset.shortLabel = en ? 'Route' : '航路';
        } else if (opt.value.startsWith('scenic:')) {
          const plan = SCENIC_FLIGHT_PLANS.find((p) => p.id === opt.value.slice(7));
          if (plan) {
            opt.textContent = en ? plan.nameEn : plan.nameJa;
            opt.dataset.desc = en ? plan.highlightEn : plan.highlightJa;
          }
        } else if (opt.value.startsWith('dest:')) {
          const ap = AIRPORTS_CATALOG.find((a) => a.iata === opt.value.slice(5));
          if (ap) opt.textContent = `${ap.iata} ${en ? ap.en : ap.ja}`;
        }
      }
      flightPlanCustom?.setLanguage(en ? 'en' : 'ja');
      flightPlanCustom?.sync();
    }
    if (itamiApproachBtn) itamiApproachBtn.textContent = en ? 'Land' : '着陸';
    if (airlinerThrottleLabel) airlinerThrottleLabel.textContent = en ? 'THR' : '推力';
    if (airlinerAssistBtn) airlinerAssistBtn.textContent = en ? 'Assist' : 'アシスト';
    if (airlinerReplayBtn) airlinerReplayBtn.textContent = en ? 'Replay' : 'リプレイ';
    if (airlinerReplayOpenBtn) airlinerReplayOpenBtn.textContent = en ? 'Replay' : 'リプレイ撮影';
    if (airlinerRetry30Btn) airlinerRetry30Btn.textContent = en ? '-30s Retry' : '30秒前から';
    if (replayTagEl) replayTagEl.textContent = en ? 'REPLAY' : 'リプレイ';
    if (replayPhotoBtn) replayPhotoBtn.textContent = en ? 'Shoot Photo' : 'ファインダー撮影';
    if (replayRetry30Btn) replayRetry30Btn.textContent = en ? '-30s' : '30秒前から';
    if (replayExitBtn) replayExitBtn.textContent = en ? 'Back' : '戻る';
    replayCamBtns.forEach((btn) => {
      const m = btn.dataset.replayCam;
      if (m === 'spotter') btn.textContent = en ? 'Spotter' : 'スポッター';
      else if (m === 'flyby') btn.textContent = en ? 'Flyby' : 'フライバイ';
      else if (m === 'wing') btn.textContent = en ? 'Wing' : '機窓';
      else if (m === 'chase') btn.textContent = en ? 'Chase' : '追尾';
    });
    if (instSpdLbl) instSpdLbl.textContent = en ? 'SPD' : '速度';
    if (instHdgLbl) instHdgLbl.textContent = en ? 'HDG' : '方位';
    if (instAltLbl) instAltLbl.textContent = en ? 'ALT' : '高度';
    if (instVsiLbl) instVsiLbl.textContent = en ? 'V/S' : '昇降';
    if (instStall) instStall.textContent = en ? 'STALL' : '失速注意';
    if (instGearWarn) instGearWarn.textContent = en ? 'GEAR' : '脚未展開';
    if (instSpoilers) instSpoilers.title = en ? 'Speedbrakes deployed' : 'スピードブレーキ展開中';
    if (instReverser) instReverser.title = en ? 'Thrust reversers deployed' : '逆噴射作動中';
    const activeRunwayId = lastFlightSnap?.lastTouchdownRunwayId ?? lastFlightSnap?.approachRunwayId ?? (airportApproachSelect?.value || 'itm-32L');
    const activeMeta = findRunwayMeta(activeRunwayId);
    if (instLoading) {
      instLoading.textContent = en
        ? `Loading ${activeMeta.airport.en} & surroundings…`
        : `${activeMeta.airport.ja}と周辺の地形・街並みを読み込み中…`;
    }
    if (flightTakeoffBtn) flightTakeoffBtn.textContent = en ? 'Take off' : '離陸する';
    if (itamiRetryBtn) {
      itamiRetryBtn.textContent = en ? `Retry ${activeMeta.runway.label}` : `もう一度${activeMeta.runway.label}に着陸`;
    }
    if (flightApproachHud) {
      flightApproachHud.setAttribute('aria-label', en ? 'Airliner instruments and approach guidance' : '旅客機計器・着陸誘導');
    }
    if (flightTouchdownCard) {
      flightTouchdownCard.setAttribute('aria-label', en ? 'Landing scorecard' : '着陸スコアカード');
    }
    if (tdSinkLblEl) tdSinkLblEl.textContent = en ? 'SINK RATE' : '沈下率';
    if (tdClLblEl) tdClLblEl.textContent = en ? 'CENTERLINE' : '中心誤差';
    if (tdTdzLblEl) tdTdzLblEl.textContent = en ? 'TDZ' : '接地位置';
    if (flightCamMenuBtn) {
      flightCamMenuBtn.setAttribute('aria-label', en ? 'Choose camera angle (1–5)' : 'カメラ視点一覧を開く (1–5)');
      flightCamMenuBtn.title = en ? 'Choose camera angle (1–5)' : '5つのカメラ視点から選ぶ (1–5)';
    }
    if (flightCamPopover) {
      flightCamPopover.setAttribute('aria-label', en ? 'Airliner camera angles' : '旅客機カメラ視点');
    }
    if (flightCamPopHead) {
      flightCamPopHead.textContent = en ? 'VIEWFINDER ANGLES · 1–5' : 'カメラ視点 · キー 1–5';
    }
    flightCamPickBtns.forEach((btn) => {
      const spec = AIRLINER_CAMERA_SPECS.find((s) => s.id === btn.dataset.flightCamPick);
      if (!spec) return;
      const lbl = btn.querySelector<HTMLElement>('[data-cam-opt-label]');
      const desc = btn.querySelector<HTMLElement>('[data-cam-opt-desc]');
      if (lbl) lbl.textContent = en ? spec.labelEn : spec.labelJa;
      if (desc) desc.textContent = en ? spec.descEn : spec.descJa;
    });
    if (flightShootBtn) {
      flightShootBtn.setAttribute('aria-label', en ? 'Open optical camera viewfinder to shoot photo' : 'ファインダー撮影モードを開く');
      flightShootBtn.title = en ? 'Open Pro Viewfinder (24–200mm · EXIF)' : '光学ファインダーで撮影（24–200mm・EXIF枠）';
    }
    if (flightCamHintEl && !flightCamHintEl.hidden && lastAirlinerHintCam) {
      setText(flightCamHintEl, getAirlinerCameraHint(lastAirlinerHintCam, en, isFlightTouchUi()));
    }
    renderFlightHud(lastFlightSnap);
  };
  syncBirdSpeedUi();
  /* --- end bird flight UI state --- */
  const telemetryLeft = hero.querySelector<HTMLElement>('[data-telemetry-left]');
  const telemetryRight = hero.querySelector<HTMLElement>('[data-telemetry-right]');
  let cinemaMod: typeof import('./cinema-mode') | null = null;
  let cinema: ReturnType<typeof import('./cinema-mode').createCinemaController> | null = null;
  let cinemaStarting = false;
  let cinemaActive = false;
  let minimalActive = false;
  let dockSheet: 'spot' | 'sky' | null = null;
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
  playButton?.addEventListener('click', (e) => {
    if (sky.playing) stopTimelapse();
    else startTimelapse();
    if (birdActive && e.detail > 0) playButton.blur();
  });
  speedButton?.addEventListener('click', (e) => {
    speedIndex = (speedIndex + 1) % TIMELAPSE_SPEEDS.length;
    sky.setSpeed(TIMELAPSE_SPEEDS[speedIndex], jstMinutes(new Date()), performance.now());
    syncPlayUi();
    if (birdActive && e.detail > 0) speedButton.blur();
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
  const allNowButtons = [...(nowButton ? [nowButton] : []), ...cardNowButtons];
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

  const spotWorksCta = hero.querySelector<HTMLElement>('[data-spot-works-cta]');
  const spotWorksLink = hero.querySelector<HTMLAnchorElement>('[data-spot-works-link]');
  const spotWorksSpotEl = hero.querySelector<HTMLElement>('[data-spot-works-spot]');
  const spotWorksLabelEl = hero.querySelector<HTMLElement>('[data-spot-works-label]');
  const spotWorksCountEl = hero.querySelector<HTMLElement>('[data-spot-works-count]');
  const spotWorksCloseBtn = hero.querySelector<HTMLButtonElement>('[data-spot-works-close]');
  let activeSpotWorksMatch: NearbySpotWorksMatch | null = null;
  let dismissedSpotWorksId: string | null = null;
  let pendingPostFlightWorksCheck = false;

  const buildCurrentViewHash = (): string | null => {
    if (!demo || !viewShareMod) return null;
    const share = demo.getShareState();
    const { year, month, day } = activeYmd();
    const fullState: ViewShareState = {
      ...share,
      t: Math.round(wrapDay(shown())),
      ...(selectedYmd
        ? { d: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` }
        : {}),
    };
    return viewShareMod.encodeViewHash(fullState);
  };

  const withHeroReturnHref = (baseHref: string): string => {
    if (!spotWorksMod || !viewShareMod) {
      void loadViewShare();
      void loadSpotWorks();
      return baseHref;
    }
    const hash = buildCurrentViewHash();
    return spotWorksMod.buildSpotWorksHref(baseHref, hash, en ? 'en' : 'ja');
  };

  const hideSpotWorksCta = () => {
    activeSpotWorksMatch = null;
    if (spotWorksCta && !spotWorksCta.hidden) spotWorksCta.hidden = true;
  };

  const renderSpotWorksCta = (match: NearbySpotWorksMatch | null) => {
    if (!spotWorksCta || !spotWorksLink) return;
    if (!match || minimalActive || cinemaActive || rideActive || !spotCard.hidden || !card.hidden) {
      hideSpotWorksCta();
      return;
    }
    activeSpotWorksMatch = match;
    if (spotWorksCta) {
      spotWorksCta.setAttribute('aria-label', en ? 'Club photos from this spot' : 'この場所の写真部作品');
    }
    if (spotWorksSpotEl) spotWorksSpotEl.textContent = en ? match.en : match.ja;
    if (spotWorksLabelEl) spotWorksLabelEl.textContent = en ? 'View club photos here' : 'この場所の作品を見る';
    if (spotWorksCountEl) {
      spotWorksCountEl.textContent = en ? `${match.totalPhotos}` : `${match.totalPhotos}枚`;
    }
    if (spotWorksCloseBtn) {
      spotWorksCloseBtn.setAttribute('aria-label', en ? 'Dismiss photo suggestion' : '作品案内を閉じる');
    }
    spotWorksLink.href = withHeroReturnHref(match.primaryHref);
    spotWorksCta.hidden = false;
  };

  const updateSpotWorksNear = (wx: number, wz: number, force = false) => {
    if (!Number.isFinite(wx) || !Number.isFinite(wz)) {
      hideSpotWorksCta();
      return;
    }
    if (!spotWorksMod || !viewShareMod) {
      void Promise.all([loadSpotWorks(), loadViewShare()]).then(() => {
        if (demo && !minimalActive && !cinemaActive && !rideActive) {
          updateSpotWorksNear(wx, wz, force);
        }
      });
      return;
    }
    const match = spotWorksMod.findNearestVerifiedSpotWorks(wx, wz, stageTrips, 650);
    if (!match) {
      if (dismissedSpotWorksId) {
        const wider = spotWorksMod.findNearestVerifiedSpotWorks(wx, wz, stageTrips, 900);
        if (!wider || wider.spotId !== dismissedSpotWorksId) dismissedSpotWorksId = null;
      }
      hideSpotWorksCta();
      return;
    }
    if (dismissedSpotWorksId === match.spotId && !force) {
      hideSpotWorksCta();
      return;
    }
    if (!force && activeSpotWorksMatch?.spotId === match.spotId && spotWorksCta && !spotWorksCta.hidden) {
      return;
    }
    if (force) dismissedSpotWorksId = null;
    renderSpotWorksCta(match);
  };

  const navigateWithHeroReturn = (e: MouseEvent, anchor: HTMLAnchorElement, baseHref: string) => {
    if (spotWorksMod && viewShareMod) {
      anchor.href = withHeroReturnHref(baseHref);
      return;
    }
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      anchor.target === '_blank'
    ) {
      void loadViewShare();
      void loadSpotWorks();
      return;
    }
    e.preventDefault();
    void Promise.all([loadSpotWorks(), loadViewShare()]).then(
      () => {
        const href = withHeroReturnHref(baseHref);
        anchor.href = href;
        location.assign(href);
      },
      () => {
        location.assign(baseHref);
      },
    );
  };

  if (spotWorksLink) {
    const refreshSpotWorksLink = () => {
      if (activeSpotWorksMatch) spotWorksLink.href = withHeroReturnHref(activeSpotWorksMatch.primaryHref);
    };
    spotWorksLink.addEventListener('pointerenter', refreshSpotWorksLink);
    spotWorksLink.addEventListener('focus', refreshSpotWorksLink);
    spotWorksLink.addEventListener('click', (e) => {
      if (activeSpotWorksMatch) navigateWithHeroReturn(e, spotWorksLink, activeSpotWorksMatch.primaryHref);
    });
  }
  spotWorksCloseBtn?.addEventListener('click', () => {
    if (activeSpotWorksMatch) dismissedSpotWorksId = activeSpotWorksMatch.spotId;
    hideSpotWorksCta();
  });
  const refreshTripLinkFromAttr = (target: EventTarget | null, clickEvent?: MouseEvent) => {
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>('a[data-base-trip-href], .campus-card a[href^="/trips/"]');
    if (!anchor) return;
    const baseHref = anchor.dataset.baseTripHref ?? anchor.getAttribute('href') ?? '';
    if (!baseHref.startsWith('/trips')) return;
    if (!anchor.dataset.baseTripHref) anchor.dataset.baseTripHref = baseHref.split('?')[0];
    if (clickEvent) {
      navigateWithHeroReturn(clickEvent, anchor, anchor.dataset.baseTripHref);
    } else {
      anchor.href = withHeroReturnHref(anchor.dataset.baseTripHref);
    }
  };
  hero.addEventListener('pointerdown', (e) => refreshTripLinkFromAttr(e.target), true);
  hero.addEventListener('focusin', (e) => refreshTripLinkFromAttr(e.target), true);
  hero.addEventListener('click', (e) => refreshTripLinkFromAttr(e.target, e), true);

  const stageTrips = JSON.parse(stage.dataset.trips ?? '[]') as HeroTrip[];
  let viewArrived = false;
  let enteredViaAtlas = false;
  let atlasWorldJumpActive = false;
  let atlasWorldLabel: { ja: string; en: string } = { ja: '', en: '' };
  const clearAtlasWorldJump = () => {
    atlasWorldJumpActive = false;
    atlasWorldLabel = { ja: '', en: '' };
  };
  const syncSpotBackLabels = () => {
    spotReturn.textContent = enteredViaAtlas
      ? (en ? 'Back to map' : '地図に戻る')
      : (en ? 'Back to view' : '展望へ戻る');
    spotBack.textContent = enteredViaAtlas
      ? (en ? '← Back to map' : '← 地図に戻る')
      : (en ? '← Back to view' : '← 街の眺めに戻る');
  };
  const describeView = (mode: HeroMode, arrived: boolean) => {
    const sceneWorldJump = mode === 'city' ? demo?.worldJumpLabel ?? null : null;
    const isWorldJump = mode === 'city' && (atlasWorldJumpActive || Boolean(sceneWorldJump));
    if (isWorldJump) {
      currentAtSpot = true;
      const label = atlasWorldJumpActive
        ? (en ? atlasWorldLabel.en : atlasWorldLabel.ja)
        : (en ? sceneWorldJump?.en : sceneWorldJump?.ja);
      const placeName = label || (en ? 'Selected location' : '選んだ地点');
      placeStatus.textContent = arrived
        ? (en ? `Now viewing ${placeName}.` : `${placeName}を表示しています。`)
        : (en ? `Moving to ${placeName}.` : `${placeName}へ移動しています。`);
      spotEdge.textContent = atlasWorldJumpActive ? 'JAPAN ATLAS' : (en ? 'LOCAL VIEW' : '現在地周辺');
      spotTitle.textContent = placeName;
      spotMeta.textContent = en
        ? 'Drag to look around, or open Explore freely to fly nearby.'
        : 'ドラッグで見回したり、「自由散策」で周辺を飛び回れます。';
      spotThumbs.replaceChildren();
      spotThumbs.hidden = true;
      if (spotThumbsBar) spotThumbsBar.hidden = true;
      const galleryHref = en ? '/en/gallery/' : '/gallery/';
      spotMore.href = withHeroReturnHref(galleryHref);
      spotMore.dataset.baseTripHref = galleryHref;
      spotMoreLabel.textContent = en ? 'Photo gallery' : 'ギャラリーへ';
      activeSuggestedMinute = null;
      if (spotSuggestedTime) spotSuggestedTime.hidden = true;
      syncSpotBackLabels();
      syncPip?.setContext({ spotId: null, spotJa: placeName, spotEn: placeName, vantage: null, trips: [] });
      if (spotSyncBtn) spotSyncBtn.hidden = true;
      return { selected: undefined, hasRecords: false, atPanorama: false, atSpot: true, worldJumpKey: placeName };
    }
    const viewId = mode === 'campus' ? 'campus' : demo?.view;
    const atPanorama = mode === 'city' && PANORAMA_VIEWS.some((id) => id === demo?.view);
    const atSpot = mode === 'city' && !atPanorama;
    currentAtSpot = atSpot;
    const selected = SPOTS.find((spot) => spotDestination(spot.id) === viewId);
    const pinId = viewId?.startsWith('region-')
      ? viewId.slice(7)
      : EXTRA_LANDMARKS.some((m) => m.id === viewId) || NATIONWIDE_LANDMARKS.some((m) => m.id === viewId)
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
    if (selected || realTrips.length) {
      const targetHref = en && !realTrips.length ? '/en/gallery/' : galleryHref;
      spotRecords.href = targetHref.startsWith('/trips') ? withHeroReturnHref(targetHref) : targetHref;
      spotRecords.dataset.baseTripHref = targetHref;
    }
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
          link.href = withHeroReturnHref(galleryHref);
          link.dataset.baseTripHref = galleryHref;
          link.setAttribute('aria-label', `${placeName} · ${p.alt}`);
          const im = document.createElement('img');
          im.src = p.src;
          im.alt = p.alt;
          im.loading = 'lazy';
          im.decoding = 'async';
          im.addEventListener('load', () => refreshCustomScrollbars(spotThumbs), { once: true });
          link.appendChild(im);
          return link;
        }),
      );
      spotThumbs.hidden = previews.length === 0;
      spotThumbs.classList.toggle('is-single', previews.length === 1);
      if (spotThumbsBar && previews.length <= 1) spotThumbsBar.hidden = true;
      refreshCustomScrollbars(spotThumbs);
      requestAnimationFrame(() => refreshCustomScrollbars(spotThumbs));
      spotMore.href = withHeroReturnHref(galleryHref);
      spotMore.dataset.baseTripHref = galleryHref;
      spotMoreLabel.textContent = realTrips.length > 0 ? (en ? 'View gallery' : '詳しく見る') : en ? 'Photo gallery' : 'ギャラリーへ';
      const suggested = viewId && viewId !== 'campus' ? VIEW_SUGGESTED_TIME_MIN[viewId as HeroView] : undefined;
      activeSuggestedMinute = typeof suggested === 'number' ? suggested : null;
      if (spotSuggestedTime) {
        if (activeSuggestedMinute !== null) {
          const timeLabel = hhmm(activeSuggestedMinute);
          spotSuggestedTime.textContent = en ? `Best light · ${timeLabel}` : `おすすめ時刻で見る · ${timeLabel}`;
          spotSuggestedTime.setAttribute(
            'aria-label',
            en ? `Set sky time to best light ${timeLabel}` : `空をおすすめ時刻 ${timeLabel} に設定`,
          );
          spotSuggestedTime.hidden = false;
        } else {
          spotSuggestedTime.hidden = true;
        }
      }
      syncSpotBackLabels();
      const spotVantage = findVantageForSpot(activeSpotId) ?? getVantageForView(viewId);
      const spotJaName = selected?.ja ?? (viewId && viewId !== 'campus' ? VIEWS[viewId as HeroView]?.ja : undefined) ?? placeName;
      const spotEnName = selected?.en ?? (viewId && viewId !== 'campus' ? VIEWS[viewId as HeroView]?.en : undefined) ?? placeName;
      syncPip?.setContext({
        spotId: activeSpotId ?? viewId ?? null,
        spotJa: spotJaName,
        spotEn: spotEnName,
        vantage: spotVantage,
        trips: realTrips,
      });
      if (spotSyncBtn) {
        const hasSync = Boolean(syncPip?.hasContent());
        spotSyncBtn.hidden = !hasSync;
        spotSyncBtn.setAttribute('aria-expanded', String(Boolean(syncPip?.getState().open)));
      }
    } else {
      if (spotSyncBtn) spotSyncBtn.hidden = true;
      if (mode === 'campus') {
        const kuasVantage = findVantageForSpot('kuas');
        const kuasTrips = stageTrips.filter((t) => t.spot === 'kuas' && !t.sample);
        syncPip?.setContext({ spotId: 'kuas', spotJa: '太秦キャンパス', spotEn: 'KUAS Uzumasa Campus', vantage: kuasVantage, trips: kuasTrips });
      } else if (atPanorama && syncPip?.getState().open) {
        syncPip.close();
      }
    }
    return { selected, hasRecords: Boolean(selected || realTrips.length), atPanorama, atSpot, worldJumpKey: null as string | null };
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
    if (!arrived || mode === 'campus') clearAtlasWorldJump();
    const { selected, hasRecords, atPanorama, atSpot, worldJumpKey } = describeView(mode, arrived);
    const isWorldJump = Boolean(worldJumpKey);
    if (mode === 'campus' || atPanorama) enteredViaAtlas = false;
    syncSpotBackLabels();
    hero.dataset.view = mode === 'campus' ? 'campus' : atSpot ? 'spot' : 'city';
    if (atPanorama && demo) panorama = demo.view;
    viewArrived = arrived;
    const targetKey = mode === 'campus' ? 'campus' : isWorldJump ? `world:${worldJumpKey}` : atSpot ? (demo?.view ?? 'spot') : null;
    if (targetKey !== lastCardTarget) {
      lastCardTarget = targetKey;
      if (cardTab !== 'info') setCardTab('info');
    }
    spotSelect.value =
      isWorldJump || atPanorama
        ? ''
        : selected?.id ?? (demo?.view.startsWith('region-') || EXTRA_LANDMARKS.some((m) => m.id === demo?.view) || isNationwideView(demo?.view ?? '') ? demo?.view ?? '' : '');
    spotReturn.hidden = mode === 'campus' || atPanorama;
    spotRecords.hidden = spotReturn.hidden || !hasRecords;
    viewButtons.forEach((b) =>
      b.setAttribute('aria-pressed', String(!isWorldJump && mode === 'city' && b.dataset.view === demo?.view)),
    );
    const activeView = viewButtons.find((b) => b.getAttribute('aria-pressed') === 'true');
    viewSelect.value = activeView?.dataset.view ?? '';
    viewCustom.sync();
    moveLens(activeView, opening);
    revealView(activeView, opening);
    const exploring = hero.classList.contains('is-exploring');
    if ((mode === 'campus' || atSpot) && !exploring && skyOpen) setSkyOpen(false);
    card.hidden = mode !== 'campus' || exploring || cinemaActive || minimalActive || birdActive;
    spotCard.hidden = !atSpot || exploring || cinemaActive || minimalActive || birdActive || cameraActive;
    if (!card.hidden || !spotCard.hidden) hideSpotWorksCta();
    syncResumeTripOffer();
    if (!spotCard.hidden) {
      refreshCustomScrollbars(spotThumbs);
      requestAnimationFrame(() => refreshCustomScrollbars(spotThumbs));
    }
    spotCustom.sync();
    demo?.invalidateLabels?.();
    const focusedInCard = card.contains(document.activeElement) || spotCard.contains(document.activeElement);
    if (mode === 'campus' && arrived && !exploring && !cinemaActive && !minimalActive && !cameraActive && !focusedInCard) back.focus({ preventScroll: true });
    if (opening || cinemaActive || minimalActive || exploring || cameraActive) return;
    if (arrived && !atPanorama && mode === 'city' && !focusedInCard) {
      if (isAtlasOpen()) spotCustom.trigger.focus({ preventScroll: true });
      else atlasToggle?.focus({ preventScroll: true });
    }
    if (arrived && atPanorama && !hero.querySelector('.time-control')?.contains(document.activeElement)) {
      const targetControl = viewOptions.offsetParent
        ? viewButtons.find((b) => b.dataset.view === panorama)
        : viewCustom.trigger;
      targetControl?.focus({ preventScroll: true });
    }
  };

  const labelExplore = (enabled: boolean) => {
    const full = enabled ? (en ? 'Exit exploration' : '散策を終了') : (en ? 'Explore freely ↗' : '自由散策を始める ↗');
    const short = enabled ? (en ? 'Exit' : '戻る') : (en ? 'Explore' : '散策');
    const aria = enabled ? (en ? 'Exit free explore' : '自由散策を終える') : (en ? 'Start free explore' : '自由散策を始める');
    if (exploreLabelFull) exploreLabelFull.textContent = full;
    if (exploreLabelShort) exploreLabelShort.textContent = short;
    if (!exploreLabelFull && !exploreLabelShort) exploreToggle.textContent = full;
    exploreToggle.setAttribute('aria-label', aria);
  };

  const coarse = matchMedia('(pointer: coarse)').matches;

  /* full 7-step site tour: hero steps 1–2 live in #map-tour, steps 3–7 continue across the site */
  const tourEl = document.querySelector<HTMLElement>('[data-map-tour]');
  const tourCard1 = tourEl?.querySelector<HTMLElement>('[data-tour-card="1"]') ?? null;
  const tourCard2 = tourEl?.querySelector<HTMLElement>('[data-tour-card="2"]') ?? null;
  const siteHeader = document.querySelector<HTMLElement>('.site-header');

  const intro = document.querySelector<HTMLDialogElement>('dialog.hero-intro');
  let introGone = !intro || (!intro.open && !intro.classList.contains('is-leaving'));
  let sceneReady = false;
  if (introGone && driver) hero.classList.add('is-finishing-3d');

  const visibleRect = (node: Element | null, ignoreOpacity = false): TourRect | null => {
    if (!node) return null;
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden' || (!ignoreOpacity && parseFloat(cs.opacity) < 0.05)) return null;
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };

  const canAutoOpenHeroTour = () =>
    introGone &&
    sceneReady &&
    !hero.classList.contains('no-3d') &&
    !document.documentElement.classList.contains('screenshot-preview') &&
    !initialShare &&
    !birdActive &&
    !rideActive &&
    !cinemaActive &&
    !minimalActive &&
    !cameraActive &&
    !demo?.exploring &&
    !siteHeader?.classList.contains('open') &&
    window.scrollY <= hero.offsetHeight / 3 &&
    hero.getBoundingClientRect().bottom > 120;

  const hasActiveTourSession = () => {
    try {
      return typeof sessionStorage !== 'undefined' && Boolean(sessionStorage.getItem('kuas-site-tour-v1'));
    } catch {
      return false;
    }
  };

  const hasSeenMapTour = () => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('kuas-map-tour-v1') === '1';
    } catch {
      return false;
    }
  };

  let heroTourPromise: Promise<HeroTourHandle | null> | null = null;
  let tourCancelGen = 0;

  ensureHeroTour = () => {
    if (heroTour) return Promise.resolve(heroTour);
    if (!tourEl || !tourCard1 || !tourCard2) return Promise.resolve(null);
    heroTourPromise ??= import('../site-tour-runtime')
      .then(({ connectHeroTour }) => {
        if (heroTour) return heroTour;
        heroTour = connectHeroTour({
          hero,
          tourEl,
          card1: tourCard1,
          card2: tourCard2,
          getLang: () => (en ? 'en' : 'ja'),
          getStep1Layout: () => {
            const vh = window.innerHeight;
            const controlsR = visibleRect(heroControls, true);
            const viewsR = visibleRect(viewBar, true);
            const spotR = visibleRect(hero.querySelector('.spot-nav'), true);
            const skyToggleR = visibleRect(skyToggle, true);
            const skyChipR = visibleRect(skyChip, true);
            const headerR = visibleRect(siteHeader, true);
            const avoid = [headerR, controlsR, viewsR, spotR, skyToggleR, skyChipR].filter((r): r is TourRect => !!r);
            const topBandBottom = Math.max(
              headerR ? headerR.top + headerR.height : 72,
              controlsR ? controlsR.top + controlsR.height : 0,
              viewsR ? viewsR.top + viewsR.height : 0,
              spotR ? spotR.top + spotR.height : 0,
            );
            const skyBox = skyToggleR ?? skyChipR;
            return {
              avoid,
              topBandBottom,
              skyTop: skyBox ? skyBox.top : vh - 12,
              skyBottom: skyBox ? skyBox.top + skyBox.height : vh - 12,
              skyLeft: skyChipR?.left,
            };
          },
          canAutoOpen: canAutoOpenHeroTour,
          onBeforeOpen: () => {
            if (isAtlasOpen()) setAtlasOpen(false);
            if (birdActive) demo?.setBirdFlight(false, false);
          },
          onEnterExplore: () => {
            if (demo && !demo.exploring) demo.setExploring(true);
          },
          onOpenChange: () => {
            updateExploreGuide();
            syncResumeTripOffer();
          },
          onInvalidateLabels: () => {
            demo?.invalidateLabels?.();
          },
          getRestoreFocusTarget: () => exploreHelp,
        });
        return heroTour;
      })
      .catch((err) => {
        heroTourPromise = null;
        console.warn('Site tour unavailable', err);
        return null;
      });
    return heroTourPromise;
  };

  if (tourEl && tourCard1 && tourCard2 && hasActiveTourSession()) {
    void ensureHeroTour();
  }

  const closeTour = (restoreFocus = false) => {
    tourCancelGen++;
    heroTour?.close(restoreFocus, { clearSession: true, markSeen: false });
  };
  const offerFirstVisitTour = () => {
    if (!tourEl || !tourCard1 || !tourCard2) return;
    if (!canAutoOpenHeroTour() || hasSeenMapTour() || hasActiveTourSession()) return;
    const gen = tourCancelGen;
    void ensureHeroTour().then((t) => {
      if (gen === tourCancelGen) t?.openFirstVisit();
    });
  };

  document.addEventListener('hero:intro-done', () => {
    introGone = true;
    if (!sceneReady && !hero.classList.contains('no-3d') && driver) hero.classList.add('is-finishing-3d');
    offerFirstVisitTour();
  }, { once: true });
  const cores = navigator.hardwareConcurrency || 4;
  const memoryGb = (navigator as { deviceMemory?: number }).deviceMemory;
  const oomStorage = typeof localStorage !== 'undefined' ? localStorage : null;
  const oomDecision = detectMobileOomRecovery({
    coarse,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    search: typeof location !== 'undefined' ? location.search : '',
    storage: oomStorage,
  });
  const oomSafeLite = oomDecision.mode === 'safe-lite';
  const oomManualGate = oomDecision.mode === 'manual-gate';
  const bootQualityPreset: QualityPreset = oomSafeLite ? 'lowest' : qualityPreset;
  const priorSustainedTier0 = bootQualityPreset === 'auto' && readSustainedTier0(oomStorage);
  const rawQuality = detectHeroQuality({
    coarse,
    cores,
    memoryGb,
    width: window.innerWidth,
    preset: bootQualityPreset,
    sustainedTier0: priorSustainedTier0,
  });
  const quality = oomSafeLite ? Math.min(rawQuality, 0.5) : rawQuality;
  let stopOomHeartbeat: (() => void) | null = null;
  if (!oomManualGate && driver) {
    stopOomHeartbeat = startMobileOomHeartbeat({
      coarse,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      storage: oomStorage,
    });
  }

  let stopRefraction: (() => void)[] = [];
  const removeRefraction = () => { stopRefraction.forEach(stop => stop()); stopRefraction = []; };
  window.addEventListener('pagehide', event => { if (!event.persisted) { removeRefraction(); stopOomHeartbeat?.(); } });
  const fallback = () => {
    stopOomHeartbeat?.();
    stopOomHeartbeat = null;
    tourCancelGen++;
    const activeTourStep = heroTour?.getStepIndex();
    if (activeTourStep === 0 || activeTourStep === 1) closeTour(false);
    if (isAtlasOpen()) setAtlasOpen(false);
    hero.classList.remove('is-atlas-open');
    document.documentElement.classList.remove('hero-atlas-open');
    hero.classList.remove('is-finishing-3d');
    removeRefraction();
    setSkyOpen(false);
    hero.classList.remove('is-exploring', 'is-flying', 'is-airliner', 'is-camera');
    cameraActive = false;
    worldFrozen = false;
    frozenClockSnapshot = null;
    timelapsePausedByFreeze = false;
    if (cameraViewfinder) cameraViewfinder.hidden = true;
    cameraToggle?.setAttribute('aria-pressed', 'false');
    dockCameraBtn?.setAttribute('aria-pressed', 'false');
    cameraFreezeBtn?.setAttribute('aria-pressed', 'false');
    birdActive = false;
    if (birdHud) birdHud.hidden = true;
    if (birdBoostBtn) birdBoostBtn.hidden = true;
    if (birdBrakeBtn) birdBrakeBtn.hidden = true;
    renderFlightHud(null);
    hero.classList.add('is-ready', 'no-3d');
    syncSpaceMouseVisibility();
    exploreHelp.disabled = true;
    updateExploreGuide();
    const look = lookAt((sunPosition(new Date()).altitude * 180) / Math.PI, createLook());
    stage.style.setProperty('--fb', `linear-gradient(${look.zenith.getStyle()}, ${look.mid.getStyle()} 55%, ${look.horizon.getStyle()} 85%, #05070c)`);
    document.dispatchEvent(new Event('hero:error'));
  };
  let onMinimapContextRestored: (() => void) | null = null;
  let mounted = null;
  if (oomManualGate) {
    hero.dataset.oomGate = 'manual';
    fallback();
    const gateBtn = document.createElement('button');
    gateBtn.type = 'button';
    gateBtn.dataset.oomRetry = 'true';
    gateBtn.className = 'oom-retry-pill';
    gateBtn.textContent = en ? 'Reload 3D in lightweight mode' : '省メモリモードで3Dを再表示';
    gateBtn.style.cssText =
      'position:absolute;left:50%;bottom:max(24px,env(safe-area-inset-bottom,16px));transform:translateX(-50%);z-index:26;padding:10px 18px;border-radius:999px;border:1px solid rgba(255,255,255,.32);background:rgba(15,23,42,.82);color:#f8fafc;font:600 13px/1.2 system-ui,sans-serif;cursor:pointer;backdrop-filter:blur(10px);box-shadow:0 8px 24px rgba(0,0,0,.35);';
    gateBtn.addEventListener('click', () => {
      armMobileOomSafeLiteRetry(oomStorage);
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.delete('again');
      location.replace(nextUrl.toString());
    });
    hero.appendChild(gateBtn);
  } else {
  if (oomSafeLite) hero.dataset.oomGate = 'safe-lite';
  try { mounted = driver?.mountStage(
    stage,
    (renderer, el, invalidate) => {
      invalidateStage = invalidate;
      let gpuRenderer = '';
      try {
        const gl = renderer.getContext();
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        gpuRenderer = String((dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? '');
      } catch { /* Renderer probe is optional. */ }
      const rawResolvedQuality = detectHeroQuality({
        coarse,
        cores,
        memoryGb,
        width: window.innerWidth,
        renderer: gpuRenderer,
        preset: bootQualityPreset,
        sustainedTier0: priorSustainedTier0,
      });
      const resolvedQuality = oomSafeLite ? Math.min(rawResolvedQuality, 0.5) : rawResolvedQuality;
      const h = driver.createHero(renderer, el, {
        previousOpening, requestedOpening:new URLSearchParams(location.search).get('view'),
        initialShare,
        now: () => {
          if (worldFrozen && frozenClockSnapshot && sky.live && !sky.transitioning && !sky.playing && !selectedYmd) {
            return frozenClockSnapshot;
          }
          if (sky.live && !sky.transitioning && !sky.playing && !selectedYmd) return new Date();
          const { year, month, day } = activeYmd();
          return jstDateFromYMD(year, month, day, wrapDay(shown()));
        },
        cloudTravelMinutes: () => sky.clouds(performance.now()),
        quality: resolvedQuality,
        qualityPreset: bootQualityPreset,
        taaMode,
        soundMode,
        lang: en?'en':'ja',
        trips: JSON.parse(stage.dataset.trips ?? '[]'),
        get reducedMotion() { return motion.matches; },
        cameraPaused: false,
        onStatus,
        onTelemetry: (t) => renderTelemetry(t),
        get onFrameSubmitted() { return onFrameSubmitted; },
        onProgress: progress => document.dispatchEvent(new CustomEvent('hero:progress', {detail:progress})),
        onBuilt: invalidate,
        onContextLost: () => { if (contextNotice) contextNotice.hidden = false; },
        onContextRestored: () => {
          if (contextNotice) contextNotice.hidden = true;
          onMinimapContextRestored?.();
        },
        onQualityChange: (tier, _preset, degradedFromPreset) => {
          activeQualityTier = tier;
          qualityDegradedFromPreset = Boolean(degradedFromPreset);
          qualityCustom?.sync();
        },
        onSpaceMouse: (status, settings) => syncSpaceMouseUI(status, settings),
        onGamepad: (status, settings) => syncGamepadUI(status, settings),
        onStratosphericTravel: (status) => renderStratosphericHud(status),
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
        onTrainFollowChange: (svcIdx) => {
          syncTrainFollowButton(svcIdx);
        },
        onReady: () => {
          hero.classList.remove('is-finishing-3d');
          hero.classList.add('is-ready'); spotSelect.disabled=false;exploreToggle.disabled=false;if(atlasToggle)atlasToggle.disabled=false;exploreHelp.disabled=false;timeSlider.disabled=false;skyToggle.disabled=false;
          weatherButtons.forEach((b) => { b.disabled = false; });
          atmoInputList.forEach((inp) => { inp.disabled = false; });
          syncAtmosphereTelemetry();
          if (weatherChoice === 'live' && liveWeatherState === 'off') void fetchAndApplyLiveWeather();
          if (cinemaToggle) cinemaToggle.disabled = false;
          if (minimalToggle) minimalToggle.disabled = false;
          if (cameraToggle) cameraToggle.disabled = false;
          if (birdToggle) birdToggle.disabled = false;
          if (RIDE_UI_ENABLED && rideToggle) rideToggle.disabled = false;
          const smStatus = demo?.spaceMouse.getStatus();
          const gpStatus = demo?.gamepad.getStatus();
          if ((smStatus?.supported || gpStatus?.supported) && smToggle) {
            smToggle.disabled = false;
            if (smStatus) syncSpaceMouseUI(smStatus, demo?.spaceMouse.getSettings() ?? { ...DEFAULT_SPACEMOUSE_FALLBACK });
            if (gpStatus) syncGamepadUI(gpStatus, demo?.gamepad.getSettings() ?? { ...DEFAULT_GAMEPAD_SETTINGS });
          }
          rideRouteSelect.disabled = false;
          rideRouteCustom.sync();
          if (playButton) playButton.disabled = false;
          if (speedButton) speedButton.disabled = false;
          if (dateInput) dateInput.disabled = false;
          cardTimeSliders.forEach(s => { s.disabled = false; });
          viewButtons.forEach(b=>b.disabled=false);
          viewSelect.disabled = false;
          viewCustom.sync();
          syncSpotSelectLabels();
          syncAtlasToggleLabels();
          seasonCustom.sync();
          qualityCustom?.sync();
          invalidate();
          setView('city',true,true);
          try { localStorage.setItem(openingKey,panorama); } catch { /* Random selection still works. */ }
          if (!stopRefraction.length) stopRefraction = [mountGlassRefraction(viewBar), mountGlassRefraction(hero.querySelector<HTMLElement>('.time-thumb')!)];
          document.dispatchEvent(new Event('hero:ready'));
          sceneReady=true; syncSpaceMouseVisibility(); updateExploreGuide(); offerFirstVisitTour(); syncResumeTripOffer();
          const warmTripLinkHelpers = () => {
            void loadViewShare();
            void loadSpotWorks();
          };
          if (typeof requestIdleCallback === 'function') requestIdleCallback(warmTripLinkHelpers, { timeout: 2500 });
          else window.setTimeout(warmTripLinkHelpers, 1500);
        },
        onError: fallback,
        onAreaLoading: loading=>{areaLoadingActive=loading;areaStatus.hidden=!loading || stratActive;if(loading){hideArrivalBanner(true);arrivalTracker.reset(true);}},
        onExplore: enabled=>{
          if (enabled) closeTour(false);
          hero.classList.toggle('is-exploring',enabled);exploreToggle.setAttribute('aria-pressed',String(enabled));
          syncResumeTripOffer();
          labelExplore(enabled);
          dockExploreBtn?.setAttribute('aria-pressed', String(enabled));
          exploreGuideOpen = false;
          syncSpaceMouseVisibility();
          updateExploreGuide();
          if (enabled && mobileExplore.matches && window.scrollY > 4) hero.scrollIntoView({block:'start',behavior:'instant'});
          card.hidden=enabled||demo?.mode!=='campus'||minimalActive||birdActive;
          spotCard.hidden=enabled||!currentAtSpot||minimalActive||birdActive;
          if (!spotCard.hidden) requestAnimationFrame(() => refreshCustomScrollbars(spotThumbs));
          if (enabled) {
            const t = demo?.getTelemetry();
            if (t) renderTelemetry(t);
            if (pendingPostFlightWorksCheck && demo && !minimalActive && !cinemaActive && !rideActive) {
              pendingPostFlightWorksCheck = false;
              const wp = demo.getWorldPosition();
              updateSpotWorksNear(wp.x, wp.z, true);
            }
          } else {
            pendingPostFlightWorksCheck = false;
            if (!cameraActive) demo?.setCameraFocalLength(null);
            if (!card.hidden || !spotCard.hidden) hideSpotWorksCta();
    syncResumeTripOffer();
            if (!minimalActive && !cinemaActive && !birdActive) clearTelemetry();
          }
          demo?.invalidateLabels?.();
        },
        onBirdFlight: (flying) => {
          birdActive = flying;
          if (flying) {
            closeTour(false);
            syncPip?.close();
            closeTrainCard(true);
          }
          hero.classList.toggle('is-flying', flying);
          syncResumeTripOffer();
          birdToggle?.setAttribute('aria-pressed', String(flying));
          if (birdHud) birdHud.hidden = !flying;
          if (birdBoostBtn) {
            birdBoostBtn.hidden = !flying;
            birdBoostBtn.classList.remove('is-held');
          }
          if (birdBrakeBtn) {
            birdBrakeBtn.hidden = !flying;
            birdBrakeBtn.classList.remove('is-held');
          }
          if (!flying) {
            if (flightPlanSelect) {
              flightPlanSelect.value = '';
              flightPlanCustom?.sync();
            }
            if (airlinerWarpBtn) {
              airlinerWarpBtn.classList.remove('is-armed', 'is-active');
              airlinerWarpBtn.setAttribute('aria-pressed', 'false');
            }
            syncMinimapFlightPlan(null);
            renderFlightHud(null);
          }
          if (flying) {
            pendingPostFlightWorksCheck = false;
            hideSpotWorksCta();
            exploreGuideOpen = false;
            setSpaceMousePanelOpen(false);
            setLayersPanelOpen(false);
            updateExploreGuide();
            syncSpaceMouseVisibility();
            card.hidden = true;
            spotCard.hidden = true;
            if ((mobileExplore.matches || window.innerHeight <= 500) && window.scrollY > 4) hero.scrollIntoView({ block: 'start', behavior: 'instant' });
            const t = demo?.getTelemetry();
            if (t) renderTelemetry(t);
          } else {
            syncSpaceMouseVisibility();
            card.hidden = demo?.exploring || demo?.mode !== 'campus' || minimalActive || cinemaActive;
            spotCard.hidden = demo?.exploring || !currentAtSpot || minimalActive || cinemaActive;
            if (!spotCard.hidden) requestAnimationFrame(() => refreshCustomScrollbars(spotThumbs));
            if (!minimalActive && !cinemaActive && !rideActive && !demo?.exploring) clearTelemetry();
            // `onExplore(true)` runs immediately after `onBirdFlight(false)` during flight-to-explore handover,
            // so arm a post-flight check that fires once handover completes as well as checking immediately.
            pendingPostFlightWorksCheck = true;
            if (demo && card.hidden && spotCard.hidden && !minimalActive && !cinemaActive && !rideActive) {
              pendingPostFlightWorksCheck = false;
              const wp = demo.getWorldPosition();
              updateSpotWorksNear(wp.x, wp.z, true);
            } else {
              hideSpotWorksCta();
            }
          }
          demo?.invalidateLabels?.();
        },
        onFlightHud: (snap) => {
          renderFlightHud(snap);
          if (!snap || !snap.flying) return;
          const settledOnGround =
            (snap.vehicle === 'eagle' && snap.eaglePhase === 'landed') ||
            (snap.vehicle === 'airliner' && snap.airlinerPhase === 'stopped');
          if (settledOnGround && typeof snap.posX === 'number' && typeof snap.posZ === 'number') {
            updateSpotWorksNear(snap.posX, snap.posZ, false);
          } else {
            hideSpotWorksCta();
          }
        },
        onAction: (target) => {
          hideSpotWorksCta();
          enteredViaAtlas = false;
          clearAtlasWorldJump();
          demo?.flyTo(target);
        },
        onMode: setView,
        avoid: (() => {
          const copyNextChip = hero.querySelector('.copy .next-chip');
          const copyH1 = hero.querySelector('.copy h1');
          const copyLeadFull = hero.querySelector('.copy .lead-full');
          const copyLeadShort = hero.querySelector('.copy .lead-short');
          const copyTraits = hero.querySelector('.copy .traits');
          const copyCtas = Array.from(hero.querySelectorAll('.copy .ctas > *'));
          const siteHeader = document.querySelector('.site-header');
          const viewsBar = hero.querySelector('.views');
          const spotNavBar = hero.querySelector('.spot-nav');
          const minimapBoxEl = hero.querySelector<HTMLElement>('[data-minimap]');
          return () => {
            if (cinemaActive || !hero.classList.contains('is-ready')) return [];
            const base = stage.getBoundingClientRect();
            const isExploring = hero.classList.contains('is-exploring');
            const isFlying = hero.classList.contains('is-flying');
            const isCampus = hero.dataset.view === 'campus';
            const isSpot = hero.dataset.view === 'spot';
            const copyVisible = !isExploring && !isFlying && !isCampus && !isSpot;
            const skyVisible = (!isCampus && !isSpot) || isExploring || isFlying;
            const rectOf = (el: Element | null, tightText = false) => {
              if (!el || (el as HTMLElement).hidden) return null;
              let r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              const cs = getComputedStyle(el);
              if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return null;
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
                    rectOf(copyNextChip),
                    rectOf(copyH1, true),
                    rectOf(copyLeadFull, true),
                    rectOf(copyLeadShort, true),
                    rectOf(copyTraits),
                    ...copyCtas.map((n) => rectOf(n)),
                  ]
                : []),
              skyVisible ? rectOf(skyChip) : null,
              rectOf(skyToggle),
              exploreGuide.hidden ? null : rectOf(exploreGuide),
              minimalDock?.hidden ? null : rectOf(minimalDock),
              rideHud?.hidden ? null : rectOf(rideHud),
              birdHud?.hidden ? null : rectOf(birdHud),
              birdBoostBtn?.hidden ? null : rectOf(birdBoostBtn),
              birdBrakeBtn?.hidden ? null : rectOf(birdBrakeBtn),
              flightApproachHud?.hidden ? null : rectOf(flightApproachHud),
              flightTouchdownCard?.hidden ? null : rectOf(flightTouchdownCard),
              flightReplayBar?.hidden ? null : rectOf(flightReplayBar),
              eagleBadge?.hidden ? null : rectOf(eagleBadge),
              resumeTripChip?.hidden ? null : rectOf(resumeTripChip),
              card.hidden ? null : rectOf(card),
              spotCard.hidden ? null : rectOf(spotCard),
              syncPipEl && !syncPipEl.hidden ? rectOf(syncPipEl) : null,
              trainCardEl && !trainCardEl.hidden ? rectOf(trainCardEl) : null,
              rectOf(siteHeader),
              rectOf(heroControls),
              rectOf(viewsBar),
              rectOf(spotNavBar),
              (() => {
                const r = heroTour?.getActiveBubbleRect();
                if (!r || r.width <= 0 || r.height <= 0) return null;
                return { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height };
              })(),
              smPanel && !smPanel.hidden ? rectOf(smPanel) : null,
              layersPanel && !layersPanel.hidden ? rectOf(layersPanel) : null,
              minimapBoxEl && (minimapBoxEl.classList.contains('is-visible') || minimapBoxEl.classList.contains('is-atlas-open')) ? rectOf(minimapBoxEl) : null,
            ];
            return boxes.filter((r): r is { x: number; y: number; w: number; h: number } => !!r);
          };
        })(),
      });
      h.spaceMouse.setSettings(savedSpaceMouseSettings);
      h.setBirdSpeed(birdSpeed);
      if (activeFilmLook !== 'natural') h.setFilmLook(activeFilmLook);
      if (weatherChoice !== 'auto' && weatherChoice !== 'live') {
        h.setWeatherPreset(weatherChoice, null, true);
      }
      smSettingsLoaded = true;
      syncSpaceMouseUI(h.spaceMouse.getStatus(), h.spaceMouse.getSettings());
      if (smDriverOptIn && h.spaceMouse.getStatus().driverSupported) {
        void import('./spacemouse-navlib').then(({ canConnectDriverWithoutPrompt }) =>
          canConnectDriverWithoutPrompt().then((allowed) => {
            if (allowed) void h.spaceMouse.connectDriver(2000);
          }),
        );
      }
      return (demo = h);
    },
    // The scene already uses a multisampled HDR target. Its final full-screen quad
    // needs no second antialiasing buffer on the default framebuffer.
    { maxDpr: oomSafeLite ? 1.25 : quality < 0.75 ? 1.5 : coarse ? 2.0 : 2.25, alwaysOn: false, antialias: false },
  ) ?? null; } catch (error) { console.warn('Kyoto scene unavailable', error); }
  }

  const renderTelemetry = (t: HeroTelemetry) => {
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
    if (weatherChoice === 'live' && !stratActive && !cinemaActive && !document.hidden) {
      const nextBucket = liveWeatherBucketKey(t.lat, t.lon);
      if (lastLiveWeatherBucket && nextBucket !== lastLiveWeatherBucket) {
        if (liveWeatherTravelTimer !== null) window.clearTimeout(liveWeatherTravelTimer);
        liveWeatherTravelTimer = window.setTimeout(() => {
          liveWeatherTravelTimer = null;
          if (weatherChoice === 'live' && !document.hidden) void fetchAndApplyLiveWeather();
        }, 1200);
      }
    }
    if (arrivalBannerEnabled && !cinemaActive) {
      const suppressed =
        stratActive ||
        hero.classList.contains('is-camera') ||
        hero.classList.contains('is-replay') ||
        isAtlasOpen() ||
        document.hidden;
      const loc = toLocal(t.lat, t.lon);
      if (!suppressed) prefetchMinimapRegionData(loc.x, loc.z);
      const arrived = arrivalTracker.sample({
        x: loc.x,
        z: loc.z,
        nowMs: performance.now(),
        data: getMinimapRegionData(),
        areaLoading: areaLoadingActive,
        suppressed,
      });
      if (arrived) {
        showArrivalBanner(arrived);
      }
    }
    if (
      (birdActive || hero.classList.contains('is-exploring')) &&
      !cinemaActive &&
      !minimalActive &&
      !rideActive &&
      !areaLoadingActive &&
      !resumingSavedTrip &&
      !suppressAutoSaveFromShare
    ) {
      const saveMode: TravelSaveMode = birdActive ? (demo?.vehicle ?? 'eagle') : 'free';
      const loc = toLocal(t.lat, t.lon);
      const area = sampleAreaWithCoastalFallback(loc.x, loc.z, getMinimapRegionData());
      const jumpLabel = demo?.worldJumpLabel ? (en ? demo.worldJumpLabel.en : demo.worldJumpLabel.ja) : '';
      const resolvedPlace = area ? (en ? area.primaryEn : area.primaryJa) : jumpLabel;
      travelAutoSaver.record({
        lat: t.lat,
        lon: t.lon,
        altM: t.altitudeM,
        headingDeg: t.headingDeg,
        pitchDeg: t.pitchDeg,
        mode: saveMode,
        placeName: resolvedPlace,
      });
    }
  };
  const clearTelemetry = () => {
    if (telemetryLeft) telemetryLeft.textContent = '';
    if (telemetryRight) telemetryRight.textContent = '';
    hideArrivalBanner(true);
    arrivalTracker.reset(true);
  };
  motion.addEventListener?.('change', () => {
    if (lastRideSnap) renderRideState(lastRideSnap);
  });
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
  const syncMinimalToggleLabel = () => {
    if (!minimalToggle) return;
    const label = minimalActive
      ? (en ? 'Exit' : '終了')
      : (en ? 'Viewer mode (full screen)' : '鑑賞モード（全画面）');
    minimalToggle.setAttribute('aria-label', label);
    minimalToggle.title = label;
  };
  const minimalFullscreen = createMinimalFullscreenSync({
    isMinimalActive: () => minimalActive,
    onExternalExit: () => setMinimal(false, true, false),
  });
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) minimalFullscreen.destroy();
  });
  const setMinimal = (enabled: boolean, restoreFocus = false, fromUserGesture = false) => {
    if (!demo || !sceneReady || minimalActive === enabled) return;
    minimalActive = enabled;
    hero.classList.toggle('is-minimal', enabled);
    minimalToggle?.setAttribute('aria-pressed', String(enabled));
    syncMinimalToggleLabel();
    minimalFullscreen.sync(enabled, fromUserGesture);
    if (minimalDock) minimalDock.hidden = !enabled;
    setDockSheet(null);
    if (enabled) {
      closeTour(false);
      syncPip?.close();
      closeTrainCard(true);
      demo.showPhotoFovCone(null);
      if (isAtlasOpen()) setAtlasOpen(false);
      if (birdActive) demo.setBirdFlight(false, false);
      if (skyOpen) setSkyOpen(false);
      setSpaceMousePanelOpen(false);
      setLayersPanelOpen(false);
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
    demo.invalidateLabels();
    invalidateStage?.();
    if (restoreFocus) (minimalToggle?.offsetParent ? minimalToggle : exploreToggle)?.focus({ preventScroll: true });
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
      const cinemaText = en ? 'Cinema' : 'おまかせ';
      if (cinemaToggleLabel) cinemaToggleLabel.textContent = cinemaText;
      else cinemaToggle.textContent = cinemaText;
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
    demo?.invalidateLabels();
    invalidateStage?.();
    if (restoreFocus || hudFocused) (rideToggle?.offsetParent ? rideToggle : exploreToggle)?.focus({ preventScroll: true });
  };
  const startRideUI = async (routeId?: string, allowDirect = false) => {
    if ((!RIDE_UI_ENABLED && !allowDirect) || !demo || !sceneReady || rideStarting) return;
    closeTour(false);
    syncPip?.close();
    closeTrainCard(true);
    if (cameraActive) setCameraMode(false);
    if (isAtlasOpen()) setAtlasOpen(false);
    if (birdActive) demo.setBirdFlight(false, false);
    if (cinemaActive) stopCinema(false);
    if (minimalActive) setMinimal(false);
    setSpaceMousePanelOpen(false);
    setLayersPanelOpen(false);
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
    renderTelemetry(demo.getTelemetry());
    demo.invalidateLabels();
    invalidateStage?.();
    rideRouteCustom.trigger.focus({ preventScroll: true });
  };

  const startCinema = async () => {
    if (!demo || !sceneReady || cinemaActive || cinemaStarting) return;
    closeTour(false);
    syncPip?.close();
    closeTrainCard(true);
    if (cameraActive) setCameraMode(false);
    if (isAtlasOpen()) setAtlasOpen(false);
    if (birdActive) demo.setBirdFlight(false, false);
    if (rideActive) stopRideUI(false);
    if (minimalActive) setMinimal(false);
    setSpaceMousePanelOpen(false);
    setLayersPanelOpen(false);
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
    else if (document.hidden) {
      releaseWakeLock();
      hideArrivalBanner(true);
      travelAutoSaver.flush();
    }
  });
  window.addEventListener('pagehide', (event) => {
    releaseWakeLock();
    travelAutoSaver.flush();
    if (smMeterRaf) {
      cancelAnimationFrame(smMeterRaf);
      smMeterRaf = 0;
    }
    closeTrainCard(true);
    if (!event.persisted) syncPip?.dispose();
  });

  document.addEventListener('home:language', () => {
    en = hero.dataset.lang === 'en';
    demo?.setLanguage(en ? 'en' : 'ja');
    syncPip?.setLanguage(en ? 'en' : 'ja');
    if (spotSyncLabel) spotSyncLabel.textContent = en ? 'Real-World Sync' : '実世界比較・画角';
    if (campusSyncLabel) campusSyncLabel.textContent = en ? 'Real-World Sync' : '実世界比較・画角';
    trainCardEl?.setAttribute('aria-label', en ? 'Live 3D Train Information' : '運行中の列車情報');
    trainCloseBtn?.setAttribute('aria-label', en ? 'Close train card' : '列車情報を閉じる');
    if (selectedTrainInfo) renderTrainCard(selectedTrainInfo);
    labelExplore(demo?.exploring ?? false);
    updateExploreGuide();
    heroTour?.setLanguage(en ? 'en' : 'ja');
    syncPlayUi();
    syncCinemaLabels();
    syncMinimalToggleLabel();
    syncSpotSelectLabels();
    syncSpotBackLabels();
    syncAtlasToggleLabels();
    viewCustom.sync();
    seasonCustom.sync();
    syncRideLabels();
    syncBirdLabels();
    syncSpaceMouseLabels();
    syncScoutingLayersUi();
    syncResumeTripOffer();
    if (demo) {
      syncSpaceMouseUI(demo.spaceMouse.getStatus(), demo.spaceMouse.getSettings());
      syncGamepadUI(demo.gamepad.getStatus(), demo.gamepad.getSettings());
    }
    if (sceneReady && demo) describeView(demo.mode, viewArrived);
    showTimeStatus(shown());
    syncLiveWeatherUi();
    syncAtmosphereUiLabels();
    syncQualityUi();
    syncSoundUi();
    syncArrivalUi();
    syncCameraUiLabels();
    if (activeSpotWorksMatch) renderSpotWorksCta(activeSpotWorksMatch);
    demo?.invalidateLabels?.();
  });

  let scrollRaf = 0;
  window.addEventListener('scroll', () => {
    if (hero.getBoundingClientRect().bottom <= 120) heroTour?.onHeroScrolledOut();
    if (scrollRaf || !demo) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      heroTour?.reposition();
      demo?.invalidateLabels?.();
    });
  }, { passive: true });

  const returnToPanorama = () => {
    enteredViaAtlas = false;
    clearAtlasWorldJump();
    demo?.flyTo(panorama);
  };
  const handleSpotReturn = () => {
    if (enteredViaAtlas && demo?.mode !== 'campus') {
      setAtlasOpen(true, false, { preserveFrame: true });
      return;
    }
    returnToPanorama();
  };
  const seasonSelect=hero.querySelector<HTMLSelectElement>('[data-season]')!;
  const seasonCustom = enhanceSelect(seasonSelect, { className: 'cs-season', align: 'right' });
  const seasonPills=Array.from(hero.querySelectorAll<HTMLButtonElement>('[data-season-pill]'));
  const applySeason=(value: Season)=>{
    seasonSelect.value=value;
    seasonPills.forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.seasonPill===value)));
    seasonCustom.sync();
    demo?.setSeason(value);
    syncAtmosphereTelemetry();
  };
  seasonSelect.addEventListener('change',()=>applySeason(seasonSelect.value as Season));
  seasonPills.forEach(btn=>btn.addEventListener('click', (e) => {
    applySeason(btn.dataset.seasonPill as Season);
    if (birdActive && e.detail > 0) btn.blur();
  }));
  if (initialShare?.s) {
    seasonSelect.value = initialShare.s;
    seasonPills.forEach(btn=>btn.setAttribute('aria-pressed',String(btn.dataset.seasonPill===initialShare.s)));
    seasonCustom.sync();
  }

  const saveWeatherChoice = (choice: WeatherChoice) => {
    try {
      if (choice === 'auto') sessionStorage.removeItem(WEATHER_STORAGE_KEY);
      else sessionStorage.setItem(WEATHER_STORAGE_KEY, choice);
    } catch { /* Storage is optional. */ }
  };
  const syncLiveWeatherUi = () => {
    if (weatherLabel) weatherLabel.textContent = en ? 'Weather' : '天気';
    weatherGroup?.setAttribute('aria-label', en ? 'Weather' : '天気');
    const labels: Record<WeatherChoice, string> = en
      ? {
          auto: 'Auto',
          live: 'Live',
          clear: 'Clear',
          'partly-cloudy': 'Fair',
          cloudy: 'Cloudy',
          rain: 'Rain',
          snow: 'Snow',
          storm: 'Storm',
        }
      : {
          auto: 'おまかせ',
          live: 'ライブ',
          clear: '快晴',
          'partly-cloudy': '晴れ',
          cloudy: 'くもり',
          rain: '雨',
          snow: '雪',
          storm: '雷雨',
        };
    const liveTip = en ? 'Live: real-time local weather (JMA / Open-Meteo)' : 'ライブ：現在地のリアル気象（気象庁 / Open-Meteo）';
    for (const btn of weatherButtons) {
      const choice = parseWeatherChoice(btn.dataset.weatherPreset);
      btn.textContent = labels[choice];
      btn.setAttribute('aria-pressed', String(choice === weatherChoice));
      if (choice === 'live') {
        btn.setAttribute('aria-label', liveTip);
        btn.setAttribute('title', liveTip);
      }
    }
    if (!liveWeatherMeta) return;
    if (weatherChoice === 'live' && liveWeatherState === 'loading') {
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = en ? 'Fetching live local weather…' : '現在のリアル気象を取得中…';
    } else if (weatherChoice === 'live' && liveWeatherState === 'error') {
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = en ? 'Live weather unavailable; using seasonal sky' : '取得失敗のため標準の空を表示しています';
    } else if (weatherChoice === 'live' && liveWeatherState === 'on' && liveWeather) {
      const parts = [en ? liveWeather.summaryEn : liveWeather.summaryJa];
      if (liveWeather.tempC !== null) parts.push(en ? `${liveWeather.tempC.toFixed(1)}°C` : `${liveWeather.tempC.toFixed(1)}℃`);
      if (liveWeather.windMs !== null) parts.push(en ? `${liveWeather.windMs.toFixed(1)}m/s` : `風 ${liveWeather.windMs.toFixed(1)}m/s`);
      if (liveWeather.humidityPct !== null) parts.push(`${Math.round(liveWeather.humidityPct)}%`);
      if (liveWeather.pressureHpa !== null && liveWeather.pressureHpa !== undefined) {
        parts.push(`${Math.round(liveWeather.pressureHpa)}hPa`);
      }
      parts.push(liveWeather.source === 'open-meteo' ? 'Open-Meteo' : (en ? 'JMA' : '気象庁'));
      liveWeatherMeta.hidden = false;
      liveWeatherMeta.textContent = parts.join(' · ');
    } else {
      liveWeatherMeta.hidden = true;
      liveWeatherMeta.textContent = '';
    }
  };
  syncLiveWeatherUi();
  let lastLiveWeatherBucket: string | null = null;
  let liveWeatherTravelTimer: number | null = null;
  const fetchAndApplyLiveWeather = async () => {
    if (liveWeatherTravelTimer !== null) {
      window.clearTimeout(liveWeatherTravelTimer);
      liveWeatherTravelTimer = null;
    }
    liveWeatherAbort?.abort();
    const ctrl = new AbortController();
    liveWeatherAbort = ctrl;
    const timer = window.setTimeout(() => ctrl.abort(), 9000);
    liveWeatherState = 'loading';
    syncLiveWeatherUi();
    try {
      const wp = demo?.getWorldPosition();
      const geo = wp ? fromLocal(wp.x, wp.z) : { lat: 35.0116, lon: 135.7681 };
      lastLiveWeatherBucket = liveWeatherBucketKey(geo.lat, geo.lon);
      const data = await fetchLiveLocalWeather(geo.lat, geo.lon, { signal: ctrl.signal });
      if (liveWeatherAbort !== ctrl || weatherChoice !== 'live') return;
      liveWeather = data;
      liveWeatherState = 'on';
      demo?.setWeatherPreset('live', data);
    } catch {
      if (liveWeatherAbort !== ctrl || weatherChoice !== 'live') return;
      liveWeather = null;
      liveWeatherState = 'error';
      demo?.setWeatherPreset('auto', null);
    } finally {
      window.clearTimeout(timer);
      if (liveWeatherAbort === ctrl) liveWeatherAbort = null;
      syncLiveWeatherUi();
      syncAtmosphereTelemetry();
      invalidateStage?.();
    }
  };
  const hasAtmoOverride = () =>
    atmoOverride.pressureHpa != null ||
    atmoOverride.humidityPct != null ||
    atmoOverride.windMs != null ||
    atmoOverride.windFromDeg != null;
  const formatAtmoWindDir = (deg: number) => {
    const wrapped = ((Math.round(deg) % 360) + 360) % 360;
    return `${compassLabel(wrapped, en)} ${wrapped}°`;
  };
  const renderAtmosphereSnapshot = (snap: AtmosphereSnapshot | null, forceInputs = false) => {
    const manual = Boolean(snap?.isManual || hasAtmoOverride());
    if (atmoControl) atmoControl.dataset.atmoManual = manual ? 'true' : 'false';
    if (atmoResetBtn) atmoResetBtn.hidden = !manual;
    if (atmoHint) {
      atmoHint.textContent = manual
        ? (en ? 'Manual atmosphere override active' : '大気パラメータを手動調整中')
        : (en ? 'Auto-simulating wind, pressure & clouds' : '風・気圧・湿度を自動シミュレーション中');
    }
    if (!snap) return;
    if (atmoReadout) atmoReadout.textContent = formatAtmosphereSummary(snap, en);
    const p = atmoOverride.pressureHpa ?? snap.pressureHpa;
    const h = atmoOverride.humidityPct ?? snap.humidityPct;
    const w = atmoOverride.windMs ?? snap.windMs;
    const d = atmoOverride.windFromDeg ?? snap.windFromDeg;
    if (atmoValEls.pressure) atmoValEls.pressure.textContent = `${Math.round(p)} hPa`;
    if (atmoValEls.humidity) atmoValEls.humidity.textContent = `${Math.round(h)}%`;
    if (atmoValEls.windMs) atmoValEls.windMs.textContent = `${w.toFixed(1)} m/s`;
    if (atmoValEls.windFromDeg) atmoValEls.windFromDeg.textContent = formatAtmoWindDir(d);
    if (atmoInputs.pressure && (forceInputs || (atmoOverride.pressureHpa == null && document.activeElement !== atmoInputs.pressure))) {
      atmoInputs.pressure.value = String(Math.round(Math.max(988, Math.min(1034, p))));
    }
    if (atmoInputs.humidity && (forceInputs || (atmoOverride.humidityPct == null && document.activeElement !== atmoInputs.humidity))) {
      atmoInputs.humidity.value = String(Math.round(Math.max(25, Math.min(96, h))));
    }
    if (atmoInputs.windMs && (forceInputs || (atmoOverride.windMs == null && document.activeElement !== atmoInputs.windMs))) {
      atmoInputs.windMs.value = (Math.round(Math.max(0, Math.min(12, w)) * 5) / 5).toFixed(1);
    }
    if (atmoInputs.windFromDeg && (forceInputs || (atmoOverride.windFromDeg == null && document.activeElement !== atmoInputs.windFromDeg))) {
      const snappedDeg = (Math.round((((d % 360) + 360) % 360) / 5) * 5) % 360;
      atmoInputs.windFromDeg.value = String(snappedDeg);
    }
  };
  syncAtmosphereTelemetry = () => {
    if (!demo) return;
    renderAtmosphereSnapshot(demo.getAtmosphereTelemetry());
  };
  const syncAtmosphereUiLabels = () => {
    if (atmoTitle) atmoTitle.textContent = en ? 'Atmosphere' : '大気';
    if (atmoLabelEls.pressure) atmoLabelEls.pressure.textContent = en ? 'Pressure' : '気圧';
    if (atmoLabelEls.humidity) atmoLabelEls.humidity.textContent = en ? 'Humidity' : '湿度';
    if (atmoLabelEls.windMs) atmoLabelEls.windMs.textContent = en ? 'Wind' : '風速';
    if (atmoLabelEls.windFromDeg) atmoLabelEls.windFromDeg.textContent = en ? 'Direction' : '風向';
    if (atmoResetBtn) atmoResetBtn.textContent = en ? 'Auto' : '自動';
    if (demo) {
      syncAtmosphereTelemetry();
    } else {
      renderAtmosphereSnapshot(null);
      if (atmoValEls.windFromDeg && atmoInputs.windFromDeg) {
        atmoValEls.windFromDeg.textContent = formatAtmoWindDir(Number(atmoInputs.windFromDeg.value));
      }
    }
  };
  const resetAtmosphereOverride = (invalidate = true) => {
    atmoOverride = {};
    demo?.setAtmosphereOverride(null);
    if (demo) {
      renderAtmosphereSnapshot(demo.getAtmosphereTelemetry(), true);
    } else {
      renderAtmosphereSnapshot(null, true);
    }
    if (invalidate) invalidateStage?.();
  };
  const onAtmoSliderInput = (kind: keyof typeof atmoInputs, input: HTMLInputElement) => {
    const val = Number(input.value);
    if (!Number.isFinite(val)) return;
    if (kind === 'pressure') atmoOverride = { ...atmoOverride, pressureHpa: val };
    else if (kind === 'humidity') atmoOverride = { ...atmoOverride, humidityPct: val };
    else if (kind === 'windMs') atmoOverride = { ...atmoOverride, windMs: val };
    else if (kind === 'windFromDeg') atmoOverride = { ...atmoOverride, windFromDeg: val };
    demo?.setAtmosphereOverride(atmoOverride);
    if (demo) {
      renderAtmosphereSnapshot(demo.getAtmosphereTelemetry());
    } else {
      renderAtmosphereSnapshot(null);
    }
    invalidateStage?.();
  };
  atmoInputs.pressure?.addEventListener('input', () => onAtmoSliderInput('pressure', atmoInputs.pressure!));
  atmoInputs.humidity?.addEventListener('input', () => onAtmoSliderInput('humidity', atmoInputs.humidity!));
  atmoInputs.windMs?.addEventListener('input', () => onAtmoSliderInput('windMs', atmoInputs.windMs!));
  atmoInputs.windFromDeg?.addEventListener('input', () => onAtmoSliderInput('windFromDeg', atmoInputs.windFromDeg!));
  atmoResetBtn?.addEventListener('click', (e) => {
    resetAtmosphereOverride(true);
    if (birdActive && e.detail > 0) atmoResetBtn.blur();
  });
  atmoControl?.addEventListener('toggle', () => {
    if (atmoControl.open) syncAtmosphereTelemetry();
    refreshCustomScrollbars(skyChip);
    requestAnimationFrame(() => refreshCustomScrollbars(skyChip));
  });
  window.setInterval(() => {
    if (!demo || document.hidden || !skyOpen) return;
    syncAtmosphereTelemetry();
  }, 1000);
  syncAtmosphereUiLabels();

  const applyWeatherChoice = (next: WeatherChoice) => {
    const normalized = parseWeatherChoice(next);
    if (normalized === 'live') {
      resetAtmosphereOverride(false);
      weatherChoice = 'live';
      saveWeatherChoice('live');
      void fetchAndApplyLiveWeather();
      return;
    }
    if (liveWeatherTravelTimer !== null) {
      window.clearTimeout(liveWeatherTravelTimer);
      liveWeatherTravelTimer = null;
    }
    lastLiveWeatherBucket = null;
    liveWeatherAbort?.abort();
    liveWeatherAbort = null;
    liveWeatherState = 'off';
    liveWeather = null;
    weatherChoice = normalized;
    saveWeatherChoice(normalized);
    demo?.setWeatherPreset(normalized, null);
    syncLiveWeatherUi();
    syncAtmosphereTelemetry();
    invalidateStage?.();
  };
  disableLiveWeather = () => {
    if (weatherChoice !== 'live' && liveWeatherState === 'off') return;
    applyWeatherChoice('auto');
  };
  weatherButtons.forEach((btn) =>
    btn.addEventListener('click', (e) => {
      applyWeatherChoice(parseWeatherChoice(btn.dataset.weatherPreset));
      if (birdActive && e.detail > 0) btn.blur();
    }),
  );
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
  layersToggle?.addEventListener('click', () => {
    if (!layersPanel) return;
    setLayersPanelOpen(layersPanel.hidden);
  });
  layersCloseBtn?.addEventListener('click', () => {
    setLayersPanelOpen(false);
    layersToggle?.focus({ preventScroll: true });
  });
  layersPanel?.addEventListener('pointerdown', (e) => e.stopPropagation());
  layersPanel?.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  layersPanel?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setLayersPanelOpen(false);
      layersToggle?.focus({ preventScroll: true });
      return;
    }
    e.stopPropagation();
  });
  for (const btn of layerRowBtns) {
    btn.addEventListener('click', () => {
      const id = btn.dataset.scoutingLayer as 'fov' | 'pins' | 'rail' | 'street' | undefined;
      if (!id) return;
      const next = !scoutingLayersState[id];
      scoutingLayersState[id] = next;
      if (id === 'pins') hero.classList.toggle('is-pins-hidden', !next);
      if (id === 'rail' && !next) {
        stage.classList.remove('has-train-hover');
        if (selectedTrainService !== null) closeTrainCard(true);
      }
      demo?.setScoutingLayer(id, next);
      syncScoutingLayersUi();
    });
  }
  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Node;
    if (layersPanel && !layersPanel.hidden && !layersPanel.contains(target) && !layersToggle?.contains(target)) {
      setLayersPanelOpen(false);
    }
    if (smPanel && !smPanel.hidden && !smPanel.contains(target) && !smToggle?.contains(target)) {
      setSpaceMousePanelOpen(false);
    }
    if (questsDrawer && !questsDrawer.hidden && !questsDrawer.contains(target) && !questsToggle?.contains(target)) {
      setQuestsDrawerOpen(false);
    }
    if (skyOpen && !mobileExplore.matches && !skyChip.contains(target) && !skyToggle.contains(target)) {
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
  ctrlTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.ctrlTab === 'spacemouse' ? 'spacemouse' : 'gamepad';
      setCtrlTab(tab);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        setCtrlTab(activeCtrlTab === 'gamepad' ? 'spacemouse' : 'gamepad', true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setCtrlTab('gamepad', true);
      } else if (e.key === 'End') {
        e.preventDefault();
        setCtrlTab('spacemouse', true);
      }
    });
  });
  gpSensInput?.addEventListener('input', () => {
    const val = Number(gpSensInput.value);
    if (Number.isFinite(val)) demo?.gamepad.setSettings({ sensitivity: val });
  });
  gpDeadzoneInput?.addEventListener('input', () => {
    const val = Number(gpDeadzoneInput.value);
    if (Number.isFinite(val)) demo?.gamepad.setSettings({ deadzone: val });
  });
  gpInvertYInput?.addEventListener('change', () => {
    demo?.gamepad.setSettings({ invertY: gpInvertYInput.checked });
  });
  gpResetBtn?.addEventListener('click', () => {
    demo?.gamepad.setSettings({ ...DEFAULT_GAMEPAD_SETTINGS });
  });
  stratSkipBtn?.addEventListener('click', () => {
    demo?.cancelStratosphericTravel();
  });
  cinemaToggle?.addEventListener('click', () => {
    if (cinemaActive) stopCinema(true);
    else void startCinema();
  });
  cinemaPrev?.addEventListener('click', () => cinema?.prev());
  cinemaNext?.addEventListener('click', () => cinema?.next());
  cinemaExit?.addEventListener('click', () => stopCinema(true));
  stage.addEventListener('pointerdown', (e) => {
    if (!cinemaActive) return;
    if ((e.target as Element | null)?.closest('.cinema-hud')) return;
    stopCinema(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    const t = e.target;
    if (e.key === 'Escape' && stratActive) {
      e.preventDefault();
      e.stopImmediatePropagation();
      demo?.cancelStratosphericTravel();
      return;
    }
    if (e.key === 'Escape' && cameraActive) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (questsDrawer && !questsDrawer.hidden) {
        setQuestsDrawerOpen(false);
        questsToggle?.focus({ preventScroll: true });
        return;
      }
      setCameraMode(false, true);
      return;
    }
    if (cameraActive && !e.shiftKey && e.code === 'KeyP') {
      if (e.repeat) return;
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select'))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      applyWorldFrozen(!worldFrozen, true);
      return;
    }
    if (!e.defaultPrevented && !e.repeat && sceneReady && demo && !cinemaActive && !cameraActive && !stratActive && !isAtlasOpen() && !rideActive) {
      const inAirliner = birdActive && lastFlightSnap?.vehicle === 'airliner';
      const quickMode = resolveQuickModeKey(e.code, { shiftKey: e.shiftKey, inAirliner });
      if (quickMode) {
        if (hero.querySelector('.cs-wrap.is-open')) return;
        if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select, [role="listbox"]'))) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (heroTour?.getStepIndex() !== undefined) closeTour(false);
        if (skyOpen) setSkyOpen(false);
        if (minimalActive) setMinimal(false);
        suppressAutoSaveFromShare = false;
        if (quickMode === 'walk') {
          if (birdActive) demo.setBirdFlight(false, true);
          else if (!demo.exploring) demo.setExploring(true);
        } else {
          // setFlightVehicle() internally awaits ensureBirdFlightStartedAsync() — calling setBirdFlight(true)
          // first would bump pendingBirdStartGen and cancel the vehicle switch.
          void demo.setFlightVehicle(quickMode);
        }
        invalidateStage?.();
        return;
      }
    }
    if (e.key === 'Escape' && isAtlasOpen()) {
      const placeList = minimapEl?.querySelector<HTMLElement>('[data-atlas-place-results]');
      if (hero.querySelector('.cs-wrap.is-open') || (placeList && !placeList.hidden)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setAtlasOpen(false, true);
      return;
    }
    if (e.key === 'Escape' && heroTour?.handleEscape()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!cinemaActive && !rideActive && birdActive && e.key === 'Escape') {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (layersPanel && !layersPanel.hidden) {
        setLayersPanelOpen(false);
        layersToggle?.focus({ preventScroll: true });
        return;
      }
      if (smPanel && !smPanel.hidden) {
        setSpaceMousePanelOpen(false);
        smToggle?.focus({ preventScroll: true });
        return;
      }
      if (flightCamMenuOpen && !lastFlightSnap?.replay?.active) {
        setFlightCamMenuOpen(false, true);
        return;
      }
      if (skyOpen) {
        setSkyOpen(false);
        return;
      }
      if (lastFlightSnap?.replay?.active) {
        demo?.stopAirlinerReplay();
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
      skyToggle.focus({ preventScroll: true });
      return;
    }
    if (!cinemaActive && !rideActive && e.key === 'Escape' && layersPanel && !layersPanel.hidden) {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      if (hero.querySelector('.cs-wrap.is-open')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setLayersPanelOpen(false);
      layersToggle?.focus({ preventScroll: true });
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
    if (!cinemaActive && !rideActive && e.key === 'Escape' && selectedTrainService !== null) {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeTrainCard(true, true);
      return;
    }
    if (!cinemaActive && !rideActive && e.key === 'Escape' && syncPip?.getState().open) {
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input:not([type="range"]), textarea, select'))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      syncPip.close();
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
        skyToggle.focus({ preventScroll: true });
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
  spotBack.addEventListener('click', handleSpotReturn);
  spotReturn.addEventListener('click', handleSpotReturn);
  spotSuggestedTime?.addEventListener('click', () => {
    if (activeSuggestedMinute === null) return;
    stopTimelapse();
    cancelAnimationFrame(timeAnimation);
    const targetMin = activeSuggestedMinute;
    const real = jstMinutes(new Date());
    sky.select(targetMin, false, real, performance.now(), motion.matches);
    syncNowButtons(false);
    let lastMinute = -1;
    const animateSuggested = () => {
      const minutes = sky.shown(jstMinutes(new Date()), performance.now());
      const minute = Math.floor(wrapDay(minutes));
      if (minute !== lastMinute) {
        showTimeStatus(minutes);
        lastMinute = minute;
      }
      updateSlider(minutes);
      timeAnimation = sky.transitioning ? requestAnimationFrame(animateSuggested) : 0;
    };
    animateSuggested();
  });
  spotSelect.addEventListener('change',()=>{
    if (minimalActive && dockSheet === 'spot') setDockSheet(null);
    const wasAtlas = isAtlasOpen();
    if (wasAtlas) setAtlasOpen(false);
    if (
      REGIONAL_PLACES.some(p=>'region-'+p.id===spotSelect.value) ||
      EXTRA_LANDMARKS.some(m=>m.id===spotSelect.value) ||
      isNationwideView(spotSelect.value)
    ) {
      enteredViaAtlas = wasAtlas;
      clearAtlasWorldJump();
      demo?.flyTo(spotSelect.value as HeroView);
    } else if (SPOTS.some(spot=>spot.id===spotSelect.value)) {
      enteredViaAtlas = wasAtlas;
      clearAtlasWorldJump();
      demo?.flyTo(spotDestination(spotSelect.value as SpotId));
    }
  });
  minimalToggle?.addEventListener('click', () => setMinimal(!minimalActive, minimalActive, !minimalActive));
  dockSpotBtn?.addEventListener('click', () => {
    setDockSheet(null);
    setAtlasOpen(!isAtlasOpen(), false);
  });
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
    if (cameraActive) setCameraMode(false);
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
  flightTouchdownCard?.addEventListener('pointerdown', (e) => e.stopPropagation());
  vehicleBtns.forEach((btn) =>
    btn.addEventListener('click', (e) => {
      const v = btn.dataset.flightVehicle as FlightVehicle | undefined;
      if (!demo || !v) return;
      suppressAutoSaveFromShare = false;
      void demo.setFlightVehicle(v);
      if (e.detail > 0) btn.blur();
    }),
  );
  if (eagleLandBtn) {
    let holdingEagleBrake = false;
    const releaseEagleBrake = (e?: Event) => {
      if (!holdingEagleBrake) return;
      holdingEagleBrake = false;
      eagleLandBtn.classList.remove('is-held');
      demo?.setFlightBrake(false);
      if (e instanceof PointerEvent && eagleLandBtn.hasPointerCapture(e.pointerId)) {
        eagleLandBtn.releasePointerCapture(e.pointerId);
      }
    };
    eagleLandBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (lastFlightSnap?.vehicle === 'car') {
        return;
      }
      if (lastFlightSnap?.vehicle === 'cat' || (lastFlightSnap?.vehicle === 'eagle' && lastFlightSnap.eaglePhase === 'landed')) {
        demo?.triggerFlightTakeoff();
        return;
      }
      e.preventDefault();
      try { eagleLandBtn.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      holdingEagleBrake = true;
      eagleLandBtn.classList.add('is-held');
      demo?.setFlightBrake(true);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
      eagleLandBtn.addEventListener(ev, releaseEagleBrake);
    }
    eagleLandBtn.addEventListener('click', (e) => {
      if (lastFlightSnap?.vehicle === 'car') {
        demo?.toggleDriveCruise();
      } else if (e.detail === 0 && (lastFlightSnap?.vehicle === 'cat' || (lastFlightSnap?.vehicle === 'eagle' && lastFlightSnap.eaglePhase === 'landed'))) {
        demo?.triggerFlightTakeoff();
      }
      if (e.detail > 0) eagleLandBtn.blur();
    });
  }
  driveStyleBtn?.addEventListener('click', (e) => {
    const next = lastFlightSnap?.driveStyle === 'bike' ? 'car' : 'bike';
    demo?.setDriveVehicleStyle(next);
    if (e.detail > 0) driveStyleBtn.blur();
  });
  driveAutopilotBtn?.addEventListener('click', (e) => {
    void demo?.toggleDriveAutopilot();
    if (e.detail > 0) driveAutopilotBtn.blur();
  });
  driveBellBtn?.addEventListener('click', (e) => {
    demo?.ringDriveBell();
    if (e.detail > 0) driveBellBtn.blur();
  });
  driveLightsBtn?.addEventListener('click', (e) => {
    demo?.toggleDriveHeadlights();
    if (e.detail > 0) driveLightsBtn.blur();
  });
  const selectedApproachRunway = () => airportApproachSelect?.value || 'itm-32L';
  const retryRunwayId = () =>
    lastFlightSnap?.lastTouchdownRunwayId ?? lastFlightSnap?.approachRunwayId ?? selectedApproachRunway();
  airportApproachSelect?.addEventListener('change', () => {
    clearMismatchedFlightPlan(selectedApproachRunway(), true);
    syncBirdLabels();
    if (birdActive) airportApproachCustom?.trigger.blur();
  });
  flightPlanSelect?.addEventListener('change', () => {
    if (!demo || !flightPlanSelect) return;
    const val = flightPlanSelect.value;
    if (!val) {
      demo.setFlightPlan(null);
    } else if (val.startsWith('scenic:')) {
      const planId = val.slice(7);
      const plan = SCENIC_FLIGHT_PLANS.find((p) => p.id === planId);
      if (plan) syncAirportApproachSelection(plan.destRunwayId);
      void demo.startScenicFlightPlan(planId);
    } else if (val.startsWith('dest:')) {
      const code = val.slice(5);
      const ap = AIRPORTS_CATALOG.find((a) => a.iata === code);
      demo.setFlightPlan(code, ap?.defaultApproachRunwayId);
      if (ap) syncAirportApproachSelection(ap.defaultApproachRunwayId);
    }
    flightPlanCustom?.sync();
    if (birdActive) flightPlanCustom?.trigger.blur();
  });
  itamiApproachBtn?.addEventListener('click', (e) => {
    if (!demo) return;
    const targetRunway = selectedApproachRunway();
    clearMismatchedFlightPlan(targetRunway, true);
    syncBirdLabels();
    void demo.startAirportApproach(targetRunway);
    spotSelect.value = '';
    spotCustom.sync();
    if (e.detail > 0) itamiApproachBtn.blur();
  });
  itamiRetryBtn?.addEventListener('click', (e) => {
    if (!demo) return;
    const targetRunway = retryRunwayId();
    syncAirportApproachSelection(targetRunway);
    clearMismatchedFlightPlan(targetRunway, true);
    void demo.startAirportApproach(targetRunway);
    spotSelect.value = '';
    spotCustom.sync();
    if (e.detail > 0) itamiRetryBtn.blur();
  });
  airlinerWarpBtn?.addEventListener('click', (e) => {
    const next = !(lastFlightSnap?.warpArmed ?? lastFlightSnap?.cruiseWarp ?? false);
    demo?.setAirlinerCruiseWarp(next);
    airlinerWarpBtn.setAttribute('aria-pressed', String(next));
    if (e.detail > 0) airlinerWarpBtn.blur();
  });
  flightTakeoffBtn?.addEventListener('click', (e) => {
    demo?.triggerFlightTakeoff();
    if (e.detail > 0) flightTakeoffBtn.blur();
  });
  airlinerThrottleInput?.addEventListener('pointerdown', () => { throttleDragging = true; });
  airlinerThrottleInput?.addEventListener('input', () => {
    const pct = Number(airlinerThrottleInput.value);
    if (airlinerThrottleVal) airlinerThrottleVal.textContent = `${Math.round(pct)}%`;
    demo?.setAirlinerThrottle(pct / 100);
  });
  airlinerThrottleInput?.addEventListener('pointerup', () => { throttleDragging = false; airlinerThrottleInput.blur(); });
  airlinerThrottleInput?.addEventListener('change', () => { throttleDragging = false; airlinerThrottleInput.blur(); });
  airlinerFlapsBtn?.addEventListener('click', (e) => {
    demo?.cycleAirlinerFlaps();
    if (e.detail > 0) airlinerFlapsBtn.blur();
  });
  airlinerGearBtn?.addEventListener('click', (e) => {
    demo?.toggleAirlinerGear();
    if (e.detail > 0) airlinerGearBtn.blur();
  });
  airlinerCamBtn?.addEventListener('click', (e) => {
    setFlightCamMenuOpen(false);
    const demoAny = demo as (typeof demo & { toggleFlightCamera?: () => void }) | null;
    if (demoAny?.toggleFlightCamera) demoAny.toggleFlightCamera();
    else demo?.toggleAirlinerCamera();
    if (e.detail > 0) airlinerCamBtn.blur();
  });
  flightCamMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const viaKeyboard = e.detail === 0;
    setFlightCamMenuOpen(!flightCamMenuOpen, false, !flightCamMenuOpen && viaKeyboard ? 'checked' : null);
    if (e.detail > 0) flightCamMenuBtn.blur();
  });
  flightCamMenuBtn?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setFlightCamMenuOpen(true, false, e.key === 'ArrowUp' ? 'last' : 'first');
    }
  });
  flightCamPopover?.addEventListener('keydown', (e) => {
    if (!flightCamMenuOpen || flightCamPickBtns.length === 0) return;
    const idx = flightCamPickBtns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      const nextIdx =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? flightCamPickBtns.length - 1
            : e.key === 'ArrowDown'
              ? (idx < 0 ? 0 : (idx + 1) % flightCamPickBtns.length)
              : (idx <= 0 ? flightCamPickBtns.length - 1 : idx - 1);
      flightCamPickBtns[nextIdx]?.focus({ preventScroll: true });
      return;
    }
    if (e.key === 'Tab') {
      setFlightCamMenuOpen(false);
      return;
    }
    if (e.key >= '1' && e.key <= '5') {
      e.preventDefault();
      e.stopPropagation();
      const spec = AIRLINER_CAMERA_SPECS[Number(e.key) - 1];
      if (spec) demo?.setAirlinerCameraMode(spec.id);
      setFlightCamMenuOpen(false, true);
    }
  });
  flightCamPickBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const m = btn.dataset.flightCamPick;
      if (m === 'chase' || m === 'cockpit' || m === 'wing' || m === 'flyby' || m === 'spotter') {
        demo?.setAirlinerCameraMode(m);
      }
      setFlightCamMenuOpen(false, e.detail === 0);
      if (e.detail > 0) btn.blur();
    });
  });
  document.addEventListener('pointerdown', (e) => {
    if (flightCamMenuOpen && flightCamWrap && !flightCamWrap.contains(e.target as Node)) {
      setFlightCamMenuOpen(false);
    }
  }, { capture: true });
  window.addEventListener('pagehide', () => {
    setFlightCamMenuOpen(false);
    hideFlightCamHint();
  });
  stage.addEventListener('pointerdown', (e) => {
    if (e.button === 2 && lastFlightSnap?.vehicle === 'airliner') {
      hideFlightCamHint();
    }
  });
  flightShootBtn?.addEventListener('click', (e) => {
    setFlightCamMenuOpen(false);
    hideFlightCamHint();
    setCameraMode(true);
    if (e.detail > 0) flightShootBtn.blur();
  });
  airlinerAssistBtn?.addEventListener('click', (e) => {
    const next = !(lastFlightSnap?.assistEnabled ?? false);
    demo?.setAirlinerAssist(next);
    if (e.detail > 0) airlinerAssistBtn.blur();
  });
  airlinerReplayBtn?.addEventListener('click', (e) => {
    demo?.startAirlinerReplay();
    if (e.detail > 0) airlinerReplayBtn.blur();
  });
  airlinerReplayOpenBtn?.addEventListener('click', (e) => {
    demo?.startAirlinerReplay({ cameraMode: 'spotter', startBeforeTouchdownSec: 10 });
    if (e.detail > 0) airlinerReplayOpenBtn.blur();
  });
  airlinerRetry30Btn?.addEventListener('click', (e) => {
    demo?.retryAirlinerSecondsAgo(30);
    if (e.detail > 0) airlinerRetry30Btn.blur();
  });
  replayPlayBtn?.addEventListener('click', (e) => {
    const paused = Boolean(lastFlightSnap?.replay?.paused);
    demo?.setAirlinerReplayPaused(!paused);
    if (e.detail > 0) replayPlayBtn.blur();
  });
  replaySpeedBtn?.addEventListener('click', (e) => {
    const cur = lastFlightSnap?.replay?.speedMult ?? 1;
    const idx = REPLAY_SPEED_CYCLE.findIndex((s) => Math.abs(s - cur) < 0.05);
    const next = REPLAY_SPEED_CYCLE[(idx + 1) % REPLAY_SPEED_CYCLE.length];
    demo?.setAirlinerReplaySpeed(next);
    if (e.detail > 0) replaySpeedBtn.blur();
  });
  const endReplayScrub = () => {
    if (!replayScrubbing) return;
    replayScrubbing = false;
    replayScrubInput?.blur();
  };
  replayScrubInput?.addEventListener('pointerdown', () => { replayScrubbing = true; });
  replayScrubInput?.addEventListener('input', () => {
    const dur = lastFlightSnap?.replay?.durationSec ?? 0;
    if (dur <= 0) return;
    const ratio = Number(replayScrubInput.value) / 1000;
    demo?.setAirlinerReplayPaused(true);
    demo?.seekAirlinerReplay(ratio * dur);
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur', 'change']) {
    replayScrubInput?.addEventListener(ev, endReplayScrub);
  }
  window.addEventListener('pointerup', endReplayScrub);
  window.addEventListener('pointercancel', endReplayScrub);
  replayCamBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const m = btn.dataset.replayCam;
      if (m === 'chase' || m === 'cockpit' || m === 'wing' || m === 'flyby' || m === 'spotter') {
        demo?.setAirlinerCameraMode(m);
      }
      if (e.detail > 0) btn.blur();
    });
  });
  replayPhotoBtn?.addEventListener('click', (e) => {
    demo?.setAirlinerReplayPaused(true);
    setCameraMode(true);
    if (e.detail > 0) replayPhotoBtn.blur();
  });
  replayRetry30Btn?.addEventListener('click', (e) => {
    demo?.retryAirlinerSecondsAgo(30);
    if (e.detail > 0) replayRetry30Btn.blur();
  });
  replayExitBtn?.addEventListener('click', (e) => {
    demo?.stopAirlinerReplay();
    if (e.detail > 0) replayExitBtn.blur();
  });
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
      if (
        (lastFlightSnap?.vehicle === 'eagle' && lastFlightSnap.eaglePhase === 'landed') ||
        (lastFlightSnap?.vehicle === 'airliner' && lastFlightSnap.airlinerPhase === 'stopped')
      ) {
        demo?.triggerFlightTakeoff();
        return;
      }
      try { birdBoostBtn.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      birdBoostBtn.classList.add('is-held');
      demo?.setBirdBoost(true);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
      birdBoostBtn.addEventListener(ev, releaseBoost);
    }
  }
  if (birdBrakeBtn) {
    const releaseBrake = (e?: Event) => {
      birdBrakeBtn.classList.remove('is-held');
      demo?.setFlightBrake(false);
      if (e instanceof PointerEvent && birdBrakeBtn.hasPointerCapture(e.pointerId)) {
        birdBrakeBtn.releasePointerCapture(e.pointerId);
      }
    };
    birdBrakeBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { birdBrakeBtn.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      birdBrakeBtn.classList.add('is-held');
      demo?.setFlightBrake(true);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
      birdBrakeBtn.addEventListener(ev, releaseBrake);
    }
  }
  /* --- end bird flight UI events --- */

  const syncCameraReadout = () => {
    const meta = getFilmLookMeta(activeFilmLook);
    const fLabel = formatApertureStop(activeAperture);
    const evLabel = formatEvComp(activeEvComp);
    if (cameraReadout) {
      const frozenBadge = worldFrozen ? (en ? ' · PAUSED' : ' · 一時停止') : '';
      cameraReadout.textContent = `${activeFocalMm}mm · ${fLabel} · ${evLabel} · ${meta.badge}${exifFrameEnabled ? ' · EXIF' : ''}${frozenBadge}`;
    }
    if (cameraApertureBtn) cameraApertureBtn.textContent = fLabel;
    if (cameraEvResetBtn) {
      cameraEvResetBtn.textContent = activeEvComp === 0 ? '±0.0' : `${activeEvComp > 0 ? '+' : ''}${activeEvComp.toFixed(1)}`;
    }
    if (cameraEvDownBtn) cameraEvDownBtn.disabled = activeEvComp <= EV_COMP_MIN;
    if (cameraEvUpBtn) cameraEvUpBtn.disabled = activeEvComp >= EV_COMP_MAX;
    cameraFrameBtn?.setAttribute('aria-pressed', String(exifFrameEnabled));
    cameraFreezeBtn?.setAttribute('aria-pressed', String(worldFrozen));
    if (cameraFreezeBtn) cameraFreezeBtn.textContent = en ? 'Freeze' : '停止';
  };
  const syncCameraUiLabels = () => {
    const filmLbl = hero.querySelector<HTMLElement>('.sky-film-label');
    if (filmLbl) filmLbl.textContent = en ? 'Film' : 'フィルム';
    filmLookBtns.forEach((b) => {
      const m = getFilmLookMeta(parseFilmLook(b.dataset.filmLook));
      b.textContent = en ? m.en : m.ja;
    });
    const toggleLbl = en ? 'Camera viewfinder & PNG capture' : 'カメラ撮影モード（ファインダー・PNG保存）';
    cameraToggle?.setAttribute('aria-label', toggleLbl);
    if (cameraToggle) cameraToggle.title = toggleLbl;
    dockCameraBtn?.setAttribute('aria-label', toggleLbl);
    if (dockCameraBtn) dockCameraBtn.title = toggleLbl;
    if (cameraApertureBtn) {
      const lbl = en ? 'Aperture (adjusts optical starbursts)' : '絞り（光芒の強さを切替）';
      cameraApertureBtn.title = lbl;
      cameraApertureBtn.setAttribute('aria-label', lbl);
    }
    if (cameraEvDownBtn) cameraEvDownBtn.setAttribute('aria-label', en ? 'Decrease exposure' : '露出を下げる');
    if (cameraEvUpBtn) cameraEvUpBtn.setAttribute('aria-label', en ? 'Increase exposure' : '露出を上げる');
    if (cameraEvResetBtn) cameraEvResetBtn.title = en ? 'Reset exposure compensation to 0' : '露出補正を0に戻す';
    if (cameraFrameBtn) {
      const lbl = en ? 'Add EXIF gallery print border' : 'EXIFギャラリー枠付きで保存';
      cameraFrameBtn.title = lbl;
      cameraFrameBtn.setAttribute('aria-label', lbl);
    }
    if (cameraFreezeBtn) {
      const lbl = en ? 'Freeze world motion for photography (P)' : '車・歩行者・花びら・雨を一時停止して撮影（P）';
      cameraFreezeBtn.title = lbl;
      cameraFreezeBtn.setAttribute('aria-label', lbl);
    }
    if (cameraShutterBtn) {
      cameraShutterBtn.setAttribute('aria-label', en ? 'Take photo and save PNG' : 'シャッターを切ってPNG保存');
      cameraShutterBtn.title = en ? 'Take photo (PNG)' : '撮影してPNG保存';
    }
    if (cameraCloseBtn) {
      cameraCloseBtn.setAttribute('aria-label', en ? 'Exit camera viewfinder' : '撮影モードを閉じる');
      cameraCloseBtn.title = en ? 'Exit camera viewfinder' : '撮影モードを閉じる';
    }
    syncCameraReadout();
  };
  const applyFilmLook = (next: FilmLookId) => {
    activeFilmLook = next;
    filmLookBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filmLook === next)));
    demo?.setFilmLook(next);
    syncCameraReadout();
    invalidateStage?.();
  };
  const applyFocalLength = (mm: FocalLengthMm) => {
    activeFocalMm = mm;
    cameraFocalBtns.forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.cameraFocal) === mm)));
    if (cameraActive) demo?.setCameraFocalLength(mm);
    syncCameraReadout();
    invalidateStage?.();
  };
  const applyAperture = (fStop: ApertureStop) => {
    activeAperture = fStop;
    if (cameraActive) demo?.setCameraAperture(fStop);
    syncCameraReadout();
    invalidateStage?.();
  };
  const applyEvComp = (ev: number) => {
    activeEvComp = clampEvComp(ev);
    if (cameraActive) demo?.setCameraEvComp(activeEvComp);
    syncCameraReadout();
    invalidateStage?.();
  };
  const applyWorldFrozen = (frozen: boolean, toast = false) => {
    const next = Boolean(frozen);
    worldFrozen = next;
    if (next) {
      frozenClockSnapshot = currentCaptureDate();
      if (sky.playing) {
        timelapsePausedByFreeze = true;
        stopTimelapse();
      }
    } else {
      frozenClockSnapshot = null;
      if (timelapsePausedByFreeze) {
        timelapsePausedByFreeze = false;
      }
    }
    demo?.setWorldFrozen(next);
    syncCameraReadout();
    if (toast && cameraActive) {
      showCameraToast(next ? (en ? 'World paused (press P to resume)' : '世界を一時停止しました（Pで再開）') : (en ? 'World resumed' : '再開しました'));
    }
    invalidateStage?.();
  };
  const currentCaptureDate = (): Date => {
    if (sky.live && !sky.transitioning && !sky.playing && !selectedYmd) return new Date();
    const { year, month, day } = activeYmd();
    return jstDateFromYMD(year, month, day, wrapDay(shown()));
  };
  const currentCaptureSpotLabel = (): string => {
    if (!demo) return en ? 'Kyoto' : '京都';
    if (demo.mode === 'campus') return en ? 'KUAS Uzumasa Campus' : '京都先端科学大学 太秦キャンパス';
    if (atlasWorldJumpActive && (atlasWorldLabel.en || atlasWorldLabel.ja)) {
      return en ? (atlasWorldLabel.en || atlasWorldLabel.ja) : (atlasWorldLabel.ja || atlasWorldLabel.en);
    }
    if (demo.worldJumpLabel) {
      return en ? demo.worldJumpLabel.en : demo.worldJumpLabel.ja;
    }
    const title = spotTitle.textContent?.trim();
    if (currentAtSpot && title) return title;
    const viewEntry = VIEWS[demo.view];
    if (viewEntry) return en ? viewEntry.en : viewEntry.ja;
    return en ? 'Kyoto Panorama' : '京都 展望';
  };
  let shutterAudioCtx: AudioContext | null = null;
  window.addEventListener('pagehide', () => {
    if (shutterAudioCtx && shutterAudioCtx.state !== 'closed') {
      void shutterAudioCtx.close().catch(() => {});
    }
    shutterAudioCtx = null;
  });
  const playShutterClick = () => {
    if (soundMode === 'off' || typeof window === 'undefined') return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!shutterAudioCtx || shutterAudioCtx.state === 'closed') {
        shutterAudioCtx = new AudioCtx();
      }
      const ctx = shutterAudioCtx;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.045), ctx.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        const t = i / ctx.sampleRate;
        const click1 = Math.exp(-t * 160);
        const click2 = t > 0.018 ? Math.exp(-(t - 0.018) * 190) * 0.7 : 0;
        ch[i] = (Math.random() * 2 - 1) * (click1 + click2) * 0.22;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 2400;
      bp.Q.value = 1.2;
      src.connect(bp);
      bp.connect(ctx.destination);
      src.start(now);
    } catch { /* Shutter audio is best-effort. */ }
  };
  const showCameraToast = (msg: string, durationMs = 1800) => {
    if (!cameraToast) return;
    cameraToast.textContent = msg;
    cameraToast.hidden = false;
    if (cameraToastTimer !== null) window.clearTimeout(cameraToastTimer);
    cameraToastTimer = window.setTimeout(() => {
      cameraToast.hidden = true;
      cameraToastTimer = null;
    }, durationMs);
  };
  const setQuestsDrawerOpen = (open: boolean) => {
    if (!questsDrawer || !questsToggle) return;
    questsDrawer.hidden = !open;
    questsToggle.setAttribute('aria-expanded', String(open));
  };

  const jumpToPhotoQuest = (quest: PhotoQuestDef) => {
    if (!demo) return;
    setQuestsDrawerOpen(false);
    enteredViaAtlas = false;
    clearAtlasWorldJump();
    if (typeof quest.jump.suggestedHour === 'number') {
      const targetMin = wrapDay(quest.jump.suggestedHour * 60);
      if (sky.playing) stopTimelapse();
      if (timeAnimation) {
        cancelAnimationFrame(timeAnimation);
        timeAnimation = 0;
      }
      sky.scrub(targetMin, jstMinutes(new Date()), performance.now());
      syncNowButtons(false);
      updateSlider(targetMin);
      showTimeStatus(targetMin);
      invalidateStage?.();
    }
    if (!demo.flying && quest.jump.view && quest.jump.view in VIEWS) {
      void demo.cutTo(quest.jump.view as HeroView);
    } else {
      const pt = toLocal(quest.jump.lat, quest.jump.lon);
      void demo.flyToWorldPoint(pt.x, pt.z, {
        altM: quest.jump.altM ?? (demo.flying ? 220 : 140),
        label: en ? quest.titleEn : quest.titleJa,
        preserveFlight: demo.flying,
      });
    }
  };

  function renderPhotoQuests() {
    const doneCount = PHOTO_QUESTS.reduce((n, q) => n + (questProgress.completed[q.id] ? 1 : 0), 0);
    const total = PHOTO_QUESTS.length;
    if (questsCountEl) questsCountEl.textContent = `${doneCount}/${total}`;
    if (questsBarFill) questsBarFill.style.width = `${Math.round((doneCount / Math.max(1, total)) * 100)}%`;
    if (questsSummaryEl) {
      questsSummaryEl.textContent = en ? `${doneCount} / ${total} stamped` : `${doneCount} / ${total} 達成`;
    }
    if (questsResetBtn) questsResetBtn.hidden = doneCount === 0;
    if (!questsListEl) return;
    questsListEl.innerHTML = '';
    for (const q of PHOTO_QUESTS) {
      const done = Boolean(questProgress.completed[q.id]);
      const li = document.createElement('li');
      li.className = `quest-item${done ? ' is-done' : ''}`;
      li.dataset.questId = q.id;
      const stamp = document.createElement('span');
      stamp.className = 'quest-stamp';
      stamp.setAttribute('aria-hidden', 'true');
      stamp.textContent = done ? '✓' : '';
      const body = document.createElement('div');
      body.className = 'quest-body';
      const title = document.createElement('span');
      title.className = 'quest-title';
      title.textContent = en ? q.titleEn : q.titleJa;
      const hint = document.createElement('span');
      hint.className = 'quest-hint';
      hint.textContent = en ? q.hintEn : q.hintJa;
      body.append(title, hint);
      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'quest-go';
      goBtn.textContent = en ? 'Go' : '移動';
      goBtn.addEventListener('click', () => jumpToPhotoQuest(q));
      li.append(stamp, body, goBtn);
      questsListEl.append(li);
    }
  }
  renderPhotoQuests();

  questsToggle?.addEventListener('click', () => setQuestsDrawerOpen(questsDrawer?.hidden ?? false));
  questsCloseBtn?.addEventListener('click', () => {
    setQuestsDrawerOpen(false);
    questsToggle?.focus({ preventScroll: true });
  });
  questsDrawer?.addEventListener('pointerdown', (e) => e.stopPropagation());
  questsDrawer?.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  questsResetBtn?.addEventListener('click', () => {
    questProgress = resetPhotoQuestProgress();
    renderPhotoQuests();
  });

  const setCameraMode = (enabled: boolean, restoreFocus = false) => {
    if (!demo || !sceneReady || cameraActive === enabled) return;
    cameraActive = enabled;
    hero.classList.toggle('is-camera', enabled);
    cameraToggle?.setAttribute('aria-pressed', String(enabled));
    dockCameraBtn?.setAttribute('aria-pressed', String(enabled));
    if (cameraViewfinder) cameraViewfinder.hidden = !enabled;
    if (enabled) {
      closeTour(false);
      syncPip?.close();
      closeTrainCard(true);
      demo.showPhotoFovCone(null);
      hideArrivalBanner(true);
      arrivalTracker.reset(true);
      setFlightCamMenuOpen(false);
      hideFlightCamHint();
      if (isAtlasOpen()) setAtlasOpen(false);
      if (skyOpen) setSkyOpen(false);
      setSpaceMousePanelOpen(false);
      setLayersPanelOpen(false);
      renderPhotoQuests();
      demo.setCameraFocalLength(activeFocalMm);
      demo.setCameraAperture(activeAperture);
      demo.setCameraEvComp(activeEvComp);
      syncCameraReadout();
    } else {
      setQuestsDrawerOpen(false);
      if (worldFrozen) applyWorldFrozen(false);
      demo.setCameraFocalLength(null);
      demo.setCameraAperture(null);
      demo.setCameraEvComp(0);
      if (!demo.exploring && !birdActive && !minimalActive && !cinemaActive) {
        card.hidden = demo.mode !== 'campus';
        spotCard.hidden = !currentAtSpot;
      }
    }
    demo.invalidateLabels();
    invalidateStage?.();
    if (restoreFocus) {
      const target = birdActive
        ? (lastFlightSnap?.replay?.active ? replayPhotoBtn : flightShootBtn)
        : (minimalActive ? dockCameraBtn : cameraToggle);
      target?.focus({ preventScroll: true });
    }
    else if (enabled) cameraShutterBtn?.focus({ preventScroll: true });
  };

  cameraToggle?.addEventListener('click', () => setCameraMode(!cameraActive, cameraActive));
  dockCameraBtn?.addEventListener('click', () => setCameraMode(!cameraActive, cameraActive));
  cameraCloseBtn?.addEventListener('click', () => setCameraMode(false, true));
  filmLookBtns.forEach((btn) =>
    btn.addEventListener('click', () => applyFilmLook(parseFilmLook(btn.dataset.filmLook))),
  );
  cameraFocalBtns.forEach((btn) =>
    btn.addEventListener('click', () => {
      const mm = parseFocalLengthMm(btn.dataset.cameraFocal);
      if (mm !== null) applyFocalLength(mm);
    }),
  );
  cameraApertureBtn?.addEventListener('click', () => {
    const idx = APERTURE_STOPS.indexOf(activeAperture);
    const next = APERTURE_STOPS[(idx + 1) % APERTURE_STOPS.length];
    applyAperture(next);
  });
  cameraEvDownBtn?.addEventListener('click', () => applyEvComp(activeEvComp - EV_COMP_STEP));
  cameraEvUpBtn?.addEventListener('click', () => applyEvComp(activeEvComp + EV_COMP_STEP));
  cameraEvResetBtn?.addEventListener('click', () => applyEvComp(0));
  cameraFrameBtn?.addEventListener('click', () => {
    exifFrameEnabled = !exifFrameEnabled;
    syncCameraReadout();
  });
  cameraFreezeBtn?.addEventListener('click', () => {
    applyWorldFrozen(!worldFrozen, true);
  });
  let shutterBusy = false;
  cameraShutterBtn?.addEventListener('click', async () => {
    if (!demo || !cameraActive || shutterBusy) return;
    shutterBusy = true;
    try {
      playShutterClick();
      if (cameraFlash) {
        cameraFlash.classList.add('is-flashing');
        window.setTimeout(() => cameraFlash.classList.remove('is-flashing'), 90);
      }
      const capturePromise = demo.capturePhoto();
      invalidateStage?.();
      const rawBlob = await capturePromise;
      if (!rawBlob) {
        showCameraToast(en ? 'Could not save photo' : '保存できませんでした');
        return;
      }
      const capturedAt = currentCaptureDate();
      const finalBlob = exifFrameEnabled
        ? await composeGalleryPrintBlob(rawBlob, {
            spotLabel: currentCaptureSpotLabel(),
            focalMm: activeFocalMm,
            aperture: activeAperture,
            evComp: activeEvComp,
            look: activeFilmLook,
            capturedAt,
          })
        : rawBlob;
      const filename = buildCaptureFilename(demo.mode === 'campus' ? 'campus' : demo.view, activeFocalMm, activeFilmLook, capturedAt);
      const url = URL.createObjectURL(finalBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      const wp = demo.getWorldPosition();
      const geo = fromLocal(wp.x, wp.z);
      const questHour = wrapDay(shown()) / 60;
      const questEval = evaluatePhotoQuests(
        {
          lat: geo.lat,
          lon: geo.lon,
          hour: questHour,
          vehicle: demo.flying ? demo.vehicle : null,
          viewId: !demo.exploring && !demo.flying && !demo.worldJumpLabel
            ? (demo.mode === 'campus' ? 'campus' : demo.view)
            : undefined,
        },
        questProgress,
      );
      if (questEval.newlyCompleted.length > 0) {
        questProgress = questEval.progress;
        savePhotoQuestProgress(questProgress);
        renderPhotoQuests();
      }
      const savedMsg = en
        ? `Saved ${activeFocalMm}mm ${formatApertureStop(activeAperture)}${exifFrameEnabled ? ' EXIF' : ''} PNG`
        : `${activeFocalMm}mm ${formatApertureStop(activeAperture)}${exifFrameEnabled ? ' EXIF枠付' : ''} PNGを保存しました`;
      if (questEval.newlyCompleted.length > 0) {
        const names = questEval.newlyCompleted.map((q) => (en ? q.titleEn : q.titleJa)).join(' / ');
        showCameraToast(en ? `★ Quest stamped: ${names}` : `★ ミッション達成: ${names}`, 2800);
      } else {
        showCameraToast(savedMsg);
      }
    } finally {
      shutterBusy = false;
    }
  });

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
  hero.addEventListener('keydown', (e) => {
    if (cinemaActive) return;
    if (cameraActive) return;
    if (stratActive || isAtlasOpen()) return;
    if (e.key !== 'Escape') return;
    if (heroTour?.handleEscape()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    e.stopPropagation();
    if (dockSheet) {
      const prevSheet = dockSheet;
      setDockSheet(null);
      (prevSheet === 'spot' ? dockSpotBtn : dockSkyBtn)?.focus({ preventScroll: true });
    }
    else if (e.key === 'Escape' && skyOpen) { setSkyOpen(false); skyToggle.focus({preventScroll:true}); }
    else if (e.key === 'Escape' && layersPanel && !layersPanel.hidden) { setLayersPanelOpen(false); layersToggle?.focus({ preventScroll: true }); }
    else if (e.key === 'Escape' && smPanel && !smPanel.hidden) { setSpaceMousePanelOpen(false); smToggle?.focus({ preventScroll: true }); }
    else if (e.key === 'Escape' && selectedTrainService !== null) closeTrainCard(true, true);
    else if (e.key === 'Escape' && syncPip?.getState().open) syncPip.close();
    else if (e.key === 'Escape' && rideActive) stopRideUI(false, true);
    else if (e.key === 'Escape' && demo?.exploring) { demo.setExploring(false); (minimalActive ? dockExploreBtn : exploreToggle)?.focus({ preventScroll: true }); }
    else if (e.key === 'Escape' && minimalActive) setMinimal(false, true);
    else if (e.key === 'Escape' && demo?.mode === 'campus') returnToPanorama();
    else if (e.key === 'Escape' && currentAtSpot) handleSpotReturn();
  });

  viewButtons.forEach((b) =>
    b.addEventListener('click', () => {
      if (!demo) return;
      enteredViaAtlas = false;
      clearAtlasWorldJump();
      demo.flyTo(b.dataset.view as HeroView);
    }),
  );
  viewSelect.addEventListener('change', () => {
    viewButtons.find((b) => b.dataset.view === viewSelect.value)?.click();
  });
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

  if (!mounted && !oomManualGate) {
    stage.classList.add('no-gl');
    fallback();
  }

  /* ── Interactive Minimap & Expandable Japan Atlas HUD ─────────────────── */
  const minimapEl = hero.querySelector<HTMLElement>('[data-minimap]');
  if (minimapEl) {
    const MINIMAP_HIDDEN_KEY = 'kuas-minimap-hidden';
    let minimapUserHidden = false;
    try {
      minimapUserHidden = localStorage.getItem(MINIMAP_HIDDEN_KEY) === '1';
    } catch { /* Storage is optional. */ }

    const minimapStage = minimapEl.querySelector<HTMLElement>('[data-minimap-stage]');
    const minimapZoomBtn = minimapEl.querySelector<HTMLButtonElement>('[data-minimap-zoom]');
    const minimapExpandBtn = minimapEl.querySelector<HTMLButtonElement>('[data-minimap-expand]');
    const minimapTooltip = minimapEl.querySelector<HTMLElement>('[data-minimap-tooltip]');
    const minimapAtlasHead = minimapEl.querySelector<HTMLElement>('[data-minimap-atlas-head]');
    const minimapAtlasToolbar = minimapEl.querySelector<HTMLElement>('[data-minimap-atlas-toolbar]');
    const minimapAtlasTitle = minimapEl.querySelector<HTMLElement>('[data-minimap-atlas-title]');
    const minimapAtlasHint = minimapEl.querySelector<HTMLElement>('[data-minimap-atlas-hint]');
    const minimapCloseBtn = minimapEl.querySelector<HTMLButtonElement>('[data-minimap-close]');
    const atlasZoomStack = minimapEl.querySelector<HTMLElement>('[data-atlas-zoom-stack]');
    const atlasZoomInBtn = minimapEl.querySelector<HTMLButtonElement>('[data-atlas-zoom-in]');
    const atlasZoomOutBtn = minimapEl.querySelector<HTMLButtonElement>('[data-atlas-zoom-out]');
    const atlasFocusPoseBtn = minimapEl.querySelector<HTMLButtonElement>('[data-atlas-focus-pose]');
    const atlasResetBtn = minimapEl.querySelector<HTMLButtonElement>('[data-atlas-reset]');
    const atlasCategoryBtns = Array.from(minimapEl.querySelectorAll<HTMLButtonElement>('[data-atlas-category]'));
    const atlasPresetBtns = Array.from(minimapEl.querySelectorAll<HTMLButtonElement>('[data-atlas-preset]'));
    const atlasPlaceInput = minimapEl.querySelector<HTMLInputElement>('[data-atlas-place-input]');
    const atlasPlaceResults = minimapEl.querySelector<HTMLUListElement>('[data-atlas-place-results]');
    const atlasBackdrop = hero.querySelector<HTMLElement>('[data-atlas-backdrop]');

    let atlasOpen = false;
    let preAtlasZoomMode: MinimapZoomMode = 'local';
    let atlasTriggerEl: HTMLElement | null = null;
    let activeAtlasCategory: MinimapMarkerCategory | 'all' = 'all';

    const syncAtlasCategoryUi = () => {
      for (const btn of atlasCategoryBtns) {
        const cat = btn.dataset.atlasCategory ?? 'all';
        const active = cat === activeAtlasCategory;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    };

    const zoomModeLabel = (mode: MinimapZoomMode) => {
      if (en) return mode === 'local' ? 'Local' : mode === 'region' ? 'Region' : 'Japan';
      return mode === 'local' ? '周辺' : mode === 'region' ? '関西' : '日本';
    };

    const ATLAS_CATEGORY_LABELS: Record<MinimapMarkerCategory | 'all', { ja: string; en: string }> = {
      all: { ja: 'すべて', en: 'All' },
      fuji: { ja: '富士山', en: 'Mt. Fuji' },
      kansai: { ja: '京都・関西', en: 'Kyoto / Kansai' },
      landmark: { ja: '全国名所', en: 'Landmarks' },
      airport: { ja: '空港', en: 'Airports' },
    };
    const ATLAS_PRESET_LABELS: Record<AtlasRegionPresetId, { ja: string; en: string }> = {
      japan: { ja: '全国', en: 'Japan' },
      fuji: { ja: '富士山', en: 'Mt. Fuji' },
      kanto: { ja: '関東', en: 'Kanto' },
      kansai: { ja: '関西', en: 'Kansai' },
      hokkaido: { ja: '北海道', en: 'Hokkaido' },
      tohoku: { ja: '東北', en: 'Tohoku' },
      chugoku: { ja: '中国・四国', en: 'Chugoku & Shikoku' },
      kyushu: { ja: '九州', en: 'Kyushu' },
    };

    const syncMinimapControlsUi = () => {
      const mode = minimap.getMode();
      if (minimapZoomBtn) {
        minimapZoomBtn.textContent = zoomModeLabel(mode);
        minimapZoomBtn.setAttribute(
          'aria-label',
          en ? 'Cycle map zoom (Local / Region / Japan)' : 'マップ縮尺を切替（周辺 / 関西 / 日本）',
        );
      }
      if (minimapExpandBtn) {
        minimapExpandBtn.textContent = atlasOpen ? '⤡' : '⤢';
        minimapExpandBtn.setAttribute('aria-expanded', String(atlasOpen));
        const expLabel = atlasOpen
          ? (en ? 'Collapse Japan Atlas' : '全国アトラスを縮小')
          : (en ? 'Expand Japan Atlas' : '日本全国アトラスを拡大');
        minimapExpandBtn.setAttribute('aria-label', expLabel);
        minimapExpandBtn.title = expLabel;
      }
      if (minimapAtlasTitle) {
        minimapAtlasTitle.textContent = en ? 'Japan Atlas · 47 Prefectures' : '日本全国マップ · Japan Atlas';
      }
      if (minimapAtlasHint) {
        minimapAtlasHint.textContent = en
          ? 'Drag to pan · Scroll/pinch to zoom · Click any pin or place to fly'
          : 'ドラッグで移動・ホイールで拡大・ピンや地点をクリックしてワープ';
      }
      if (minimapCloseBtn) {
        minimapCloseBtn.setAttribute('aria-label', en ? 'Close Japan Atlas' : '全国アトラスを閉じる');
      }
      if (minimapAtlasToolbar) {
        const groups = minimapAtlasToolbar.querySelectorAll<HTMLElement>('.atlas-pill-row');
        if (groups[0]) groups[0].setAttribute('aria-label', en ? 'Spot categories' : 'スポット種別');
        if (groups[1]) groups[1].setAttribute('aria-label', en ? 'Quick jump region' : 'エリア切替');
      }
      if (atlasPlaceInput) {
        atlasPlaceInput.placeholder = en
          ? 'Any address, station, or lat, lon…'
          : '全国の住所・駅名・座標 (例: 渋谷駅)…';
      }
      for (const btn of atlasCategoryBtns) {
        const cat = (btn.dataset.atlasCategory ?? 'all') as MinimapMarkerCategory | 'all';
        const copy = ATLAS_CATEGORY_LABELS[cat];
        if (copy) btn.textContent = en ? copy.en : copy.ja;
      }
      for (const btn of atlasPresetBtns) {
        const preset = btn.dataset.atlasPreset as AtlasRegionPresetId | undefined;
        const copy = preset ? ATLAS_PRESET_LABELS[preset] : undefined;
        if (copy) btn.textContent = en ? copy.en : copy.ja;
      }
      if (atlasZoomInBtn) {
        const lbl = en ? 'Zoom in' : '拡大';
        atlasZoomInBtn.setAttribute('aria-label', lbl);
        atlasZoomInBtn.title = lbl;
      }
      if (atlasZoomOutBtn) {
        const lbl = en ? 'Zoom out' : '縮小';
        atlasZoomOutBtn.setAttribute('aria-label', lbl);
        atlasZoomOutBtn.title = lbl;
      }
      if (atlasFocusPoseBtn) {
        atlasFocusPoseBtn.setAttribute('aria-label', en ? 'Center on current position' : '現在地へ移動');
        atlasFocusPoseBtn.title = en ? 'Current position' : '現在地へ';
      }
      if (atlasResetBtn) {
        atlasResetBtn.setAttribute('aria-label', en ? 'Reset to full Japan view' : '日本全体を表示');
        atlasResetBtn.title = en ? 'Full Japan' : '全国表示';
      }
      syncAtlasCategoryUi();
      atlasToggle?.setAttribute('aria-expanded', String(atlasOpen));
    };

    const handleMinimapHover = (hit: MinimapHitResult | null) => {
      if (!minimapTooltip || !minimapStage) return;
      if (!hit || (!hit.label && !hit.secondary)) {
        minimapTooltip.hidden = true;
        return;
      }
      const text =
        hit.kind === 'marker'
          ? (hit.secondary ? `${hit.label} · ${hit.secondary}` : hit.label)
          : (hit.secondary ? `${hit.label}（${hit.secondary}）` : hit.label);
      minimapTooltip.textContent = text;
      minimapTooltip.hidden = false;
      const w = minimapStage.clientWidth || 160;
      const clampedX = Math.max(44, Math.min(w - 44, hit.px));
      const below = hit.py < 36;
      minimapTooltip.classList.toggle('is-below', below);
      minimapTooltip.style.left = `${Math.round(clampedX)}px`;
      minimapTooltip.style.top = `${Math.round(hit.py)}px`;
    };

    const flyToAtlasHit = (hit: MinimapHitResult) => {
      if (!demo) return;
      const ja =
        hit.kind === 'marker'
          ? (hit.marker.ja || hit.label || '').trim()
          : (hit.municipality?.ja || hit.prefecture?.ja || hit.label || '').trim();
      const enLabel =
        hit.kind === 'marker'
          ? (hit.marker.en || hit.label || '').trim()
          : (hit.municipality?.en || hit.prefecture?.en || hit.label || '').trim();
      const activeLabel = (en ? enLabel : ja) || hit.label.trim();
      if (birdActive) {
        // Warping while flying preserves flight mode; never arm stale Atlas spot labels for later local exit.
        enteredViaAtlas = false;
        clearAtlasWorldJump();
      } else {
        atlasWorldJumpActive = true;
        atlasWorldLabel = { ja: ja || activeLabel, en: enLabel || activeLabel };
      }
      spotSelect.value = '';
      spotCustom.sync();
      syncSpotBackLabels();
      spotReturn.hidden = birdActive;
      spotRecords.hidden = true;
      placeStatus.textContent = activeLabel
        ? (en ? `Moving to ${activeLabel}.` : `${activeLabel}へ移動しています。`)
        : (en ? 'Moving to the selected location.' : '選んだ地点へ移動しています。');
      void demo.flyToWorldPoint(hit.wx, hit.wz, { label: activeLabel || undefined });
    };

    const handleMinimapSelect = (hit: MinimapHitResult) => {
      if (!demo || !sceneReady) return;
      const wasAtlas = atlasOpen;
      if (minimapTooltip) minimapTooltip.hidden = true;
      if (hit.kind === 'marker') {
        const m = hit.marker;
        if (m.kind === 'airport' && birdActive && lastFlightSnap?.vehicle === 'airliner' && m.runwayId) {
          if (wasAtlas) setAtlasOpen(false);
          enteredViaAtlas = false;
          clearAtlasWorldJump();
          syncAirportApproachSelection(m.runwayId);
          clearMismatchedFlightPlan(m.runwayId, true);
          void demo.startAirportApproach(m.runwayId);
          spotSelect.value = '';
          spotCustom.sync();
          return;
        }
        if (m.viewKey) {
          if (wasAtlas) setAtlasOpen(false);
          if (birdActive) {
            enteredViaAtlas = wasAtlas;
            flyToAtlasHit(hit);
            return;
          }
          enteredViaAtlas = wasAtlas && !PANORAMA_VIEWS.some((id) => id === m.viewKey);
          clearAtlasWorldJump();
          syncSpotBackLabels();
          void demo.flyTo(m.viewKey);
          return;
        }
        if (wasAtlas) setAtlasOpen(false);
        enteredViaAtlas = wasAtlas;
        flyToAtlasHit(hit);
        return;
      }
      if (wasAtlas) setAtlasOpen(false);
      enteredViaAtlas = wasAtlas;
      flyToAtlasHit(hit);
    };

    let minimapCtrl: MinimapController | null = null;
    let minimapLoadPromise: Promise<MinimapController | null> | null = null;
    let minimapImportRetryAfterMs = 0;
    let minimapDestroyed = false;
    let pendingMinimapMode: MinimapZoomMode = 'local';
    let pendingMinimapVisible = false;
    let pendingMinimapExpanded: { expanded: boolean; opts?: { mode?: MinimapZoomMode; preserveFrame?: boolean } } | null = null;
    let pendingMinimapPose: MinimapPose | null = null;
    let pendingMinimapFlightPlan: MinimapFlightPlan | null = null;

    const nextZoomModeLocal = (mode: MinimapZoomMode): MinimapZoomMode =>
      mode === 'local' ? 'region' : mode === 'region' ? 'japan' : 'local';

    const ensureMinimapMounted = (): Promise<MinimapController | null> => {
      if (minimapDestroyed) return Promise.resolve(null);
      if (minimapCtrl) return Promise.resolve(minimapCtrl);
      minimapLoadPromise ??= import('./minimap')
        .then(({ mountMinimap }) => {
          if (minimapDestroyed) return null;
          const ctrl = mountMinimap(minimapEl, {
            lang: en ? 'en' : 'ja',
            reducedMotion: () => motion.matches,
            clickMode: 'smart',
            initialMode: pendingMinimapMode,
            expanded: pendingMinimapExpanded?.expanded ?? false,
            flightPlan: pendingMinimapFlightPlan,
            onHover: handleMinimapHover,
            onSelect: handleMinimapSelect,
          });
          minimapCtrl = ctrl;
          if (pendingMinimapExpanded) {
            ctrl.setExpanded(pendingMinimapExpanded.expanded, {
              mode: pendingMinimapMode,
              preserveFrame: pendingMinimapExpanded.opts?.preserveFrame,
            });
          } else if (pendingMinimapMode !== 'local') {
            ctrl.setMode(pendingMinimapMode);
          }
          if (activeAtlasCategory !== 'all') ctrl.setCategoryFilter(activeAtlasCategory);
          ctrl.setFlightPlan(pendingMinimapFlightPlan);
          if (pendingMinimapPose) ctrl.update(pendingMinimapPose);
          ctrl.setVisible(pendingMinimapVisible);
          syncMinimapControlsUi();
          if (pendingMinimapVisible || atlasOpen) {
            requestAnimationFrame(() => minimapCtrl?.resize());
          }
          return ctrl;
        })
        .catch((err) => {
          minimapLoadPromise = null;
          minimapImportRetryAfterMs = Date.now() + 20_000;
          console.warn('Minimap unavailable', err);
          return null;
        });
      return minimapLoadPromise;
    };

    const minimap = {
      update(pose: MinimapPose) {
        pendingMinimapPose = pose;
        minimapCtrl?.update(pose);
      },
      setVisible(visible: boolean) {
        pendingMinimapVisible = visible;
        if (minimapCtrl) {
          minimapCtrl.setVisible(visible);
        } else if (visible) {
          void ensureMinimapMounted();
        }
      },
      setLanguage(lang: 'ja' | 'en') {
        minimapCtrl?.setLanguage(lang);
      },
      toggleMode() {
        if (minimapCtrl) {
          minimapCtrl.toggleMode();
        } else {
          pendingMinimapMode = nextZoomModeLocal(pendingMinimapMode);
          if (pendingMinimapExpanded) {
            pendingMinimapExpanded = { ...pendingMinimapExpanded, opts: { mode: pendingMinimapMode } };
          }
          void ensureMinimapMounted();
        }
      },
      getMode(): MinimapZoomMode {
        return minimapCtrl ? minimapCtrl.getMode() : pendingMinimapMode;
      },
      setExpanded(expanded: boolean, opts?: { mode?: MinimapZoomMode; preserveFrame?: boolean }) {
        pendingMinimapExpanded = { expanded, opts };
        if (opts?.mode) pendingMinimapMode = opts.mode;
        if (minimapCtrl) {
          minimapCtrl.setExpanded(expanded, opts);
        } else if (expanded) {
          void ensureMinimapMounted();
        }
      },
      zoomBy(factor: number) {
        minimapCtrl?.zoomBy(factor);
      },
      resetAtlasView() {
        minimapCtrl?.resetAtlasView();
      },
      focusPreset(presetId: AtlasRegionPresetId) {
        if (minimapCtrl) {
          minimapCtrl.focusPreset(presetId);
        } else {
          void ensureMinimapMounted().then((ctrl) => ctrl?.focusPreset(presetId));
        }
      },
      focusOnPose() {
        minimapCtrl?.focusOnPose();
      },
      setCategoryFilter(cat: MinimapMarkerCategory | 'all') {
        activeAtlasCategory = cat;
        syncAtlasCategoryUi();
        if (minimapCtrl) {
          minimapCtrl.setCategoryFilter(cat);
        } else {
          void ensureMinimapMounted().then((ctrl) => ctrl?.setCategoryFilter(cat));
        }
      },
      setFlightPlan(plan: MinimapFlightPlan | null) {
        pendingMinimapFlightPlan = plan;
        minimapCtrl?.setFlightPlan(plan);
      },
      getData(): MinimapData | null {
        return minimapCtrl?.getData() ?? null;
      },
      prefetchData(x?: number, z?: number) {
        if (minimapCtrl) {
          minimapCtrl.prefetchData(x, z);
        } else if (Date.now() >= minimapImportRetryAfterMs) {
          void ensureMinimapMounted().then((ctrl) => ctrl?.prefetchData(x, z));
        }
      },
      resize() {
        minimapCtrl?.resize();
      },
      destroy() {
        minimapDestroyed = true;
        minimapCtrl?.destroy();
        minimapCtrl = null;
      },
    };
    onMinimapContextRestored = () => minimap.resize();
    getMinimapRegionData = () => minimap.getData();
    prefetchMinimapRegionData = (x?: number, z?: number) => minimap.prefetchData(x, z);
    let minimapTimer = 0;

    const pushMinimapPose = () => {
      if (!demo || document.hidden || (!heroVisible && !atlasOpen)) return;
      const t = demo.getTelemetry();
      const loc = toLocal(t.lat, t.lon);
      minimap.update({ x: loc.x, z: loc.z, headingDeg: t.headingDeg });
    };

    syncMinimapFlightPlan = (snap) => {
      const fp = snap && snap.flying && snap.vehicle === 'airliner' ? (snap.flightPlan ?? null) : null;
      if (!fp) {
        minimap.setFlightPlan(null);
        return;
      }
      let fromX = snap?.posX;
      let fromZ = snap?.posZ;
      if ((typeof fromX !== 'number' || typeof fromZ !== 'number') && demo) {
        const t = demo.getTelemetry();
        const loc = toLocal(t.lat, t.lon);
        fromX = loc.x;
        fromZ = loc.z;
      }
      if (typeof fromX === 'number' && typeof fromZ === 'number') {
        minimap.setFlightPlan({
          fromX,
          fromZ,
          toX: fp.destX,
          toZ: fp.destZ,
          destCode: fp.destCode,
        });
      } else {
        minimap.setFlightPlan(null);
      }
    };

    const canToggleMinimap = () =>
      Boolean(
        demo &&
        !stratActive &&
        hero.classList.contains('is-ready') &&
        !hero.classList.contains('no-3d') &&
        !hero.classList.contains('is-cinema') &&
        !hero.classList.contains('is-minimal') &&
        !hero.classList.contains('is-camera') &&
        (hero.classList.contains('is-exploring') || hero.classList.contains('is-flying')),
      );

    let closeAtlasPlaceSearch = () => {};
    isAtlasOpen = () => atlasOpen;
    setAtlasOpen = (open: boolean, restoreFocus = false, openOpts?: { preserveFrame?: boolean }) => {
      if (open && (!demo || !sceneReady || hero.classList.contains('no-3d'))) return;
      if (atlasOpen === open) return;
      atlasOpen = open;
      hero.classList.toggle('is-atlas-open', open);
      document.documentElement.classList.toggle('hero-atlas-open', open);
      if (open) {
        atlasTriggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        closeTour(false);
        hideArrivalBanner(true);
        arrivalTracker.reset(true);
        if (skyOpen) setSkyOpen(false);
        setSpaceMousePanelOpen(false);
        setLayersPanelOpen(false);
        preAtlasZoomMode = minimap.getMode();
        minimapEl.classList.add('is-atlas-open');
        if (atlasBackdrop) atlasBackdrop.hidden = false;
        if (minimapAtlasHead) minimapAtlasHead.hidden = false;
        if (minimapAtlasToolbar) minimapAtlasToolbar.hidden = false;
        if (atlasZoomStack) atlasZoomStack.hidden = false;
        minimap.setExpanded(true, { mode: 'japan', preserveFrame: openOpts?.preserveFrame });
        minimap.setVisible(true);
        pushMinimapPose();
        if (!minimapTimer) minimapTimer = window.setInterval(pushMinimapPose, 100);
        syncMinimapControlsUi();
        requestAnimationFrame(() => {
          minimap.resize();
          if (atlasOpen) minimapCloseBtn?.focus({ preventScroll: true });
        });
      } else {
        if (minimapTooltip) minimapTooltip.hidden = true;
        spotCustom.close();
        closeAtlasPlaceSearch();
        minimapEl.classList.remove('is-atlas-open');
        if (atlasBackdrop) atlasBackdrop.hidden = true;
        if (minimapAtlasHead) minimapAtlasHead.hidden = true;
        if (minimapAtlasToolbar) minimapAtlasToolbar.hidden = true;
        if (atlasZoomStack) atlasZoomStack.hidden = true;
        minimap.setExpanded(false, { mode: preAtlasZoomMode });
        syncMinimapControlsUi();
        syncMinimapVisibility();
        requestAnimationFrame(() => minimap.resize());
        if (restoreFocus) {
          const target = atlasTriggerEl && atlasTriggerEl.isConnected ? atlasTriggerEl : atlasToggle;
          target?.focus({ preventScroll: true });
        }
        atlasTriggerEl = null;
      }
      dockSpotBtn?.setAttribute('aria-expanded', String(open));
      demo?.invalidateLabels?.();
    };

    atlasToggle?.addEventListener('click', (e) => {
      setAtlasOpen(!atlasOpen, false);
      if (birdActive && e.detail > 0) atlasToggle.blur();
    });
    minimapZoomBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      minimap.toggleMode();
      syncMinimapControlsUi();
      if (birdActive && e.detail > 0) minimapZoomBtn.blur();
    });
    minimapExpandBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      setAtlasOpen(!atlasOpen, atlasOpen);
      if (birdActive && e.detail > 0) minimapExpandBtn.blur();
    });
    minimapCloseBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      setAtlasOpen(false, true);
    });
    const stopAtlasControl = (e: Event) => e.stopPropagation();
    atlasZoomStack?.addEventListener('pointerdown', stopAtlasControl);
    atlasZoomStack?.addEventListener('click', stopAtlasControl);
    atlasZoomInBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      minimap.zoomBy(0.55);
    });
    atlasZoomOutBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      minimap.zoomBy(1.8);
    });
    atlasFocusPoseBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      pushMinimapPose();
      minimap.focusOnPose();
    });
    atlasResetBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      activeAtlasCategory = 'all';
      minimap.setCategoryFilter('all');
      minimap.resetAtlasView();
      syncAtlasCategoryUi();
    });
    for (const btn of atlasCategoryBtns) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cat = (btn.dataset.atlasCategory ?? 'all') as MinimapMarkerCategory | 'all';
        activeAtlasCategory = cat;
        minimap.setCategoryFilter(cat);
        if (cat === 'kansai') minimap.focusPreset('kansai');
        else if (cat === 'all' || cat === 'landmark' || cat === 'airport') minimap.focusPreset('japan');
        syncAtlasCategoryUi();
      });
    }
    for (const btn of atlasPresetBtns) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const preset = btn.dataset.atlasPreset as AtlasRegionPresetId | undefined;
        if (preset) minimap.focusPreset(preset);
      });
    }
    atlasBackdrop?.addEventListener('click', () => setAtlasOpen(false, true));

    // Nationwide free place / station / address / coordinate search inside the expanded Japan Atlas
    let onDocClickPlace: ((e: MouseEvent) => void) | null = null;
    if (atlasPlaceInput && atlasPlaceResults) {
      let placeSearchModPromise: Promise<typeof import('./place-search')> | null = null;
      let placeSearchAbort: AbortController | null = null;
      let placeSearchDebounce = 0;
      let placeResultsList: import('./place-search').PlaceSearchResult[] = [];
      let placeActiveIndex = -1;
      let lastSearchedQuery = '';

      const closePlaceResults = () => {
        placeSearchAbort?.abort();
        placeSearchAbort = null;
        if (placeSearchDebounce) {
          window.clearTimeout(placeSearchDebounce);
          placeSearchDebounce = 0;
        }
        placeResultsList = [];
        placeActiveIndex = -1;
        lastSearchedQuery = '';
        atlasPlaceResults.hidden = true;
        atlasPlaceResults.textContent = '';
        atlasPlaceInput.setAttribute('aria-expanded', 'false');
      };
      closeAtlasPlaceSearch = closePlaceResults;

      const pickPlaceResult = (res: import('./place-search').PlaceSearchResult) => {
        if (!demo || !sceneReady) return;
        closePlaceResults();
        atlasPlaceInput.value = '';
        const wasAtlas = atlasOpen;
        if (wasAtlas) setAtlasOpen(false);
        enteredViaAtlas = wasAtlas;
        if (res.viewKey) {
          clearAtlasWorldJump();
          spotSelect.value = res.viewKey;
          spotCustom.sync();
          syncSpotBackLabels();
          placeStatus.textContent = en ? `Moving to ${res.label}.` : `${res.label}へ移動しています。`;
          void demo.flyTo(res.viewKey);
          return;
        }
        if (birdActive) {
          enteredViaAtlas = false;
          clearAtlasWorldJump();
        } else {
          atlasWorldJumpActive = true;
          atlasWorldLabel = { ja: res.label, en: res.label };
        }
        spotSelect.value = '';
        spotCustom.sync();
        syncSpotBackLabels();
        spotReturn.hidden = birdActive;
        spotRecords.hidden = true;
        placeStatus.textContent = en ? `Moving to ${res.label}.` : `${res.label}へ移動しています。`;
        void demo.flyToWorldPoint(res.wx, res.wz, { label: res.label });
      };

      const renderPlaceResults = (items: import('./place-search').PlaceSearchResult[], emptyMsg?: string) => {
        placeResultsList = items;
        placeActiveIndex = items.length > 0 ? 0 : -1;
        atlasPlaceResults.textContent = '';
        if (items.length === 0) {
          if (emptyMsg) {
            const li = document.createElement('li');
            li.className = 'atlas-place-empty';
            li.textContent = emptyMsg;
            atlasPlaceResults.appendChild(li);
            atlasPlaceResults.hidden = false;
            atlasPlaceInput.setAttribute('aria-expanded', 'true');
          } else {
            atlasPlaceResults.hidden = true;
            atlasPlaceInput.setAttribute('aria-expanded', 'false');
          }
          return;
        }
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const li = document.createElement('li');
          li.setAttribute('role', 'option');
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = i === 0 ? 'atlas-place-item is-active' : 'atlas-place-item';
          const nameEl = document.createElement('span');
          nameEl.className = 'atlas-place-name';
          nameEl.textContent = item.label;
          const subEl = document.createElement('span');
          subEl.className = 'atlas-place-sub';
          subEl.textContent = item.detail;
          btn.append(nameEl, subEl);
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            pickPlaceResult(item);
          });
          li.appendChild(btn);
          atlasPlaceResults.appendChild(li);
        }
        atlasPlaceResults.hidden = false;
        atlasPlaceInput.setAttribute('aria-expanded', 'true');
      };

      const syncActiveHighlight = () => {
        const btns = atlasPlaceResults.querySelectorAll<HTMLButtonElement>('.atlas-place-item');
        btns.forEach((b, idx) => b.classList.toggle('is-active', idx === placeActiveIndex));
      };

      const runPlaceQuery = (raw: string) => {
        if (placeSearchDebounce) {
          window.clearTimeout(placeSearchDebounce);
          placeSearchDebounce = 0;
        }
        const q = raw.trim();
        if (!q) {
          closePlaceResults();
          return;
        }
        lastSearchedQuery = q;
        placeSearchAbort?.abort();
        const ctrl = new AbortController();
        placeSearchAbort = ctrl;
        placeSearchModPromise ??= import('./place-search');
        void placeSearchModPromise
          .then(async (mod) => {
            if (ctrl.signal.aborted) return;
            const coordHit = mod.parseCoordinateQuery(q);
            if (coordHit) {
              renderPlaceResults([coordHit]);
              return;
            }
            if (q.length < 2) {
              atlasPlaceResults.hidden = true;
              atlasPlaceInput.setAttribute('aria-expanded', 'false');
              return;
            }
            renderPlaceResults([], en ? 'Searching Japan…' : '全国を検索中…');
            const items = await mod.searchJapanPlaces(q, { signal: ctrl.signal, limit: 7 });
            if (ctrl.signal.aborted) return;
            if (items.length === 0) {
              renderPlaceResults([], en ? 'No matching places in Japan.' : '一致する地点が見つかりませんでした。');
            } else {
              renderPlaceResults(items);
            }
          })
          .catch(() => {
            // Reset poisoned module promise so retrying after transient offline recovery works cleanly.
            placeSearchModPromise = null;
            if (!ctrl.signal.aborted) {
              renderPlaceResults([], en ? 'Place search unavailable offline.' : 'オフラインのため検索できませんでした。');
            }
          });
      };

      atlasPlaceInput.addEventListener('focus', () => {
        spotCustom.close();
      });

      atlasPlaceInput.addEventListener('input', () => {
        spotCustom.close();
        if (placeSearchDebounce) {
          window.clearTimeout(placeSearchDebounce);
          placeSearchDebounce = 0;
        }
        const val = atlasPlaceInput.value;
        const trimmed = val.trim();
        if (!trimmed) {
          closePlaceResults();
          return;
        }
        // Invalidate stale results immediately so pressing Enter during debounce runs the new query
        if (trimmed !== lastSearchedQuery) {
          placeResultsList = [];
          placeActiveIndex = -1;
        }
        placeSearchDebounce = window.setTimeout(() => {
          placeSearchDebounce = 0;
          runPlaceQuery(val);
        }, 240);
      });

      atlasPlaceInput.addEventListener('keydown', (e) => {
        // Never intercept Japanese/CJK IME composition confirmation Enter/Escape/Arrow keys
        if (e.isComposing || e.key === 'Process' || Number((e as { keyCode?: number }).keyCode) === 229) {
          e.stopPropagation();
          return;
        }
        if (e.key === 'Escape') {
          if (!atlasPlaceResults.hidden) {
            e.preventDefault();
            e.stopPropagation();
            closePlaceResults();
          }
          return;
        }
        e.stopPropagation();
        if (e.key === 'ArrowDown' && placeResultsList.length > 0) {
          e.preventDefault();
          placeActiveIndex = (placeActiveIndex + 1) % placeResultsList.length;
          syncActiveHighlight();
          return;
        }
        if (e.key === 'ArrowUp' && placeResultsList.length > 0) {
          e.preventDefault();
          placeActiveIndex = (placeActiveIndex - 1 + placeResultsList.length) % placeResultsList.length;
          syncActiveHighlight();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const trimmed = atlasPlaceInput.value.trim();
          if (placeResultsList.length > 0 && trimmed === lastSearchedQuery) {
            pickPlaceResult(placeResultsList[Math.max(0, placeActiveIndex)]);
          } else if (trimmed) {
            runPlaceQuery(trimmed);
          }
        }
      });

      onDocClickPlace = (e: MouseEvent) => {
        if (!atlasPlaceResults.hidden && !atlasPlaceInput.parentElement?.contains(e.target as Node)) {
          closePlaceResults();
        }
      };
      document.addEventListener('click', onDocClickPlace);
    }
    minimapEl.addEventListener('pointerdown', (e) => {
      if (atlasOpen) e.stopPropagation();
    });
    minimapEl.addEventListener('wheel', (e) => {
      if (atlasOpen) e.stopPropagation();
    }, { passive: true });
    minimapStage?.addEventListener('keydown', (e) => {
      if (atlasOpen) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        minimap.toggleMode();
        syncMinimapControlsUi();
      }
    });

    const zoomAttrObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => syncMinimapControlsUi())
        : null;
    zoomAttrObserver?.observe(minimapEl, { attributes: true, attributeFilter: ['data-zoom'] });

    const viewsEl = hero.querySelector<HTMLElement>('.views');
    const spotNavEl = hero.querySelector<HTMLElement>('.spot-nav');
    const creditEl = hero.querySelector<HTMLElement>('.credit');
    let lastMinimapMobileTopPx = -1;
    let lastFlightHudH = -1;
    let lastCreditClearPx = -1;
    let lastApproachTopPx = -1;
    let lastPfdMobileTopPct = -1;

    /** Batched READ-then-WRITE layout pass preventing overlap between flight HUD, top bars, minimap & PFD. */
    const syncMinimapLayout = (includeMobileTop: boolean) => {
      const isMobile = mobileExplore.matches;
      const approachVisible = Boolean(flightApproachHud && !flightApproachHud.hidden);
      // --- READ PHASE ---
      const needHeroRect = isMobile || Boolean(creditEl) || approachVisible;
      const heroRect = needHeroRect ? hero.getBoundingClientRect() : null;
      const creditRect = creditEl && !isMobile ? creditEl.getBoundingClientRect() : null;
      const activeBottomHud = flightReplayBar && !flightReplayBar.hidden ? flightReplayBar : birdHud && !birdHud.hidden ? birdHud : null;
      const birdHudRect = activeBottomHud ? activeBottomHud.getBoundingClientRect() : null;
      const birdHudH = birdHudRect ? Math.ceil(birdHudRect.height) : 0;
      const viewsRect = !isMobile && approachVisible && viewsEl ? viewsEl.getBoundingClientRect() : null;
      const spotNavRect = (isMobile || approachVisible) && spotNavEl ? spotNavEl.getBoundingClientRect() : null;
      const controlsRect = isMobile ? heroControls?.getBoundingClientRect() : null;
      const approachRect = approachVisible ? flightApproachHud!.getBoundingClientRect() : null;

      // --- WRITE PHASE ---
      if (creditRect && heroRect && creditRect.height > 0 && heroRect.height > 0) {
        const clearPx = Math.max(42, Math.ceil(heroRect.bottom - creditRect.top) + 12);
        if (clearPx !== lastCreditClearPx) {
          lastCreditClearPx = clearPx;
          hero.style.setProperty('--flight-hud-bottom', `${clearPx}px`);
          hero.style.setProperty('--minimap-bottom', `${clearPx}px`);
        }
      } else if (lastCreditClearPx !== -1) {
        lastCreditClearPx = -1;
        hero.style.removeProperty('--flight-hud-bottom');
        hero.style.removeProperty('--minimap-bottom');
      }

      if (birdHudH > 0) {
        if (birdHudH !== lastFlightHudH) {
          lastFlightHudH = birdHudH;
          hero.style.setProperty('--flight-hud-h', `${birdHudH}px`);
        }
      } else if (lastFlightHudH !== -1) {
        lastFlightHudH = -1;
        hero.style.removeProperty('--flight-hud-h');
      }

      // Compute collision-free top offset for the airliner speed/altitude/ILS instrument card (.flight-approach-hud)
      let resolvedApproachBottom = 0;
      if (approachVisible && approachRect && heroRect && heroRect.height > 0) {
        let nextApproachTop = -1;
        if (isMobile) {
          const activeTopRect = controlsRect && controlsRect.height > 0 ? controlsRect : spotNavRect;
          if (activeTopRect && activeTopRect.height > 0) {
            nextApproachTop = Math.max(96, Math.round(activeTopRect.bottom - heroRect.top + 8));
          }
        } else {
          const topBarRight = Math.max(
            viewsRect && viewsRect.height > 0 ? viewsRect.right : 0,
            spotNavRect && spotNavRect.height > 0 ? spotNavRect.right : 0,
          );
          const topBarBottom = Math.max(
            viewsRect && viewsRect.height > 0 ? viewsRect.bottom : 0,
            spotNavRect && spotNavRect.height > 0 ? spotNavRect.bottom : 0,
          );
          const row1Top =
            viewsRect && viewsRect.height > 0
              ? Math.round(viewsRect.top - heroRect.top)
              : hero.classList.contains('is-minimal')
                ? 14
                : 78;
          const collidesHorizontally = topBarRight > 0 && approachRect.left < topBarRight + 16;
          if (collidesHorizontally && topBarBottom > 0) {
            nextApproachTop = Math.round(topBarBottom - heroRect.top + 10);
          } else {
            nextApproachTop = Math.max(58, row1Top);
          }
        }
        if (nextApproachTop >= 0) {
          resolvedApproachBottom = heroRect.top + nextApproachTop + approachRect.height;
          if (nextApproachTop !== lastApproachTopPx) {
            lastApproachTopPx = nextApproachTop;
            hero.style.setProperty('--flight-approach-top', `${nextApproachTop}px`);
          }
        }
      } else if (lastApproachTopPx !== -1) {
        lastApproachTopPx = -1;
        hero.style.removeProperty('--flight-approach-top');
      }

      // Keep mobile cockpit PFD centered cleanly inside the clear sky gap between top HUD and bottom dock
      if (isMobile && heroRect && heroRect.height > 0 && approachVisible && birdHudRect && birdHudRect.height > 0) {
        const skyTop = Math.max(resolvedApproachBottom, approachRect?.bottom ?? 0) + 12;
        const skyBottom = birdHudRect.top - 12;
        if (skyBottom > skyTop + 120) {
          const midPct = Math.max(48, Math.min(58, Math.round(((skyTop + skyBottom) * 0.5 - heroRect.top) / heroRect.height * 100)));
          if (midPct !== lastPfdMobileTopPct) {
            lastPfdMobileTopPct = midPct;
            hero.style.setProperty('--flight-pfd-mobile-top', `${midPct}%`);
          }
        }
      } else if (lastPfdMobileTopPct !== -1) {
        lastPfdMobileTopPct = -1;
        hero.style.removeProperty('--flight-pfd-mobile-top');
      }

      if (includeMobileTop) {
        if (!isMobile) {
          if (lastMinimapMobileTopPx !== -1) {
            lastMinimapMobileTopPx = -1;
            hero.style.removeProperty('--minimap-mobile-top');
          }
        } else if (heroRect) {
          const activeRect = controlsRect && controlsRect.height > 0 ? controlsRect : spotNavRect;
          if (activeRect && activeRect.height > 0) {
            let bottomEdge = activeRect.bottom;
            if (resolvedApproachBottom > 0) bottomEdge = Math.max(bottomEdge, resolvedApproachBottom);
            else if (approachRect && approachRect.height > 0) bottomEdge = Math.max(bottomEdge, approachRect.bottom);
            const topPx = Math.max(96, Math.round(bottomEdge - heroRect.top + 8));
            if (topPx !== lastMinimapMobileTopPx) {
              lastMinimapMobileTopPx = topPx;
              hero.style.setProperty('--minimap-mobile-top', `${topPx}px`);
            }
          }
        }
      }
    };

    const syncMinimapVisibility = () => {
      const show = atlasOpen || (canToggleMinimap() && !minimapUserHidden && heroVisible);
      syncMinimapLayout(show && !atlasOpen);
      if (show) {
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

    let minimapSyncRaf = 0;
    const scheduleMinimapVisibilitySync = () => {
      if (minimapSyncRaf) return;
      minimapSyncRaf = requestAnimationFrame(() => {
        minimapSyncRaf = 0;
        syncMinimapVisibility();
      });
    };

    let layoutSyncRaf = 0;
    const scheduleLayoutSync = () => {
      if (layoutSyncRaf) return;
      layoutSyncRaf = requestAnimationFrame(() => {
        layoutSyncRaf = 0;
        syncMinimapLayout(minimapEl.classList.contains('is-visible') && !atlasOpen);
      });
    };

    window.addEventListener('resize', scheduleLayoutSync);

    const birdHudResizeObserver =
      typeof ResizeObserver !== 'undefined' && (birdHud || creditEl || flightApproachHud || viewsEl || spotNavEl)
        ? new ResizeObserver(scheduleLayoutSync)
        : null;
    if (birdHud) birdHudResizeObserver?.observe(birdHud);
    if (creditEl) birdHudResizeObserver?.observe(creditEl);
    if (flightApproachHud) birdHudResizeObserver?.observe(flightApproachHud);
    if (viewsEl) birdHudResizeObserver?.observe(viewsEl);
    if (spotNavEl) birdHudResizeObserver?.observe(spotNavEl);
    if (heroControls) birdHudResizeObserver?.observe(heroControls);

    const minimapClassObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(scheduleMinimapVisibilitySync)
        : null;
    minimapClassObserver?.observe(hero, { attributes: true, attributeFilter: ['class'] });
    const approachHudObserver =
      typeof MutationObserver !== 'undefined' && flightApproachHud
        ? new MutationObserver(() => {
            scheduleLayoutSync();
          })
        : null;
    if (flightApproachHud) {
      approachHudObserver?.observe(flightApproachHud, {
        attributes: true,
        attributeFilter: ['hidden'],
        subtree: true,
      });
    }

    document.addEventListener('home:language', () => {
      minimapEl.setAttribute('aria-label', hero.dataset.lang === 'en' ? 'Current location minimap' : '現在地ミニマップ');
      minimap.setLanguage(hero.dataset.lang === 'en' ? 'en' : 'ja');
      syncMinimapControlsUi();
      scheduleLayoutSync();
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
        !canToggleMinimap() ||
        (!atlasOpen && Boolean(lastFlightSnap?.flying && lastFlightSnap.vehicle === 'car'))
      ) {
        return;
      }
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) {
        return;
      }
      e.preventDefault();
      if (atlasOpen) {
        setAtlasOpen(false, true);
        return;
      }
      minimapUserHidden = !minimapUserHidden;
      try {
        if (minimapUserHidden) localStorage.setItem(MINIMAP_HIDDEN_KEY, '1');
        else localStorage.removeItem(MINIMAP_HIDDEN_KEY);
      } catch { /* Preference still applies for this session. */ }
      syncMinimapVisibility();
    });

    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      atlasOpen = false;
      minimapEl.classList.remove('is-atlas-open');
      hero.classList.remove('is-atlas-open');
      document.documentElement.classList.remove('hero-atlas-open');
      if (atlasBackdrop) atlasBackdrop.hidden = true;
      if (minimapAtlasHead) minimapAtlasHead.hidden = true;
      if (minimapAtlasToolbar) minimapAtlasToolbar.hidden = true;
      if (atlasZoomStack) atlasZoomStack.hidden = true;
      window.removeEventListener('resize', scheduleLayoutSync);
      closeAtlasPlaceSearch?.();
      if (onDocClickPlace) {
        document.removeEventListener('click', onDocClickPlace);
        onDocClickPlace = null;
      }
      if (minimapTimer) {
        window.clearInterval(minimapTimer);
        minimapTimer = 0;
      }
      if (minimapSyncRaf) {
        cancelAnimationFrame(minimapSyncRaf);
        minimapSyncRaf = 0;
      }
      if (layoutSyncRaf) {
        cancelAnimationFrame(layoutSyncRaf);
        layoutSyncRaf = 0;
      }
      zoomAttrObserver?.disconnect();
      birdHudResizeObserver?.disconnect();
      approachHudObserver?.disconnect();
      minimapClassObserver?.disconnect();
      minimap.destroy();
    });

    syncMinimapControlsUi();
    syncMinimapVisibility();
  }
}
