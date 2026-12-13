import { toLocal } from './geo.ts';
import { SPOTS } from '../../data/spots.ts';
import { EXTRA_LANDMARKS, REGIONAL_PLACES } from './views.ts';

export type MinimapLang = 'ja' | 'en';

export interface MinimapRawRegion {
  code: string;
  ja: string;
  en: string;
  rings: number[][];
}

export interface MinimapRawMunicipality extends MinimapRawRegion {
  pref: string;
}

export interface MinimapRawFineData {
  scale?: number;
  prefectures?: Record<string, number[][]>;
  municipalities?: Record<string, number[][]>;
  water?: {
    lakes?: number[][];
    rivers?: number[][];
  };
}

export interface MinimapRawData {
  version: number;
  scale?: number;
  bounds: [number, number, number, number];
  prefectures: MinimapRawRegion[];
  municipalities: MinimapRawMunicipality[];
  water: {
    lakes: number[][];
    rivers: number[][];
  };
  fine?: MinimapRawFineData;
}

export interface DecodedRegion {
  code: string;
  ja: string;
  en: string;
  bbox: [number, number, number, number];
  rings: Float32Array[];
}

export interface DecodedMunicipality extends DecodedRegion {
  pref: string;
}

export interface MinimapLodGeometry {
  prefectures: DecodedRegion[];
  municipalities: DecodedMunicipality[];
  lakes: Float32Array[];
  rivers: Float32Array[];
}

export interface MinimapData extends MinimapLodGeometry {
  bounds: [number, number, number, number];
  prefByCode: Map<string, DecodedRegion>;
  fine: MinimapLodGeometry | null;
}

export interface NamedPlace {
  id: string;
  ja: string;
  en: string;
  x: number;
  z: number;
  rank: number;
}

export interface PlaceLabel {
  primary: string;
  secondary: string;
  kind: 'spot' | 'municipality' | 'prefecture' | 'none';
}

export const DEFAULT_SPOT_RADIUS_M = 1500;

/** Concise regional names matching labels.ts so minimap headings stay crisp and consistent. */
const REGIONAL_SHORT_NAME: Record<string, { rank: number; ja?: string; en?: string }> = {
  'biwako-fireworks': { rank: 1, ja: '大津港・びわ湖', en: 'Otsu Port · Lake Biwa' },
  setagawa: { rank: 2, ja: '瀬田の唐橋', en: 'Seta-no-Karahashi' },
  'biwa-museum': { rank: 2 },
  mizunomori: { rank: 3, ja: 'みずの森', en: 'Mizunomori Garden' },
  miyagahama: { rank: 2, ja: '近江八幡', en: 'Ohmi-Hachiman' },
  'kawabe-forest': { rank: 2 },
  'shina-kogan': { rank: 2, ja: '湖岸緑地 志那1', en: 'Shina-1 Lakeshore' },
  'nagisa-park': { rank: 2, ja: '第1なぎさ公園', en: 'Nagisa Park' },
  'moriyama-station': { rank: 3, ja: '守山駅', en: 'Moriyama Sta.' },
  'kusatsu-station': { rank: 2, ja: '草津駅', en: 'Kusatsu Sta.' },
  'otsu-kiryu': { rank: 3, ja: '大津・桐生', en: 'Kiryu · Otsu' },
  'osaka-castle': { rank: 1 },
  'expo-2025': { rank: 1, ja: '大阪・関西万博', en: 'Expo 2025 · Yumeshima' },
  nakanoshima: { rank: 2 },
  tennoji: { rank: 2 },
  senrigawa: { rank: 2 },
  minoh: { rank: 2 },
  'nara-park': { rank: 1, ja: '奈良公園', en: 'Nara Park' },
  wakakusa: { rank: 2 },
  ikoma: { rank: 2 },
  meriken: { rank: 1, ja: 'メリケンパーク', en: 'Kobe · Meriken Park' },
  nankinmachi: { rank: 2, ja: '南京町', en: 'Nankinmachi' },
  maya: { rank: 2, ja: '摩耶山', en: 'Mt. Maya' },
  aquarium: { rank: 2 },
  botanical: { rank: 2 },
  nanzenji: { rank: 2, ja: '南禅寺', en: 'Nanzen-ji' },
  eikando: { rank: 3, ja: '永観堂', en: 'Eikan-do' },
  shogunzuka: { rank: 2, ja: '将軍塚', en: 'Shogunzuka' },
  shimogamo: { rank: 2 },
  delta: { rank: 3 },
  'old-office': { rank: 3, en: 'Old Kyoto Pref. Office' },
  daikakuji: { rank: 2 },
  hirosawa: { rank: 3 },
  hozukyo: { rank: 2 },
  sagano: { rank: 3, ja: 'トロッコ保津峡', en: 'Torokko Hozukyo' },
  kifune: { rank: 2, ja: '貴船', en: 'Kifune' },
  kurama: { rank: 2, ja: '鞍馬寺', en: 'Kurama-dera' },
  daikichiyama: { rank: 3, ja: '大吉山展望台', en: 'Daikichiyama' },
};

/** All named spots/landmarks in hero local metres, sourced directly from SPOTS, REGIONAL_PLACES & EXTRA_LANDMARKS. */
export const NAMED_PLACES: readonly NamedPlace[] = [
  ...SPOTS.map((s): NamedPlace => {
    const p = toLocal(s.lat, s.lon);
    return { id: s.id, ja: s.ja, en: s.en, x: p.x, z: p.z, rank: s.rank };
  }),
  ...REGIONAL_PLACES.map((p): NamedPlace => {
    const loc = toLocal(p.lat, p.lon);
    const short = REGIONAL_SHORT_NAME[p.id];
    return {
      id: `region-${p.id}`,
      ja: short?.ja ?? p.ja,
      en: short?.en ?? p.en,
      x: loc.x,
      z: loc.z,
      rank: short?.rank ?? 2,
    };
  }),
  ...EXTRA_LANDMARKS.map((m): NamedPlace => {
    const loc = toLocal(m.lat, m.lon);
    return { id: m.id, ja: m.ja, en: m.en, x: loc.x, z: loc.z, rank: 1 };
  }),
];

/** Decode a delta-encoded ring `[x0, z0, dx1, dz1, ...]` into local-metre coordinates. */
export function decodeRing(encoded: readonly number[], scale = 50): Float32Array {
  const out = new Float32Array(encoded.length);
  let x = 0;
  let z = 0;
  for (let i = 0; i < encoded.length; i += 2) {
    x += encoded[i];
    z += encoded[i + 1];
    out[i] = x * scale;
    out[i + 1] = z * scale;
  }
  return out;
}

function computeRingsBbox(rings: readonly Float32Array[]): [number, number, number, number] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const r of rings) {
    for (let i = 0; i < r.length; i += 2) {
      const x = r[i];
      const z = r[i + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  return [minX, minZ, maxX, maxZ];
}

export function decodeMinimapData(raw: MinimapRawData): MinimapData {
  const scale = raw.scale ?? 50;
  const prefectures: DecodedRegion[] = raw.prefectures.map((p) => {
    const rings = p.rings.map((r) => decodeRing(r, scale));
    return { code: p.code, ja: p.ja, en: p.en, bbox: computeRingsBbox(rings), rings };
  });
  const municipalities: DecodedMunicipality[] = (raw.municipalities ?? []).map((m) => {
    const rings = m.rings.map((r) => decodeRing(r, scale));
    return { code: m.code, pref: m.pref, ja: m.ja, en: m.en, bbox: computeRingsBbox(rings), rings };
  });
  const lakes = (raw.water?.lakes ?? []).map((r) => decodeRing(r, scale));
  const rivers = (raw.water?.rivers ?? []).map((r) => decodeRing(r, scale));
  const prefByCode = new Map(prefectures.map((p) => [p.code, p]));

  let fine: MinimapLodGeometry | null = null;
  if (raw.fine) {
    const fineScale = raw.fine.scale ?? 25;
    const finePrefMap = raw.fine.prefectures ?? {};
    const fineMuniMap = raw.fine.municipalities ?? {};
    const finePrefectures: DecodedRegion[] = prefectures.map((p) => {
      const encoded = finePrefMap[p.code];
      if (!encoded?.length) return p;
      const rings = encoded.map((r) => decodeRing(r, fineScale));
      return { code: p.code, ja: p.ja, en: p.en, bbox: computeRingsBbox(rings), rings };
    });
    const fineMunicipalities: DecodedMunicipality[] = municipalities.map((m) => {
      const encoded = fineMuniMap[m.code];
      if (!encoded?.length) return m;
      const rings = encoded.map((r) => decodeRing(r, fineScale));
      return { code: m.code, pref: m.pref, ja: m.ja, en: m.en, bbox: computeRingsBbox(rings), rings };
    });
    const fineLakes = raw.fine.water?.lakes
      ? raw.fine.water.lakes.map((r) => decodeRing(r, fineScale))
      : lakes;
    const fineRivers = raw.fine.water?.rivers
      ? raw.fine.water.rivers.map((r) => decodeRing(r, fineScale))
      : rivers;
    fine = {
      prefectures: finePrefectures,
      municipalities: fineMunicipalities,
      lakes: fineLakes,
      rivers: fineRivers,
    };
  }

  return {
    bounds: raw.bounds,
    prefectures,
    municipalities,
    lakes,
    rivers,
    prefByCode,
    fine,
  };
}

/** Ray-casting point-in-polygon check on a flat `[x0, z0, x1, z1, ...]` ring. */
export function pointInRing(x: number, z: number, ring: ArrayLike<number>): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = ring[i];
    const zi = ring[i + 1];
    const xj = ring[j];
    const zj = ring[j + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Find the first polygon region containing `(x, z)` using bounding-box pre-filtering. */
export function findRegionAt<T extends { bbox: readonly [number, number, number, number]; rings: readonly ArrayLike<number>[] }>(
  x: number,
  z: number,
  regions: readonly T[],
): T | null {
  for (const region of regions) {
    const [minX, minZ, maxX, maxZ] = region.bbox;
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
    for (const ring of region.rings) {
      if (pointInRing(x, z, ring)) return region;
    }
  }
  return null;
}

/**
 * Resolve the primary (large) and secondary (small) place labels for a position `(x, z)` in local metres.
 *
 * Priority:
 * 1. Nearest named spot within `spotRadiusM` (default 1.5 km) as primary, municipality (or prefecture) as secondary.
 * 2. Containing municipality as primary, city/prefecture as secondary.
 * 3. Containing prefecture as primary, empty secondary.
 */
export function resolvePlaceName(
  x: number,
  z: number,
  data: MinimapData | null,
  lang: MinimapLang,
  opts?: { places?: readonly NamedPlace[]; spotRadiusM?: number },
): PlaceLabel {
  const places = opts?.places ?? NAMED_PLACES;
  const maxDist = opts?.spotRadiusM ?? DEFAULT_SPOT_RADIUS_M;
  const maxDistSq = maxDist * maxDist;

  let nearestSpot: NamedPlace | null = null;
  let nearestDistSq = maxDistSq;
  for (const place of places) {
    const dx = place.x - x;
    const dz = place.z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 <= nearestDistSq) {
      if (
        !nearestSpot ||
        d2 < nearestDistSq - 1e-6 ||
        (Math.abs(d2 - nearestDistSq) <= 1e-6 && place.rank < nearestSpot.rank)
      ) {
        nearestSpot = place;
        nearestDistSq = d2;
      }
    }
  }

  const muniList = data ? (data.municipalities.length > 0 ? (data.fine?.municipalities ?? data.municipalities) : []) : [];
  const prefList = data ? (data.prefectures.length > 0 ? (data.fine?.prefectures ?? data.prefectures) : []) : [];
  const muni = muniList.length > 0 ? findRegionAt(x, z, muniList) : null;
  const pref = data
    ? (muni ? data.prefByCode.get(muni.pref) ?? null : findRegionAt(x, z, prefList))
    : null;

  if (nearestSpot) {
    return {
      primary: nearestSpot[lang],
      secondary: muni ? muni[lang] : pref ? pref[lang] : '',
      kind: 'spot',
    };
  }

  if (muni) {
    const secondary = muni.code.startsWith('261')
      ? lang === 'en'
        ? 'Kyoto'
        : '京都市'
      : pref
        ? pref[lang]
        : '';
    return {
      primary: muni[lang],
      secondary,
      kind: 'municipality',
    };
  }

  if (pref) {
    return {
      primary: pref[lang],
      secondary: '',
      kind: 'prefecture',
    };
  }

  return { primary: '', secondary: '', kind: 'none' };
}
