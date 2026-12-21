import { toLocal } from './geo.ts';
import { SPOTS } from '../../data/spots.ts';
import { EXTRA_LANDMARKS, NATIONWIDE_LANDMARKS, REGIONAL_PLACES } from './views.ts';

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
  /** Optional JIS prefecture code fallback for coastal/over-water spots (e.g. Rainbow Bridge). */
  pref?: string;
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
  ...NATIONWIDE_LANDMARKS.map((m): NamedPlace => {
    const loc = toLocal(m.lat, m.lon);
    return { id: m.id, ja: m.ja, en: m.en, x: loc.x, z: loc.z, rank: 1, pref: m.pref };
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

function ringBbox(ring: Float32Array): [number, number, number, number] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i];
    const z = ring[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return [minX, minZ, maxX, maxZ];
}

function boxesOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  return a[2] >= b[0] && a[0] <= b[2] && a[3] >= b[1] && a[1] <= b[3];
}

function mergeLakesWithoutDuplicateOverlap(
  primaryLakes: readonly Float32Array[],
  extraLakes: readonly Float32Array[],
): Float32Array[] {
  if (primaryLakes.length === 0) return [...extraLakes];
  if (extraLakes.length === 0) return [...primaryLakes];
  const primaryBoxes = primaryLakes.map(ringBbox);
  const keptExtra = extraLakes.filter((ring) => {
    const box = ringBbox(ring);
    return !primaryBoxes.some((pb) => boxesOverlap(box, pb));
  });
  return [...primaryLakes, ...keptExtra];
}

function mergePrefectureLayers(
  kansaiPrefs: readonly DecodedRegion[],
  japanPrefs: readonly DecodedRegion[],
): DecodedRegion[] {
  const kansaiByCode = new Map(kansaiPrefs.map((p) => [p.code, p]));
  const merged: DecodedRegion[] = [];
  const seen = new Set<string>();
  for (const jpPref of japanPrefs) {
    merged.push(kansaiByCode.get(jpPref.code) ?? jpPref);
    seen.add(jpPref.code);
  }
  for (const kPref of kansaiPrefs) {
    if (!seen.has(kPref.code)) merged.push(kPref);
  }
  return merged;
}

/**
 * Merge fine Kansai minimap data (215 municipalities + fine rivers/lakes) with nationwide
 * 47-prefecture Japan minimap data so both local/regional Kansai precision and nationwide
 * coverage work seamlessly together without duplicate Lake Biwa evenodd cancellation.
 */
export function mergeMinimapData(
  kansai: MinimapData | null,
  japan: MinimapData | null,
): MinimapData | null {
  if (!kansai && !japan) return null;
  if (!kansai) return japan;
  if (!japan) return kansai;

  const prefectures = mergePrefectureLayers(kansai.prefectures, japan.prefectures);
  const muniCodes = new Set(kansai.municipalities.map((m) => m.code));
  const municipalities = [
    ...kansai.municipalities,
    ...japan.municipalities.filter((m) => !muniCodes.has(m.code)),
  ];
  const lakes = mergeLakesWithoutDuplicateOverlap(kansai.lakes, japan.lakes);
  const rivers = [...kansai.rivers, ...japan.rivers];
  const prefByCode = new Map(prefectures.map((p) => [p.code, p]));

  let fine: MinimapLodGeometry | null = null;
  if (kansai.fine || japan.fine) {
    const fineKansaiPrefs = kansai.fine?.prefectures ?? kansai.prefectures;
    const fineJapanPrefs = japan.fine?.prefectures ?? japan.prefectures;
    const fineKansaiMunis = kansai.fine?.municipalities ?? kansai.municipalities;
    const fineJapanMunis = japan.fine?.municipalities ?? japan.municipalities;
    const fineMuniCodes = new Set(fineKansaiMunis.map((m) => m.code));
    const fineKansaiLakes = kansai.fine?.lakes ?? kansai.lakes;
    const fineJapanLakes = japan.fine?.lakes ?? japan.lakes;
    fine = {
      prefectures: mergePrefectureLayers(fineKansaiPrefs, fineJapanPrefs),
      municipalities: [
        ...fineKansaiMunis,
        ...fineJapanMunis.filter((m) => !fineMuniCodes.has(m.code)),
      ],
      lakes: mergeLakesWithoutDuplicateOverlap(fineKansaiLakes, fineJapanLakes),
      rivers: [...(kansai.fine?.rivers ?? kansai.rivers), ...(japan.fine?.rivers ?? japan.rivers)],
    };
  }

  const bounds: [number, number, number, number] = [
    Math.min(kansai.bounds[0], japan.bounds[0]),
    Math.min(kansai.bounds[1], japan.bounds[1]),
    Math.max(kansai.bounds[2], japan.bounds[2]),
    Math.max(kansai.bounds[3], japan.bounds[3]),
  ];

  return {
    bounds,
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
    const spotPref = pref ?? (nearestSpot.pref && data ? data.prefByCode.get(nearestSpot.pref) ?? null : null);
    return {
      primary: nearestSpot[lang],
      secondary: muni ? muni[lang] : spotPref ? spotPref[lang] : '',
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
