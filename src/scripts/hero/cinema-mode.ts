import { VIEWS, type HeroDestination } from './views.ts';

export interface CinemaCut {
  id: string;
  target: HeroDestination;
  ja: string;
  en: string;
  subtitleJa: string;
  subtitleEn: string;
  durationSec: number;
  startMinutes: number;
  baseTimeRate: number;
  yawOffset?: number;
  pitchOffset?: number;
}

export type CinemaPhase = 'idle' | 'fading-in' | 'playing' | 'fading-out' | 'loading-cut';

export const FADE_OUT_SEC = 0.75;
export const FADE_IN_SEC = 0.9;
export const MIN_HOLD_BLACK_SEC = 0.25;
export const MAX_LOAD_WAIT_SEC = 4.5;

export const CINEMA_CUTS: readonly CinemaCut[] = [
  {
    id: 'shogunzuka-dawn',
    target: 'shogunzuka',
    ja: '将軍塚・東山の夜明け',
    en: 'Shogunzuka Dawn Overlook',
    subtitleJa: '京都盆地を染める朝の光',
    subtitleEn: 'First light waking across the Kyoto basin',
    durationSec: 24,
    startMinutes: 318,
    baseTimeRate: 3.2,
    yawOffset: -6,
  },
  {
    id: 'kiyomizu-morning',
    target: 'kiyomizu',
    ja: '清水寺・朝の斜光',
    en: 'Kiyomizu Morning Light',
    subtitleJa: '音羽山の緑と古都の町並み',
    subtitleEn: 'Morning rays grazing Mt. Otowa and Higashiyama',
    durationSec: 22,
    startMinutes: 405,
    baseTimeRate: 3.0,
    yawOffset: 4,
  },
  {
    id: 'kinkaku-daylight',
    target: 'kinkaku',
    ja: '金閣寺・鏡湖池の輝き',
    en: 'Golden Pavilion Reflection',
    subtitleJa: '北山の麓に映える舎利殿',
    subtitleEn: 'Crisp sunlit gold mirrored at the foothills',
    durationSec: 22,
    startMinutes: 560,
    baseTimeRate: 3.5,
  },
  {
    id: 'togetsukyo-afternoon',
    target: 'togetsukyo',
    ja: '嵐山・渡月橋の清流',
    en: 'Togetsukyo Bridge & Arashiyama',
    subtitleJa: '桂川を渡る午後の穏やかな風',
    subtitleEn: 'Calm afternoon waters drifting past Arashiyama',
    durationSec: 22,
    startMinutes: 760,
    baseTimeRate: 4.0,
    yawOffset: -5,
  },
  {
    id: 'sanjo-kamo',
    target: 'sanjo',
    ja: '鴨川・三条大橋の午後',
    en: 'Kamo River & Sanjo Bridge',
    subtitleJa: '橋桁と川面が織りなす京の中心',
    subtitleEn: 'Sunlit riverbanks winding through central Kyoto',
    durationSec: 22,
    startMinutes: 945,
    baseTimeRate: 3.5,
  },
  {
    id: 'byodoin-golden',
    target: 'byodoin',
    ja: '宇治・平等院鳳凰堂の茜',
    en: 'Byodo-in Phoenix Hall Golden Hour',
    subtitleJa: '黄金色に包まれる阿字池の汀',
    subtitleEn: 'Warm amber glow sweeping across Uji pond',
    durationSec: 25,
    startMinutes: 1020,
    baseTimeRate: 3.0,
  },
  {
    id: 'tower-sunset',
    target: 'tower',
    ja: '京都タワー・暮色の街並み',
    en: 'Kyoto Tower Sunset Silhouette',
    subtitleJa: '西山へ沈む夕陽と灯り始める駅街',
    subtitleEn: 'Dusk silhouettes meeting the awakening city grid',
    durationSec: 25,
    startMinutes: 1058,
    baseTimeRate: 2.8,
  },
  {
    id: 'daimonji-bluehour',
    target: 'daimonji',
    ja: '大文字山・ブルーアワー全景',
    en: 'Mt. Daimonji Blue Hour Panorama',
    subtitleJa: '群青の空と街の灯が溶け合う瞬間',
    subtitleEn: 'Deep cobalt twilight above the glowing basin',
    durationSec: 25,
    startMinutes: 1090,
    baseTimeRate: 2.6,
    yawOffset: 5,
  },
  {
    id: 'yogo-twilight',
    target: 'yogo',
    ja: '余呉湖・夕凪の鏡面',
    en: 'Lake Yogo Twilight Mirror',
    subtitleJa: '鏡湖に映る残照と宵の明星',
    subtitleEn: 'Still mirror waters catching the last twilight ember',
    durationSec: 24,
    startMinutes: 1118,
    baseTimeRate: 2.4,
  },
  {
    id: 'campus-night',
    target: 'campus',
    ja: 'KUAS 京都太秦・夜の灯',
    en: 'KUAS Kyoto Uzumasa Evening',
    subtitleJa: '静かな夜の街に浮かぶ太秦キャンパス',
    subtitleEn: 'Uzumasa campus glowing in clear night air',
    durationSec: 24,
    startMinutes: 1175,
    baseTimeRate: 3.2,
  },
] as const;

void VIEWS;

/** Slow time progression smoothly around sunrise and sunset (~ -6 deg to +10 deg) to savor magic hour. */
export function cinemaTimeScale(sunAltDeg: number): number {
  if (!Number.isFinite(sunAltDeg)) return 1;
  const u = (sunAltDeg - 1.5) / 7.2;
  return 1 - 0.78 * Math.exp(-u * u);
}

function wrapMinutes(min: number): number {
  const m = min % 1440;
  return m < 0 ? m + 1440 : m;
}

export interface CinemaStepState {
  active: boolean;
  phase: CinemaPhase;
  cut: CinemaCut;
  index: number;
  fadeOpacity: number;
  minutes: number;
  switchCut: CinemaCut | null;
}

export function createCinemaController(cuts: readonly CinemaCut[] = CINEMA_CUTS) {
  let active = false;
  let phase: CinemaPhase = 'idle';
  let index = 0;
  let pendingTargetIndex: number | null = null;
  let fadeOpacity = 0;
  let fadeElapsed = 0;
  let playElapsed = 0;
  let holdElapsed = 0;
  let ready = false;
  let emittedSwitch = false;
  let minutes = cuts[0]?.startMinutes ?? 0;

  function wrappedIndex(raw: number): number {
    const n = cuts.length;
    if (n === 0) return 0;
    return ((Math.trunc(raw) % n) + n) % n;
  }

  function jumpBy(delta: number) {
    if (!active || cuts.length === 0) return;
    const base = phase === 'fading-out' && pendingTargetIndex !== null ? pendingTargetIndex : index;
    const targetIdx = wrappedIndex(base + delta);
    if (phase === 'loading-cut') {
      index = targetIdx;
      minutes = wrapMinutes(cuts[index].startMinutes);
      holdElapsed = 0;
      ready = false;
      emittedSwitch = false;
      return;
    }
    pendingTargetIndex = targetIdx;
    if (phase !== 'fading-out') {
      phase = 'fading-out';
      fadeElapsed = fadeOpacity * FADE_OUT_SEC;
    }
  }

  return {
    start(startIndex = 0) {
      if (cuts.length === 0) return;
      index = wrappedIndex(startIndex);
      active = true;
      phase = 'fading-in';
      fadeOpacity = 1;
      fadeElapsed = 0;
      playElapsed = 0;
      holdElapsed = 0;
      ready = true;
      emittedSwitch = false;
      pendingTargetIndex = null;
      minutes = wrapMinutes(cuts[index].startMinutes);
    },
    stop() {
      active = false;
      phase = 'idle';
      fadeOpacity = 0;
      fadeElapsed = 0;
      playElapsed = 0;
      holdElapsed = 0;
      ready = false;
      emittedSwitch = false;
      pendingTargetIndex = null;
    },
    next() {
      jumpBy(1);
    },
    prev() {
      jumpBy(-1);
    },
    notifyReady() {
      ready = true;
    },
    step(dtSec: number, sunAltDeg: number): CinemaStepState {
      const cut = cuts[index];
      if (!active || !cut) {
        return {
          active: false,
          phase: 'idle',
          cut,
          index,
          fadeOpacity: 0,
          minutes,
          switchCut: null,
        };
      }
      const dt = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;
      const scale = cinemaTimeScale(sunAltDeg);
      let switchCut: CinemaCut | null = null;

      if (phase === 'fading-in') {
        minutes = wrapMinutes(minutes + dt * cut.baseTimeRate * scale);
        fadeElapsed += dt;
        if (fadeElapsed >= FADE_IN_SEC) {
          fadeOpacity = 0;
          phase = 'playing';
          playElapsed = 0;
        } else {
          fadeOpacity = 1 - fadeElapsed / FADE_IN_SEC;
        }
      } else if (phase === 'playing') {
        minutes = wrapMinutes(minutes + dt * cut.baseTimeRate * scale);
        playElapsed += dt;
        if (playElapsed >= cut.durationSec) {
          pendingTargetIndex = wrappedIndex(index + 1);
          phase = 'fading-out';
          fadeElapsed = 0;
          fadeOpacity = 0;
        }
      } else if (phase === 'fading-out') {
        minutes = wrapMinutes(minutes + dt * cut.baseTimeRate * scale);
        fadeElapsed += dt;
        if (fadeElapsed >= FADE_OUT_SEC) {
          phase = 'loading-cut';
          fadeOpacity = 1;
          index = pendingTargetIndex ?? wrappedIndex(index + 1);
          pendingTargetIndex = null;
          minutes = wrapMinutes(cuts[index].startMinutes);
          holdElapsed = 0;
          ready = false;
          playElapsed = 0;
          emittedSwitch = true;
          switchCut = cuts[index];
        } else {
          fadeOpacity = fadeElapsed / FADE_OUT_SEC;
        }
      } else if (phase === 'loading-cut') {
        fadeOpacity = 1;
        if (!emittedSwitch) {
          emittedSwitch = true;
          switchCut = cuts[index];
        }
        holdElapsed += dt;
        if ((ready && holdElapsed >= MIN_HOLD_BLACK_SEC) || holdElapsed >= MAX_LOAD_WAIT_SEC) {
          phase = 'fading-in';
          fadeElapsed = 0;
        }
      }

      return {
        active,
        phase,
        cut: cuts[index],
        index,
        fadeOpacity,
        minutes,
        switchCut,
      };
    },
  };
}
