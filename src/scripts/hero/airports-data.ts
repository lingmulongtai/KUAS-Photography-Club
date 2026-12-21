import { M_PER_DEG_LAT, M_PER_DEG_LON, toLocal } from './geo.ts';

const RAD = Math.PI / 180;
const WGS84_A = 6378137;
const WGS84_E2 = 0.00669437999014;

/** True WGS84 metres per degree of longitude at latitude `latDeg`. */
export function metresPerDegLonAtLat(latDeg: number): number {
  const rad = latDeg * RAD;
  const s = Math.sin(rad);
  return (WGS84_A * RAD * Math.cos(rad)) / Math.sqrt(1 - WGS84_E2 * s * s);
}

/** True WGS84 metres per degree of latitude at latitude `latDeg`. */
export function metresPerDegLatAtLat(latDeg: number): number {
  const rad = latDeg * RAD;
  const s = Math.sin(rad);
  const denom = 1 - WGS84_E2 * s * s;
  return (WGS84_A * (1 - WGS84_E2) * RAD) / (denom * Math.sqrt(denom));
}

/** Metric scale factors converting Kyoto-local `(dx, dz)` into true metres at latitude `latDeg`. */
export function metricScaleAtLat(latDeg: number): { sx: number; sy: number } {
  return {
    sx: metresPerDegLonAtLat(latDeg) / M_PER_DEG_LON,
    sy: metresPerDegLatAtLat(latDeg) / M_PER_DEG_LAT,
  };
}

export type AirportId =
  | 'kix'
  | 'itami'
  | 'kobeAirport'
  | 'haneda'
  | 'narita'
  | 'newChitose'
  | 'sendai'
  | 'centrair'
  | 'hiroshima'
  | 'fukuoka'
  | 'naha';

export const KANSAI_AIRPORT_IDS: readonly AirportId[] = ['kix', 'itami', 'kobeAirport'] as const;

export function isKansaiAirport(id: AirportId): boolean {
  return id === 'kix' || id === 'itami' || id === 'kobeAirport';
}

export interface AirportMeta {
  id: AirportId;
  iata: string;
  icao: string;
  ja: string;
  en: string;
  region: string;
  lat: number;
  lon: number;
  defaultApproachRunwayId: string;
  offshore?: boolean;
}

/** Catalog of 11 major Japanese airports (3 Kansai + 8 nationwide streamed airports). */
export const AIRPORTS_CATALOG: readonly AirportMeta[] = [
  { id: 'kix', iata: 'KIX', icao: 'RJBB', ja: '関西国際空港', en: 'Kansai International Airport', region: 'Kansai', lat: 34.4336, lon: 135.2336, defaultApproachRunwayId: 'kix-06R', offshore: true },
  { id: 'itami', iata: 'ITM', icao: 'RJOO', ja: '大阪国際空港（伊丹）', en: 'Osaka International Airport (Itami)', region: 'Kansai', lat: 34.7855, lon: 135.4382, defaultApproachRunwayId: 'itm-32L' },
  { id: 'kobeAirport', iata: 'UKB', icao: 'RJBE', ja: '神戸空港', en: 'Kobe Airport', region: 'Kansai', lat: 34.6327, lon: 135.2239, defaultApproachRunwayId: 'ukb-09', offshore: true },
  { id: 'haneda', iata: 'HND', icao: 'RJTT', ja: '羽田空港', en: 'Tokyo Haneda Airport', region: 'Kanto', lat: 35.5494, lon: 139.7798, defaultApproachRunwayId: 'hnd-34L' },
  { id: 'narita', iata: 'NRT', icao: 'RJAA', ja: '成田国際空港', en: 'Narita International Airport', region: 'Kanto', lat: 35.7647, lon: 140.3863, defaultApproachRunwayId: 'nrt-34L' },
  { id: 'newChitose', iata: 'CTS', icao: 'RJCC', ja: '新千歳空港', en: 'New Chitose Airport', region: 'Hokkaido', lat: 42.7752, lon: 141.6923, defaultApproachRunwayId: 'cts-01L' },
  { id: 'sendai', iata: 'SDJ', icao: 'RJSS', ja: '仙台空港', en: 'Sendai Airport', region: 'Tohoku', lat: 38.1397, lon: 140.9170, defaultApproachRunwayId: 'sdj-27' },
  { id: 'centrair', iata: 'NGO', icao: 'RJGG', ja: '中部国際空港セントレア', en: 'Chubu Centrair International Airport', region: 'Chubu', lat: 34.8584, lon: 136.8054, defaultApproachRunwayId: 'ngo-36', offshore: true },
  { id: 'hiroshima', iata: 'HIJ', icao: 'RJOA', ja: '広島空港', en: 'Hiroshima Airport', region: 'Chugoku', lat: 34.4361, lon: 132.9194, defaultApproachRunwayId: 'hij-10' },
  { id: 'fukuoka', iata: 'FUK', icao: 'RJFF', ja: '福岡空港', en: 'Fukuoka Airport', region: 'Kyushu', lat: 33.5859, lon: 130.4506, defaultApproachRunwayId: 'fuk-16' },
  { id: 'naha', iata: 'OKA', icao: 'ROAH', ja: '那覇空港', en: 'Naha Airport', region: 'Okinawa', lat: 26.1958, lon: 127.6459, defaultApproachRunwayId: 'oka-36R' },
];

export interface RunwaySpec {
  id: string;
  airportId: AirportId;
  /** Start threshold (takeoff start / landing touchdown end) [lat, lon] */
  start: [number, number];
  /** Opposite end [lat, lon] */
  end: [number, number];
  width: number;
  /** Surface deck elevation above local ground(x,z) */
  deckOffset: number;
  /** True for offshore piers / reclaimed island runways requiring sea-level clearance & over-water approach piers. */
  offshore?: boolean;
}

/** Exact OSM/AIP surveyed runway endpoints shared between airports.ts, airliner-flight.ts, and aircraft-path.ts. */
export const AIRPORT_RUNWAYS: readonly RunwaySpec[] = [
  // 関西国際空港 (KIX) — Runway A (06R/24L, 3,500 m × 60 m, Island 1)
  { id: 'kix-06R', airportId: 'kix', start: [34.417345, 135.229217], end: [34.437214, 135.258831], width: 60, deckOffset: 0.45 },
  // 関西国際空港 (KIX) — Runway B (06L/24R, 4,000 m × 60 m, Island 2)
  { id: 'kix-06L', airportId: 'kix', start: [34.428534, 135.206151], end: [34.451260, 135.240003], width: 60, deckOffset: 0.45 },
  // 大阪国際空港・伊丹空港 (ITM) — Runway B (32L/14R, 3,000 m × 60 m — approach right over 千里川土手!)
  { id: 'itm-32L', airportId: 'itami', start: [34.771524, 135.452689], end: [34.791984, 135.427905], width: 60, deckOffset: 0.45 },
  // 大阪国際空港・伊丹空港 (ITM) — Runway A (32R/14L, 1,828 m × 45 m)
  { id: 'itm-32R', airportId: 'itami', start: [34.782468, 135.444188], end: [34.796630, 135.427021], width: 45, deckOffset: 0.45 },
  // 神戸空港 (UKB) — Runway 09/27 (2,500 m × 60 m)
  { id: 'ukb-09', airportId: 'kobeAirport', start: [34.631588, 135.209675], end: [34.633804, 135.238090], width: 60, deckOffset: 0.45 },

  // 羽田空港 (HND / RJTT) — 4 surveyed runways
  { id: 'hnd-34L', airportId: 'haneda', start: [35.53726, 139.77659], end: [35.56256, 139.76444], width: 60, deckOffset: 0.45 },
  { id: 'hnd-34R', airportId: 'haneda', start: [35.54168, 139.79458], end: [35.56699, 139.78244], width: 60, deckOffset: 0.45 },
  { id: 'hnd-05', airportId: 'haneda', start: [35.52452, 139.78668], end: [35.53641, 139.81041], width: 60, deckOffset: 0.45, offshore: true },
  { id: 'hnd-22', airportId: 'haneda', start: [35.56372, 139.79248], end: [35.55153, 139.76895], width: 60, deckOffset: 0.45 },

  // 成田国際空港 (NRT / RJAA) — 2 runways
  { id: 'nrt-34L', airportId: 'narita', start: [35.74957, 140.38873], end: [35.78349, 140.37360], width: 60, deckOffset: 0.45 },
  { id: 'nrt-34R', airportId: 'narita', start: [35.77406, 140.40219], end: [35.79530, 140.39273], width: 60, deckOffset: 0.45 },

  // 新千歳空港 (CTS / RJCC) — 2 parallel runways
  { id: 'cts-01L', airportId: 'newChitose', start: [42.76186, 141.69025], end: [42.78885, 141.69025], width: 60, deckOffset: 0.45 },
  { id: 'cts-01R', airportId: 'newChitose', start: [42.76186, 141.69395], end: [42.78885, 141.69395], width: 60, deckOffset: 0.45 },

  // 仙台空港 (SDJ / RJSS) — 2 crossing runways
  { id: 'sdj-27', airportId: 'sendai', start: [38.13972, 140.93448], end: [38.13972, 140.90028], width: 45, deckOffset: 0.45 },
  { id: 'sdj-12', airportId: 'sendai', start: [38.14305, 140.91638], end: [38.13708, 140.92775], width: 45, deckOffset: 0.45 },

  // 中部国際空港セントレア (NGO / RJGG) — 1 offshore island runway
  { id: 'ngo-36', airportId: 'centrair', start: [34.84272, 136.80539], end: [34.87421, 136.80539], width: 60, deckOffset: 0.45, offshore: true },

  // 広島空港 (HIJ / RJOA) — 1 hilltop plateau runway (331 m ASL)
  { id: 'hij-10', airportId: 'hiroshima', start: [34.43752, 132.90302], end: [34.43478, 132.93568], width: 60, deckOffset: 0.45 },

  // 福岡空港 (FUK / RJFF) — 1 iconic urban runway
  { id: 'fuk-16', airportId: 'fukuoka', start: [33.59779, 130.44544], end: [33.57395, 130.45579], width: 60, deckOffset: 0.45 },

  // 那覇空港 (OKA / ROAH) — 2 runways (including offshore reef Runway 2)
  { id: 'oka-36R', airportId: 'naha', start: [26.18238, 127.64615], end: [26.20944, 127.64565], width: 45, deckOffset: 0.45 },
  { id: 'oka-36L', airportId: 'naha', start: [26.18569, 127.63276], end: [26.21004, 127.63230], width: 60, deckOffset: 0.45, offshore: true },
];

export interface HelipadSpec {
  id: string;
  lat: number;
  lon: number;
  deckOffset: number;
}

export const HELIPADS: readonly HelipadSpec[] = [
  // Kobe Airport west heliport apron (Fire / Police / Coast Guard hub)
  { id: 'kobe-heli', lat: 34.6347, lon: 135.2148, deckOffset: 0.45 },
  // Itami south general aviation / hangar concrete apron
  { id: 'itami-heli', lat: 34.7834, lon: 135.4472, deckOffset: 0.45 },
  // Osaka Bay / Maishima-Yumeshima heliport
  { id: 'maishima-heli', lat: 34.6638, lon: 135.3948, deckOffset: 4.0 },
  // Kyoto / Fushimi heliport area
  { id: 'kyoto-heli', lat: 34.9385, lon: 135.7540, deckOffset: 1.0 },
];

export interface AtcTowerSpec {
  id: AirportId;
  lat: number;
  lon: number;
  height: number;
}

/** Surveyed ATC Control Tower sites across 11 major Japanese airports (tall glazed cabs + aerodrome beacons). */
export const ATC_TOWERS: readonly AtcTowerSpec[] = [
  { id: 'kix', lat: 34.43375, lon: 135.23775, height: 86 },
  { id: 'itami', lat: 34.78882, lon: 135.44359, height: 50 },
  { id: 'kobeAirport', lat: 34.63675, lon: 135.22590, height: 46 },
  { id: 'haneda', lat: 35.5494, lon: 139.7798, height: 116 },
  { id: 'narita', lat: 35.7647, lon: 140.3863, height: 87 },
  { id: 'newChitose', lat: 42.7752, lon: 141.6924, height: 65 },
  { id: 'sendai', lat: 38.1419, lon: 140.9197, height: 42 },
  { id: 'centrair', lat: 34.8584, lon: 136.8099, height: 87 },
  { id: 'hiroshima', lat: 34.4396, lon: 132.9194, height: 45 },
  { id: 'fukuoka', lat: 33.5859, lon: 130.4517, height: 52 },
  { id: 'naha', lat: 26.1958, lon: 127.6494, height: 52 },
];

const localXZ = (lat: number, lon: number) => {
  const p = toLocal(lat, lon);
  return [p.x, p.z] as const;
};

// Exact runway midpoint frames for fast procedural tree clearing (Kansai preserved verbatim)
const ITM_P0 = localXZ(34.771524, 135.452689);
const ITM_P1 = localXZ(34.791984, 135.427905);
const ITM_CX = (ITM_P0[0] + ITM_P1[0]) * 0.5;
const ITM_CZ = (ITM_P0[1] + ITM_P1[1]) * 0.5;
const ITM_LEN = Math.hypot(ITM_P1[0] - ITM_P0[0], ITM_P1[1] - ITM_P0[1]);
const ITM_UX = (ITM_P1[0] - ITM_P0[0]) / ITM_LEN;
const ITM_UZ = (ITM_P1[1] - ITM_P0[1]) / ITM_LEN;
const ITM_RX = -ITM_UZ;
const ITM_RZ = ITM_UX;

const KIX1_CENTER = localXZ(34.4273, 135.2440);
const KIX2_CENTER = localXZ(34.4399, 135.2231);
const UKB_CENTER = localXZ(34.6327, 135.2239);

const ATC_TOWER_LOCAL = ATC_TOWERS.map((t) => {
  const [x, z] = localXZ(t.lat, t.lon);
  const { sx, sy } = metricScaleAtLat(t.lat);
  return { x, z, sx, sy };
});

interface RunwayClearingObb {
  cx: number;
  cz: number;
  sx: number;
  sy: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  halfAlong: number;
  halfAcross: number;
}

interface AirportClearingCluster {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  obbs: RunwayClearingObb[];
}

// Precomputed OBB clearing envelopes with coarse AABB rejects for all 8 non-Kansai nationwide airports.
const NATIONWIDE_CLEARINGS: readonly AirportClearingCluster[] = (() => {
  const byAirport = new Map<AirportId, AirportClearingCluster>();
  for (const r of AIRPORT_RUNWAYS) {
    if (isKansaiAirport(r.airportId)) continue;
    const p0 = toLocal(r.start[0], r.start[1]);
    const p1 = toLocal(r.end[0], r.end[1]);
    const cx = (p0.x + p1.x) * 0.5;
    const cz = (p0.z + p1.z) * 0.5;
    const midLat = (r.start[0] + r.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    const dxM = (p1.x - p0.x) * sx;
    const dzM = (p1.z - p0.z) * sy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const ux = dxM / lenM;
    const uz = dzM / lenM;
    const rx = -uz;
    const rz = ux;
    const halfAlong = lenM * 0.5 + 260;
    const halfAcross = r.width * 0.5 + 240;

    const extX = (Math.abs(ux) * halfAlong + Math.abs(rx) * halfAcross) / sx;
    const extZ = (Math.abs(uz) * halfAlong + Math.abs(rz) * halfAcross) / sy;

    let cluster = byAirport.get(r.airportId);
    if (!cluster) {
      cluster = { minX: cx - extX, maxX: cx + extX, minZ: cz - extZ, maxZ: cz + extZ, obbs: [] };
      byAirport.set(r.airportId, cluster);
    } else {
      if (cx - extX < cluster.minX) cluster.minX = cx - extX;
      if (cx + extX > cluster.maxX) cluster.maxX = cx + extX;
      if (cz - extZ < cluster.minZ) cluster.minZ = cz - extZ;
      if (cz + extZ > cluster.maxZ) cluster.maxZ = cz + extZ;
    }
    cluster.obbs.push({ cx, cz, sx, sy, ux, uz, rx, rz, halfAlong, halfAcross });
  }
  return Array.from(byAirport.values());
})();

/** Keep procedural trees & MVT buildings off active airport runways, taxiways and aprons nationwide (all 11 airports). */
export function inAirportClearing(x: number, z: number): boolean {
  // Itami Airport (exact 32L/32R + terminal & maintenance aprons)
  {
    const dx = x - ITM_CX, dz = z - ITM_CZ;
    if (Math.abs(dx) < 2300 && Math.abs(dz) < 2300) {
      const along = dx * ITM_UX + dz * ITM_UZ;
      const across = dx * ITM_RX + dz * ITM_RZ;
      if (along > -1760 && along < 2160 && across > -220 && across < 780) return true;
    }
  }
  // KIX Islands 1 & 2
  for (const [c, aMin, aMax] of [[KIX1_CENTER, -1160, 340], [KIX2_CENTER, -520, 920]] as const) {
    const dx = x - c[0], dz = z - c[1];
    if (Math.abs(dx) < 3500 && Math.abs(dz) < 3500) {
      const along = dx * 0.78 - dz * 0.62;
      const across = dx * 0.62 + dz * 0.78;
      if (Math.abs(along) < 2450 && across > aMin && across < aMax) return true;
    }
  }
  // Kobe Airport island
  {
    const dx = x - UKB_CENTER[0], dz = z - UKB_CENTER[1];
    if (Math.abs(dx) < 1720 && dz > -720 && dz < 380) return true;
  }
  // Remaining 8 major Japanese airports (coarse AABB reject -> exact true-metric runway + apron OBBs)
  for (let i = 0; i < NATIONWIDE_CLEARINGS.length; i++) {
    const c = NATIONWIDE_CLEARINGS[i];
    if (x < c.minX || x > c.maxX || z < c.minZ || z > c.maxZ) continue;
    const obbs = c.obbs;
    for (let j = 0; j < obbs.length; j++) {
      const o = obbs[j];
      const mx = (x - o.cx) * o.sx;
      const mz = (z - o.cz) * o.sy;
      const along = mx * o.ux + mz * o.uz;
      if (Math.abs(along) > o.halfAlong) continue;
      const across = mx * o.rx + mz * o.rz;
      if (Math.abs(across) <= o.halfAcross) return true;
    }
  }
  return false;
}

/**
 * Mask only the narrow footprints of all 11 sculpted ATC control towers so all real surveyed
 * GSI/PLATEAU/MVT airport terminals, finger piers, stations and hangars render intact at exact positions.
 */
export function inAirportBuildingMask(x: number, z: number): boolean {
  for (let i = 0; i < ATC_TOWER_LOCAL.length; i++) {
    const t = ATC_TOWER_LOCAL[i];
    const dx = (x - t.x) * t.sx;
    const dz = (z - t.z) * t.sy;
    if (dx * dx + dz * dz < 24 * 24) return true;
  }
  return false;
}
