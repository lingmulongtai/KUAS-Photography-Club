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

export interface CockpitHgsInput {
  camYawDeg: number;
  camPitchDeg: number;
  camRollDeg: number;
  camFovDeg: number;
  aircraftYawDeg: number;
  flightPathDeg: number;
  viewportHeightPx: number;
  svgHeightPx: number;
  svgViewBoxHeight?: number;
}

export interface CockpitHgsProjection {
  /** World horizon rotation in SVG screen degrees (matches rendered 3D camera roll). */
  horizonRollDeg: number;
  /** World horizon vertical shift along rotated screen vertical axis in SVG units. */
  horizonShiftY: number;
  /** True angular scale in SVG units per degree for current camera FOV & SVG aspect. */
  pxPerDeg: number;
  /** Collimated Flight Path Vector X offset from SVG boresight center (230, 152). */
  fpvX: number;
  /** Collimated Flight Path Vector Y offset from SVG boresight center (230, 152). */
  fpvY: number;
}

const HGS_RAD = Math.PI / 180;

/**
 * Project the real 3D world horizon and aircraft velocity vector through the active
 * cockpit camera basis & perspective FOV into SVG combiner units (viewBox 460×320, center 230,152).
 */
export function projectCockpitHgs(input: CockpitHgsInput): CockpitHgsProjection {
  const fovDeg = Number.isFinite(input.camFovDeg) ? Math.max(15, Math.min(100, input.camFovDeg)) : 40;
  const vbH = input.svgViewBoxHeight && input.svgViewBoxHeight > 0 ? input.svgViewBoxHeight : 320;
  const vpH = Number.isFinite(input.viewportHeightPx) && input.viewportHeightPx > 0 ? input.viewportHeightPx : 900;
  const svgH = Number.isFinite(input.svgHeightPx) && input.svgHeightPx > 0 ? input.svgHeightPx : 375;

  const tanHalfFov = Math.tan((fovDeg * HGS_RAD) * 0.5);
  const focalSvg = ((vpH * 0.5) / Math.max(1e-4, tanHalfFov)) * (vbH / svgH);
  const pxPerDeg = Math.max(3.5, Math.min(28, focalSvg * HGS_RAD));

  const camYaw = (Number.isFinite(input.camYawDeg) ? input.camYawDeg : 0) * HGS_RAD;
  const camPitchDeg = Number.isFinite(input.camPitchDeg) ? Math.max(-89, Math.min(89, input.camPitchDeg)) : 0;
  const camPitch = camPitchDeg * HGS_RAD;
  const rawRoll = Number.isFinite(input.camRollDeg) ? input.camRollDeg : 0;
  const camRollDeg = ((((rawRoll + 180) % 360) + 360) % 360) - 180;
  const camRoll = camRollDeg * HGS_RAD;

  // World horizon center shift along rotated screen vertical axis: +camPitch moves horizon down (+Y in SVG)
  const horizonShiftY = Math.max(-420, Math.min(420, focalSvg * Math.tan(camPitch)));

  // Exact Three.js camera basis (matches viewForward + cameraUpVector)
  const sy = Math.sin(camYaw);
  const cy = Math.cos(camYaw);
  const sp = Math.sin(camPitch);
  const cp = Math.cos(camPitch);
  const cr = Math.cos(camRoll);
  const sr = Math.sin(camRoll);

  const fx = sy * cp;
  const fy = sp;
  const fz = -cy * cp;

  const r0x = cy;
  const r0z = sy;
  const u0x = -sy * sp;
  const u0y = cp;
  const u0z = cy * sp;

  // Rolled camera up and right vectors (F × U = R)
  const ux = u0x * cr + r0x * sr;
  const uy = u0y * cr;
  const uz = u0z * cr + r0z * sr;

  const rx = r0x * cr - u0x * sr;
  const ry = -u0y * sr;
  const rz = r0z * cr - u0z * sr;

  // World velocity unit direction from aircraft yaw & aerodynamic flight path angle
  const acYaw = (Number.isFinite(input.aircraftYawDeg) ? input.aircraftYawDeg : input.camYawDeg) * HGS_RAD;
  const fpRad = (Number.isFinite(input.flightPathDeg) ? Math.max(-75, Math.min(75, input.flightPathDeg)) : 0) * HGS_RAD;
  const cfp = Math.cos(fpRad);
  const vx = Math.sin(acYaw) * cfp;
  const vy = Math.sin(fpRad);
  const vz = -Math.cos(acYaw) * cfp;

  const zCam = Math.max(0.15, vx * fx + vy * fy + vz * fz);
  const xCam = vx * rx + vy * ry + vz * rz;
  const yCam = vx * ux + vy * uy + vz * uz;

  return {
    horizonRollDeg: camRollDeg === 0 ? 0 : -camRollDeg,
    horizonShiftY,
    pxPerDeg,
    fpvX: Math.max(-84, Math.min(84, focalSvg * (xCam / zCam))),
    fpvY: Math.max(-78, Math.min(78, -focalSvg * (yCam / zCam))),
  };
}
