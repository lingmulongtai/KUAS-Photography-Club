import { toLocal } from '../scripts/hero/geo.ts';

export type PhotoVantageCategory = 'kyoto-official' | 'aviation' | 'scenic';

export interface PhotoVantageSpec {
  readonly id: string;
  readonly spotId: string;
  readonly ja: string;
  readonly en: string;
  readonly spotJa: string;
  readonly spotEn: string;
  readonly lat: number;
  readonly lon: number;
  /** Eye height above local terrain in metres. */
  readonly aglM: number;
  /** Clockwise compass bearing from North in degrees (0 = N, 90 = E, 180 = S, 270 = W). */
  readonly bearingDeg: number;
  /** Camera pitch in degrees (negative looks downward, positive upward). */
  readonly pitchDeg: number;
  /** Full-frame 35mm equivalent focal length in millimetres. */
  readonly focalMm: number;
  /** Visual ground reach of the 3D FOV cone in metres. */
  readonly rangeM: number;
  readonly category: PhotoVantageCategory;
  readonly creditJa: string;
  readonly creditEn: string;
  /** Verified external live-stream channel URL (loaded only when user opens it). */
  readonly liveUrl?: string;
  readonly liveLabelJa?: string;
  readonly liveLabelEn?: string;
}

/** Official Kyoto City Tourism Association 24h Live Camera channel. */
export const KYOTO_DMO_LIVE_CHANNEL_URL = 'https://www.youtube.com/@DMOKYOTO_Live';

/**
 * Curated photography vantages and official Kyoto livecam viewing cones.
 * Coordinates align with `src/data/spots.ts` and `src/scripts/hero/views.ts`.
 */
export const PHOTO_VANTAGES: readonly PhotoVantageSpec[] = Object.freeze([
  {
    id: 'dmo-arashiyama',
    spotId: 'arashiyama',
    ja: '渡月橋 北詰ライブ視点',
    en: 'Togetsukyo North Live Vantage',
    spotJa: '嵐山・渡月橋',
    spotEn: 'Arashiyama · Togetsukyo',
    lat: 35.0138,
    lon: 135.6778,
    aglM: 18,
    bearingDeg: 194,
    pitchDeg: -7,
    focalMm: 35,
    rangeM: 360,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'dmo-station',
    spotId: 'station',
    ja: '京都駅 中央口・京都タワー視点',
    en: 'Kyoto Station Plaza Vantage',
    spotJa: '京都駅',
    spotEn: 'Kyoto Station',
    lat: 34.9853,
    lon: 135.7589,
    aglM: 20,
    bearingDeg: 8,
    pitchDeg: 5,
    focalMm: 28,
    rangeM: 380,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'dmo-tower',
    spotId: 'tower',
    ja: '京都タワー 展望西望',
    en: 'Kyoto Tower Observatory West',
    spotJa: '京都タワー',
    spotEn: 'Kyoto Tower',
    lat: 34.9875572,
    lon: 135.7593223,
    aglM: 108,
    bearingDeg: 276,
    pitchDeg: -10,
    focalMm: 50,
    rangeM: 540,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'dmo-gion',
    spotId: 'gion',
    ja: '祇園・花見小路 ライブ視点',
    en: 'Gion · Hanamikoji Vantage',
    spotJa: '祇園',
    spotEn: 'Gion',
    lat: 35.0036,
    lon: 135.7751,
    aglM: 14,
    bearingDeg: 176,
    pitchDeg: -5,
    focalMm: 50,
    rangeM: 260,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'dmo-kiyomizu',
    spotId: 'kiyomizu',
    ja: '清水寺・ねねの道 西望',
    en: 'Kiyomizu-dera West Horizon',
    spotJa: '清水寺',
    spotEn: 'Kiyomizu-dera',
    lat: 34.9949,
    lon: 135.7848,
    aglM: 26,
    bearingDeg: 274,
    pitchDeg: -7,
    focalMm: 35,
    rangeM: 480,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'dmo-inari',
    spotId: 'inari',
    ja: '伏見稲荷・四ツ辻 夕方眺望',
    en: 'Fushimi Inari Yotsutsuji Outlook',
    spotJa: '伏見稲荷大社',
    spotEn: 'Fushimi Inari Taisha',
    lat: 34.9675,
    lon: 135.7768,
    aglM: 32,
    bearingDeg: 282,
    pitchDeg: -8,
    focalMm: 50,
    rangeM: 460,
    category: 'kyoto-official',
    creditJa: '京都市観光協会_Live配信',
    creditEn: 'Kyoto City Tourism Official Live',
    liveUrl: KYOTO_DMO_LIVE_CHANNEL_URL,
    liveLabelJa: '京都市観光協会 公式ライブ配信',
    liveLabelEn: 'Kyoto City Tourism Live Channel',
  },
  {
    id: 'scenic-yasaka',
    spotId: 'yasaka',
    ja: '八坂通り・法観寺（八坂の塔）',
    en: 'Yasaka-dori & Pagoda Approach',
    spotJa: '八坂の塔',
    spotEn: 'Yasaka Pagoda',
    lat: 34.9985,
    lon: 135.7772,
    aglM: 12,
    bearingDeg: 98,
    pitchDeg: 4,
    focalMm: 50,
    rangeM: 240,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プリセット',
    creditEn: 'KUAS Photo Club Vantage Preset',
  },
  {
    id: 'scenic-sanjo',
    spotId: 'sanjo',
    ja: '三条大橋・鴨川北望',
    en: 'Sanjo Bridge · Kamo River North',
    spotJa: '三条大橋',
    spotEn: 'Sanjo Bridge',
    lat: 35.0091,
    lon: 135.7724,
    aglM: 14,
    bearingDeg: 352,
    pitchDeg: -5,
    focalMm: 35,
    rangeM: 340,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プリセット',
    creditEn: 'KUAS Photo Club Vantage Preset',
  },
  {
    id: 'scenic-kinkaku',
    spotId: 'kinkaku',
    ja: '金閣寺 鏡湖池南岸',
    en: 'Kinkaku-ji Mirror Pond South',
    spotJa: '金閣寺',
    spotEn: 'Kinkaku-ji',
    lat: 35.0389,
    lon: 135.7289,
    aglM: 12,
    bearingDeg: 328,
    pitchDeg: -3,
    focalMm: 35,
    rangeM: 240,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プリセット',
    creditEn: 'KUAS Photo Club Vantage Preset',
  },
  {
    id: 'scenic-toji',
    spotId: 'toji',
    ja: '東寺 五重塔・瓢箪池',
    en: 'To-ji Five-Story Pagoda & Pond',
    spotJa: '東寺',
    spotEn: 'Toji',
    lat: 34.9809,
    lon: 135.7484,
    aglM: 14,
    bearingDeg: 222,
    pitchDeg: 5,
    focalMm: 35,
    rangeM: 280,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プリセット',
    creditEn: 'KUAS Photo Club Vantage Preset',
  },
  {
    id: 'scenic-kuas',
    spotId: 'kuas',
    ja: '太秦キャンパス 嵐山方面',
    en: 'KUAS Uzumasa toward Arashiyama',
    spotJa: '太秦キャンパス',
    spotEn: 'KUAS Uzumasa Campus',
    lat: 35.0099,
    lon: 135.7192,
    aglM: 24,
    bearingDeg: 278,
    pitchDeg: -6,
    focalMm: 35,
    rangeM: 380,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プリセット',
    creditEn: 'KUAS Photo Club Vantage Preset',
  },
  {
    id: 'aviation-itami',
    spotId: 'itami',
    ja: '伊丹空港 千里川土手 RWY32L',
    en: 'Itami RWY32L · Senrigawa Bank',
    spotJa: '伊丹空港',
    spotEn: 'Itami Airport',
    lat: 34.7734,
    lon: 135.4488,
    aglM: 10,
    bearingDeg: 322,
    pitchDeg: 4,
    focalMm: 24,
    rangeM: 420,
    category: 'aviation',
    creditJa: 'KUAS写真部 航空撮影プリセット',
    creditEn: 'KUAS Aviation Photo Preset',
  },
  {
    id: 'aviation-senrigawa',
    spotId: 'senrigawa',
    ja: '千里川土手 アプローチ真下',
    en: 'Senrigawa Final Approach',
    spotJa: '千里川土手',
    spotEn: 'Senrigawa Riverbank',
    lat: 34.7734,
    lon: 135.4488,
    aglM: 10,
    bearingDeg: 322,
    pitchDeg: 4,
    focalMm: 24,
    rangeM: 420,
    category: 'aviation',
    creditJa: 'KUAS写真部 航空撮影プリセット',
    creditEn: 'KUAS Aviation Photo Preset',
  },
  {
    id: 'scenic-rainbow',
    spotId: 'rainbowBridge',
    ja: 'お台場海浜公園・レインボーブリッジ',
    en: 'Odaiba Beach · Rainbow Bridge',
    spotJa: 'お台場・レインボーブリッジ',
    spotEn: 'Odaiba · Rainbow Bridge',
    lat: 35.6302,
    lon: 139.7764,
    aglM: 16,
    bearingDeg: 325,
    pitchDeg: -4,
    focalMm: 35,
    rangeM: 520,
    category: 'scenic',
    creditJa: 'KUAS写真部 夜景撮影プリセット',
    creditEn: 'KUAS Nightscape Photo Preset',
  },
]);

const VANTAGE_BY_SPOT = new Map<string, PhotoVantageSpec>(
  PHOTO_VANTAGES.map((v) => [v.spotId, v]),
);

const VIEW_TO_SPOT_ALIAS: Readonly<Record<string, string>> = Object.freeze({
  campus: 'kuas',
  togetsukyo: 'arashiyama',
  kyotoTower: 'tower',
  kyotoStation: 'station',
  inariRidge: 'inari',
  fushimiInari: 'inari',
  kinkakuji: 'kinkaku',
  kiyomizu: 'kiyomizu',
  yasaka: 'yasaka',
  gion: 'gion',
  sanjo: 'sanjo',
  toji: 'toji',
});

/** Look up a curated vantage or livecam specification by spot ID. */
export function findVantageForSpot(spotId: string | undefined | null): PhotoVantageSpec | null {
  if (!spotId) return null;
  const trimmed = spotId.startsWith('region-') ? spotId.slice(7) : spotId;
  return VANTAGE_BY_SPOT.get(trimmed) ?? VANTAGE_BY_SPOT.get(VIEW_TO_SPOT_ALIAS[trimmed] ?? '') ?? null;
}

/** Resolve a curated vantage for a hero view/destination ID (e.g. `campus`, `togetsukyo`, `region-senrigawa`). */
export function getVantageForView(viewId: string | undefined | null): PhotoVantageSpec | null {
  if (!viewId) return null;
  return findVantageForSpot(viewId);
}

/**
 * Resolve a 3D FOV cone vantage for any hovered map pin: returns the curated livecam/photo
 * vantage when available, or synthesizes a clean 35mm vantage looking across the landmark.
 */
export function resolvePinFovVantage(
  pin: {
    readonly id: string;
    readonly spotId?: string;
    readonly ja: string;
    readonly en: string;
    readonly lat: number;
    readonly lon: number;
    readonly above: number;
  },
  camWorldPos?: { readonly x: number; readonly z: number } | null,
): PhotoVantageSpec {
  const curated = findVantageForSpot(pin.spotId ?? pin.id);
  if (curated) return curated;
  const local = toLocal(pin.lat, pin.lon);
  let bearingDeg = 270;
  if (camWorldPos && Number.isFinite(camWorldPos.x) && Number.isFinite(camWorldPos.z)) {
    const dx = local.x - camWorldPos.x;
    const dz = local.z - camWorldPos.z;
    if (dx * dx + dz * dz > 16) {
      // Aim the synthetic cone away from the observer toward the skyline behind the pin.
      const rad = Math.atan2(dx, -dz);
      bearingDeg = ((rad * 180) / Math.PI + 360) % 360;
    }
  }
  return {
    id: `pin-${pin.id}`,
    spotId: pin.spotId ?? pin.id,
    ja: `${pin.ja} 撮影画角`,
    en: `${pin.en} Framing`,
    spotJa: pin.ja,
    spotEn: pin.en,
    lat: pin.lat,
    lon: pin.lon,
    aglM: Math.max(12, Math.min(85, Math.round(pin.above * 0.55))),
    bearingDeg: Math.round(bearingDeg),
    pitchDeg: -6,
    focalMm: 35,
    rangeM: 300,
    category: 'scenic',
    creditJa: 'KUAS写真部 撮影画角プレビュー',
    creditEn: 'KUAS Photo Framing Preview',
  };
}
