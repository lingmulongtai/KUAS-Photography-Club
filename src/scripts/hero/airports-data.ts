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
  /** Surveyed AIP aerodrome field elevation (m ASL). */
  elevationM: number;
  defaultApproachRunwayId: string;
  offshore?: boolean;
}

/** Catalog of 11 major Japanese airports (3 Kansai + 8 nationwide streamed airports). */
export const AIRPORTS_CATALOG: readonly AirportMeta[] = [
  { id: 'kix', iata: 'KIX', icao: 'RJBB', ja: '関西国際空港', en: 'Kansai International Airport', region: 'Kansai', lat: 34.4336, lon: 135.2336, elevationM: 5, defaultApproachRunwayId: 'kix-06R', offshore: true },
  { id: 'itami', iata: 'ITM', icao: 'RJOO', ja: '大阪国際空港（伊丹）', en: 'Osaka International Airport (Itami)', region: 'Kansai', lat: 34.7855, lon: 135.4382, elevationM: 12, defaultApproachRunwayId: 'itm-32L' },
  { id: 'kobeAirport', iata: 'UKB', icao: 'RJBE', ja: '神戸空港', en: 'Kobe Airport', region: 'Kansai', lat: 34.6327, lon: 135.2239, elevationM: 5, defaultApproachRunwayId: 'ukb-09', offshore: true },
  { id: 'haneda', iata: 'HND', icao: 'RJTT', ja: '羽田空港', en: 'Tokyo Haneda Airport', region: 'Kanto', lat: 35.5494, lon: 139.7798, elevationM: 6, defaultApproachRunwayId: 'hnd-34L' },
  { id: 'narita', iata: 'NRT', icao: 'RJAA', ja: '成田国際空港', en: 'Narita International Airport', region: 'Kanto', lat: 35.7647, lon: 140.3863, elevationM: 43, defaultApproachRunwayId: 'nrt-34L' },
  { id: 'newChitose', iata: 'CTS', icao: 'RJCC', ja: '新千歳空港', en: 'New Chitose Airport', region: 'Hokkaido', lat: 42.7752, lon: 141.6923, elevationM: 25, defaultApproachRunwayId: 'cts-01L' },
  { id: 'sendai', iata: 'SDJ', icao: 'RJSS', ja: '仙台空港', en: 'Sendai Airport', region: 'Tohoku', lat: 38.1397, lon: 140.9170, elevationM: 2, defaultApproachRunwayId: 'sdj-27' },
  { id: 'centrair', iata: 'NGO', icao: 'RJGG', ja: '中部国際空港セントレア', en: 'Chubu Centrair International Airport', region: 'Chubu', lat: 34.8584, lon: 136.8054, elevationM: 5, defaultApproachRunwayId: 'ngo-36', offshore: true },
  { id: 'hiroshima', iata: 'HIJ', icao: 'RJOA', ja: '広島空港', en: 'Hiroshima Airport', region: 'Chugoku', lat: 34.4361, lon: 132.9194, elevationM: 331, defaultApproachRunwayId: 'hij-10' },
  { id: 'fukuoka', iata: 'FUK', icao: 'RJFF', ja: '福岡空港', en: 'Fukuoka Airport', region: 'Kyushu', lat: 33.5859, lon: 130.4506, elevationM: 9, defaultApproachRunwayId: 'fuk-16' },
  { id: 'naha', iata: 'OKA', icao: 'ROAH', ja: '那覇空港', en: 'Naha Airport', region: 'Okinawa', lat: 26.1958, lon: 127.6459, elevationM: 4, defaultApproachRunwayId: 'oka-36R' },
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

export interface RunwayClearingObb {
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

export interface AirportTerminalSpec {
  airportId: AirportId;
  /** Concourse architectural profile: curved multi-wing hub vs sleek linear concourse. */
  style: 'curved' | 'linear';
  /** Total concourse span along the apron (m). */
  concourseLengthM: number;
  /** Terminal concourse building depth across the apron (m). */
  concourseDepthM: number;
  /** Main glazed concourse roofline height (m). */
  concourseHeightM: number;
  /** Number of glazed boarding jetbridge fingers protruding airside. */
  jetbridgeCount: number;
  /** Number of corrugated steel maintenance hangars flanking the apron. */
  hangarCount: number;
  /** Optional shift along the airport's default runway direction (m). */
  alongOffsetM?: number;
  /** Optional shift perpendicular to the default runway along `taxiSide` (m; positive moves away from runway). */
  acrossOffsetM?: number;
  /** Optional explicit terminal/taxiway side (`1` = +r, `-1` = -r of the default runway). */
  taxiSideOverride?: 1 | -1;
}

/** Procedural terminal concourse, jetbridge, and hangar descriptors for all 8 nationwide airports. */
export const AIRPORT_TERMINAL_SPECS: readonly AirportTerminalSpec[] = [
  { airportId: 'haneda', style: 'curved', concourseLengthM: 820, concourseDepthM: 56, concourseHeightM: 22, jetbridgeCount: 9, hangarCount: 2, alongOffsetM: -380 },
  { airportId: 'narita', style: 'curved', concourseLengthM: 760, concourseDepthM: 54, concourseHeightM: 21, jetbridgeCount: 8, hangarCount: 2, acrossOffsetM: 110 },
  { airportId: 'newChitose', style: 'curved', concourseLengthM: 640, concourseDepthM: 50, concourseHeightM: 20, jetbridgeCount: 7, hangarCount: 2, taxiSideOverride: -1 },
  { airportId: 'sendai', style: 'linear', concourseLengthM: 420, concourseDepthM: 42, concourseHeightM: 17, jetbridgeCount: 5, hangarCount: 1, taxiSideOverride: -1 },
  { airportId: 'centrair', style: 'curved', concourseLengthM: 660, concourseDepthM: 48, concourseHeightM: 20, jetbridgeCount: 7, hangarCount: 1, acrossOffsetM: -45 },
  { airportId: 'hiroshima', style: 'linear', concourseLengthM: 360, concourseDepthM: 40, concourseHeightM: 16, jetbridgeCount: 4, hangarCount: 1, acrossOffsetM: -70 },
  { airportId: 'fukuoka', style: 'curved', concourseLengthM: 620, concourseDepthM: 48, concourseHeightM: 19, jetbridgeCount: 7, hangarCount: 1, taxiSideOverride: 1 },
  { airportId: 'naha', style: 'curved', concourseLengthM: 560, concourseDepthM: 46, concourseHeightM: 19, jetbridgeCount: 6, hangarCount: 1, acrossOffsetM: 90 },
];

export function getAirportTerminalSpec(airportId: AirportId): AirportTerminalSpec | null {
  return AIRPORT_TERMINAL_SPECS.find((t) => t.airportId === airportId) ?? null;
}

/** Resolve taxiway / terminal side (`1` = +r, `-1` = -r) for any nationwide runway consistently across mesh, collider, and clearing builders. */
export function resolveRunwayTaxiSide(
  rwy: RunwaySpec,
  midX: number,
  midZ: number,
  rSx: number,
  rSy: number,
  rxM: number,
  rzM: number,
  tx: number,
  tz: number,
  terminalSpec?: AirportTerminalSpec | null,
  isDefaultRunway = false,
): 1 | -1 {
  if (isDefaultRunway && terminalSpec?.taxiSideOverride !== undefined) {
    return terminalSpec.taxiSideOverride;
  }
  if (rwy.id === 'cts-01L') return -1;
  if (rwy.id === 'cts-01R') return 1;
  if (rwy.id === 'fuk-16') return 1;
  if (rwy.id === 'oka-36L') return 1;
  const acrossTower = (tx - midX) * rSx * rxM + (tz - midZ) * rSy * rzM;
  return acrossTower >= 0 ? 1 : -1;
}

// Precomputed OBB clearing envelopes with coarse AABB rejects for all 8 non-Kansai nationwide airports,
// covering every runway strip PLUS each airport's procedural terminal/apron/hangar complex & ATC tower.
const NATIONWIDE_CLEARINGS: readonly AirportClearingCluster[] = (() => {
  const byAirport = new Map<AirportId, AirportClearingCluster>();
  const addObb = (airportId: AirportId, obb: RunwayClearingObb) => {
    const extX = (Math.abs(obb.ux) * obb.halfAlong + Math.abs(obb.rx) * obb.halfAcross) / obb.sx;
    const extZ = (Math.abs(obb.uz) * obb.halfAlong + Math.abs(obb.rz) * obb.halfAcross) / obb.sy;
    let cluster = byAirport.get(airportId);
    if (!cluster) {
      cluster = {
        minX: obb.cx - extX,
        maxX: obb.cx + extX,
        minZ: obb.cz - extZ,
        maxZ: obb.cz + extZ,
        obbs: [],
      };
      byAirport.set(airportId, cluster);
    } else {
      if (obb.cx - extX < cluster.minX) cluster.minX = obb.cx - extX;
      if (obb.cx + extX > cluster.maxX) cluster.maxX = obb.cx + extX;
      if (obb.cz - extZ < cluster.minZ) cluster.minZ = obb.cz - extZ;
      if (obb.cz + extZ > cluster.maxZ) cluster.maxZ = obb.cz + extZ;
    }
    cluster.obbs.push(obb);
  };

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

    addObb(r.airportId, { cx, cz, sx, sy, ux, uz, rx, rz, halfAlong, halfAcross });
  }

  // Expand clearing OBBs around each nationwide airport's procedural terminal/apron/hangar complex & ATC tower
  for (const meta of AIRPORTS_CATALOG) {
    if (isKansaiAirport(meta.id)) continue;
    const tower = ATC_TOWERS.find((t) => t.id === meta.id) ?? null;
    const towerPos = tower ? toLocal(tower.lat, tower.lon) : toLocal(meta.lat, meta.lon);
    if (tower) {
      const { sx: tSx, sy: tSy } = metricScaleAtLat(tower.lat);
      addObb(meta.id, {
        cx: towerPos.x,
        cz: towerPos.z,
        sx: tSx,
        sy: tSy,
        ux: 1,
        uz: 0,
        rx: 0,
        rz: 1,
        halfAlong: 48,
        halfAcross: 48,
      });
    }

    const spec = getAirportTerminalSpec(meta.id);
    const defRwy = AIRPORT_RUNWAYS.find((r) => r.id === meta.defaultApproachRunwayId) ?? null;
    if (!spec || !defRwy) continue;

    const p0 = toLocal(defRwy.start[0], defRwy.start[1]);
    const p1 = toLocal(defRwy.end[0], defRwy.end[1]);
    const midX = (p0.x + p1.x) * 0.5;
    const midZ = (p0.z + p1.z) * 0.5;
    const midLat = (defRwy.start[0] + defRwy.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    const dxM = (p1.x - p0.x) * sx;
    const dzM = (p1.z - p0.z) * sy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const ux = dxM / lenM;
    const uz = dzM / lenM;
    const rx = -uz;
    const rz = ux;
    const taxiSide = resolveRunwayTaxiSide(
      defRwy,
      midX,
      midZ,
      sx,
      sy,
      rx,
      rz,
      towerPos.x,
      towerPos.z,
      spec,
      true,
    );

    const alongOffset = spec.alongOffsetM ?? 0;
    const acrossOffset = spec.acrossOffsetM ?? 0;
    const L = spec.concourseLengthM;
    const D = spec.concourseDepthM;
    const alongMin = alongOffset - (L * 0.5 + (spec.hangarCount >= 2 ? 139 : 90) + 45);
    const alongMax = alongOffset + (L * 0.5 + 139 + 45);
    const alongCenter = (alongMin + alongMax) * 0.5;
    const halfAlong = (alongMax - alongMin) * 0.5;

    const innerAbs = Math.min(220, 290 + acrossOffset - 75);
    const curveExtra = spec.style === 'curved' ? 26 : 0;
    const outerAbs = 290 + acrossOffset + D + 56 + curveExtra + 65;
    const acrossCenter = taxiSide * (innerAbs + outerAbs) * 0.5;
    const halfAcross = (outerAbs - innerAbs) * 0.5;

    const cx = midX + (ux * alongCenter + rx * acrossCenter) / sx;
    const cz = midZ + (uz * alongCenter + rz * acrossCenter) / sy;
    addObb(meta.id, { cx, cz, sx, sy, ux, uz, rx, rz, halfAlong, halfAcross });
  }

  return Array.from(byAirport.values());
})();

const NATIONWIDE_CLEARING_OBBS_FLAT: readonly RunwayClearingObb[] = Object.freeze(
  NATIONWIDE_CLEARINGS.flatMap((c) => c.obbs),
);

/**
 * Return the full list of oriented clearing boxes for all 8 nationwide airports
 * (runways, terminal/apron/hangar complexes, and ATC towers) so MVT building
 * workers and procedural tree placement share identical exclusion geometry.
 */
export function getNationwideClearingObbs(): readonly RunwayClearingObb[] {
  return NATIONWIDE_CLEARING_OBBS_FLAT;
}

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

/** Primary runway display labels shared between HUD approach selectors and airliner flight guidance. */
export const PRIMARY_RUNWAY_LABELS: Readonly<Record<string, string>> = {
  'kix-06R': 'KIX 06R',
  'kix-06L': 'KIX 06L',
  'itm-32L': 'ITM 32L',
  'itm-32R': 'ITM 32R',
  'ukb-09': 'UKB 09',
  'hnd-34L': 'HND 34L',
  'hnd-34R': 'HND 34R',
  'hnd-05': 'HND 05',
  'hnd-22': 'HND 22',
  'nrt-34L': 'NRT 34L',
  'nrt-34R': 'NRT 34R',
  'cts-01L': 'CTS 01L',
  'cts-01R': 'CTS 01R',
  'sdj-27': 'SDJ 27',
  'sdj-12': 'SDJ 12',
  'ngo-36': 'NGO 36',
  'hij-10': 'HIJ 10',
  'fuk-16': 'FUK 16',
  'oka-36R': 'OKA 36R',
  'oka-36L': 'OKA 36L',
};

/** Reciprocal runway approach identifiers and display labels for all 20 surveyed runways. */
export const RECIPROCAL_RUNWAY_INFO: Readonly<Record<string, { readonly id: string; readonly label: string }>> = {
  'itm-32L': { id: 'itm-14R', label: 'ITM 14R' },
  'itm-32R': { id: 'itm-14L', label: 'ITM 14L' },
  'kix-06R': { id: 'kix-24L', label: 'KIX 24L' },
  'kix-06L': { id: 'kix-24R', label: 'KIX 24R' },
  'ukb-09': { id: 'ukb-27', label: 'UKB 27' },
  'hnd-34L': { id: 'hnd-16R', label: 'HND 16R' },
  'hnd-34R': { id: 'hnd-16L', label: 'HND 16L' },
  'hnd-05': { id: 'hnd-23', label: 'HND 23' },
  'hnd-22': { id: 'hnd-04', label: 'HND 04' },
  'nrt-34L': { id: 'nrt-16R', label: 'NRT 16R' },
  'nrt-34R': { id: 'nrt-16L', label: 'NRT 16L' },
  'cts-01L': { id: 'cts-19R', label: 'CTS 19R' },
  'cts-01R': { id: 'cts-19L', label: 'CTS 19L' },
  'sdj-27': { id: 'sdj-09', label: 'SDJ 09' },
  'sdj-12': { id: 'sdj-30', label: 'SDJ 30' },
  'ngo-36': { id: 'ngo-18', label: 'NGO 18' },
  'hij-10': { id: 'hij-28', label: 'HIJ 28' },
  'fuk-16': { id: 'fuk-34', label: 'FUK 34' },
  'oka-36R': { id: 'oka-18L', label: 'OKA 18L' },
  'oka-36L': { id: 'oka-18R', label: 'OKA 18R' },
};

/** Resolve an airport catalog entry from AirportId, IATA code (case-insensitive), or ICAO code. */
export function resolveAirportMeta(airportCode: string): AirportMeta | null {
  if (!airportCode) return null;
  const trimmed = airportCode.trim();
  const upper = trimmed.toUpperCase();
  const lower = trimmed.toLowerCase();
  for (let i = 0; i < AIRPORTS_CATALOG.length; i++) {
    const a = AIRPORTS_CATALOG[i];
    if (a.id === trimmed || a.id.toLowerCase() === lower || a.iata === upper || a.icao === upper) {
      return a;
    }
  }
  return null;
}

/** Alias for `resolveAirportMeta` accepting AirportId, IATA (e.g. 'HND', 'HIJ'), or ICAO ('RJTT', 'RJOA'). */
export function getAirportByCode(code: string): AirportMeta | null {
  return resolveAirportMeta(code);
}

const AIRPORT_LOCAL_ENTRIES = AIRPORTS_CATALOG.map((meta) => {
  const p = toLocal(meta.lat, meta.lon);
  const { sx, sy } = metricScaleAtLat(meta.lat);
  return { meta, x: p.x, z: p.z, sx, sy };
});

/**
 * Resolve AIP surveyed aerodrome field elevation (m ASL) for coordinates within `maxRadiusM`
 * true metres of any cataloged Japanese airport (e.g. Hiroshima HIJ = 331 m, Haneda HND = 6 m).
 * Returns `null` when outside `maxRadiusM` of every airport.
 */
export function resolveAirportLedgerElevation(
  wx: number,
  wz: number,
  maxRadiusM = 3000,
): number | null {
  if (!Number.isFinite(wx) || !Number.isFinite(wz) || !Number.isFinite(maxRadiusM) || maxRadiusM <= 0) {
    return null;
  }
  const maxR2 = maxRadiusM * maxRadiusM;
  let bestDistSq = maxR2;
  let bestElev: number | null = null;
  for (let i = 0; i < AIRPORT_LOCAL_ENTRIES.length; i++) {
    const entry = AIRPORT_LOCAL_ENTRIES[i];
    const dxM = (wx - entry.x) * entry.sx;
    if (Math.abs(dxM) > maxRadiusM) continue;
    const dzM = (wz - entry.z) * entry.sy;
    if (Math.abs(dzM) > maxRadiusM) continue;
    const distSq = dxM * dxM + dzM * dzM;
    if (distSq <= bestDistSq) {
      bestDistSq = distSq;
      bestElev = entry.meta.elevationM;
    }
  }
  return bestElev;
}

export interface AirportApproachRunwayOption {
  /** Runway approach ID accepted by `createRunwayApproachState` / `getRunwayFrame` (e.g. 'hnd-34L', 'hnd-16R'). */
  runwayId: string;
  airportId: AirportId;
  iata: string;
  /** Short runway designator (e.g. '34L', '16R', '05'). */
  designator: string;
  /** Display label for HUD selector (e.g. 'HND 34L'). */
  label: string;
  /** True runway heading in degrees [0, 360). */
  headingDeg: number;
  /** True WGS84 geodesic runway length (m). */
  lengthM: number;
  /** Runway pavement width (m). */
  widthM: number;
  /** True for the primary catalog runway direction, false for reciprocal. */
  isPrimary: boolean;
  /** True for the airport's default approach runway. */
  isDefault: boolean;
  /** True for offshore pier / reclaimed island runways. */
  offshore: boolean;
}

/**
 * Return all selectable approach runways (primary directions first with default at index 0,
 * followed by reciprocals) for any of the 11 Japanese airports (by AirportId, IATA, or ICAO).
 */
export function getAirportApproachRunways(airportCode: string): AirportApproachRunwayOption[] {
  const meta = resolveAirportMeta(airportCode);
  if (!meta) return [];
  const specs = AIRPORT_RUNWAYS.filter((r) => r.airportId === meta.id);
  const primaries: AirportApproachRunwayOption[] = [];
  const reciprocals: AirportApproachRunwayOption[] = [];

  for (const spec of specs) {
    const a = toLocal(spec.start[0], spec.start[1]);
    const b = toLocal(spec.end[0], spec.end[1]);
    const midLat = (spec.start[0] + spec.end[0]) * 0.5;
    const { sx, sy } = metricScaleAtLat(midLat);
    const dxM = (b.x - a.x) * sx;
    const dzM = (b.z - a.z) * sy;
    const lengthM = Math.round(Math.hypot(dxM, dzM));
    const ux = dxM / (lengthM || 1);
    const uz = dzM / (lengthM || 1);
    const rawHdg = ((Math.atan2(ux, -uz) / RAD) % 360 + 360) % 360;
    const recipHdg = (rawHdg + 180) % 360;
    const offshore = Boolean(spec.offshore || meta.offshore);

    const primLabel = PRIMARY_RUNWAY_LABELS[spec.id] ?? spec.id.toUpperCase();
    const primDesig = primLabel.includes(' ') ? primLabel.slice(primLabel.indexOf(' ') + 1) : spec.id;
    primaries.push({
      runwayId: spec.id,
      airportId: meta.id,
      iata: meta.iata,
      designator: primDesig,
      label: primLabel,
      headingDeg: Math.round(rawHdg),
      lengthM,
      widthM: spec.width,
      isPrimary: true,
      isDefault: spec.id === meta.defaultApproachRunwayId,
      offshore,
    });

    const recipInfo = RECIPROCAL_RUNWAY_INFO[spec.id] ?? {
      id: `${spec.id}-rev`,
      label: `${meta.iata} ${Math.round(recipHdg / 10).toString().padStart(2, '0')}`,
    };
    const recipDesig = recipInfo.label.includes(' ')
      ? recipInfo.label.slice(recipInfo.label.indexOf(' ') + 1)
      : recipInfo.id;
    reciprocals.push({
      runwayId: recipInfo.id,
      airportId: meta.id,
      iata: meta.iata,
      designator: recipDesig,
      label: recipInfo.label,
      headingDeg: Math.round(recipHdg),
      lengthM,
      widthM: spec.width,
      isPrimary: false,
      isDefault: recipInfo.id === meta.defaultApproachRunwayId,
      offshore,
    });
  }

  primaries.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  return [...primaries, ...reciprocals];
}

export interface OffshoreBridgeSpec {
  id: string;
  airportId: AirportId;
  ja: string;
  en: string;
  /** Bridge span start [lat, lon]. */
  start: [number, number];
  /** Bridge span end [lat, lon]. */
  end: [number, number];
  /** Optional quadratic midpoint [lat, lon] for gentle marine curve. */
  mid?: [number, number];
  /** True-metre bridge deck width (m). */
  widthM: number;
  /** Peak clearance height above sea level (m). */
  peakHeightM: number;
  /** Number of marine concrete/steel pier bents. */
  piers: number;
  /** Road/rail sea truss (Centrair Ohashi) vs offshore taxiway trestle (Haneda D-runway). */
  kind: 'road-rail-truss' | 'taxiway-trestle';
}

/** Surveyed iconic offshore access & taxiway connector bridges merged into nationwide airports (0 extra draw calls). */
export const AIRPORT_OFFSHORE_BRIDGES: readonly OffshoreBridgeSpec[] = [
  {
    id: 'centrair-ohashi',
    airportId: 'centrair',
    ja: 'セントレア大橋',
    en: 'Centrair Ohashi Access Bridge',
    start: [34.8584, 136.8142],
    end: [34.8652, 136.8355],
    mid: [34.8619, 136.8248],
    widthM: 28,
    peakHeightM: 26,
    piers: 18,
    kind: 'road-rail-truss',
  },
  {
    id: 'haneda-d-runway-bridge',
    airportId: 'haneda',
    ja: '羽田D滑走路連絡誘導路桟橋',
    en: 'Haneda D-Runway Connecting Trestle Bridge',
    start: [35.5335, 139.7805],
    end: [35.5274, 139.7889],
    mid: [35.5305, 139.7847],
    widthM: 42,
    peakHeightM: 12,
    piers: 12,
    kind: 'taxiway-trestle',
  },
];

export function getAirportOffshoreBridges(airportId: AirportId): readonly OffshoreBridgeSpec[] {
  return AIRPORT_OFFSHORE_BRIDGES.filter((b) => b.airportId === airportId);
}

export interface TouchdownRubberLayout {
  centerOff: number;
  startFromCenter: number;
  endFromCenter: number;
  lengthM: number;
  halfWidthM: number;
}

/**
 * Compute non-overlapping touchdown rubber bounds for a runway end, scaling smoothly for short
 * runways (e.g. 900-1200 m) so opposite-end rubber zones always keep >= 70 m midpoint clearance.
 */
export function computeTouchdownRubberLayout(length: number, width: number): TouchdownRubberLayout {
  const halfL = length * 0.5;
  const tdzScale = Math.min(1, length / 1800);
  const centerOff = Math.min(365 * tdzScale, Math.max(40, halfL * 0.48));
  const maxHalfSpan = Math.max(0, Math.min(centerOff - 35, halfL - centerOff - 35));
  const lengthM = Math.min(540 * tdzScale, maxHalfSpan * 2);
  const midFromCenter = halfL - centerOff;
  return {
    centerOff,
    startFromCenter: midFromCenter - lengthM * 0.5,
    endFromCenter: midFromCenter + lengthM * 0.5,
    lengthM,
    halfWidthM: width * 0.24,
  };
}

/**
 * Derive both painted ICAO threshold designators [startThreshold, oppositeEndThreshold] from a
 * runway ID such as 'itm-32L' -> ['32L', '14R'] or 'ukb-09' -> ['09', '27'].
 */
export function parseRunwayDesignators(runwayId: string): [string, string] {
  const m = /-(\d{2})([LRC])?$/i.exec(runwayId.trim());
  if (!m) return ['36', '18'];
  const rawNum = Number.parseInt(m[1], 10);
  const num = Number.isFinite(rawNum) && rawNum >= 1 && rawNum <= 36 ? rawNum : 36;
  const suffix = (m[2] ?? '').toUpperCase();
  const oppNum = ((num + 17) % 36) + 1;
  const oppSuffix = suffix === 'L' ? 'R' : suffix === 'R' ? 'L' : suffix;
  return [
    `${String(num).padStart(2, '0')}${suffix}`,
    `${String(oppNum).padStart(2, '0')}${oppSuffix}`,
  ];
}
