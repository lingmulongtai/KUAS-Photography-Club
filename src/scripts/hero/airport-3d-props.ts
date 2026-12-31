import { toLocal } from './geo';

type RGB = readonly [number, number, number];
type Vec3 = [number, number, number];

export interface AirportPropFrame {
  cx: number;
  cy: number;
  cz: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  drape?: (x: number, z: number) => number;
}

export interface AirportPropEmitters {
  readonly pushBox: (
    f: AirportPropFrame,
    along: number,
    across: number,
    yBottom: number,
    len: number,
    wid: number,
    h: number,
    rgb: RGB,
    opts?: { topRgb?: RGB; emit?: number; topEmit?: number; glass?: number; surf?: number; topSurf?: number; skipBottom?: boolean },
  ) => void;
  readonly pushQuad: (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, n: Vec3, rgb: RGB, em?: number, gl?: number, sf?: number) => void;
  readonly addLight: (pos: Vec3, rgb: RGB, size: number, phase: number) => void;
  readonly toWorld: (f: AirportPropFrame, along: number, across: number, up: number) => Vec3;
  readonly surf: {
    readonly solid: number;
    readonly asphalt: number;
    readonly concrete: number;
    readonly seawall: number;
    readonly terminalGlass: number;
    readonly hangar: number;
  };
}

export interface ParkedJetLivery {
  readonly tail: RGB;
  readonly accent: RGB;
  readonly belly: RGB;
}

/** Physically calibrated linear reflectance liveries (never blow out under midday sun). */
export const JAPAN_AIRLINE_LIVERIES: readonly ParkedJetLivery[] = [
  // JAL crimson tail
  { tail: [0.56, 0.05, 0.07], accent: [0.64, 0.09, 0.09], belly: [0.46, 0.49, 0.52] },
  // ANA deep cobalt blue
  { tail: [0.03, 0.11, 0.38], accent: [0.08, 0.28, 0.58], belly: [0.44, 0.48, 0.52] },
  // Peach Aviation vivid magenta-violet (KIX hub signature!)
  { tail: [0.54, 0.08, 0.36], accent: [0.64, 0.18, 0.44], belly: [0.48, 0.46, 0.52] },
  // KPC Triton Teal
  { tail: [0.05, 0.16, 0.20], accent: [0.20, 0.50, 0.54], belly: [0.45, 0.49, 0.52] },
  // International carrier deep emerald/slate
  { tail: [0.03, 0.24, 0.19], accent: [0.11, 0.38, 0.30], belly: [0.44, 0.47, 0.50] },
];

function rotatedSubFrame(f: AirportPropFrame, along: number, across: number, yawRad: number): AirportPropFrame {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  const ux = f.ux * c + f.rx * s;
  const uz = f.uz * c + f.rz * s;
  return {
    cx: f.cx + f.ux * along + f.rx * across,
    cy: f.cy,
    cz: f.cz + f.uz * along + f.rz * across,
    ux,
    uz,
    rx: -uz,
    rz: ux,
    drape: f.drape,
  };
}

/**
 * Push a grounded 3D parked commercial jetliner (widebody or narrowbody) directly into the shared
 * airport MeshBuilder (0 extra draw calls) with physically calibrated aviation linear albedos.
 */
export function pushParkedAirliner(
  em: AirportPropEmitters,
  f: AirportPropFrame,
  along: number,
  across: number,
  yawRad: number,
  scale: number,
  livery: ParkedJetLivery,
) {
  const pf = rotatedSubFrame(f, along, across, yawRad);
  const white: RGB = [0.58, 0.61, 0.64];
  const crownWhite: RGB = [0.64, 0.67, 0.70];
  const wingGray: RGB = [0.42, 0.45, 0.49];
  const darkMetal: RGB = [0.08, 0.09, 0.11];
  const cockpit: RGB = [0.05, 0.10, 0.16];
  const s = scale;

  em.pushBox(pf, 16 * s, 0, -0.4, 1.3 * s, 1.2 * s, 2.4 * s + 0.4, darkMetal, { skipBottom: true });
  for (const side of [-1, 1] as const) {
    em.pushBox(pf, -2 * s, side * 4.4 * s, -0.4, 2.2 * s, 1.4 * s, 2.8 * s + 0.4, darkMetal, { skipBottom: true });
  }

  const fuseY = 2.4 * s;
  em.pushBox(pf, 0, 0, fuseY, 34 * s, 5.2 * s, 5.0 * s, white, { topRgb: crownWhite, skipBottom: false });
  em.pushBox(pf, 1 * s, 0, fuseY - 0.55 * s, 22 * s, 5.4 * s, 1.5 * s, livery.belly, { skipBottom: true });
  em.pushBox(pf, 19.5 * s, 0, fuseY + 0.35 * s, 6.2 * s, 4.1 * s, 3.8 * s, white, { topRgb: crownWhite });
  em.pushBox(pf, 21.8 * s, 0, fuseY + 2.35 * s, 2.2 * s, 3.4 * s, 1.15 * s, cockpit, { glass: 0.85, surf: em.surf.terminalGlass });
  em.pushBox(pf, 23.6 * s, 0, fuseY + 0.65 * s, 3.4 * s, 2.5 * s, 2.4 * s, white, { topRgb: crownWhite });
  em.pushBox(pf, -20.0 * s, 0, fuseY + 1.0 * s, 8.2 * s, 3.5 * s, 3.4 * s, white, { topRgb: crownWhite });
  em.pushBox(pf, -25.2 * s, 0, fuseY + 1.7 * s, 4.6 * s, 1.9 * s, 2.0 * s, livery.tail);

  for (const side of [-1, 1] as const) {
    em.pushBox(pf, -1.0 * s, side * 6.8 * s, fuseY + 0.5 * s, 7.6 * s, 9.2 * s, 1.05 * s, wingGray);
    em.pushBox(pf, -4.6 * s, side * 14.8 * s, fuseY + 1.1 * s, 5.0 * s, 9.0 * s, 0.72 * s, wingGray);
    em.pushBox(pf, -8.2 * s, side * 22.0 * s, fuseY + 1.7 * s, 3.0 * s, 7.2 * s, 0.45 * s, wingGray);
    em.pushBox(pf, -9.8 * s, side * 25.8 * s, fuseY + 1.9 * s, 2.2 * s, 0.45 * s, 2.5 * s, livery.accent);
    em.pushBox(pf, 1.5 * s, side * 9.4 * s, fuseY - 1.45 * s, 5.2 * s, 2.85 * s, 2.85 * s, white);
    em.pushBox(pf, 4.2 * s, side * 9.4 * s, fuseY - 1.25 * s, 0.45 * s, 2.35 * s, 2.35 * s, darkMetal);
    em.pushBox(pf, 0.2 * s, side * 9.4 * s, fuseY + 0.45 * s, 3.6 * s, 0.75 * s, 1.35 * s, wingGray);
    em.pushBox(pf, -23.0 * s, side * 4.8 * s, fuseY + 2.3 * s, 3.8 * s, 8.6 * s, 0.52 * s, wingGray);
  }

  em.pushBox(pf, -20.8 * s, 0, fuseY + 3.8 * s, 7.4 * s, 0.95 * s, 4.4 * s, livery.tail);
  em.pushBox(pf, -23.2 * s, 0, fuseY + 8.0 * s, 5.4 * s, 0.72 * s, 4.4 * s, livery.tail);
  em.pushBox(pf, -25.0 * s, 0, fuseY + 12.2 * s, 3.6 * s, 0.52 * s, 2.6 * s, livery.accent);
}

/**
 * Push a faceted 10-sided cylindrical aviation Jet-A1 fuel storage tank farm with conical roofs,
 * red hazard bands, and concrete containment bund walls (0 extra draw calls).
 */
export function pushAviationFuelFarm(
  em: AirportPropEmitters,
  f: AirportPropFrame,
  centerAlong: number,
  centerAcross: number,
  rows: number,
  cols: number,
  radius = 13.5,
  height = 12.5,
  spacing = 36,
) {
  // Hangar shader applies pow(rgb, 1.9), so [0.70, 0.73, 0.77] -> crisp ~0.52 linear cool painted white steel
  const tankWallSrgb: RGB = [0.70, 0.73, 0.77];
  const tankRoofLin: RGB = [0.44, 0.47, 0.51];
  const bandRed: RGB = [0.58, 0.08, 0.07];
  const bundCol: RGB = [0.24, 0.26, 0.28];
  const padCol: RGB = [0.14, 0.15, 0.17];

  const totalA = cols * spacing + 14;
  const totalC = rows * spacing + 14;
  em.pushBox(f, centerAlong, centerAcross, -2.4, totalA, totalC, 2.9, padCol, { surf: em.surf.concrete, skipBottom: true });
  for (const sA of [-1, 1] as const) {
    em.pushBox(f, centerAlong + sA * (totalA * 0.5), centerAcross, -2.2, 2.2, totalC + 2, 5.0, bundCol, { surf: em.surf.concrete, skipBottom: true });
  }
  for (const sC of [-1, 1] as const) {
    em.pushBox(f, centerAlong, centerAcross + sC * (totalC * 0.5), -2.2, totalA + 2, 2.2, 5.0, bundCol, { surf: em.surf.concrete, skipBottom: true });
  }

  const SIDES = 10;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a0 = centerAlong + (c - (cols - 1) * 0.5) * spacing;
      const c0 = centerAcross + (r - (rows - 1) * 0.5) * spacing;
      const basePt = em.toWorld(f, a0, c0, 0.3);
      const yBase = basePt[1] - 2.4;
      const y1 = basePt[1] + height;
      const yPeak = y1 + 2.4;

      for (let k = 0; k < SIDES; k++) {
        const th0 = (k / SIDES) * Math.PI * 2;
        const th1 = ((k + 1) / SIDES) * Math.PI * 2;
        const thM = (th0 + th1) * 0.5;
        const w0 = em.toWorld(f, a0 + Math.cos(th0) * radius, c0 + Math.sin(th0) * radius, 0);
        const w1 = em.toWorld(f, a0 + Math.cos(th1) * radius, c0 + Math.sin(th1) * radius, 0);
        const p00: Vec3 = [w0[0], yBase, w0[2]];
        const p10: Vec3 = [w1[0], yBase, w1[2]];
        const p01: Vec3 = [w0[0], y1, w0[2]];
        const p11: Vec3 = [w1[0], y1, w1[2]];
        const rMid = [Math.cos(thM), Math.sin(thM)];
        const nx = f.ux * rMid[0] + f.rx * rMid[1];
        const nz = f.uz * rMid[0] + f.rz * rMid[1];
        const shadeCol: RGB = [tankWallSrgb[0] * (0.94 + 0.06 * Math.cos(thM)), tankWallSrgb[1] * (0.94 + 0.06 * Math.cos(thM)), tankWallSrgb[2]];
        em.pushQuad(p00, p10, p11, p01, [nx, 0, nz], shadeCol, 0, 0, em.surf.hangar);
        const peak: Vec3 = [basePt[0], yPeak, basePt[2]];
        em.pushQuad(p01, p11, peak, peak, [nx * 0.25, 0.97, nz * 0.25], tankRoofLin, 0, 0, em.surf.solid);
      }
      em.pushBox(f, a0, c0, height - 1.2, radius * 1.98, radius * 1.98, 0.85, bandRed, { skipBottom: true });
    }
  }
}

/**
 * Push a white geodesic Airport Surveillance Radar (ASR) golf-ball radome atop a red/white
 * aviation lattice tower with rooftop red obstruction beacon (0 extra draw calls).
 */
export function pushAirportRadarDome(
  em: AirportPropEmitters,
  f: AirportPropFrame,
  along: number,
  across: number,
  towerH = 22,
  domeR = 6.2,
) {
  const avRed: RGB = [0.64, 0.07, 0.06];
  const avWhite: RGB = [0.56, 0.59, 0.63];
  const steelGray: RGB = [0.18, 0.20, 0.24];

  em.pushBox(f, along, across, -2.5, 9.5, 9.5, 6.2, [0.32, 0.34, 0.37], { surf: em.surf.concrete, skipBottom: true });
  const tiers = 4;
  const tierH = (towerH - 3.5) / tiers;
  for (let t = 0; t < tiers; t++) {
    const w = 6.6 - t * 0.55;
    em.pushBox(f, along, across, 3.5 + t * tierH, w, w, tierH + 0.1, t % 2 === 0 ? avRed : avWhite, { skipBottom: true });
  }
  em.pushBox(f, along, across, towerH, domeR * 2.25, domeR * 2.25, 1.35, steelGray);
  const centerY = towerH + 1.35 + domeR * 0.86;
  const slices = [
    { dy: -0.74, r: 0.66, h: 0.36 },
    { dy: -0.38, r: 0.94, h: 0.42 },
    { dy: 0.04, r: 1.00, h: 0.42 },
    { dy: 0.46, r: 0.84, h: 0.36 },
    { dy: 0.80, r: 0.48, h: 0.24 },
  ];
  for (const sl of slices) {
    const d = domeR * 2 * sl.r;
    em.pushBox(f, along, across, centerY + sl.dy * domeR, d, d, sl.h * domeR, avWhite, { topRgb: [0.62, 0.65, 0.69] });
  }
  em.addLight(em.toWorld(f, along, across, centerY + domeR * 1.15), [1.0, 0.12, 0.08], 4.2, 1.0);
}

/** Push a detailed cool-steel industrial airport hangar / cargo complex with structural bays, parapet coping & rooftop HVAC. */
function pushDetailedHangar(
  em: AirportPropEmitters,
  f: AirportPropFrame,
  ca: number,
  cc: number,
  cl: number,
  cw: number,
  ch: number,
  doorFacingSign: 1 | -1 = 1,
) {
  // Hangar shader applies pow(rgb, 1.9): cool crisp light steel wall + darker slate roof & recessed steel doors!
  const wallSrgb: RGB = [0.58, 0.62, 0.67];
  const roofLin: RGB = [0.24, 0.27, 0.31];
  const parapetDark: RGB = [0.14, 0.16, 0.19];
  const doorDark: RGB = [0.09, 0.11, 0.14];
  const skylightLin: RGB = [0.42, 0.46, 0.51];
  const hvacLin: RGB = [0.34, 0.37, 0.41];

  em.pushBox(f, ca, cc, -2.6, cl, cw, ch + 2.6, wallSrgb, { topRgb: roofLin, surf: em.surf.hangar, topSurf: em.surf.solid, skipBottom: true });
  // Crisp dark fascia cornice wrapping roofline so building silhouette pops against snow & sky
  em.pushBox(f, ca, cc, ch - 0.9, cl + 2.4, cw + 2.4, 1.25, parapetDark);
  // Dark recessed rolling hangar bay doors facing airside apron
  em.pushBox(f, ca, cc + doorFacingSign * (cw * 0.5 + 0.5), -2.0, cl * 0.68, 1.2, ch * 0.66 + 2.0, doorDark, { skipBottom: true });
  // Vertical exterior structural steel pilaster ribs breaking up large flat walls
  const bays = Math.max(3, Math.round(cl / 55));
  for (let i = 0; i <= bays; i++) {
    const ba = ca + (i / bays - 0.5) * (cl - 6);
    em.pushBox(f, ba, cc + doorFacingSign * (cw * 0.5 + 0.2), -2.0, 1.8, 1.4, ch + 2.0, parapetDark, { skipBottom: true });
  }
  // Raised corrugated skylight ridge + twin rooftop mechanical HVAC chillers
  em.pushBox(f, ca, cc, ch + 0.35, cl * 0.74, cw * 0.22, 2.2, skylightLin);
  for (const hs of [-0.26, 0.26]) {
    em.pushBox(f, ca + cl * hs, cc - doorFacingSign * cw * 0.24, ch + 0.35, 16, 10, 2.8, hvacLin);
  }
}

/**
 * Push Renzo Piano's sweeping 1.66 km arched silver-aluminium KIX Terminal 1 airfoil roof canopy,
 * 22 glazed jetbridges, parked widebody airliners, Aeroplaza/Hotel Nikko/P1-P4 parking decks,
 * elevated departure viaduct, detailed SW/NE cargo hangars, twin cross-channel bridges, KIX T2 + Island 2
 * cargo facilities, fuel farms, and ASR radar domes!
 */
export function pushKix3DArchitecture(
  em: AirportPropEmitters,
  fA: AirportPropFrame,
  fB: AirportPropFrame,
) {
  // Physically calibrated linear albedos so arched roof catches crisp winter sun without blowing out at midday
  const aluRoof: RGB = [0.40, 0.44, 0.49];
  const aluRoofHi: RGB = [0.48, 0.52, 0.57];
  const aluRib: RGB = [0.18, 0.21, 0.25];
  const t1Glass: RGB = [0.08, 0.15, 0.23];
  const bridgeBody: RGB = [0.36, 0.39, 0.43];
  const bridgeGlass: RGB = [0.11, 0.20, 0.28];
  const darkSteel: RGB = [0.12, 0.14, 0.17];
  const kixTealRoof: RGB = [0.11, 0.24, 0.30];
  const concreteDeck: RGB = [0.28, 0.30, 0.33];
  const tarmac: RGB = [0.068, 0.072, 0.080];

  // 1. KIX Terminal 1 — iconic 1,660 m curved airfoil roof crown + central main terminal vault (across = -612)
  const segCount = 15;
  const totalLen = 1660;
  const segLen = totalLen / segCount;
  for (let i = 0; i < segCount; i++) {
    const u = (i / (segCount - 1)) * 2 - 1;
    const along = u * (totalLen * 0.5 - segLen * 0.5);
    const centerBell = Math.exp(-u * u * 5.2);
    const roofH = 19.0 + 17.5 * centerBell;
    const depth = 54 + 80 * centerBell;
    const across = -612 - 18 * centerBell;

    em.pushBox(fA, along, across, -2.6, segLen + 1.5, depth * 0.88, roofH + 2.6, t1Glass, {
      topRgb: aluRoof,
      emit: 0.84,
      topEmit: 0.08,
      glass: 0.90,
      surf: em.surf.terminalGlass,
      skipBottom: true,
    });
    // Sweeping 3-tier arched aluminium airfoil roof crown + dark bold structural ribs
    em.pushBox(fA, along, across + 4, roofH, segLen + 3.0, depth + 12, 2.2, aluRoof, { topRgb: aluRoofHi });
    em.pushBox(fA, along, across + 1, roofH + 2.1, segLen + 2.2, depth * 0.72, 2.1, aluRoof, { topRgb: aluRoofHi });
    em.pushBox(fA, along, across - 1, roofH + 4.0, segLen + 1.4, depth * 0.36, 1.6, aluRib, { topRgb: aluRoofHi });
    em.pushBox(fA, along, across + 1, roofH + 1.2, 2.8, depth + 15, 5.0, aluRib);
  }

  // 2. 22 3D Glazed Passenger Boarding Bridges along SE & NW airside piers + 8 Parked Commercial Widebodies
  for (let i = 0; i < 11; i++) {
    const standAlong = -750 + (1500 * i) / 10;
    const uStand = standAlong / (totalLen * 0.5);
    const bell = Math.exp(-uStand * uStand * 5.2);
    const seFaceAcross = -612 - 18 * bell + (54 + 80 * bell) * 0.44;
    const bridgeMid = (seFaceAcross + -494) * 0.5;
    const bridgeLen = Math.max(36, Math.abs(-494 - seFaceAcross) + 6);

    em.pushBox(fA, standAlong - 5, seFaceAcross + 4, -2.2, 7.5, 16, 14.7, bridgeBody, { surf: em.surf.concrete, skipBottom: true });
    em.pushBox(fA, standAlong - 4, bridgeMid, 5.2, 4.2, bridgeLen, 4.2, bridgeGlass, {
      topRgb: bridgeBody,
      emit: 0.56,
      glass: 0.78,
      surf: em.surf.terminalGlass,
    });
    em.pushBox(fA, standAlong - 4, -502, -2.0, 2.4, 2.4, 7.4, darkSteel, { skipBottom: true });

    em.pushBox(fA, standAlong + 5, -678, 5.2, 4.2, 52, 4.2, bridgeGlass, {
      topRgb: bridgeBody,
      emit: 0.52,
      glass: 0.74,
      surf: em.surf.terminalGlass,
    });
    em.pushBox(fA, standAlong + 5, -700, -2.0, 2.4, 2.4, 7.4, darkSteel, { skipBottom: true });

    if (i % 3 !== 1) {
      const liv = JAPAN_AIRLINE_LIVERIES[i % JAPAN_AIRLINE_LIVERIES.length];
      pushParkedAirliner(em, fA, standAlong, -465, -Math.PI * 0.5, i >= 3 && i <= 7 ? 0.94 : 0.76, liv);
    }
  }

  // 3. Aeroplaza + Hotel Nikko Kansai Airport (46 m slab tower!) + KIX Rail Station + Multi-Story Parking Garages (P1-P4) + Elevated Viaduct
  em.pushBox(fA, 40, -768, -2.6, 340, 68, 25.6, t1Glass, {
    topRgb: aluRoof,
    emit: 0.78,
    glass: 0.86,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fA, 40, -768, 23, 348, 74, 3.2, aluRoof, { topRgb: aluRoofHi });
  // Hotel Nikko Kansai Airport vertical landmark slab rising cleanly behind Aeroplaza
  em.pushBox(fA, -95, -838, -2.6, 155, 36, 48.6, t1Glass, {
    topRgb: aluRoof,
    emit: 0.74,
    glass: 0.88,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fA, -95, -838, 46.0, 158, 38, 2.0, aluRib);
  // 4 Multi-Story Concrete Parking Decks (P1-P4) flanking Aeroplaza with horizontal louver ledges
  for (const [pa, pc, pl, pw, ph] of [
    [-440, -790, 210, 74, 18],
    [-440, -895, 195, 68, 17],
    [410, -790, 210, 74, 18],
    [410, -895, 195, 68, 17],
  ] as const) {
    em.pushBox(fA, pa, pc, -2.6, pl, pw, ph + 2.6, concreteDeck, { topRgb: tarmac, surf: em.surf.concrete, topSurf: em.surf.asphalt, skipBottom: true });
    for (let fl = 4.5; fl < ph - 1; fl += 4.5) {
      em.pushBox(fA, pa, pc, fl, pl + 1.4, pw + 1.4, 1.3, darkSteel);
    }
  }
  // Elevated landside departure roadway viaduct + pedestrian skybridge linking Terminal 1 & KIX Station
  em.pushBox(fA, 0, -692, 9.5, 44, 74, 6.2, bridgeGlass, { topRgb: aluRoof, emit: 0.72, glass: 0.86, surf: em.surf.terminalGlass });
  em.pushBox(fA, 0, -708, 7.6, 1380, 20, 2.2, concreteDeck, { topRgb: tarmac, topSurf: em.surf.asphalt });
  for (let va = -640; va <= 640; va += 128) {
    em.pushBox(fA, va, -708, -2.2, 4.2, 12.0, 10.0, concreteDeck, { surf: em.surf.concrete, skipBottom: true });
  }
  // KIX Airport Operations Office, Fire Station & Catering Complex filling out the SW/mid campus depth
  em.pushBox(fA, -760, -840, -2.6, 145, 58, 26.6, t1Glass, { topRgb: aluRoof, emit: 0.64, glass: 0.82, surf: em.surf.terminalGlass, skipBottom: true });
  em.pushBox(fA, 780, -840, -2.6, 155, 58, 24.6, t1Glass, { topRgb: aluRoof, emit: 0.64, glass: 0.82, surf: em.surf.terminalGlass, skipBottom: true });

  // 4. Detailed SW & NE International Cargo Terminals + Maintenance Hangars on Island 1 (cool white-steel industrial buildings!)
  const cargoBlocks: readonly [number, number, number, number, number][] = [
    [-1420, -560, 260, 92, 16.5],
    [-1120, -580, 210, 84, 15.5],
    [-1360, -790, 245, 88, 17.5],
    [-1050, -810, 195, 76, 14.5],
    [1180, -540, 240, 88, 16.5],
    [1480, -560, 260, 94, 18.0],
    [1260, -780, 225, 84, 15.5],
  ];
  for (const [ca, cc, cl, cw, ch] of cargoBlocks) {
    pushDetailedHangar(em, fA, ca, cc, cl, cw, ch, 1);
  }

  // 5. Twin 3D Cross-Channel Taxiway Bridges spanning the 208 m sea channel between Island 1 & Island 2
  for (const sBridge of [-1020, 1040]) {
    em.pushBox(fA, sBridge, -1104, 1.6, 56, 236, 3.2, darkSteel, { topRgb: tarmac, topSurf: em.surf.asphalt });
    for (const sideS of [-1, 1] as const) {
      em.pushBox(fA, sBridge + sideS * 27.2, -1104, 4.8, 1.4, 236, 1.8, aluRoof);
    }
    for (let k = -2; k <= 2; k++) {
      em.pushBox(fA, sBridge, -1104 + k * 42, -5.8, 44, 6.2, 8.0, [0.22, 0.24, 0.27], { surf: em.surf.concrete, skipBottom: true });
    }
  }

  // 6. KIX Terminal 2 LCC Complex (Peach hub!) + Island 2 FedEx/Cargo Sorting Hangars + 6 Parked Narrowbody Jets
  const hangarWallSrgb: RGB = [0.58, 0.62, 0.67];
  em.pushBox(fB, 180, 520, -2.6, 740, 76, 17.6, hangarWallSrgb, {
    topRgb: kixTealRoof,
    emit: 0.46,
    surf: em.surf.hangar,
    topSurf: em.surf.solid,
    skipBottom: true,
  });
  em.pushBox(fB, 180, 478, -2.4, 680, 12, 14.4, t1Glass, {
    topRgb: aluRoof,
    emit: 0.72,
    glass: 0.84,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fB, 180, 625, -2.6, 320, 64, 19.6, t1Glass, {
    topRgb: aluRoof,
    emit: 0.60,
    glass: 0.80,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  for (const [ca, cc, cl, cw, ch] of [
    [980, 560, 260, 88, 17.0],
    [1310, 560, 240, 84, 16.0],
    [-640, 540, 220, 82, 15.0],
    [-940, 550, 200, 76, 14.5],
  ] as const) {
    pushDetailedHangar(em, fB, ca, cc, cl, cw, ch, -1);
  }
  for (let i = 0; i < 6; i++) {
    const sa = -240 + i * 165;
    const liv = JAPAN_AIRLINE_LIVERIES[(i + 2) % JAPAN_AIRLINE_LIVERIES.length];
    pushParkedAirliner(em, fB, sa, 412, Math.PI * 0.5, 0.70, liv);
  }

  // 7. Aviation Jet-A1 Fuel Tank Farms + Geodesic ASR Radar Domes + Blast Deflector Fences on Island 1 & Island 2
  pushAviationFuelFarm(em, fA, -1720, -610, 2, 3, 13.5, 13.0, 36);
  pushAviationFuelFarm(em, fA, 1780, -620, 2, 2, 13.0, 12.5, 36);
  pushAirportRadarDome(em, fA, -1860, -820, 24, 6.6);
  pushAirportRadarDome(em, fB, 1580, 660, 22, 6.2);
  em.pushBox(fA, -1580, -455, -2.0, 140, 2.2, 8.2, aluRib, { surf: em.surf.solid, skipBottom: true });
  em.pushBox(fA, 1620, -455, -2.0, 140, 2.2, 8.2, aluRib, { surf: em.surf.solid, skipBottom: true });
}

/** Push parked 3D JAL/ANA commercial jets, aviation fuel farm, and ASR radar dome at Itami (ITM). */
export function pushItami3DProps(em: AirportPropEmitters, fItm32R: AirportPropFrame) {
  for (let i = 0; i < 6; i++) {
    const sa = -360 + i * 145;
    const liv = JAPAN_AIRLINE_LIVERIES[i % 2];
    pushParkedAirliner(em, fItm32R, sa, 218, Math.PI * 0.5, i === 2 || i === 3 ? 0.90 : 0.72, liv);
  }
  pushAviationFuelFarm(em, fItm32R, -740, 310, 2, 2, 11.0, 10.5, 30);
  pushAirportRadarDome(em, fItm32R, 680, 350, 20, 5.5);
}

/** Push Kobe Airport (UKB) 3D terminal concourse, 4 glazed jetbridges, detailed hangars, parked jets, fuel depot, and ASR radar dome. */
export function pushKobe3DProps(em: AirportPropEmitters, fKobe: AirportPropFrame) {
  const aluRoof: RGB = [0.40, 0.44, 0.49];
  const aluRoofHi: RGB = [0.48, 0.52, 0.57];
  const tGlass: RGB = [0.08, 0.16, 0.24];
  const bGlass: RGB = [0.11, 0.20, 0.28];

  em.pushBox(fKobe, 310, -372, -2.6, 520, 56, 17.6, tGlass, {
    topRgb: aluRoof,
    emit: 0.78,
    glass: 0.88,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fKobe, 310, -368, 15.0, 532, 66, 2.4, aluRoof, { topRgb: aluRoofHi });
  pushDetailedHangar(em, fKobe, -260, -355, 165, 64, 15.5, 1);
  pushDetailedHangar(em, fKobe, -470, -355, 150, 58, 14.5, 1);

  for (let i = 0; i < 4; i++) {
    const sa = 110 + i * 135;
    em.pushBox(fKobe, sa - 4, -330, 4.8, 3.8, 34, 3.8, bGlass, { topRgb: aluRoof, emit: 0.52, glass: 0.76, surf: em.surf.terminalGlass });
    em.pushBox(fKobe, sa - 4, -318, -2.0, 2.0, 2.0, 7.0, [0.14, 0.16, 0.19], { skipBottom: true });
    const liv = JAPAN_AIRLINE_LIVERIES[(i + 1) % JAPAN_AIRLINE_LIVERIES.length];
    pushParkedAirliner(em, fKobe, sa, -296, -Math.PI * 0.5, 0.70, liv);
  }
  pushAviationFuelFarm(em, fKobe, -720, -355, 1, 3, 10.0, 9.5, 28);
  pushAirportRadarDome(em, fKobe, -980, -400, 18, 5.2);
}

export function pushItamiAndKobe3DProps(
  em: AirportPropEmitters,
  fItm32R: AirportPropFrame,
  fKobe: AirportPropFrame,
) {
  pushItami3DProps(em, fItm32R);
  pushKobe3DProps(em, fKobe);
}

/**
 * Push the iconic 256 m SiS Rinku Gate Tower Building (りんくうゲートタワービル) and Izumisano/Rinku
 * Town coastal skyline towers at the mainland landing of Sky Gate Bridge R so KIX approaches have
 * unmistakable 3D horizon skyline depth!
 */
export function pushRinkuGateTowerAndWaterfront(
  em: AirportPropEmitters,
  ground: (x: number, z: number) => number,
) {
  const glassBlue: RGB = [0.12, 0.22, 0.34];
  const silverFrame: RGB = [0.42, 0.46, 0.51];
  const darkCrown: RGB = [0.16, 0.20, 0.25];

  const makeFrame = (lat: number, lon: number, angleRad = 0.68): AirportPropFrame => {
    const p = toLocal(lat, lon);
    const y = Math.max(2.0, ground(p.x, p.z));
    const ux = Math.cos(angleRad);
    const uz = Math.sin(angleRad);
    return { cx: p.x, cy: y, cz: p.z, ux, uz, rx: -uz, rz: ux };
  };

  // 1. SiS Rinku Gate Tower Building (256 m, 56 floors — 3rd tallest skyscraper in Japan!)
  const fTower = makeFrame(34.4109, 135.2995, 0.68);
  em.pushBox(fTower, 0, 0, -3.0, 74, 58, 29, silverFrame, { surf: em.surf.concrete, skipBottom: true });
  em.pushBox(fTower, 0, 0, 26, 48, 42, 122, glassBlue, {
    topRgb: silverFrame,
    emit: 0.72,
    glass: 0.90,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fTower, 0, 0, 148, 38, 34, 66, glassBlue, {
    topRgb: silverFrame,
    emit: 0.76,
    glass: 0.92,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fTower, 0, 0, 214, 28, 24, 30, silverFrame, {
    topRgb: darkCrown,
    emit: 0.62,
    glass: 0.80,
    surf: em.surf.terminalGlass,
    skipBottom: true,
  });
  em.pushBox(fTower, 0, 0, 244, 14, 10, 12, darkCrown);
  em.addLight(em.toWorld(fTower, -10, 0, 258), [1.0, 0.12, 0.08], 5.4, 1.0);
  em.addLight(em.toWorld(fTower, 10, 0, 258), [1.0, 0.12, 0.08], 5.4, 1.0);

  // 2. Flanking Rinku Town & Izumisano coastal waterfront skyline towers
  const neighbors: readonly [number, number, number, number, number][] = [
    [34.4084, 135.2970, 56, 36, 82],   // Rinku Pleasure Town / Seacle
    [34.4136, 135.3025, 48, 32, 68],   // OMO Kansai Airport hotel tower
    [34.4062, 135.2932, 92, 46, 36],   // Rinku Premium Outlets coastal block
    [34.4168, 135.3068, 44, 32, 58],   // Izumisano waterfront residential tower
    [34.4215, 135.3112, 52, 34, 72],   // Izumisano North Bay high-rise
    [34.4260, 135.3168, 48, 32, 54],   // Kaizuka coastal apartment tower
    [34.4030, 135.2890, 58, 36, 46],   // Tajiri / Rinku South bayfront complex
    [34.4118, 135.3055, 46, 34, 96],   // Rinku Central Office Tower
  ];
  for (const [lat, lon, l, w, h] of neighbors) {
    const fn = makeFrame(lat, lon, 0.68);
    em.pushBox(fn, 0, 0, -3.0, l, w, h + 3.0, glassBlue, {
      topRgb: silverFrame,
      emit: 0.56,
      glass: 0.78,
      surf: em.surf.terminalGlass,
      skipBottom: true,
    });
  }
}
