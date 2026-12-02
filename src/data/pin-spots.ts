import { SPOTS } from './spots.ts';
import { MAP_PLACES } from './kansai-outings.ts';

/** Extra regional landmarks defined in views.ts, mirrored here so Node tests avoid WebGL/map imports. */
export const EXTRA_LANDMARK_IDS = [
  'hikone',
  'yogo',
  'hiei',
  'todaiji',
  'kasuga',
  'heijoPalace',
  'kix',
  'itami',
  'kobeAirport',
  'osakaStation',
  'usj',
  'abenoHarukas',
  'umedaSky',
  'tsutenkaku',
] as const;

export const EXTRA_LANDMARK_DEFS: readonly { id: (typeof EXTRA_LANDMARK_IDS)[number]; ja: string; en: string }[] = [
  { id: 'hikone', ja: '彦根城', en: 'Hikone Castle' },
  { id: 'yogo', ja: '余呉湖', en: 'Lake Yogo' },
  { id: 'hiei', ja: '比叡山', en: 'Mt. Hiei' },
  { id: 'todaiji', ja: '東大寺', en: 'Todai-ji' },
  { id: 'kasuga', ja: '春日大社', en: 'Kasuga Taisha' },
  { id: 'heijoPalace', ja: '平城宮跡', en: 'Heijo Palace Site' },
  { id: 'kix', ja: '関西国際空港', en: 'Kansai International Airport' },
  { id: 'itami', ja: '伊丹空港（大阪国際空港）', en: 'Itami Airport (Osaka Intl)' },
  { id: 'kobeAirport', ja: '神戸空港', en: 'Kobe Airport' },
  { id: 'osakaStation', ja: '大阪駅・梅田', en: 'Osaka Station · Umeda' },
  { id: 'usj', ja: 'ユニバーサル・スタジオ・ジャパン', en: 'Universal Studios Japan' },
  { id: 'abenoHarukas', ja: 'あべのハルカス', en: 'Abeno Harukas' },
  { id: 'umedaSky', ja: '梅田スカイビル', en: 'Umeda Sky Building' },
  { id: 'tsutenkaku', ja: '通天閣', en: 'Tsutenkaku' },
];

const ALL_IDS = Array.from(
  new Set([
    ...SPOTS.map((s) => s.id),
    ...MAP_PLACES.map((p) => p.id),
    ...EXTRA_LANDMARK_IDS,
  ]),
);

export type PinSpotId =
  | (typeof SPOTS)[number]['id']
  | (typeof MAP_PLACES)[number]['id']
  | (typeof EXTRA_LANDMARK_IDS)[number];

/** Every 3D map pin ID accepted in trip frontmatter (`spot`) and per-photo overrides (`photos[].spot`). */
export const PIN_SPOT_IDS = ALL_IDS as [PinSpotId, ...PinSpotId[]];

export interface PinPlace {
  id: PinSpotId;
  ja: string;
  en: string;
}

/** Deduplicated metadata for every 3D map pin so every pin can serve a spot gallery page. */
export const ALL_PIN_PLACES: PinPlace[] = (() => {
  const byId = new Map<PinSpotId, PinPlace>();
  for (const p of [...SPOTS, ...MAP_PLACES, ...EXTRA_LANDMARK_DEFS]) {
    if (!byId.has(p.id)) byId.set(p.id, { id: p.id, ja: p.ja, en: p.en });
  }
  return [...byId.values()];
})();
