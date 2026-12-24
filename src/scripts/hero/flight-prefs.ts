import type { AirportId } from './airports-data.ts';

/** Allowed bird-flight speed slider range and default value. */
export const BIRD_SPEED_MIN = 0.5;
export const BIRD_SPEED_MAX = 3.0;
export const BIRD_SPEED_DEFAULT = 1.0;

/** Clamp and sanitize the persisted bird-flight speed slider value to [0.5, 3.0]. */
export function clampBirdSpeed(value: number): number {
  if (!Number.isFinite(value)) return BIRD_SPEED_DEFAULT;
  return Math.max(BIRD_SPEED_MIN, Math.min(BIRD_SPEED_MAX, value));
}

export interface ScenicFlightPlanPreset {
  id: string;
  originCode: string;
  originAirportId: AirportId;
  destCode: string;
  destAirportId: AirportId;
  destRunwayId: string;
  nameJa: string;
  nameEn: string;
  highlightJa: string;
  highlightEn: string;
  cruiseAltM: number;
  approxDistanceKm: number;
}

/** Curated scenic cross-Japan airliner cruise routes connecting Japan's signature hubs. */
export const SCENIC_FLIGHT_PLANS: readonly ScenicFlightPlanPreset[] = [
  {
    id: 'hnd-itm',
    originCode: 'HND',
    originAirportId: 'haneda',
    destCode: 'ITM',
    destAirportId: 'itami',
    destRunwayId: 'itm-32L',
    nameJa: '羽田 → 伊丹（富士山ルート）',
    nameEn: 'HND → ITM (Via Mt. Fuji)',
    highlightJa: '東京湾・富士山・伊勢湾・千里川ファイナル',
    highlightEn: 'Tokyo Bay, Mt. Fuji, Ise Bay & Senrigawa Final',
    cruiseAltM: 8500,
    approxDistanceKm: 400,
  },
  {
    id: 'hnd-cts',
    originCode: 'HND',
    originAirportId: 'haneda',
    destCode: 'CTS',
    destAirportId: 'newChitose',
    destRunwayId: 'cts-01L',
    nameJa: '羽田 → 新千歳（北の大地ルート）',
    nameEn: 'HND → CTS (Northern Skyway)',
    highlightJa: '関東平野・東北脊梁山脈・津軽海峡・石狩平野',
    highlightEn: 'Kanto Plain, Tohoku Ridge, Tsugaru Strait & Hokkaido',
    cruiseAltM: 10400,
    approxDistanceKm: 820,
  },
  {
    id: 'itm-oka',
    originCode: 'ITM',
    originAirportId: 'itami',
    destCode: 'OKA',
    destAirportId: 'naha',
    destRunwayId: 'oka-36R',
    nameJa: '伊丹 → 那覇（南西諸島クルーズ）',
    nameEn: 'ITM → OKA (Okinawa Island Hop)',
    highlightJa: '大阪湾・紀伊半島・薩南諸島・エメラルドの海',
    highlightEn: 'Osaka Bay, Ryukyu Islands & Emerald Coral Reefs',
    cruiseAltM: 10700,
    approxDistanceKm: 1210,
  },
  {
    id: 'kix-fuk',
    originCode: 'KIX',
    originAirportId: 'kix',
    destCode: 'FUK',
    destAirportId: 'fukuoka',
    destRunwayId: 'fuk-16',
    nameJa: '関西 → 福岡（瀬戸内海クルーズ）',
    nameEn: 'KIX → FUK (Seto Inland Sea)',
    highlightJa: '明石海峡・瀬戸内多島美・関門海峡・博多湾アプローチ',
    highlightEn: 'Seto Inland Sea Islands, Kanmon Strait & Hakata Bay',
    cruiseAltM: 8500,
    approxDistanceKm: 450,
  },
  {
    id: 'hnd-oka',
    originCode: 'HND',
    originAirportId: 'haneda',
    destCode: 'OKA',
    destAirportId: 'naha',
    destRunwayId: 'oka-36R',
    nameJa: '羽田 → 那覇（太平洋ロングクルーズ）',
    nameEn: 'HND → OKA (Pacific Long-Haul)',
    highlightJa: '相模湾・紀伊半島・黒潮・沖縄本島アプローチ',
    highlightEn: 'Sagami Bay, Kuroshio Pacific & Okinawa Final',
    cruiseAltM: 11000,
    approxDistanceKm: 1550,
  },
  {
    id: 'ngo-cts',
    originCode: 'NGO',
    originAirportId: 'centrair',
    destCode: 'CTS',
    destAirportId: 'newChitose',
    destRunwayId: 'cts-01L',
    nameJa: '中部 → 新千歳（日本アルプス縦断）',
    nameEn: 'NGO → CTS (Japanese Alps to Hokkaido)',
    highlightJa: '伊勢湾・北アルプス・日本海・津軽海峡',
    highlightEn: 'Ise Bay, Japanese Alps, Sea of Japan & Hokkaido',
    cruiseAltM: 10400,
    approxDistanceKm: 950,
  },
];
