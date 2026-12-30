import * as THREE from 'three';

/**
 * Minimal read-only train fleet contract matching `LiveTrainFleet` from `voxel-vehicles.ts`
 * so `train-spotting.ts` stays lightweight and unit-testable without importing voxel builders.
 */
export interface SpottableTrainFleet {
  readonly serviceCount: number;
  readonly routeIds: readonly string[];
  readonly svcRoute: ArrayLike<number>;
  readonly svcX: ArrayLike<number>;
  readonly svcY: ArrayLike<number>;
  readonly svcZ: ArrayLike<number>;
  readonly svcDx: ArrayLike<number>;
  readonly svcDz: ArrayLike<number>;
  readonly svcHalfSpan: ArrayLike<number>;
  readonly svcSpeed: ArrayLike<number>;
  readonly svcDir: ArrayLike<number>;
  readonly svcVisible: ArrayLike<number>;
  /** 0 = surface, 1 = elevated viaduct, 2 = tunnel, 3 = underground */
  readonly svcState: ArrayLike<number>;
}

export interface TrainRouteMeta {
  readonly id: string;
  readonly lineJa: string;
  readonly lineEn: string;
  readonly operatorJa: string;
  readonly operatorEn: string;
  readonly colorHex: string;
  readonly cars: number;
  /** Terminal direction label when `svcDir >= 0`. */
  readonly boundPosJa: string;
  readonly boundPosEn: string;
  /** Terminal direction label when `svcDir < 0`. */
  readonly boundNegJa: string;
  readonly boundNegEn: string;
  /** Matching `RIDE_ROUTES` ID if Ride Mode supports boarding this line. */
  readonly rideRouteId: string | null;
}

export interface PickedTrainInfo {
  readonly serviceIndex: number;
  readonly routeId: string;
  readonly lineJa: string;
  readonly lineEn: string;
  readonly operatorJa: string;
  readonly operatorEn: string;
  readonly colorHex: string;
  readonly directionJa: string;
  readonly directionEn: string;
  readonly speedKmh: number;
  readonly elevated: boolean;
  readonly cars: number;
  readonly rideRouteId: string | null;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly headingDeg: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly distM: number;
}

export interface PickTrainOptions {
  readonly hitRadiusPx?: number;
  readonly maxDistanceM?: number;
  readonly worldToRender?: (wx: number, wz: number) => { x: number; z: number };
}

export interface TrainFollowPose {
  readonly pos: { readonly x: number; readonly y: number; readonly z: number };
  readonly target: { readonly x: number; readonly y: number; readonly z: number };
  readonly bearingDeg: number;
  readonly pitchDeg: number;
}

const TRAIN_ROUTES_TABLE: readonly TrainRouteMeta[] = Object.freeze([
  {
    id: 'randen-main',
    lineJa: '嵐電 嵐山本線',
    lineEn: 'Randen Arashiyama Line',
    operatorJa: '京福電気鉄道',
    operatorEn: 'Keifuku Electric Railroad',
    colorHex: '#704489',
    cars: 1,
    boundPosJa: '嵐山方面',
    boundPosEn: 'For Arashiyama',
    boundNegJa: '四条大宮方面',
    boundNegEn: 'For Shijo-Omiya',
    rideRouteId: 'randen-main',
  },
  {
    id: 'randen-kitano',
    lineJa: '嵐電 北野線',
    lineEn: 'Randen Kitano Line',
    operatorJa: '京福電気鉄道',
    operatorEn: 'Keifuku Electric Railroad',
    colorHex: '#704489',
    cars: 1,
    boundPosJa: '北野白梅町方面',
    boundPosEn: 'For Kitano-Hakubaicho',
    boundNegJa: '帷子ノ辻方面',
    boundNegEn: 'For Katabiranotsuji',
    rideRouteId: 'randen-kitano',
  },
  {
    id: 'hankyu-kyoto',
    lineJa: '阪急京都線',
    lineEn: 'Hankyu Kyoto Line',
    operatorJa: '阪急電鉄',
    operatorEn: 'Hankyu Railway',
    colorHex: '#702c31',
    cars: 4,
    boundPosJa: '京都河原町方面',
    boundPosEn: 'For Kyoto-Kawaramachi',
    boundNegJa: '大阪梅田方面',
    boundNegEn: 'For Osaka-Umeda',
    rideRouteId: 'hankyu-kyoto',
  },
  {
    id: 'hankyu-arashiyama',
    lineJa: '阪急嵐山線',
    lineEn: 'Hankyu Arashiyama Line',
    operatorJa: '阪急電鉄',
    operatorEn: 'Hankyu Railway',
    colorHex: '#702c31',
    cars: 4,
    boundPosJa: '嵐山方面',
    boundPosEn: 'For Arashiyama',
    boundNegJa: '桂方面',
    boundNegEn: 'For Katsura',
    rideRouteId: 'hankyu-arashiyama',
  },
  {
    id: 'kintetsu',
    lineJa: '近鉄京都線',
    lineEn: 'Kintetsu Kyoto Line',
    operatorJa: '近畿日本鉄道',
    operatorEn: 'Kintetsu Railway',
    colorHex: '#bb6251',
    cars: 4,
    boundPosJa: '奈良・大和西大寺方面',
    boundPosEn: 'For Nara / Yamato-Saidaiji',
    boundNegJa: '京都方面',
    boundNegEn: 'For Kyoto',
    rideRouteId: null,
  },
  {
    id: 'jr-sagano',
    lineJa: 'JR嵯峨野線',
    lineEn: 'JR Sagano Line',
    operatorJa: 'JR西日本',
    operatorEn: 'JR West',
    colorHex: '#4f8669',
    cars: 4,
    boundPosJa: '嵯峨嵐山・亀岡方面',
    boundPosEn: 'For Arashiyama / Kameoka',
    boundNegJa: '京都方面',
    boundNegEn: 'For Kyoto',
    rideRouteId: 'jr-sagano',
  },
  {
    id: 'jr-yamashina',
    lineJa: 'JR琵琶湖線',
    lineEn: 'JR Biwako Line',
    operatorJa: 'JR西日本',
    operatorEn: 'JR West',
    colorHex: '#2f6ea8',
    cars: 4,
    boundPosJa: '山科・大津方面',
    boundPosEn: 'For Yamashina / Otsu',
    boundNegJa: '京都方面',
    boundNegEn: 'For Kyoto',
    rideRouteId: 'jr-yamashina',
  },
  {
    id: 'jr-kyoto',
    lineJa: 'JR京都線',
    lineEn: 'JR Kyoto Line',
    operatorJa: 'JR西日本',
    operatorEn: 'JR West',
    colorHex: '#2f6ea8',
    cars: 6,
    boundPosJa: '高槻・大阪方面',
    boundPosEn: 'For Takatsuki / Osaka',
    boundNegJa: '京都方面',
    boundNegEn: 'For Kyoto',
    rideRouteId: null,
  },
  {
    id: 'jr-shinkansen',
    lineJa: '東海道新幹線',
    lineEn: 'Tokaido Shinkansen',
    operatorJa: 'JR東海',
    operatorEn: 'JR Central',
    colorHex: '#1e5ba6',
    cars: 8,
    boundPosJa: '東京方面（上り）',
    boundPosEn: 'For Tokyo (Eastbound)',
    boundNegJa: '新大阪方面（下り）',
    boundNegEn: 'For Shin-Osaka (Westbound)',
    rideRouteId: 'jr-shinkansen',
  },
]);

const TRAIN_ROUTE_MAP = new Map<string, TrainRouteMeta>(
  TRAIN_ROUTES_TABLE.map((r) => [r.id, r]),
);

const FALLBACK_ROUTE: TrainRouteMeta = Object.freeze({
  id: 'kyoto-rail',
  lineJa: '京都の鉄道',
  lineEn: 'Kyoto Rail',
  operatorJa: '運行中',
  operatorEn: 'In Service',
  colorHex: '#3f7c85',
  cars: 4,
  boundPosJa: '上り方面',
  boundPosEn: 'Inbound',
  boundNegJa: '下り方面',
  boundNegEn: 'Outbound',
  rideRouteId: null,
});

/** Look up bilingual metadata, line color, and Ride Mode mapping for a railway route ID. */
export function getTrainRouteMeta(routeId: string): TrainRouteMeta {
  return TRAIN_ROUTE_MAP.get(routeId) ?? { ...FALLBACK_ROUTE, id: routeId };
}

/** Module-scoped projection scratch vectors (zero per-call heap allocations). */
const _mid = new THREE.Vector3();
const _front = new THREE.Vector3();
const _rear = new THREE.Vector3();

/** Shortest distance in pixels from point `(px, py)` to 2D line segment `(ax, ay)-(bx, by)`. */
export function pointToSegmentDistPx(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-4) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

function buildPickedInfo(
  fleet: SpottableTrainFleet,
  serviceIndex: number,
  screenX: number,
  screenY: number,
  distM: number,
): PickedTrainInfo | null {
  if (serviceIndex < 0 || serviceIndex >= fleet.serviceCount) return null;
  if (!fleet.svcVisible[serviceIndex]) return null;
  const state = fleet.svcState[serviceIndex];
  if (state >= 2) return null;
  const routeIdx = fleet.svcRoute[serviceIndex];
  const routeId = routeIdx >= 0 && routeIdx < fleet.routeIds.length ? fleet.routeIds[routeIdx] : '';
  const meta = getTrainRouteMeta(routeId);
  const dir = fleet.svcDir[serviceIndex] < 0 ? -1 : 1;
  // LiveTrainFleet (voxel-vehicles.ts) already writes signed forward travel vectors in svcDx/svcDz.
  const dx = fleet.svcDx[serviceIndex];
  const dz = fleet.svcDz[serviceIndex];
  const headingDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const rawSpeedMps = fleet.svcSpeed[serviceIndex];
  const speedKmh = Number.isFinite(rawSpeedMps) && rawSpeedMps >= 0 ? Math.round(rawSpeedMps * 3.6) : 0;
  return {
    serviceIndex,
    routeId: meta.id,
    lineJa: meta.lineJa,
    lineEn: meta.lineEn,
    operatorJa: meta.operatorJa,
    operatorEn: meta.operatorEn,
    colorHex: meta.colorHex,
    directionJa: dir >= 0 ? meta.boundPosJa : meta.boundNegJa,
    directionEn: dir >= 0 ? meta.boundPosEn : meta.boundNegEn,
    speedKmh,
    elevated: state === 1,
    cars: meta.cars,
    rideRouteId: meta.rideRouteId,
    worldX: fleet.svcX[serviceIndex],
    worldY: fleet.svcY[serviceIndex],
    worldZ: fleet.svcZ[serviceIndex],
    headingDeg,
    screenX,
    screenY,
    distM,
  };
}

/**
 * Hit-test all visible surface & viaduct Kyoto trains against a stage-relative screen coordinate.
 * Projects the full consist segment (`[-halfSpan, +halfSpan]`) so clicking any car selects the train.
 */
export function pickTrainAtScreenPoint(
  fleet: SpottableTrainFleet | null | undefined,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
  stageX: number,
  stageY: number,
  opts?: PickTrainOptions,
): PickedTrainInfo | null {
  if (!fleet || fleet.serviceCount <= 0 || width <= 0 || height <= 0) return null;
  if (!Number.isFinite(stageX) || !Number.isFinite(stageY)) return null;

  const hitRadius = opts?.hitRadiusPx ?? 32;
  const maxDistM = opts?.maxDistanceM ?? 9500;
  const maxDistSq = maxDistM * maxDistM;
  const w2r = opts?.worldToRender;

  let bestIndex = -1;
  let bestScore = Infinity;
  let bestScreenX = 0;
  let bestScreenY = 0;
  let bestDistM = Infinity;

  const camPos = camera.position;
  const count = fleet.serviceCount;

  for (let i = 0; i < count; i++) {
    if (!fleet.svcVisible[i]) continue;
    if (fleet.svcState[i] >= 2) continue;

    const wx = fleet.svcX[i];
    const wy = fleet.svcY[i] + 1.8;
    const wz = fleet.svcZ[i];
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;

    let rx = wx;
    let rz = wz;
    if (w2r) {
      const rp = w2r(wx, wz);
      rx = rp.x;
      rz = rp.z;
    }

    const dSq = (rx - camPos.x) ** 2 + (wy - camPos.y) ** 2 + (rz - camPos.z) ** 2;
    if (dSq > maxDistSq || dSq < 4) continue;

    _mid.set(rx, wy, rz).project(camera);
    if (_mid.z < -1 || _mid.z > 1) continue;
    const mx = ((_mid.x + 1) * 0.5) * width;
    const my = ((1 - _mid.y) * 0.5) * height;

    // Project front & rear ends of the consist for intuitive multi-car picking.
    const halfSpan = Math.max(4, fleet.svcHalfSpan[i] || 0);
    const dx = fleet.svcDx[i];
    const dz = fleet.svcDz[i];
    let ax = mx;
    let ay = my;
    let bx = mx;
    let by = my;

    if (halfSpan > 4 && (dx !== 0 || dz !== 0)) {
      const fWx = wx + dx * halfSpan;
      const fWz = wz + dz * halfSpan;
      const rWx = wx - dx * halfSpan;
      const rWz = wz - dz * halfSpan;
      const fRp = w2r ? w2r(fWx, fWz) : null;
      const rRp = w2r ? w2r(rWx, rWz) : null;
      _front.set(fRp ? fRp.x : fWx, wy, fRp ? fRp.z : fWz).project(camera);
      _rear.set(rRp ? rRp.x : rWx, wy, rRp ? rRp.z : rWz).project(camera);
      if (_front.z > -1 && _front.z < 1 && _rear.z > -1 && _rear.z < 1) {
        ax = ((_front.x + 1) * 0.5) * width;
        ay = ((1 - _front.y) * 0.5) * height;
        bx = ((_rear.x + 1) * 0.5) * width;
        by = ((1 - _rear.y) * 0.5) * height;
      }
    }

    const pxDist = pointToSegmentDistPx(stageX, stageY, ax, ay, bx, by);
    if (pxDist > hitRadius) continue;

    const distM = Math.sqrt(dSq);
    // Favor closer pixel hit, breaking ties by 3D distance to camera.
    const score = pxDist + distM * 0.0008;
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
      bestScreenX = mx;
      bestScreenY = my;
      bestDistM = distM;
    }
  }

  if (bestIndex < 0) return null;
  return buildPickedInfo(fleet, bestIndex, bestScreenX, bestScreenY, bestDistM);
}

/** Return an up-to-date snapshot of a specific train service (or `null` if hidden/underground). */
export function getTrainServiceSnapshot(
  fleet: SpottableTrainFleet | null | undefined,
  serviceIndex: number,
  camera?: THREE.PerspectiveCamera,
  width = 0,
  height = 0,
  opts?: { worldToRender?: (wx: number, wz: number) => { x: number; z: number } },
): PickedTrainInfo | null {
  if (!fleet || serviceIndex < 0 || serviceIndex >= fleet.serviceCount) return null;
  if (!fleet.svcVisible[serviceIndex] || fleet.svcState[serviceIndex] >= 2) return null;
  const wx = fleet.svcX[serviceIndex];
  const wy = fleet.svcY[serviceIndex] + 1.8;
  const wz = fleet.svcZ[serviceIndex];
  let screenX = width * 0.5;
  let screenY = height * 0.5;
  let distM = 0;
  if (camera) {
    const rp = opts?.worldToRender ? opts.worldToRender(wx, wz) : null;
    const rx = rp ? rp.x : wx;
    const rz = rp ? rp.z : wz;
    distM = Math.hypot(rx - camera.position.x, wy - camera.position.y, rz - camera.position.z);
    if (width > 0 && height > 0) {
      _mid.set(rx, wy, rz).project(camera);
      screenX = ((_mid.x + 1) * 0.5) * width;
      screenY = ((1 - _mid.y) * 0.5) * height;
    }
  }
  return buildPickedInfo(fleet, serviceIndex, screenX, screenY, distM);
}

/**
 * Compute an elevated 3/4 railfan tracking camera pose following a live train service.
 * Keeps camera safely above local terrain so tracking never clips roofs or embankments.
 */
export function computeTrainFollowCameraPose(
  fleet: SpottableTrainFleet | null | undefined,
  serviceIndex: number,
  groundAt: (wx: number, wz: number) => number,
  orbitYawOffsetDeg = 32,
  elevatedAglM = 36,
  trailDistM = 72,
): TrainFollowPose | null {
  if (!fleet || serviceIndex < 0 || serviceIndex >= fleet.serviceCount) return null;
  if (!fleet.svcVisible[serviceIndex] || fleet.svcState[serviceIndex] >= 2) return null;

  const wx = fleet.svcX[serviceIndex];
  const wy = fleet.svcY[serviceIndex] + 2.0;
  const wz = fleet.svcZ[serviceIndex];
  // LiveTrainFleet already provides signed forward direction in svcDx/svcDz (do not multiply by svcDir again).
  let fwdX = fleet.svcDx[serviceIndex];
  let fwdZ = fleet.svcDz[serviceIndex];
  const len = Math.hypot(fwdX, fwdZ);
  if (len > 1e-4) {
    fwdX /= len;
    fwdZ /= len;
  } else {
    fwdX = 0;
    fwdZ = -1;
  }

  const rad = (orbitYawOffsetDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Rotate trailing vector (-fwd) by orbitYawOffsetDeg for a dynamic 3/4 side-chase framing.
  const backX = -fwdX * cos + fwdZ * sin;
  const backZ = -fwdX * sin - fwdZ * cos;

  const camX = wx + backX * trailDistM;
  const camZ = wz + backZ * trailDistM;
  const camGnd = groundAt(camX, camZ);
  const minSafeY = (Number.isFinite(camGnd) ? camGnd : wy) + 14;
  const camY = Math.max(minSafeY, wy + elevatedAglM);

  const lookX = wx + fwdX * 16;
  const lookY = wy + 1.5;
  const lookZ = wz + fwdZ * 16;

  const dx = lookX - camX;
  const dy = lookY - camY;
  const dz = lookZ - camZ;
  const horiz = Math.max(1e-3, Math.hypot(dx, dz));
  const bearingDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const pitchDeg = Math.max(-75, Math.min(45, (Math.atan2(dy, horiz) * 180) / Math.PI));

  return {
    pos: { x: camX, y: camY, z: camZ },
    target: { x: lookX, y: lookY, z: lookZ },
    bearingDeg,
    pitchDeg,
  };
}
