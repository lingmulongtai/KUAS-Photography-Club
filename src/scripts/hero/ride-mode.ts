import { toLocal } from './geo.ts';
import { railwayPath, type RailwayRoute } from './railway-path.ts';

export type RideSeat = 'front' | 'left' | 'right';
export type RideKind = 'flight' | 'rail';

export interface RideRouteMeta {
  id: string;
  kind: RideKind;
  ja: string;
  en: string;
  defaultSpeedMps: number;
}

export const RIDE_SPEEDS = [0.5, 1, 2, 4] as const;

export const RIDE_ROUTES: readonly RideRouteMeta[] = [
  {
    id: 'scenic-flight',
    kind: 'flight',
    ja: '京都遊覧フライト（名所周遊）',
    en: 'Kyoto Scenic Flight',
    defaultSpeedMps: 36,
  },
  {
    id: 'randen-main',
    kind: 'rail',
    ja: '嵐電 嵐山本線（四条大宮〜嵐山）',
    en: 'Randen Arashiyama Line (Shijo-Omiya - Arashiyama)',
    defaultSpeedMps: 12,
  },
  {
    id: 'randen-kitano',
    kind: 'rail',
    ja: '嵐電 北野線（帷子ノ辻〜北野白梅町）',
    en: 'Randen Kitano Line (Katabiranotsuji - Kitano-Hakubaicho)',
    defaultSpeedMps: 11,
  },
  {
    id: 'hankyu-arashiyama',
    kind: 'rail',
    ja: '阪急嵐山線（桂〜嵐山）',
    en: 'Hankyu Arashiyama Line (Katsura - Arashiyama)',
    defaultSpeedMps: 16,
  },
  {
    id: 'hankyu-kyoto',
    kind: 'rail',
    ja: '阪急京都線（大山崎〜桂〜河原町）',
    en: 'Hankyu Kyoto Line (Oyamazaki - Katsura - Kawaramachi)',
    defaultSpeedMps: 24,
  },
  {
    id: 'jr-sagano',
    kind: 'rail',
    ja: 'JR嵯峨野線（京都〜嵐山〜保津峡〜亀岡）',
    en: 'JR Sagano Line (Kyoto - Arashiyama - Hozukyo - Kameoka)',
    defaultSpeedMps: 22,
  },
  {
    id: 'jr-yamashina',
    kind: 'rail',
    ja: 'JR琵琶湖線（京都〜山科〜大津）',
    en: 'JR Biwako Line (Kyoto - Yamashina - Otsu)',
    defaultSpeedMps: 24,
  },
  {
    id: 'jr-shinkansen',
    kind: 'rail',
    ja: '東海道新幹線（大山崎〜京都〜山科）',
    en: 'Tokaido Shinkansen (Oyamazaki - Kyoto - Yamashina)',
    defaultSpeedMps: 52,
  },
];

interface FlightWaypoint {
  lat: number;
  lon: number;
  aglM: number;
}

const SCENIC_FLIGHT_WAYPOINTS: readonly FlightWaypoint[] = [
  { lat: 35.0099245, lon: 135.7184382, aglM: 145 }, // KUAS Uzumasa Campus
  { lat: 35.0128713, lon: 135.6777623, aglM: 165 }, // Arashiyama Togetsukyo
  { lat: 35.0395092, lon: 135.7284548, aglM: 160 }, // Kinkaku-ji
  { lat: 35.0241380, lon: 135.7621408, aglM: 155 }, // Kyoto Imperial Palace
  { lat: 35.0090445, lon: 135.7717206, aglM: 145 }, // Sanjo Bridge / Kamo River
  { lat: 34.9950586, lon: 135.7838348, aglM: 175 }, // Kiyomizu-dera
  { lat: 34.9875572, lon: 135.7593223, aglM: 185 }, // Kyoto Tower
  { lat: 34.98016, lon: 135.74757, aglM: 155 },     // To-ji
];

interface LandmarkEntry {
  x: number;
  z: number;
  ja: string;
  en: string;
}

const CALLOUT_LANDMARKS: readonly LandmarkEntry[] = [
  { ...toLocal(35.0099245, 135.7184382), ja: 'KUAS 太秦キャンパス付近', en: 'Near KUAS Uzumasa Campus' },
  { ...toLocal(35.0128713, 135.6777623), ja: '嵐山・渡月橋', en: 'Arashiyama & Togetsukyo' },
  { ...toLocal(35.0149, 135.6754), ja: '嵯峨嵐山', en: 'Saga-Arashiyama' },
  { ...toLocal(35.0395092, 135.7284548), ja: '金閣寺', en: 'Kinkaku-ji' },
  { ...toLocal(35.028, 135.7305), ja: '北野白梅町付近', en: 'Near Kitano-Hakubaicho' },
  { ...toLocal(35.0241380, 135.7621408), ja: '京都御所', en: 'Kyoto Imperial Palace' },
  { ...toLocal(35.0140076, 135.7485369), ja: '二条城', en: 'Nijo Castle' },
  { ...toLocal(35.0090445, 135.7717206), ja: '三条大橋・鴨川', en: 'Sanjo Bridge & Kamo River' },
  { ...toLocal(35.0037796, 135.76932), ja: '四条河原町', en: 'Shijo-Kawaramachi' },
  { ...toLocal(34.9950586, 135.7838348), ja: '清水寺・音羽山', en: 'Kiyomizu-dera' },
  { ...toLocal(34.9875572, 135.7593223), ja: '京都タワー・京都駅', en: 'Kyoto Tower & Station' },
  { ...toLocal(34.98016, 135.74757), ja: '東寺', en: 'To-ji Temple' },
  { ...toLocal(34.9805, 135.7024), ja: '桂川・桂', en: 'Katsura River & Station' },
  { ...toLocal(35.0034, 135.7486), ja: '四条大宮', en: 'Shijo-Omiya' },
  { ...toLocal(35.0268, 135.6472), ja: '保津峡', en: 'Hozukyo Gorge' },
  { ...toLocal(35.0067, 135.5829), ja: '亀岡盆地', en: 'Kameoka Basin' },
  { ...toLocal(34.9925975, 135.8166736), ja: '山科', en: 'Yamashina' },
  { ...toLocal(35.0052, 135.8648), ja: '大津・琵琶湖', en: 'Otsu & Lake Biwa' },
  { ...toLocal(34.8995, 135.6808), ja: '天王山・大山崎', en: 'Mt. Tennozan & Oyamazaki' },
];

export interface RideSample {
  x: number;
  y: number;
  z: number;
  dx: number;
  dz: number;
  kind: RideKind;
  inTunnel: boolean;
  tunnelEnv: number;
  calloutJa: string;
  calloutEn: string;
}

export interface RideSession {
  route: RideRouteMeta;
  lengthM: number;
  sample(progress: number): RideSample;
}

export interface RideCameraPose {
  pos: { x: number; y: number; z: number };
  target: { x: number; y: number; z: number };
  headingDeg: number;
  pitchDeg: number;
}

export interface RideSnapshot {
  route: RideRouteMeta;
  seat: RideSeat;
  progress: number;
  paused: boolean;
  speedMult: number;
  speedKmh: number;
  inTunnel: boolean;
  calloutJa: string;
  calloutEn: string;
}

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v: number) => clamp(v, 0, 1);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const wrapAngleDeg = (a: number) => {
  let d = ((a % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return d;
};

function nearestLandmark(x: number, z: number, route: RideRouteMeta, inTunnel: boolean) {
  if (inTunnel) {
    return { ja: 'トンネル区間（上空通過）', en: 'Tunnel pass (overhead)' };
  }
  let bestDistSq = 1800 * 1800;
  let best: LandmarkEntry | null = null;
  for (const lm of CALLOUT_LANDMARKS) {
    const d2 = (lm.x - x) * (lm.x - x) + (lm.z - z) * (lm.z - z);
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      best = lm;
    }
  }
  return best ? { ja: best.ja, en: best.en } : { ja: route.ja, en: route.en };
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function evalClosedCatmullRom(pts: readonly Vec3[], s: number): Vec3 {
  const n = pts.length;
  const wrapped = ((s % 1) + 1) % 1;
  const scaled = wrapped * n;
  const i1 = Math.floor(scaled) % n;
  const t = scaled - Math.floor(scaled);
  const p0 = pts[(i1 - 1 + n) % n];
  const p1 = pts[i1];
  const p2 = pts[(i1 + 1) % n];
  const p3 = pts[(i1 + 2) % n];
  const t2 = t * t;
  const t3 = t2 * t;
  const c = (a: number, b: number, cv: number, d: number) =>
    0.5 * (2 * b + (-a + cv) * t + (2 * a - 5 * b + 4 * cv - d) * t2 + (-a + 3 * b - 3 * cv + d) * t3);
  return { x: c(p0.x, p1.x, p2.x, p3.x), y: c(p0.y, p1.y, p2.y, p3.y), z: c(p0.z, p1.z, p2.z, p3.z) };
}

function createScenicFlightSession(
  route: RideRouteMeta,
  ground: (x: number, z: number) => number,
  cloudBase: number,
): RideSession {
  const maxY = Math.max(220, cloudBase - 80);
  const pts: Vec3[] = SCENIC_FLIGHT_WAYPOINTS.map((wp) => {
    const lp = toLocal(wp.lat, wp.lon);
    const gY = ground(lp.x, lp.z);
    return {
      x: lp.x,
      y: clamp(gY + wp.aglM, gY + 60, maxY),
      z: lp.z,
    };
  });

  const SAMPLES = 192;
  const cumLen = new Float64Array(SAMPLES + 1);
  let prev = evalClosedCatmullRom(pts, 0);
  for (let i = 1; i <= SAMPLES; i++) {
    const cur = evalClosedCatmullRom(pts, i / SAMPLES);
    cumLen[i] = cumLen[i - 1] + Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z);
    prev = cur;
  }
  const lengthM = cumLen[SAMPLES] || 1;

  const sampleArc = (frac: number): Vec3 => {
    const f = ((frac % 1) + 1) % 1;
    const target = f * lengthM;
    let lo = 0;
    let hi = SAMPLES;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (cumLen[mid] <= target) lo = mid;
      else hi = mid;
    }
    const span = cumLen[hi] - cumLen[lo];
    const alpha = span > 1e-6 ? (target - cumLen[lo]) / span : 0;
    const raw = evalClosedCatmullRom(pts, (lo + alpha) / SAMPLES);
    const gY = ground(raw.x, raw.z);
    return { x: raw.x, y: clamp(raw.y, gY + 60, maxY), z: raw.z };
  };

  return {
    route,
    lengthM,
    sample(progress: number): RideSample {
      const f = ((progress % 1) + 1) % 1;
      const cur = sampleArc(f);
      const ahead = sampleArc(f + 0.008);
      const behind = sampleArc(f - 0.008);
      let dx = ahead.x - behind.x;
      let dz = ahead.z - behind.z;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len;
      dz /= len;
      const lm = nearestLandmark(cur.x, cur.z, route, false);
      return {
        x: cur.x,
        y: cur.y,
        z: cur.z,
        dx,
        dz,
        kind: 'flight',
        inTunnel: false,
        tunnelEnv: 0,
        calloutJa: lm.ja,
        calloutEn: lm.en,
      };
    },
  };
}

function buildSignedTunnelArray(route: RailwayRoute, distances: readonly number[]): Float32Array {
  const n = route.points.length;
  const inTunnel = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const sRight = i < route.states.length ? route.states[i] : 0;
    const sLeft = i > 0 ? route.states[i - 1] : 0;
    inTunnel[i] = sRight >= 2 || sLeft >= 2 ? 1 : 0;
  }
  const RAMP = 120;
  const distToOpen = new Float32Array(n).fill(RAMP);
  const distToTun = new Float32Array(n).fill(RAMP);

  for (let i = 0; i < n; i++) {
    if (inTunnel[i] === 0) distToOpen[i] = 0;
    else if (i > 0) distToOpen[i] = Math.min(RAMP, distToOpen[i - 1] + (distances[i] - distances[i - 1]));
    if (inTunnel[i] === 1) distToTun[i] = 0;
    else if (i > 0) distToTun[i] = Math.min(RAMP, distToTun[i - 1] + (distances[i] - distances[i - 1]));
  }
  for (let i = n - 1; i >= 0; i--) {
    if (inTunnel[i] === 1 && i + 1 < n) {
      distToOpen[i] = Math.min(distToOpen[i], distToOpen[i + 1] + (distances[i + 1] - distances[i]));
    }
    if (inTunnel[i] === 0 && i + 1 < n) {
      distToTun[i] = Math.min(distToTun[i], distToTun[i + 1] + (distances[i + 1] - distances[i]));
    }
  }

  const signed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    signed[i] = inTunnel[i] ? distToOpen[i] : -distToTun[i];
  }
  return signed;
}

function sampleArrayAt(arr: Float32Array, distances: readonly number[], d: number): number {
  const length = distances.at(-1) ?? 0;
  const clamped = clamp(d, 0, length);
  let lo = 0;
  let hi = distances.length - 2;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (distances[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  const span = distances[lo + 1] - distances[lo];
  const t = span > 0 ? (clamped - distances[lo]) / span : 0;
  return arr[lo] + (arr[lo + 1] - arr[lo]) * t;
}

function createRailSession(
  route: RideRouteMeta,
  railwayRoute: RailwayRoute,
  ground: (x: number, z: number) => number,
): RideSession {
  const path = railwayPath(railwayRoute, ground);
  const lengthM = Math.max(100, path.length);
  const signedTunnel = buildSignedTunnelArray(railwayRoute, path.distances);
  const chord = 35;

  return {
    route,
    lengthM,
    sample(progress: number): RideSample {
      const f = ((progress % 1) + 1) % 1;
      const d = f * lengthM;
      const pt = path.at(d);
      const ahead = path.at(Math.min(lengthM, d + chord));
      const behind = path.at(Math.max(0, d - chord));
      let dx = ahead.x - behind.x;
      let dz = ahead.z - behind.z;
      const hLen = Math.hypot(dx, dz);
      if (hLen > 1e-4) {
        dx /= hLen;
        dz /= hLen;
      } else {
        dx = pt.dx;
        dz = pt.dz;
      }
      const signed = sampleArrayAt(signedTunnel, path.distances, d);
      // Ramp across the 110 m approach before the portal so the camera is already
      // overhead (>= ground + 38 m) before entering the tunnel mouth.
      const tunnelEnv = smoothstep(-110, 0, signed);
      const inTunnel = signed >= 0;
      const gY = ground(pt.x, pt.z);
      const baseTrackY = Math.max(pt.y, gY);
      const overheadY = Math.max(baseTrackY, gY + 38);
      const y = baseTrackY + (overheadY - baseTrackY) * tunnelEnv;
      const lm = nearestLandmark(pt.x, pt.z, route, inTunnel);
      return {
        x: pt.x,
        y,
        z: pt.z,
        dx,
        dz,
        kind: 'rail',
        inTunnel,
        tunnelEnv,
        calloutJa: lm.ja,
        calloutEn: lm.en,
      };
    },
  };
}

export function createRideSession(
  route: RideRouteMeta,
  ground: (x: number, z: number) => number,
  opts?: { railwayRoute?: RailwayRoute; cloudBase?: number },
): RideSession | null {
  if (route.kind === 'flight') {
    return createScenicFlightSession(route, ground, opts?.cloudBase ?? 1400);
  }
  if (!opts?.railwayRoute) return null;
  return createRailSession(route, opts.railwayRoute, ground);
}

/**
 * Evaluate Three.js camera position & look target for a ride sample + seat + user look offset.
 * Note: `+rx = -dz, +rz = dx` points right of travel direction `(dx, dz)` on Three's XZ plane.
 */
export function evaluateRideCamera(
  sample: RideSample,
  seat: RideSeat,
  lookYawDeg: number,
  lookPitchDeg: number,
  ground: (x: number, z: number) => number,
): RideCameraPose {
  const baseHeadingDeg = (Math.atan2(sample.dx, -sample.dz) / RAD + 360) % 360;
  const rx = -sample.dz;
  const rz = sample.dx;
  const lateralOffset = sample.kind === 'rail'
    ? (seat === 'right' ? 2.2 : seat === 'left' ? -2.2 : 0)
    : (seat === 'right' ? 3.5 : seat === 'left' ? -3.5 : 0);

  const gAtPos = ground(sample.x + rx * lateralOffset, sample.z + rz * lateralOffset);
  let camY: number;
  if (sample.kind === 'rail') {
    const heightAboveTrack = seat === 'front' ? 7.5 : 6.8;
    const minAboveGround = 7.0 + (38 - 7.0) * sample.tunnelEnv;
    camY = Math.max(sample.y + heightAboveTrack, gAtPos + minAboveGround);
  } else {
    camY = Math.max(sample.y, gAtPos + 60);
  }

  const seatYawDeg = sample.kind === 'rail'
    ? (seat === 'right' ? 68 : seat === 'left' ? -68 : 0)
    : (seat === 'right' ? 65 : seat === 'left' ? -65 : 0);
  const basePitchDeg = sample.kind === 'rail' ? -6 : (seat === 'front' ? -14 : -18);

  const headingDeg = ((baseHeadingDeg + seatYawDeg + lookYawDeg) % 360 + 360) % 360;
  const pitchDeg = clamp(basePitchDeg + lookPitchDeg, -75, 75);
  const hRad = headingDeg * RAD;
  const pRad = pitchDeg * RAD;

  const px = sample.x + rx * lateralOffset;
  const pz = sample.z + rz * lateralOffset;
  const tx = px + Math.sin(hRad) * Math.cos(pRad) * 1000;
  const ty = camY + Math.sin(pRad) * 1000;
  const tz = pz - Math.cos(hRad) * Math.cos(pRad) * 1000;

  return {
    pos: { x: px, y: camY, z: pz },
    target: { x: tx, y: ty, z: tz },
    headingDeg,
    pitchDeg,
  };
}

export function createRideController() {
  let active = false;
  let routeId = RIDE_ROUTES[0].id;
  let seat: RideSeat = 'front';
  let progress = 0;
  let paused = false;
  let speedMult = 1;
  let smoothHeadingDeg: number | null = null;
  let smoothY: number | null = null;

  const routeMeta = () => RIDE_ROUTES.find((r) => r.id === routeId) ?? RIDE_ROUTES[0];

  return {
    get active() { return active; },
    get routeId() { return routeId; },
    get seat() { return seat; },
    get progress() { return progress; },
    get paused() { return paused; },
    get speedMult() { return speedMult; },
    start(nextRouteId?: string) {
      if (nextRouteId && RIDE_ROUTES.some((r) => r.id === nextRouteId)) routeId = nextRouteId;
      active = true;
      paused = false;
      progress = 0;
      smoothHeadingDeg = null;
      smoothY = null;
    },
    stop() {
      active = false;
      smoothHeadingDeg = null;
      smoothY = null;
    },
    setRoute(nextRouteId: string) {
      if (!RIDE_ROUTES.some((r) => r.id === nextRouteId)) return false;
      routeId = nextRouteId;
      progress = 0;
      smoothHeadingDeg = null;
      smoothY = null;
      return true;
    },
    setSeat(nextSeat: RideSeat) {
      seat = nextSeat;
    },
    setProgress(next: number) {
      progress = clamp(Number.isFinite(next) ? next : 0, 0, 0.9999);
      smoothHeadingDeg = null;
      smoothY = null;
    },
    setPaused(next: boolean) {
      paused = Boolean(next);
    },
    setSpeedMult(next: number) {
      if (Number.isFinite(next) && next > 0) speedMult = clamp(next, 0.25, 8);
    },
    step(session: RideSession, dtSec: number, lookYawDeg: number, lookPitchDeg: number, ground: (x: number, z: number) => number, reducedMotion = false): {
      sample: RideSample;
      pose: RideCameraPose;
      snapshot: RideSnapshot;
    } {
      const meta = session.route;
      const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(0.1, dtSec) : 0;
      if (active && !paused && !reducedMotion && dt > 0) {
        const raw = progress + (dt * meta.defaultSpeedMps * speedMult) / Math.max(100, session.lengthM);
        if (raw >= 1 && meta.kind === 'rail') {
          // Rail routes restart cleanly from origin without whipping camera heading 180 deg across terminals.
          smoothHeadingDeg = null;
          smoothY = null;
        }
        progress = ((raw % 1) + 1) % 1;
      }

      const sample = session.sample(progress);
      const rawHeading = (Math.atan2(sample.dx, -sample.dz) / RAD + 360) % 360;
      if (smoothHeadingDeg === null || reducedMotion || dt <= 0) {
        smoothHeadingDeg = rawHeading;
      } else {
        const alphaH = 1 - Math.exp(-dt / 0.35);
        const deltaH = wrapAngleDeg(rawHeading - smoothHeadingDeg);
        smoothHeadingDeg = ((smoothHeadingDeg + deltaH * alphaH) % 360 + 360) % 360;
      }

      if (smoothY === null || reducedMotion || dt <= 0) {
        smoothY = sample.y;
      } else {
        const alphaY = 1 - Math.exp(-dt / 0.25);
        smoothY += (sample.y - smoothY) * alphaY;
      }

      const hRad = smoothHeadingDeg * RAD;
      const filteredSample: RideSample = {
        ...sample,
        y: smoothY,
        dx: Math.sin(hRad),
        dz: -Math.cos(hRad),
      };
      const pose = evaluateRideCamera(filteredSample, seat, lookYawDeg, lookPitchDeg, ground);
      const effectiveMps = paused || reducedMotion ? 0 : meta.defaultSpeedMps * speedMult;
      const snapshot: RideSnapshot = {
        route: meta,
        seat,
        progress,
        paused,
        speedMult,
        speedKmh: Math.round(effectiveMps * 3.6),
        inTunnel: sample.inTunnel,
        calloutJa: sample.calloutJa,
        calloutEn: sample.calloutEn,
      };
      return { sample: filteredSample, pose, snapshot };
    },
    get routeMeta() { return routeMeta(); },
  };
}
