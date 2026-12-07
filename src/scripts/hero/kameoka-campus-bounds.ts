export const KAMEOKA_CENTER = { x: -18824.8865, z: 1105.346 };

export const KAMEOKA_BUILDINGS = [
  { id: 'kofukan', u: 30, v: -260, w: 59, d: 69 }, { id: 'kusufukan', u: 45, v: -200, w: 39, d: 57 },
  { id: 'gakushikan', u: 40, v: -140, w: 25, d: 28 }, { id: 'dormitory', u: 35, v: -95, w: 28, d: 34 },
  { id: 'ryokufukan', u: 90, v: -150, w: 30, d: 60 }, { id: 'tokushikan', u: 105, v: -75, w: 48, d: 65 },
  { id: 'yushinkan', u: -80, v: -75, w: 35, d: 55 }, { id: 'bio', u: -155, v: -65, w: 20, d: 80 },
  { id: 'hobunkan', u: 145, v: -170, w: 25, d: 65 }, { id: 'oick', u: 160, v: -195, w: 18, d: 25 },
  { id: 'library', u: 41, v: -19, w: 53, d: 60 }, { id: 'hakuun', u: -14, v: -174, w: 36, d: 52 },
  { id: 'universityHall', u: -35, v: -105, w: 25, d: 30 }, { id: 'gym', u: -93, v: 57, w: 42, d: 109 },
  { id: 'clubhouse', u: -53, v: 91, w: 38, d: 44 },
] as const;

/** Five building outlines are mapped. The others are approximate placements from the
 * official illustrated map (15–25 m uncertainty), not architectural survey dimensions. */
export function isKameokaBuilding(x: number, z: number) {
  const u = x - KAMEOKA_CENTER.x, v = z - KAMEOKA_CENTER.z;
  return KAMEOKA_BUILDINGS.some(b => Math.abs(u - b.u) < b.w / 2 + 10 && Math.abs(v - b.v) < b.d / 2 + 10);
}
