import * as THREE from 'three';
import type { BuildingColliderWorld, ColliderPrimitive } from './building-collider';
import { CLOUD_SHADOW_GLSL, ENV_GLSL, type Env } from './env';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl';
import { toLocal } from './geo';
import type { GroundElevationSample } from './navigation-plan';
import {
  AIRPORT_RUNWAYS,
  AIRPORTS_CATALOG,
  ATC_TOWERS,
  HELIPADS,
  computeTouchdownRubberLayout,
  getAirportOffshoreBridges,
  getAirportTerminalSpec,
  isKansaiAirport,
  metricScaleAtLat,
  parseRunwayDesignators,
  resolveAirportMeta,
  resolveRunwayTaxiSide,
  type AirportId,
  type AirportMeta,
  type AirportTerminalSpec,
  type AtcTowerSpec,
  type OffshoreBridgeSpec,
  type RunwaySpec,
  type TouchdownRubberLayout,
} from './airports-data';
import {
  KANSAI_OFFSHORE_SEAWALLS,
  buildKansaiTetrapodReefMesh,
  pushArmoredSeawallEmbankment,
} from './airport-seawall';
import {
  pushItami3DProps,
  pushKix3DArchitecture,
  pushKobe3DProps,
  pushRinkuGateTowerAndWaterfront,
  type AirportPropEmitters,
} from './airport-3d-props';
import { releaseGeometryOnUpload } from './geometry-memory';
import { finishSteps, yieldFrameWork } from './task-yield';
import {
  NATIONWIDE_TRAFFIC_COUNT,
  NATIONWIDE_TRAFFIC_SLOTS,
  createNationwideTrafficPose,
  evalNationwideTrafficPose,
  resolveSlotRunwayIndex,
  type NationwideRunwayTrack,
} from './nationwide-air-traffic';
export {
  AIRPORT_OFFSHORE_BRIDGES,
  AIRPORT_RUNWAYS,
  AIRPORT_TERMINAL_SPECS,
  AIRPORTS_CATALOG,
  ATC_TOWERS,
  HELIPADS,
  getAirportApproachRunways,
  getAirportByCode,
  getAirportOffshoreBridges,
  getAirportTerminalSpec,
  inAirportBuildingMask,
  inAirportClearing,
  parseRunwayDesignators,
  resolveAirportLedgerElevation,
  resolveAirportMeta,
  type AirportApproachRunwayOption,
  type AirportId,
  type AirportMeta,
  type AirportTerminalSpec,
  type AtcTowerSpec,
  type HelipadSpec,
  type OffshoreBridgeSpec,
  type RunwaySpec,
} from './airports-data';

export type SceneEnv = Env;

/** Return the `BuildingColliderWorld` source ID for any nationwide airport (e.g. `'nationwide-airport-HND'`). */
export function airportColliderSourceId(iata: string): string {
  return `nationwide-airport-${iata.trim().toUpperCase()}`;
}

/** Collider source ID registered in `BuildingColliderWorld` when Haneda (`HND`) is mounted. */
export const HANEDA_COLLIDER_SOURCE_ID = airportColliderSourceId('HND');

export interface RenderOriginLike {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
  /** Optional Kansai core flag; when true, nationwide ambient airliner traffic stays hidden/paused. */
  inKansai?: boolean;
}

export interface NationwideAirportsOptions {
  /** Optional 3D building collider world for all 8 nationwide airports (towers, terminals, jetbridges, canopies, hangars, bridges). */
  collider?: BuildingColliderWorld | null;
  /** Optional ground elevation sampler reporting loaded vs unloaded DEM state for AIP ledger fallback. */
  sampleGround?: (wx: number, wz: number) => GroundElevationSample;
}

export interface NationwideAirportsController {
  readonly runwayGroup: THREE.Group;
  readonly towerGroup: THREE.Group;
  /** Lightweight local ambient airliner group (mount inside `trueMetricGroup`; 2 draw calls total). */
  readonly trafficGroup: THREE.Group;
  /** Precompile shared airport, tower, lighting, and ambient-traffic ShaderMaterials ahead of first draw. */
  getWarmupGroup(): THREE.Group;
  prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void>;
  setCollider?(collider: BuildingColliderWorld | null): void;
  update(
    camWx: number,
    camWz: number,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
    tSec: number,
    playerPos?: { x: number; y: number; z: number } | null,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ): void;
  ensureAirport(
    airportId: AirportId,
    origin: RenderOriginLike,
    groundAt: (x: number, z: number) => number,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ): void;
  ensureAirportAsync(
    airportId: AirportId,
    origin: RenderOriginLike,
    groundAt: GroundFn,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
    signal?: AbortSignal,
  ): Promise<void>;
  getMountedIds(): AirportId[];
  dispose(): void;
}

type RGB = readonly [number, number, number];
type GroundFn = (x: number, z: number) => number;

/** Surface texture class encoded per vertex for procedural shader detailing. */
const SURF = {
  solid: 0,
  asphalt: 1,
  concrete: 2,
  turf: 3,
  seawall: 4,
  terminalGlass: 5,
  hangarMetal: 6,
  runwayRubber: 7,
} as const;

interface MeshBuilder {
  pos: number[];
  nrm: number[];
  col: number[];
  emit: number[];
  glass: number[];
  surf: number[];
  lightPos: number[];
  lightCol: number[];
  lightSize: number[];
  lightPhase: number[];
  glowPos: number[];
  glowUv: number[];
  glowCol: number[];
}

function createBuilder(): MeshBuilder {
  return {
    pos: [], nrm: [], col: [], emit: [], glass: [], surf: [],
    lightPos: [], lightCol: [], lightSize: [], lightPhase: [],
    glowPos: [], glowUv: [], glowCol: [],
  };
}

/** Local frame oriented along vector (ux, uz) with right perpendicular (rx, rz) = (-uz, ux). */
interface LocalFrame {
  cx: number;
  cy: number;
  cz: number;
  ux: number;
  uz: number;
  rx: number;
  rz: number;
  /** Optional terrain sampler for inland runways/taxiways that drape smoothly onto ground elevation. */
  drape?: (x: number, z: number) => number;
}

function frameFromEndpoints(
  a: { x: number; z: number },
  b: { x: number; z: number },
  y: number,
  drape?: (x: number, z: number) => number,
): { frame: LocalFrame; length: number } {
  const dx = b.x - a.x, dz = b.z - a.z;
  const length = Math.hypot(dx, dz) || 1;
  const ux = dx / length, uz = dz / length;
  return {
    length,
    frame: { cx: (a.x + b.x) * 0.5, cy: y, cz: (a.z + b.z) * 0.5, ux, uz, rx: -uz, rz: ux, drape },
  };
}

function baseYAt(f: LocalFrame, along: number, across: number): number {
  if (!f.drape) return f.cy;
  const wx = f.cx + f.ux * along + f.rx * across;
  const wz = f.cz + f.uz * along + f.rz * across;
  return f.drape(wx, wz) + f.cy;
}

function toWorld(f: LocalFrame, along: number, across: number, up: number): [number, number, number] {
  const wx = f.cx + f.ux * along + f.rx * across;
  const wz = f.cz + f.uz * along + f.rz * across;
  const by = f.drape ? f.drape(wx, wz) + f.cy : f.cy;
  return [wx, by + up, wz];
}

function toWorldFixedY(f: LocalFrame, along: number, across: number, absY: number): [number, number, number] {
  return [f.cx + f.ux * along + f.rx * across, absY, f.cz + f.uz * along + f.rz * across];
}

function pushQuad(
  b: MeshBuilder,
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  n: [number, number, number],
  rgb: RGB,
  em = 0,
  gl = 0,
  sf = 0,
) {
  for (const v of [p0, p1, p2, p0, p2, p3]) {
    b.pos.push(v[0], v[1], v[2]);
    b.nrm.push(n[0], n[1], n[2]);
    b.col.push(rgb[0], rgb[1], rgb[2]);
    b.emit.push(em);
    b.glass.push(gl);
    b.surf.push(sf);
  }
}

function pushBox(
  b: MeshBuilder,
  f: LocalFrame,
  along: number,
  across: number,
  yBottom: number,
  len: number,
  wid: number,
  h: number,
  rgb: RGB,
  opts?: { topRgb?: RGB; emit?: number; topEmit?: number; glass?: number; surf?: number; topSurf?: number; skipBottom?: boolean },
) {
  const hl = len * 0.5, hw = wid * 0.5;
  // Anchor building footprints at their center terrain height so floors stay perfectly level on gentle slopes
  const anchorY = baseYAt(f, along, across);
  const y0 = anchorY + yBottom;
  const y1 = y0 + h;
  const b00 = toWorldFixedY(f, along - hl, across - hw, y0);
  const b10 = toWorldFixedY(f, along + hl, across - hw, y0);
  const b11 = toWorldFixedY(f, along + hl, across + hw, y0);
  const b01 = toWorldFixedY(f, along - hl, across + hw, y0);
  const t00 = toWorldFixedY(f, along - hl, across - hw, y1);
  const t10 = toWorldFixedY(f, along + hl, across - hw, y1);
  const t11 = toWorldFixedY(f, along + hl, across + hw, y1);
  const t01 = toWorldFixedY(f, along - hl, across + hw, y1);
  const em = opts?.emit ?? 0;
  const topEm = opts?.topEmit ?? em * 0.18;
  const gl = opts?.glass ?? 0;
  const sf = opts?.surf ?? (gl > 0.35 ? SURF.terminalGlass : SURF.solid);
  const topSf = opts?.topSurf ?? SURF.solid;
  const topRgb = opts?.topRgb ?? rgb;
  const sideA: RGB = [rgb[0] * 0.94, rgb[1] * 0.94, rgb[2] * 0.94];
  const sideB: RGB = [rgb[0] * 0.88, rgb[1] * 0.88, rgb[2] * 0.88];

  pushQuad(b, t00, t01, t11, t10, [0, 1, 0], topRgb, topEm, gl * 0.15, topSf);
  pushQuad(b, b10, b11, t11, t10, [f.ux, 0, f.uz], sideA, em, gl, sf);
  pushQuad(b, b01, b00, t00, t01, [-f.ux, 0, -f.uz], sideA, em, gl, sf);
  pushQuad(b, b11, b01, t01, t11, [f.rx, 0, f.rz], sideB, em, gl, sf);
  pushQuad(b, b00, b10, t10, t00, [-f.rx, 0, -f.rz], sideB, em, gl, sf);
  if (!opts?.skipBottom) {
    pushQuad(b, b00, b10, b11, b01, [0, -1, 0], sideB, 0, 0, sf);
  }
}

/** Push a flat upward-facing quad guaranteed CCW for normal (0, 1, 0) regardless of vertex orientation. */
function pushTopQuad(
  b: MeshBuilder,
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  rgb: RGB,
  em = 0,
  gl = 0,
  sf = 0,
) {
  const e1x = p1[0] - p0[0], e1z = p1[2] - p0[2];
  const e2x = p2[0] - p0[0], e2z = p2[2] - p0[2];
  // Right-handed cross product Y component: e1z * e2x - e1x * e2z
  if (e1z * e2x - e1x * e2z >= 0) {
    pushQuad(b, p0, p1, p2, p3, [0, 1, 0], rgb, em, gl, sf);
  } else {
    pushQuad(b, p0, p3, p2, p1, [0, 1, 0], rgb, em, gl, sf);
  }
}

/** Push a vertex-colored upward-facing quad guaranteed CCW for normal (0, 1, 0). */
function pushColoredTopQuad(
  b: MeshBuilder,
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  c0: RGB,
  c1: RGB,
  c2: RGB,
  c3: RGB,
  sf = 0,
) {
  const e1x = p1[0] - p0[0], e1z = p1[2] - p0[2];
  const e2x = p2[0] - p0[0], e2z = p2[2] - p0[2];
  const verts: Array<[[number, number, number], RGB]> =
    e1z * e2x - e1x * e2z >= 0
      ? [[p0, c0], [p1, c1], [p2, c2], [p0, c0], [p2, c2], [p3, c3]]
      : [[p0, c0], [p3, c3], [p2, c2], [p0, c0], [p2, c2], [p1, c1]];
  for (const [v, rgb] of verts) {
    b.pos.push(v[0], v[1], v[2]);
    b.nrm.push(0, 1, 0);
    b.col.push(rgb[0], rgb[1], rgb[2]);
    b.emit.push(0);
    b.glass.push(0);
    b.surf.push(sf);
  }
}

/**
 * Build a single-height (y + 0.16) non-overlapping multi-lane feathered twin main-gear touchdown
 * rubber mesh. Avoids stacked-layer Z-fighting and terrain-drape chord penetration.
 */
function pushTouchdownRubberZone(
  b: MeshBuilder,
  f: LocalFrame,
  dir: -1 | 1,
  layout: TouchdownRubberLayout,
  y: number,
  asphalt: RGB,
  rubberCore: RGB,
) {
  if (layout.lengthM < 20) return;
  const longT = [0, 0.20, 0.48, 0.78, 1.0];
  const longW = [0.0, 0.74, 1.0, 0.62, 0.0];
  const latU = [-1.0, -0.72, -0.50, -0.26, 0.0, 0.26, 0.50, 0.72, 1.0];
  const latW = [0.0, 0.42, 1.0, 0.52, 0.34, 0.52, 1.0, 0.42, 0.0];
  const lerpRgb = (t: number): RGB => [
    asphalt[0] + (rubberCore[0] - asphalt[0]) * t,
    asphalt[1] + (rubberCore[1] - asphalt[1]) * t,
    asphalt[2] + (rubberCore[2] - asphalt[2]) * t,
  ];
  const gridP: [number, number, number][][] = [];
  const gridC: RGB[][] = [];
  for (let i = 0; i < longT.length; i++) {
    const along = dir * (layout.startFromCenter + layout.lengthM * longT[i]);
    const rowP: [number, number, number][] = [];
    const rowC: RGB[] = [];
    for (let j = 0; j < latU.length; j++) {
      rowP.push(toWorld(f, along, latU[j] * layout.halfWidthM, y));
      rowC.push(lerpRgb(longW[i] * latW[j]));
    }
    gridP.push(rowP);
    gridC.push(rowC);
  }
  for (let i = 0; i < longT.length - 1; i++) {
    for (let j = 0; j < latU.length - 1; j++) {
      pushColoredTopQuad(
        b,
        gridP[i][j],
        gridP[i][j + 1],
        gridP[i + 1][j + 1],
        gridP[i + 1][j],
        gridC[i][j],
        gridC[i][j + 1],
        gridC[i + 1][j + 1],
        gridC[i + 1][j],
        SURF.runwayRubber,
      );
    }
  }
}

/** Build an ICAO/JCAB V-shaped yellow blast-pad chevron pointing toward the runway threshold. */
function pushBlastChevron(
  b: MeshBuilder,
  f: LocalFrame,
  apexAlong: number,
  dir: -1 | 1,
  halfSpan: number,
  armRun: number,
  barWidth: number,
  y: number,
  col: RGB,
) {
  const tipAlong = apexAlong + dir * armRun;
  for (const side of [-1, 1] as const) {
    const p0 = toWorld(f, apexAlong, 0, y);
    const p1 = toWorld(f, tipAlong, side * halfSpan, y);
    const p2 = toWorld(f, tipAlong + dir * barWidth, side * halfSpan, y);
    const p3 = toWorld(f, apexAlong + dir * barWidth, 0, y);
    pushTopQuad(b, p0, p1, p2, p3, col);
  }
}

/** Push a flat or terrain-draped surface strip, subdivided along length when `f.drape` is active. */
function pushStripTop(
  b: MeshBuilder,
  f: LocalFrame,
  along: number,
  across: number,
  y: number,
  len: number,
  wid: number,
  rgb: RGB,
  em = 0,
  sf = 0,
) {
  const hl = len * 0.5, hw = wid * 0.5;
  const segs = f.drape && len > 65 ? Math.max(2, Math.ceil(len / 50)) : 1;
  const step = len / segs;
  for (let i = 0; i < segs; i++) {
    const a0 = along - hl + i * step;
    const a1 = a0 + step;
    const p0 = toWorld(f, a0, across - hw, y);
    const p1 = toWorld(f, a0, across + hw, y);
    const p2 = toWorld(f, a1, across + hw, y);
    const p3 = toWorld(f, a1, across - hw, y);
    pushQuad(b, p0, p1, p2, p3, [0, 1, 0], rgb, em, 0, sf);
  }
}

function addLight(b: MeshBuilder, p: [number, number, number], rgb: RGB, size: number, phase = 0) {
  b.lightPos.push(p[0], p[1], p[2]);
  b.lightCol.push(rgb[0], rgb[1], rgb[2]);
  b.lightSize.push(size);
  b.lightPhase.push(phase);
}

/** Add a soft radial floodlight pool illuminating terminal gates, aprons and roadways at night. */
function pushApronGlow(
  b: MeshBuilder,
  f: LocalFrame,
  along: number,
  across: number,
  len: number,
  wid: number,
  rgb: RGB,
  yOff = 0.55,
) {
  const hl = len * 0.5, hw = wid * 0.5;
  const p0 = toWorld(f, along - hl, across - hw, yOff);
  const p1 = toWorld(f, along - hl, across + hw, yOff);
  const p2 = toWorld(f, along + hl, across + hw, yOff);
  const p3 = toWorld(f, along + hl, across - hw, yOff);
  const uvs: [number, number][] = [[-1, -1], [-1, 1], [1, 1], [-1, -1], [1, 1], [1, -1]];
  const verts = [p0, p1, p2, p0, p2, p3];
  for (let i = 0; i < 6; i++) {
    b.glowPos.push(verts[i][0], verts[i][1], verts[i][2]);
    b.glowUv.push(uvs[i][0], uvs[i][1]);
    b.glowCol.push(rgb[0], rgb[1], rgb[2]);
  }
}

/** Build an authentic Air Traffic Control Tower (podium + ribbed shaft + equipment gallery + flared glazed cab + radome + beacons). */
function pushControlTower(b: MeshBuilder, f: LocalFrame, along: number, across: number, baseY: number, height: number) {
  const concrete: RGB = [0.68, 0.70, 0.72];
  const trimDark: RGB = [0.36, 0.39, 0.42];
  const cabGlass: RGB = [0.06, 0.14, 0.20];
  const roofWhite: RGB = [0.84, 0.86, 0.88];
  // Operations base podium with glazed windows
  pushBox(b, f, along, across, baseY - 1.5, 34, 28, Math.min(14, height * 0.24) + 1.5, [0.56, 0.59, 0.62], {
    emit: 0.46, glass: 0.58, surf: SURF.terminalGlass, skipBottom: true,
  });
  // Fluted vertical concrete shaft with vertical dark service core strips
  const shaftH = height - 11.5;
  pushBox(b, f, along, across, baseY, 12.5, 12.5, shaftH, concrete, { skipBottom: true });
  pushBox(b, f, along, across, baseY, 13.6, 5.2, shaftH - 2, trimDark, { skipBottom: true });
  pushBox(b, f, along, across, baseY, 5.2, 13.6, shaftH - 2, trimDark, { skipBottom: true });
  // Cantilevered equipment & radar gallery below cab
  pushBox(b, f, along, across, baseY + shaftH - 3.2, 17.5, 17.5, 3.2, trimDark, { emit: 0.24 });
  pushBox(b, f, along, across, baseY + shaftH, 19.5, 19.5, 1.4, concrete);
  // Flared panoramic glazed ATC control cab (bright warm-cyan instrument room glow at night!)
  pushBox(b, f, along, across, baseY + shaftH + 1.4, 20.5, 20.5, 6.4, cabGlass, {
    emit: 1.0, glass: 0.96, surf: SURF.terminalGlass, topRgb: roofWhite,
  });
  // Overhanging sun-visor roof + upper antenna deck + white ASR radome
  pushBox(b, f, along, across, baseY + shaftH + 7.8, 24.0, 24.0, 1.8, roofWhite, { emit: 0.22 });
  pushBox(b, f, along, across, baseY + shaftH + 9.6, 8.2, 8.2, 4.8, [0.86, 0.88, 0.90]);
  pushBox(b, f, along, across, baseY + shaftH + 14.4, 0.8, 0.8, 5.5, [0.80, 0.24, 0.20]);
  // Restrained red aviation obstruction beacon + vivid rotating emerald/white airport aerodrome beacon
  const anchorY = baseYAt(f, along, across) + baseY;
  addLight(b, toWorldFixedY(f, along, across, anchorY + shaftH + 20.2), [1.0, 0.10, 0.06], 4.6, 1.0);
  addLight(b, toWorldFixedY(f, along + 7, across, anchorY + shaftH + 11.2), [0.16, 1.0, 0.46], 7.4, 2.0);
}

/** Build a tall apron floodlight mast illuminating terminal gates & stands at night. */
function pushApronFloodlight(
  b: MeshBuilder,
  f: LocalFrame,
  along: number,
  across: number,
  height = 24,
  lampCol: RGB = [1.0, 0.90, 0.72],
  glowRadius = 115,
) {
  pushBox(b, f, along, across, -0.6, 1.2, 1.2, height + 0.6, [0.58, 0.60, 0.62], { skipBottom: true });
  pushBox(b, f, along, across, height - 0.8, 5.8, 1.8, 1.5, [0.90, 0.92, 0.94], { emit: 1.0 });
  const anchorY = baseYAt(f, along, across);
  addLight(b, toWorldFixedY(f, along, across, anchorY + height + 0.8), lampCol, 6.8, 0);
  if (glowRadius > 0) {
    pushApronGlow(b, f, along, across, glowRadius * 1.55, glowRadius * 1.55, [lampCol[0] * 0.36, lampCol[1] * 0.31, lampCol[2] * 0.23], 0.55);
  }
}

/** Non-overlapping ICAO Annex 14 block-stroke glyph rectangles [x0, y0, x1, y1] in [-1..1] x [-1..1]. */
const RUNWAY_GLYPHS: Record<string, readonly (readonly [number, number, number, number])[]> = {
  '0': [[-1, 0.72, 1, 1], [-1, -1, 1, -0.72], [-1, -0.72, -0.64, 0.72], [0.64, -0.72, 1, 0.72]],
  '1': [[0.06, -0.74, 0.44, 1], [-0.36, 0.66, 0.06, 0.94], [-0.55, -1, 0.85, -0.74]],
  '2': [[-1, 0.72, 1, 1], [0.64, 0.14, 1, 0.72], [-1, -0.14, 1, 0.14], [-1, -0.72, -0.64, -0.14], [-1, -1, 1, -0.72]],
  '3': [[-1, 0.72, 1, 1], [-0.68, -0.14, 0.64, 0.14], [-1, -1, 1, -0.72], [0.64, -0.72, 1, 0.72]],
  '4': [[-1, 0.14, -0.64, 1], [-1, -0.14, 0.42, 0.14], [0.42, -1, 0.78, 1]],
  '5': [[-1, 0.72, 1, 1], [-1, 0.14, -0.64, 0.72], [-1, -0.14, 1, 0.14], [0.64, -0.72, 1, -0.14], [-1, -1, 1, -0.72]],
  '6': [[-1, 0.72, 1, 1], [-1, -0.72, -0.64, 0.72], [-0.64, -0.14, 1, 0.14], [0.64, -0.72, 1, -0.14], [-1, -1, 1, -0.72]],
  '7': [[-1, 0.72, 1, 1], [-1, 0.42, -0.64, 0.72], [0.56, -1, 0.94, 0.72]],
  '8': [[-1, 0.72, 1, 1], [-0.64, -0.14, 0.64, 0.14], [-1, -1, 1, -0.72], [-1, -0.72, -0.64, 0.72], [0.64, -0.72, 1, 0.72]],
  '9': [[-1, 0.72, 1, 1], [-1, -0.14, -0.64, 0.72], [-0.64, -0.14, 0.64, 0.14], [0.64, -0.72, 1, 0.72], [-1, -1, 1, -0.72]],
  L: [[-0.90, -0.72, -0.52, 1], [-0.90, -1, 0.90, -0.72]],
  R: [[-0.92, -1, -0.56, 1], [-0.56, 0.72, 0.82, 1], [0.46, 0.14, 0.82, 0.72], [-0.56, -0.12, 0.82, 0.14], [0.38, -1, 0.78, -0.12]],
  C: [[-0.92, 0.72, 0.92, 1], [-0.92, -0.72, -0.56, 0.72], [-0.92, -1, 0.92, -0.72]],
};

/**
 * Paint a crisp ICAO runway designator (e.g. '32L', '14R', '09') upright for pilots approaching
 * threshold `dir` (-1 = start threshold looking +along; +1 = end threshold looking -along).
 * Merged straight into the existing airport solid MeshBuilder (0 extra draw calls).
 */
function pushRunwayDesignator(
  b: MeshBuilder,
  f: LocalFrame,
  dir: -1 | 1,
  halfL: number,
  width: number,
  y: number,
  designator: string,
  paint: RGB,
) {
  const clean = designator.trim().toUpperCase();
  if (!clean) return;
  const digits = clean.slice(0, 2);
  const letter = clean.length >= 3 ? clean[2] : '';
  const scale = Math.min(1, width / 56);
  const fwd = -dir; // +1 at start threshold (dir=-1), -1 at end threshold (dir=+1)

  const pushGlyph = (ch: string, centerAlong: number, centerAcross: number, halfW: number, halfH: number) => {
    const rects = RUNWAY_GLYPHS[ch];
    if (!rects) return;
    for (const [x0, y0, x1, y1] of rects) {
      const a0 = centerAlong + fwd * y0 * halfH;
      const a1 = centerAlong + fwd * y1 * halfH;
      const c0 = centerAcross + fwd * x0 * halfW;
      const c1 = centerAcross + fwd * x1 * halfW;
      const p0 = toWorld(f, a0, c0, y);
      const p1 = toWorld(f, a0, c1, y);
      const p2 = toWorld(f, a1, c1, y);
      const p3 = toWorld(f, a1, c0, y);
      pushTopQuad(b, p0, p1, p2, p3, paint);
    }
  };

  // Place 2-digit runway number cleanly past piano keys (-halfL+46) and ahead of first centerline dash (-halfL+90)
  const numAlong = dir * (halfL - (letter ? 75 : 68));
  const halfH = 5.6 * scale;
  const halfW = 2.25 * scale;
  const digitSep = 3.15 * scale;
  if (digits.length === 2) {
    pushGlyph(digits[0], numAlong, -fwd * digitSep, halfW, halfH);
    pushGlyph(digits[1], numAlong, fwd * digitSep, halfW, halfH);
  } else {
    pushGlyph(digits[0], numAlong, 0, halfW, halfH);
  }
  if (letter) {
    // ICAO Annex 14: L/R/C letter sits directly below the runway number (closer to threshold)
    pushGlyph(letter, dir * (halfL - 58.5), 0, 2.35 * scale, 4.1 * scale);
  }
}

/**
 * Build a complete high-detail runway with grooved asphalt texture, tire-skid touchdown zones,
 * painted ICAO runway designators (e.g. 32L/14R), distance-remaining boards, piano-key thresholds,
 * aiming points, centerline dashes, ICAO-accurate PAPI, and bright full-spectrum night lighting.
 */
function pushRunway(
  b: MeshBuilder,
  f: LocalFrame,
  length: number,
  width: number,
  y: number,
  opts?: {
    approachLen?: number;
    overWater?: boolean;
    papiSides?: [1 | -1, 1 | -1];
    ilsFurnitureSide?: 1 | -1;
    designators?: [string, string];
  },
) {
  const asphalt: RGB = [0.068, 0.072, 0.080];
  const shoulder: RGB = [0.115, 0.120, 0.128];
  const blastPad: RGB = [0.088, 0.094, 0.102];
  const paint: RGB = [0.92, 0.93, 0.94];
  const yellow: RGB = [0.84, 0.68, 0.16];
  const halfL = length * 0.5;
  const halfW = width * 0.5;

  // Paved shoulders + main textured grooved asphalt runway
  pushStripTop(b, f, 0, 0, y + 0.06, length + 110, width + 16, shoulder, 0, SURF.asphalt);
  pushStripTop(b, f, 0, 0, y + 0.13, length, width, asphalt, 0, SURF.asphalt);
  // Stopway / blast pads at both ends
  pushStripTop(b, f, -halfL - 32, 0, y + 0.11, 56, width, blastPad, 0, SURF.asphalt);
  pushStripTop(b, f, halfL + 32, 0, y + 0.11, 56, width, blastPad, 0, SURF.asphalt);
  // Single-height (y + 0.16) feathered twin main-gear touchdown rubber mesh at both ends (zero Z-fighting, zero extra draw calls)
  const tdzLayout = computeTouchdownRubberLayout(length, width);
  const rubberCore: RGB = [0.028, 0.030, 0.035];
  for (const dir of [-1, 1] as const) {
    pushTouchdownRubberZone(b, f, dir, tdzLayout, y + 0.16, asphalt, rubberCore);
  }
  // Swept ICAO V-shaped yellow blast-pad chevrons pointing toward threshold
  const chevHalfSpan = Math.min(width * 0.42, 18.5);
  const chevRun = Math.min(chevHalfSpan * 0.72, 13.5);
  for (const dir of [-1, 1] as const) {
    for (const off of [8, 24, 40]) {
      pushBlastChevron(b, f, dir * (halfL + off), dir, chevHalfSpan, chevRun, 2.5, y + 0.19, yellow);
    }
  }

  // Crisp white runway edge stripes
  for (const side of [-1, 1]) {
    pushStripTop(b, f, 0, side * (halfW - 1.1), y + 0.21, length - 4, 1.25, paint);
  }
  // Centerline dashes every 55 m
  for (let s = -halfL + 105; s <= halfL - 105; s += 55) {
    pushStripTop(b, f, s, 0, y + 0.21, 30, 1.35, paint);
  }
  // Piano-key threshold stripes, aiming point blocks (300 m) & touchdown zone (TDZ) pairs
  const bars = width >= 55 ? 6 : 4;
  for (const dir of [-1, 1] as const) {
    for (let k = 1; k <= bars; k++) {
      const across = (k / (bars + 0.6)) * (halfW - 4.2);
      for (const side of [-1, 1]) {
        pushStripTop(b, f, dir * (halfL - 28), side * across, y + 0.21, 36, 2.1, paint);
      }
    }
    for (const side of [-1, 1]) {
      pushStripTop(b, f, dir * (halfL - 300), side * (halfW * 0.36), y + 0.21, 54, 7.2, paint);
    }
    for (const d of [150, 460, 610]) {
      if (d < halfL - 120) {
        for (const side of [-1, 1]) {
          pushStripTop(b, f, dir * (halfL - d), side * (halfW * 0.34), y + 0.21, 24, 3.3, paint);
        }
      }
    }
    const des = opts?.designators?.[dir === -1 ? 0 : 1];
    if (des && length >= 1100) {
      pushRunwayDesignator(b, f, dir, halfL, width, y + 0.215, des, paint);
    }
  }

  // ICAO black/white airfield distance-remaining marker boards every 300 m (~1,000 ft) on the non-taxiway
  // side of the runway (completely clear of taxiway connectors & PAPI), double-faced along ±along (0 extra draw calls)
  if (length >= 1400) {
    const signCasing: RGB = [0.065, 0.072, 0.082];
    const signFace: RGB = [0.84, 0.86, 0.88];
    const signSide = -(opts?.ilsFurnitureSide ?? 1);
    const signAcross = signSide * (halfW + 13.5);
    const numMarkers = Math.min(13, Math.floor((length - 320) / 300));
    const spanStart = -((numMarkers - 1) * 300) * 0.5;
    for (let k = 0; k < numMarkers; k++) {
      const along = spanStart + k * 300;
      if (Math.abs(Math.abs(along) - (halfL - 340)) < 40) continue; // keep clear of PAPI arrays
      pushBox(b, f, along, signAcross, y, 0.48, 1.85, 1.35, signCasing, { skipBottom: true });
      // Crisp illuminated sign faces on BOTH approach faces (+along and -along) outside the 0.48 m housing
      pushBox(b, f, along - 0.27, signAcross, y + 0.22, 0.08, 1.40, 0.90, signFace, { emit: 0.44, skipBottom: true });
      pushBox(b, f, along + 0.27, signAcross, y + 0.22, 0.08, 1.40, 0.90, signFace, { emit: 0.44, skipBottom: true });
    }
  }

  // 1. Bright Runway Edge Lights (REDL every 45 m: crisp warm-white, switching to vivid golden amber in final 600 m!)
  const edgeStep = 45;
  for (let s = -halfL; s <= halfL; s += edgeStep) {
    const nearEnd = halfL - Math.abs(s) < 600;
    const edgeRgb: RGB = nearEnd ? [1.0, 0.66, 0.10] : [1.0, 0.96, 0.86];
    for (const side of [-1, 1]) {
      addLight(b, toWorld(f, s, side * (halfW + 2.6), y + 1.15), edgeRgb, nearEnd ? 4.9 : 4.5, 0);
    }
  }
  // 2. Dense Runway Centerline Lights (RCL every 30 m: white -> alternating ruby-red/white last 900 m -> ruby-red last 300 m)
  // Plus directional forward-cast asphalt light pools every 90 m merged into the shared apron-glow draw call (0 extra draw calls!)
  const clStep = 30;
  let clIdx = 0;
  for (let s = -halfL + 30; s <= halfL - 30; s += clStep, clIdx++) {
    const distFromEnd = halfL - Math.abs(s);
    const clRgb: RGB = distFromEnd < 300
      ? [1.0, 0.10, 0.06]
      : (distFromEnd < 900 && clIdx % 2 === 1) ? [1.0, 0.14, 0.08] : [0.98, 0.98, 0.94];
    addLight(b, toWorld(f, s, 0, y + 0.95), clRgb, 3.4, 0);
    if (clIdx % 3 === 0) {
      const poolRgb: RGB = distFromEnd < 300
        ? [0.46, 0.09, 0.06]
        : [0.34, 0.31, 0.25];
      pushApronGlow(b, f, s, 0, 52, 14.5, poolRgb, y + 0.27);
    }
  }
  for (const dir of [-1, 1] as const) {
    pushApronGlow(b, f, dir * (halfL - 6), 0, 18, width * 0.92, [0.08, 0.38, 0.18], y + 0.28);
  }

  // 3. Vivid emerald threshold wing bars + ruby end lights + TDZ bars + ICAO PAPI + ALSF-II Approach Lights
  const approachLen = opts?.approachLen ?? 540;
  const papiSideStart = opts?.papiSides?.[0] ?? -1; // default pilot's LEFT side when landing from start (dir=-1 -> -rx)
  const papiSideEnd = opts?.papiSides?.[1] ?? 1;    // default pilot's LEFT side when landing from end (dir=+1 -> +rx)
  for (const dir of [-1, 1] as const) {
    // Threshold vivid emerald-green wing bars + ruby-red end lights
    for (let k = -6; k <= 6; k++) {
      addLight(b, toWorld(f, dir * halfL, k * (width / 11.5), y + 1.25), [0.06, 1.0, 0.36], 5.3, 0);
      if (Math.abs(k) <= 4) {
        addLight(b, toWorld(f, dir * (halfL + 5), k * (width / 8.5), y + 1.15), [1.0, 0.08, 0.05], 4.3, 0);
      }
    }
    // Touchdown zone (TDZ) twin white light bars for first 650 m past threshold
    for (let d = 80; d <= Math.min(640, halfL - 150); d += 80) {
      for (const side of [-1, 1]) {
        addLight(b, toWorld(f, dir * (halfL - d), side * (halfW * 0.30), y + 0.95), [1.0, 0.97, 0.90], 3.3, 0);
      }
    }
    // ICAO/JCAB PAPI (4 light units perpendicular to runway, 16 m OUTSIDE runway edge, abeam aiming point 340 m past threshold!)
    // Inner 2 lights (closest to runway, p=0,1) = RUBY RED; Outer 2 lights (farthest from runway, p=2,3) = WHITE.
    const papiSide = dir === -1 ? papiSideStart : papiSideEnd;
    const papiAlong = dir * (halfL - 340);
    for (let p = 0; p < 4; p++) {
      const across = papiSide * (halfW + 16 + p * 7.5);
      pushBox(b, f, papiAlong, across, y, 2.2, 2.8, 1.1, [0.18, 0.19, 0.20]);
      const papiCol: RGB = p < 2 ? [1.0, 0.08, 0.05] : [1.0, 0.98, 0.90];
      // Encode PAPI unit index p=0..3 (inner-most 3.50° -> outer-most 2.50°) into aPhase [0.42, 0.48, 0.54, 0.60]
      addLight(b, toWorld(f, papiAlong, across, y + 1.45), papiCol, 5.6, 0.42 + p * 0.06);
    }

    // Approach Lighting System (ALSF-II): elevated offshore steel trestle pier + 300 m wide gantry crossbar over water!
    if (opts?.overWater) {
      const pierGray: RGB = [0.34, 0.37, 0.41];
      const pierDark: RGB = [0.16, 0.19, 0.23];
      const pierConcrete: RGB = [0.30, 0.32, 0.35];
      const railCol: RGB = [0.60, 0.63, 0.67];
      const gantryRed: RGB = [0.84, 0.16, 0.12];
      const gantryWhite: RGB = [0.90, 0.92, 0.94];
      // Elevated twin-stringer steel catwalk deck standing cleanly above Osaka Bay swells
      pushBox(b, f, dir * (halfL + approachLen * 0.5 + 26), 0, y + 0.6, approachLen, 7.6, 1.8, pierDark, { topRgb: pierGray, surf: SURF.concrete });
      // Twin safety catwalk handrails along both edges of the offshore approach trestle
      for (const rs of [-1, 1] as const) {
        pushBox(b, f, dir * (halfL + approachLen * 0.5 + 26), rs * 3.55, y + 2.4, approachLen, 0.35, 1.15, railCol);
      }
      // Periodic twin marine steel/concrete pilings, sea-level concrete pile-cap collars, cross-bracing bents & gantry trusses
      for (let pd = 50; pd <= approachLen; pd += 45) {
        const isDecisionBar = Math.abs(pd - 280) < 28;
        const barWidth = isDecisionBar ? 54 : pd <= 275 ? 40 : 20;
        const barCol = isDecisionBar ? gantryRed : (pd % 90 === 50 ? gantryWhite : pierGray);
        const alongPd = dir * (halfL + pd);
        // Transverse steel light-bar gantry truss sitting cleanly atop the pier deck
        pushBox(b, f, alongPd, 0, y + 2.2, 2.8, barWidth, 1.45, barCol, { surf: SURF.solid });
        // Vertical dark marine pilings, sea-level weathered concrete pile caps & horizontal cross-bent tie beam
        const pileSpan = isDecisionBar ? 20 : pd <= 275 ? 11.5 : 7.2;
        pushBox(b, f, alongPd, 0, y - 0.9, 1.5, pileSpan * 2.05, 1.25, pierDark, { skipBottom: true });
        for (const ps of [-1, 1] as const) {
          pushBox(b, f, alongPd, ps * pileSpan, y - 5.6, 2.6, 2.6, 8.2, pierDark, { surf: SURF.concrete, skipBottom: true });
          // Weathered marine concrete pile-cap collar right at Osaka Bay waterline
          pushBox(b, f, alongPd, ps * pileSpan, y - 2.4, 4.4, 4.4, 2.8, pierConcrete, { surf: SURF.seawall, skipBottom: true });
        }
        // Crisp lamp fixture pods along each transverse light bar for close-up short-final realism
        const lampPods = isDecisionBar ? 5 : pd <= 275 ? 3 : 1;
        for (let lp = -lampPods; lp <= lampPods; lp++) {
          pushBox(b, f, alongPd, lp * 4.5, y + 3.65, 1.0, 1.0, 0.55, gantryWhite);
        }
      }
    }
    for (let d = 50; d <= approachLen; d += 45) {
      const isCrossbar = Math.abs(d - 280) < 28;
      const span = isCrossbar ? 6 : 1;
      for (let k = -span; k <= span; k++) {
        addLight(b, toWorld(f, dir * (halfL + d), k * 4.5, y + 3.4), [1.0, 0.94, 0.80], isCrossbar ? 5.6 : 4.8, 0);
      }
      // Vivid ruby-red side-row barrettes in inner 275 m (ALSF-II signature!)
      if (d <= 275) {
        for (const side of [-1, 1]) {
          addLight(b, toWorld(f, dir * (halfL + d), side * (halfW * 0.36), y + 3.2), [1.0, 0.09, 0.06], 4.9, 0);
        }
      }
      // Sequenced flashing cyan-white rabbit strobe sweeping cleanly toward threshold!
      addLight(b, toWorld(f, dir * (halfL + d), 0, y + 4.0), [0.80, 0.96, 1.0], 7.6, 3.0 + (approachLen - d) / approachLen);
    }

    // Compact ILS localizer antenna array, equipment shack & red/white striped safety fence well beyond blast pads
    if (opts?.ilsFurnitureSide !== undefined) {
      const avRed: RGB = [0.84, 0.14, 0.12];
      const avWhite: RGB = [0.90, 0.91, 0.92];
      const shackWall: RGB = [0.80, 0.82, 0.85];
      const shackRoof: RGB = [0.34, 0.37, 0.41];
      const locAlong = dir * (halfL + 74);
      // Low localizer dipole mounting beam + 7 red/white striped antenna segments past the 60 m blast pad
      pushBox(b, f, locAlong, 0, y - 0.3, 0.9, 18.0, 0.85, [0.46, 0.48, 0.50], { skipBottom: true });
      for (let k = -3; k <= 3; k++) {
        const segCol = (k + 3) % 2 === 0 ? avRed : avWhite;
        pushBox(b, f, locAlong, k * 2.5, y + 0.55, 0.55, 2.2, 1.65, segCol, { skipBottom: true });
      }
      addLight(b, toWorld(f, locAlong, -9.2, y + 2.5), [1.0, 0.12, 0.08], 3.1, 1.0);
      addLight(b, toWorld(f, locAlong, 9.2, y + 2.5), [1.0, 0.12, 0.08], 3.1, 1.0);

      // Compact ILS equipment shack offset clear of runway strip & ALSF-II lights
      const shackAlong = dir * (halfL + 84);
      const shackAcross = opts.ilsFurnitureSide * (halfW + 16);
      pushBox(b, f, shackAlong, shackAcross, y - 0.8, 6.8, 4.4, 3.8, shackWall, {
        topRgb: shackRoof,
        surf: SURF.concrete,
        skipBottom: true,
      });
      pushBox(b, f, shackAlong, shackAcross, y + 3.0, 7.2, 4.8, 0.35, shackRoof);
      // Red/white striped perimeter safety fence flanking the equipment shack
      const fenceAcross = shackAcross - opts.ilsFurnitureSide * 3.4;
      for (let k = -2; k <= 2; k++) {
        const railCol = (k + 2) % 2 === 0 ? avRed : avWhite;
        pushBox(b, f, shackAlong + k * 2.1, fenceAcross, y - 0.4, 1.9, 0.28, 1.65, railCol, { skipBottom: true });
      }
      addLight(b, toWorld(f, shackAlong, shackAcross, y + 3.7), [1.0, 0.12, 0.08], 3.2, 1.0);
    }
  }
}

/** Build a parallel taxiway with dense sapphire-blue edge lights, emerald-green centerlines, and alternating amber wig-wag runway guard lights. */
function pushTaxiway(
  b: MeshBuilder,
  f: LocalFrame,
  length: number,
  across: number,
  y: number,
  connectors: number[],
  runwayAcross = 0,
  drawPavement = true,
  wigwags = true,
) {
  const taxiAsphalt: RGB = [0.064, 0.069, 0.078];
  const yellow: RGB = [0.78, 0.64, 0.16];
  if (drawPavement) {
    pushStripTop(b, f, 0, across, y + 0.09, length, 23, taxiAsphalt, 0, SURF.asphalt);
    pushStripTop(b, f, 0, across, y + 0.15, length - 10, 0.85, yellow);
    // Crisp taxiway edge shoulder lines
    for (const side of [-1, 1]) {
      pushStripTop(b, f, 0, across + side * 10.6, y + 0.15, length - 10, 0.35, yellow);
    }
  }
  const halfL = length * 0.5;
  // Dense cobalt/sapphire-blue taxiway edge ribbons (every 38 m)
  for (let s = -halfL; s <= halfL; s += 38) {
    for (const side of [-1, 1]) {
      addLight(b, toWorld(f, s, across + side * 12.5, y + 0.95), [0.08, 0.44, 1.0], 4.0, 0);
    }
  }
  // Vivid emerald-green taxiway centerline lights (every 32 m)
  for (let s = -halfL; s <= halfL; s += 32) {
    addLight(b, toWorld(f, s, across, y + 0.85), [0.06, 1.0, 0.38], 3.2, 0);
  }
  const midAcross = (across + runwayAcross) * 0.5;
  const spanAcross = Math.abs(across - runwayAcross);
  const signToTaxi = across >= runwayAcross ? 1 : -1;
  const holdContrast: RGB = [0.075, 0.080, 0.088];
  const holdRedPaint: RGB = [0.74, 0.13, 0.11];
  const pushOrientedRibbon = (
    a0: number,
    c0: number,
    a1: number,
    c1: number,
    ribbonW: number,
    yOff: number,
    rgb: RGB,
    surf: number = SURF.solid,
  ) => {
    const da = a1 - a0;
    const dc = c1 - c0;
    const segL = Math.hypot(da, dc);
    if (segL < 0.2) return;
    const na = (-dc / segL) * (ribbonW * 0.5);
    const nc = (da / segL) * (ribbonW * 0.5);
    const p0 = toWorld(f, a0 + na, c0 + nc, yOff);
    const p1 = toWorld(f, a0 - na, c0 - nc, yOff);
    const p2 = toWorld(f, a1 - na, c1 - nc, yOff);
    const p3 = toWorld(f, a1 + na, c1 + nc, yOff);
    pushTopQuad(b, p0, p1, p2, p3, rgb, 0, 0, surf);
  };
  const pushTaxiFilletCurves = (
    connAlong: number,
    junctionAcross: number,
    enterDirAcross: number,
    radiusM: number,
    drawAsphalt: boolean,
  ) => {
    const r = Math.min(radiusM, Math.max(12, spanAcross * 0.32));
    for (const alongDir of [-1, 1] as const) {
      if (Math.abs(connAlong + alongDir * (r + 14)) > halfL) continue;
      if (drawAsphalt) {
        // 45-deg chamfered asphalt junction fillet apron pad (0 extra draw calls)
        const p0 = toWorld(f, connAlong + alongDir * 11.5, junctionAcross, y + 0.078);
        const p1 = toWorld(f, connAlong + alongDir * (11.5 + r * 0.88), junctionAcross, y + 0.078);
        const p2 = toWorld(f, connAlong + alongDir * (11.5 + r * 0.38), junctionAcross + enterDirAcross * (r * 0.44), y + 0.078);
        const p3 = toWorld(f, connAlong + alongDir * 11.5, junctionAcross + enterDirAcross * (r * 0.92), y + 0.078);
        pushTopQuad(b, p0, p1, p2, p3, taxiAsphalt, 0, 0, SURF.asphalt);
      }
      // Smooth 4-segment quadratic Bezier yellow lead-in / lead-out taxiway arc
      const pStartA = connAlong;
      const pStartC = junctionAcross + enterDirAcross * r;
      const pCtrlA = connAlong;
      const pCtrlC = junctionAcross;
      const pEndA = connAlong + alongDir * r;
      const pEndC = junctionAcross;
      let prevA = pStartA;
      let prevC = pStartC;
      for (let seg = 1; seg <= 4; seg++) {
        const t = seg / 4;
        const omt = 1 - t;
        const curA = omt * omt * pStartA + 2 * omt * t * pCtrlA + t * t * pEndA;
        const curC = omt * omt * pStartC + 2 * omt * t * pCtrlC + t * t * pEndC;
        pushOrientedRibbon(prevA, prevC, curA, curC, 0.82, y + 0.152, yellow);
        prevA = curA;
        prevC = curC;
      }
    }
  };
  for (const s of connectors) {
    if (drawPavement) {
      pushStripTop(b, f, s, midAcross, y + 0.08, 25, spanAcross, taxiAsphalt, 0, SURF.asphalt);
      pushStripTop(b, f, s, midAcross, y + 0.14, 0.8, spanAcross - 12, yellow);
      // Curved yellow lead-in/lead-out fillets at the parallel taxiway junction (and runway turnoff!)
      pushTaxiFilletCurves(s, across, -signToTaxi, 26, true);
      if (Math.abs(runwayAcross) < 1) {
        pushTaxiFilletCurves(s, runwayAcross, signToTaxi, 28, false);
      }
      // ICAO Pattern-A Runway Holding Position double solid + double dashed yellow bars + painted red mandatory hold-short warning strip
      if (wigwags && Math.abs(runwayAcross) < 1) {
        const holdAcross = runwayAcross + signToTaxi * 68;
        pushStripTop(b, f, s, holdAcross, y + 0.12, 24, 4.8, holdContrast, 0, SURF.asphalt);
        pushStripTop(b, f, s, holdAcross + signToTaxi * 1.15, y + 0.17, 22, 0.52, yellow);
        pushStripTop(b, f, s, holdAcross + signToTaxi * 0.38, y + 0.17, 22, 0.52, yellow);
        for (const dx of [-7.4, 0, 7.4]) {
          pushStripTop(b, f, s + dx, holdAcross - signToTaxi * 0.42, y + 0.17, 5.2, 0.52, yellow);
          pushStripTop(b, f, s + dx, holdAcross - signToTaxi * 1.18, y + 0.17, 5.2, 0.52, yellow);
        }
        // Vivid ICAO red painted asphalt mandatory hold-short marking boxes on taxiway side of hold bar
        pushStripTop(b, f, s - 6.2, holdAcross + signToTaxi * 4.4, y + 0.162, 6.4, 3.2, holdRedPaint);
        pushStripTop(b, f, s + 6.2, holdAcross + signToTaxi * 4.4, y + 0.162, 6.4, 3.2, holdRedPaint);
      }
    }
    const steps = Math.max(3, Math.round(spanAcross / 28));
    for (let k = 1; k < steps; k++) {
      const a = runwayAcross + ((across - runwayAcross) * k) / steps;
      // Alternating green/yellow lead-off centerline near runway exit (ICAO standard!)
      const leadRgb: RGB = k <= 2 ? (k % 2 === 1 ? [0.08, 1.0, 0.38] : [1.0, 0.78, 0.10]) : [0.06, 1.0, 0.38];
      addLight(b, toWorld(f, s, a, y + 0.85), leadRgb, 3.1, 0);
      if (k % 2 === 0) {
        addLight(b, toWorld(f, s - 12, a, y + 0.95), [0.08, 0.44, 1.0], 3.7, 0);
        addLight(b, toWorld(f, s + 12, a, y + 0.95), [0.08, 0.44, 1.0], 3.7, 0);
      }
    }
    // Runway Guard Lights ("wig-wags" — alternating flashing golden amber), red stop bar & ICAO mandatory red hold-short sign boards
    if (wigwags && Math.abs(runwayAcross) < 1) {
      const holdAcross = runwayAcross + signToTaxi * 68;
      const signHousing: RGB = [0.12, 0.13, 0.15];
      const holdRed: RGB = [0.80, 0.11, 0.09];
      for (const sideS of [-1, 1] as const) {
        pushBox(b, f, s + sideS * 16.2, holdAcross, y, 2.4, 0.55, 1.15, signHousing, { skipBottom: true });
        pushBox(b, f, s + sideS * 16.2, holdAcross + signToTaxi * 0.30, y + 0.18, 2.05, 0.10, 0.78, holdRed, {
          emit: 0.55,
          skipBottom: true,
        });
      }
      addLight(b, toWorld(f, s - 14, holdAcross, y + 1.3), [1.0, 0.68, 0.06], 4.6, 4.0);
      addLight(b, toWorld(f, s + 14, holdAcross, y + 1.3), [1.0, 0.68, 0.06], 4.6, 4.5);
      for (const rx of [-7, 0, 7]) {
        addLight(b, toWorld(f, s + rx, holdAcross, y + 0.9), [1.0, 0.10, 0.06], 3.2, 0);
      }
    }
  }
}

/** Build a straight or gently curved sea bridge connecting an offshore airport island to land. */
function pushAccessBridge(
  b: MeshBuilder,
  startLatLon: [number, number],
  endLatLon: [number, number],
  baseY: number,
  width: number,
  peakH: number,
  piers: number,
  truss = false,
  midLatLon?: [number, number],
) {
  const a = toLocal(startLatLon[0], startLatLon[1]);
  const c = toLocal(endLatLon[0], endLatLon[1]);
  const m = midLatLon
    ? toLocal(midLatLon[0], midLatLon[1])
    : { x: (a.x + c.x) * 0.5, z: (a.z + c.z) * 0.5 };
  const evalXZ = (t: number) => {
    const u = 1 - t;
    return {
      x: u * u * a.x + 2 * u * t * m.x + t * t * c.x,
      z: u * u * a.z + 2 * u * t * m.z + t * t * c.z,
    };
  };
  const approxLen = Math.hypot(m.x - a.x, m.z - a.z) + Math.hypot(c.x - m.x, c.z - m.z);
  const steps = Math.max(18, Math.round(approxLen / 120));
  const deckCol: RGB = [0.13, 0.14, 0.16];
  const trussCol: RGB = [0.24, 0.28, 0.33];
  const pierCol: RGB = [0.30, 0.32, 0.35];
  const yAt = (t: number) => {
    const endFade = Math.sin(Math.min(1, t / 0.12) * Math.PI * 0.5) * Math.sin(Math.min(1, (1 - t) / 0.12) * Math.PI * 0.5);
    const u = (t - 0.5) / 0.28;
    return 3.6 + (11.0 - 3.6) * endFade + (peakH - 11.0) * Math.exp(-u * u * 1.4);
  };
  for (let i = 0; i < steps; i++) {
    const t0 = i / steps, t1 = (i + 1) / steps, tm = (t0 + t1) * 0.5;
    const p0 = evalXZ(t0), p1 = evalXZ(t1);
    const { frame, length: segBaseLen } = frameFromEndpoints(p0, p1, baseY);
    const ym = yAt(tm);
    const segLen = segBaseLen + 2.2;
    pushBox(b, frame, 0, 0, ym - 2.4, segLen, width, 2.6, deckCol, { topRgb: deckCol, topSurf: SURF.asphalt });
    if (truss) {
      pushBox(b, frame, 0, 0, ym - 7.8, segLen, width * 0.72, 5.4, trussCol, { skipBottom: true });
      // Iconic double-deck Sky Gate Bridge R main navigation channel overhead steel Warren truss arches (central 32% span)
      if (tm >= 0.34 && tm <= 0.66) {
        const archT = Math.sin(((tm - 0.34) / 0.32) * Math.PI);
        const trussTopH = 12.0 + 13.5 * archT;
        const steelLight: RGB = [0.44, 0.49, 0.56];
        for (const side of [-1, 1] as const) {
          // Upper continuous steel chord + tall vertical truss web columns along both bridge flanks
          pushBox(b, frame, 0, side * (width * 0.47), ym + trussTopH, segLen + 1.5, 1.9, 2.1, steelLight);
          pushBox(b, frame, -segBaseLen * 0.25, side * (width * 0.47), ym + 0.2, 2.1, 1.9, trussTopH, trussCol, { skipBottom: true });
          pushBox(b, frame, segBaseLen * 0.25, side * (width * 0.47), ym + 0.2, 2.1, 1.9, trussTopH, trussCol, { skipBottom: true });
        }
        // Overhead transverse portal wind-bracing beams linking left & right truss arches
        pushBox(b, frame, 0, 0, ym + trussTopH - 0.6, 2.4, width * 0.96, 2.0, steelLight);
        if (Math.abs(tm - 0.5) < 0.04) {
          addLight(b, toWorldFixedY(frame, 0, 0, baseY + ym + trussTopH + 2.8), [1.0, 0.14, 0.08], 4.8, 1.0);
        }
      }
    }
    for (const side of [-1, 1]) {
      pushBox(b, frame, 0, side * (width * 0.5 - 0.7), ym + 0.2, segLen, 1.2, 1.4, [0.66, 0.68, 0.70]);
      // Warm golden roadway lamps along both parapets of Sky Gate Bridge R & Kobe Sky Bridge
      addLight(b, toWorldFixedY(frame, 0, side * (width * 0.44), baseY + ym + 4.8), [1.0, 0.80, 0.40], 4.2, 0);
    }
    if (i % 3 === 0) {
      pushApronGlow(b, frame, 0, 0, segLen * 1.6, width * 1.4, [0.52, 0.40, 0.20], ym + 0.5);
    }
  }
  for (let i = 1; i < piers; i++) {
    const t = i / piers;
    const p0 = evalXZ(Math.max(0, t - 0.01)), p1 = evalXZ(Math.min(1, t + 0.01));
    const { frame } = frameFromEndpoints(p0, p1, baseY);
    const pm = evalXZ(t);
    frame.cx = pm.x;
    frame.cz = pm.z;
    const ym = yAt(t);
    pushBox(b, frame, 0, 0, -4, 7.5, width * 0.55, ym + (truss ? -3.5 : 1.8), pierCol);
    // Heavy sea-level concrete ship-collision caisson pedestal under each bridge pier
    pushBox(b, frame, 0, 0, -4.5, 13.5, width * 0.78, 7.4, [0.24, 0.26, 0.29], { surf: SURF.seawall, skipBottom: true });
  }
}

/** Place an ATC Control Tower directly at a surveyed geographic coordinate. */
function pushWorldControlTower(b: MeshBuilder, lat: number, lon: number, height: number, ground: GroundFn, minGround = 0) {
  const p = toLocal(lat, lon);
  const y = Math.max(minGround, ground(p.x, p.z));
  const f: LocalFrame = { cx: p.x, cy: y, cz: p.z, ux: 1, uz: 0, rx: 0, rz: 1 };
  pushControlTower(b, f, 0, 0, 0, height);
}

/** Place an apron floodlight mast directly at a surveyed geographic coordinate. */
function pushWorldApronLight(
  b: MeshBuilder,
  lat: number,
  lon: number,
  ground: GroundFn,
  height = 24,
  minGround = 0,
  lampCol: RGB = [1.0, 0.88, 0.64],
  glowRadius = 115,
) {
  const p = toLocal(lat, lon);
  const y = Math.max(minGround, ground(p.x, p.z));
  const f: LocalFrame = { cx: p.x, cy: y, cz: p.z, ux: 1, uz: 0, rx: 0, rz: 1 };
  pushApronFloodlight(b, f, 0, 0, height, lampCol, glowRadius);
}

/** Build a marked helicopter pad (asphalt pad + bold yellow 'H' + crisp green perimeter lights). */
function pushHelipad(b: MeshBuilder, lat: number, lon: number, ground: GroundFn, deckOffset: number) {
  const p = toLocal(lat, lon);
  const y = Math.max(0.5, ground(p.x, p.z)) + deckOffset;
  const f: LocalFrame = { cx: p.x, cy: y, cz: p.z, ux: 1, uz: 0, rx: 0, rz: 1 };
  pushStripTop(b, f, 0, 0, 0.14, 34, 34, [0.14, 0.15, 0.16], 0, SURF.asphalt);
  const yellow: RGB = [0.84, 0.68, 0.16];
  pushStripTop(b, f, -6, 0, 0.21, 2.2, 16, yellow);
  pushStripTop(b, f, 6, 0, 0.21, 2.2, 16, yellow);
  pushStripTop(b, f, 0, 0, 0.21, 12, 2.2, yellow);
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    addLight(b, toWorld(f, Math.cos(a) * 15, Math.sin(a) * 15, 0.8), [0.20, 1.0, 0.45], 3.2, 0);
  }
}

/**
 * Build terrain-draped runways, full-spectrum ICAO airfield lighting (edge/centerline/PAPI/ALSF-II),
 * surveyed ATC control towers, apron floodlights, and offshore access bridges for KIX, Itami (ITM),
 * and Kobe Airport (UKB). Real GSI aerial orthophotos and surveyed GSI/PLATEAU buildings render the
 * islands, aprons, terminals, finger piers, rail stations and hangars directly at 0 m offset.
 */
export function* buildKansaiAirportsSteps(env: Env, ground: GroundFn): Generator<void, THREE.Group, void> {
  const b = createBuilder();
  const islandGround: GroundFn = (x, z) => Math.max(0.5, ground(x, z));
  const propEm: AirportPropEmitters = {
    pushBox: (f, along, across, yBottom, len, wid, h, rgb, opts) => pushBox(b, f, along, across, yBottom, len, wid, h, rgb, opts),
    pushQuad: (p0, p1, p2, p3, n, rgb, em, gl, sf) => pushQuad(b, p0, p1, p2, p3, n, rgb, em, gl, sf),
    addLight: (pos, rgb, size, phase) => addLight(b, pos, rgb, size, phase),
    toWorld: (f, along, across, up) => toWorld(f, along, across, up),
    surf: {
      solid: SURF.solid,
      asphalt: SURF.asphalt,
      concrete: SURF.concrete,
      seawall: SURF.seawall,
      terminalGlass: SURF.terminalGlass,
      hangar: SURF.hangarMetal,
    },
  };

  // =========================================================================
  // 0. 3D Armored Offshore Island Seawalls (KIX 1, KIX 2, Kobe Airport)
  // =========================================================================
  for (const seawallSpec of KANSAI_OFFSHORE_SEAWALLS) {
    pushArmoredSeawallEmbankment(propEm.pushQuad, seawallSpec, SURF.seawall, SURF.concrete, SURF.solid, islandGround, SURF.asphalt);
  }

  // =========================================================================
  // 1. 関西国際空港 (Kansai International Airport — KIX)
  // =========================================================================
  {
    const rwyA = AIRPORT_RUNWAYS[0];
    const rwyB = AIRPORT_RUNWAYS[1];
    const a0 = toLocal(rwyA.start[0], rwyA.start[1]), a1 = toLocal(rwyA.end[0], rwyA.end[1]);
    const b0 = toLocal(rwyB.start[0], rwyB.start[1]), b1 = toLocal(rwyB.end[0], rwyB.end[1]);
    const { frame: fA, length: lenA } = frameFromEndpoints(a0, a1, rwyA.deckOffset, islandGround);
    const { frame: fB, length: lenB } = frameFromEndpoints(b0, b1, rwyB.deckOffset, islandGround);

    // Island 1 — Runway A (06R/24L) + dark plowed parallel taxiways & apron lighting over KIX Island 1
    pushRunway(b, fA, lenA, rwyA.width, 0, { approachLen: 840, overWater: true, designators: parseRunwayDesignators(rwyA.id) });
    pushTaxiway(b, fA, lenA + 180, -190, 0, [-1520, -960, -400, 160, 720, 1320], 0, true, true);
    pushTaxiway(b, fA, lenA - 140, -268, 0, [-1140, -400, 420, 1180], -190, true, false);
    // Terminal 1 SE & NW airside apron taxi lanes + cross-island taxiway bridges into Island 2!
    pushTaxiway(b, fA, 2850, -370, 0, [-1280, -680, 0, 680, 1280], -268, false, false);
    pushTaxiway(b, fA, 2200, -860, 0, [-980, 980], -370, false, false);
    // Cross-channel connecting taxiways linking Island 1 and Island 2 (glowing blue/green over the sea channel!)
    for (const sBridge of [-1020, 1040]) {
      for (let a = -900; a >= -1320; a -= 35) {
        addLight(b, toWorld(fA, sBridge, a, 1.0), [0.06, 1.0, 0.38], 3.2, 0);
        addLight(b, toWorld(fA, sBridge - 14, a, 1.1), [0.08, 0.44, 1.0], 3.9, 0);
        addLight(b, toWorld(fA, sBridge + 14, a, 1.1), [0.08, 0.44, 1.0], 3.9, 0);
      }
    }

    // Island 2 — Runway B (06L/24R) + dark plowed parallel & Terminal 2 apron taxiways
    pushRunway(b, fB, lenB, rwyB.width, 0, { approachLen: 840, overWater: true, designators: parseRunwayDesignators(rwyB.id) });
    pushTaxiway(b, fB, lenB + 160, 195, 0, [-1820, -1120, -360, 360, 1120, 1820], 0, true, true);
    pushTaxiway(b, fB, 2400, 340, 0, [-950, -250, 450, 1050], 195, false, false);

    // Rich warm-sodium & cool-LED apron floodlights + ground light pools illuminating KIX Terminal 1 (1.7 km!),
    // Aeroplaza/KIX Station, Cargo SW/NE aprons, and Terminal 2 so night KIX gleams vividly across Osaka Bay!
    const kixWarm: RGB = [1.0, 0.84, 0.48];
    const kixCool: RGB = [0.86, 0.94, 1.0];
    for (let s = -860; s <= 860; s += 145) {
      const col = Math.abs(s) < 260 ? kixCool : kixWarm;
      // SE Airside gate stands (facing Runway A)
      pushApronFloodlight(b, fA, s, -520, 26, col, 130);
      // NW Airside stands + landside Aeroplaza/Station loop
      pushApronFloodlight(b, fA, s, -780, 26, s % 290 === 0 ? kixCool : kixWarm, 130);
    }
    // Broad luminous apron wash along KIX T1 Main Building & both 1.7 km wings + KIX Station concourse
    pushApronGlow(b, fA, 0, -640, 1850, 380, [0.34, 0.28, 0.18], 0.65);
    pushApronGlow(b, fA, 40, -760, 620, 240, [0.28, 0.35, 0.44], 0.72);
    // KIX Terminal 1 SE Airside widebody gate stands (11 stands) + ramp GSE fleets (0 extra draw calls!)
    pushKansaiApronGateRow(b, fA, -750, 750, 11, -492, -396, -1, 101);
    // SW & NE International Cargo aprons on Island 1
    for (const s of [-1380, -1160, 1120, 1340, 1520]) {
      pushApronFloodlight(b, fA, s, -540, 24, kixWarm, 105);
      pushApronFloodlight(b, fA, s, -760, 24, kixWarm, 95);
    }
    // KIX Terminal 2 & LCC apron stands on Island 2
    for (let s = -460; s <= 940; s += 175) {
      pushApronFloodlight(b, fB, s, 460, 23, s % 350 === 0 ? kixCool : kixWarm, 105);
      pushApronFloodlight(b, fB, s, 610, 23, kixWarm, 90);
    }
    pushApronGlow(b, fB, 240, 520, 1520, 290, [0.32, 0.27, 0.19], 0.65);
    // KIX Terminal 2 LCC airside apron gate stands (7 stands) + ramp GSE
    pushKansaiApronGateRow(b, fB, -320, 640, 7, 438, 364, 1, 207);

    // 3D KIX Architectural Relief: Renzo Piano 1.66 km arched T1 roof, 22 glazed jetbridges, parked widebody/LCC jets,
    // Aeroplaza/Station skywalk, SW/NE cargo hangars, twin cross-channel taxiway bridges, fuel farms & ASR radar domes!
    pushKix3DArchitecture(propEm, { ...fA, cy: 0.02 }, { ...fB, cy: 0.02 });
    // 256 m SiS Rinku Gate Tower Building + Rinku Town waterfront skyline at mainland landing of Sky Gate Bridge R
    pushRinkuGateTowerAndWaterfront(propEm, ground);

    // 3.75 km Sky Gate Bridge R (関西国際空港連絡橋) — aligned to exact GSI RailCL / orthophoto span
    pushAccessBridge(b, [34.4376, 135.2636], [34.4138, 135.2948], 0, 30, 29, 28, true);
  }
  yield;

  // =========================================================================
  // 2. 大阪国際空港・伊丹空港 (Itami Airport — ITM)
  // =========================================================================
  {
    const rwy32L = AIRPORT_RUNWAYS[2];
    const rwy32R = AIRPORT_RUNWAYS[3];
    const p0 = toLocal(rwy32L.start[0], rwy32L.start[1]), p1 = toLocal(rwy32L.end[0], rwy32L.end[1]);
    const q0 = toLocal(rwy32R.start[0], rwy32R.start[1]), q1 = toLocal(rwy32R.end[0], rwy32R.end[1]);
    const { frame: f32L, length: len32L } = frameFromEndpoints(p0, p1, rwy32L.deckOffset, ground);
    const { frame: f32R, length: len32R } = frameFromEndpoints(q0, q1, rwy32R.deckOffset, ground);

    // Runway 32L/14R (3,000 m, approach right over 千里川土手) & Runway 32R/14L (1,828 m)
    pushRunway(b, f32L, len32L, rwy32L.width, 0, { approachLen: 460, papiSides: [-1, -1], designators: parseRunwayDesignators(rwy32L.id) });
    pushRunway(b, f32R, len32R, rwy32R.width, 0, { approachLen: 260, papiSides: [-1, 1], designators: parseRunwayDesignators(rwy32R.id) });
    // Vibrant blue/green/amber taxiway ribbons aligned along real GSI orthophoto taxiways
    pushTaxiway(b, f32L, len32L - 120, 145, 0, [-1350, -820, -250, 320, 880, 1380], 0, false, true);
    pushTaxiway(b, f32R, len32R - 80, 135, 0, [-760, -300, 180, 680], 0, false, true);

    // Apron floodlight masts & warm/LED light pools illuminating Itami Terminal fingers & hangar aprons at night
    const itmWarm: RGB = [1.0, 0.85, 0.52];
    const itmCool: RGB = [0.88, 0.95, 1.0];
    const itmApronLights: [number, number, RGB][] = [
      [34.7852, 135.4444, itmWarm], [34.7867, 135.4426, itmCool], [34.7882, 135.4414, itmWarm],
      [34.7897, 135.4401, itmCool], [34.7912, 135.4388, itmWarm], [34.7926, 135.4374, itmCool],
      [34.7940, 135.4358, itmWarm], [34.7834, 135.4462, itmWarm],
    ];
    for (const [lat, lon, col] of itmApronLights) {
      pushWorldApronLight(b, lat, lon, ground, 22, 0, col, 105);
    }
    pushApronGlow(b, f32R, 40, 290, 1180, 260, [0.46, 0.42, 0.34], 0.6);
    // Itami (ITM) Terminal airside gate stands (9 stands) + ramp GSE fleets cleanly between taxilane (+135) & PLATEAU terminal (+275+)
    pushKansaiApronGateRow(b, f32R, -420, 460, 9, 248, 162, 1, 313);
    pushItami3DProps(propEm, { ...f32R, cy: 0.02 });
  }
  yield;

  // =========================================================================
  // 3. 神戸空港 (Kobe Airport — UKB)
  // =========================================================================
  {
    const rwy = AIRPORT_RUNWAYS[4];
    const p0 = toLocal(rwy.start[0], rwy.start[1]), p1 = toLocal(rwy.end[0], rwy.end[1]);
    const { frame: fK, length: lenK } = frameFromEndpoints(p0, p1, rwy.deckOffset, islandGround);

    // Runway 09/27 (2,500 m) draped over real Kobe Airport island + over-water approach light piers
    pushRunway(b, fK, lenK, rwy.width, 0, { approachLen: 520, overWater: true, designators: parseRunwayDesignators(rwy.id) });
    pushTaxiway(b, fK, lenK + 90, -155, 0, [-1120, -520, 0, 520, 1120], 0, false, true);
    pushTaxiway(b, fK, 1450, -250, 0, [-520, 0, 520], -155, false, false);

    // Apron floodlight masts & luminous gate wash along Kobe Airport Terminal & west heliport aprons
    const kobeWarm: RGB = [1.0, 0.85, 0.52];
    const kobeCool: RGB = [0.86, 0.94, 1.0];
    for (const [lat, lon, col] of [
      [34.6359, 135.2248, kobeWarm], [34.6361, 135.2268, kobeCool], [34.6362, 135.2287, kobeWarm],
      [34.6363, 135.2305, kobeCool], [34.6352, 135.2188, kobeWarm], [34.6349, 135.2158, kobeWarm],
    ] as [number, number, RGB][]) {
      pushWorldApronLight(b, lat, lon, ground, 21, 0.5, col, 105);
    }
    pushApronGlow(b, fK, 320, -320, 880, 220, [0.44, 0.44, 0.38], 0.6);
    // Kobe Airport (UKB) airside gate stands (6 stands) + ramp GSE fleets between taxilane (-250) & terminal (-345+)
    pushKansaiApronGateRow(b, fK, 60, 560, 6, -318, -268, -1, 419);
    pushKobe3DProps(propEm, { ...fK, cy: 0.02 });

    // 1.2 km Kobe Sky Bridge (神戸スカイブリッジ) — curved cleanly along the real Port Island -> Airport span
    pushAccessBridge(b, [34.6396, 135.2328], [34.6514, 135.2279], 0, 24, 24, 14, false, [34.6458, 135.2320]);
  }
  yield;

  // =========================================================================
  // 4. Surveyed ATC Control Towers (KIX 86 m, Itami 50 m, Kobe 46 m)
  // =========================================================================
  for (const tower of ATC_TOWERS) {
    if (!isKansaiAirport(tower.id)) continue;
    pushWorldControlTower(b, tower.lat, tower.lon, tower.height, ground, tower.id === 'itami' ? 0 : 0.5);
  }

  // =========================================================================
  // 5. Marked Helipads (Kobe Airport, Itami, Maishima, Kyoto)
  // =========================================================================
  for (const pad of HELIPADS) {
    pushHelipad(b, pad.lat, pad.lon, ground, pad.deckOffset);
  }
  yield;

  const group = new THREE.Group();
  group.name = 'kansai-airports';

  const mat = createAirportSolidMaterial(env);
  // Partition KIX, Itami, Kobe, and Kyoto helipads into separate frustum-culled meshes sharing
  // one material so off-screen airports (30-60 km away) are skipped cleanly.
  const CLUSTER = 12000;
  type Bucket = { pos: number[]; nrm: number[]; col: number[]; emit: number[]; glass: number[]; surf: number[] };
  const buckets = new Map<string, Bucket>();
  const triCount = Math.floor(b.pos.length / 9);
  for (let t = 0; t < triCount; t++) {
    const o9 = t * 9, o3 = t * 3;
    const cx = (b.pos[o9] + b.pos[o9 + 3] + b.pos[o9 + 6]) / 3;
    const cz = (b.pos[o9 + 2] + b.pos[o9 + 5] + b.pos[o9 + 8]) / 3;
    const key = `${Math.floor(cx / CLUSTER)},${Math.floor(cz / CLUSTER)}`;
    let dst = buckets.get(key);
    if (!dst) buckets.set(key, (dst = { pos: [], nrm: [], col: [], emit: [], glass: [], surf: [] }));
    for (let k = 0; k < 9; k++) {
      dst.pos.push(b.pos[o9 + k]);
      dst.nrm.push(b.nrm[o9 + k]);
      dst.col.push(b.col[o9 + k]);
    }
    for (let k = 0; k < 3; k++) {
      dst.emit.push(b.emit[o3 + k]);
      dst.glass.push(b.glass[o3 + k]);
      dst.surf.push(b.surf[o3 + k]);
    }
  }
  for (const [key, dst] of buckets) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(dst.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(dst.nrm, 3));
    geo.setAttribute('aColor', new THREE.Float32BufferAttribute(dst.col, 3));
    geo.setAttribute('aEmit', new THREE.Float32BufferAttribute(dst.emit, 1));
    geo.setAttribute('aGlass', new THREE.Float32BufferAttribute(dst.glass, 1));
    geo.setAttribute('aSurf', new THREE.Float32BufferAttribute(dst.surf, 1));
    geo.computeBoundingSphere();
    const solidMesh = new THREE.Mesh(geo, mat);
    solidMesh.name = `kansai-airports-structures-${key}`;
    group.add(solidMesh);
  }

  // Smooth additive radial apron floodlight pools illuminating KIX, Itami and Kobe concrete gates at night
  if (b.glowPos.length) {
    const glowGeo = new THREE.BufferGeometry();
    glowGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.glowPos, 3));
    glowGeo.setAttribute('aUv', new THREE.Float32BufferAttribute(b.glowUv, 2));
    glowGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.glowCol, 3));
    glowGeo.computeBoundingSphere();
    const glowMat = createAirportApronGlowMaterial(env);
    const glowMesh = new THREE.Mesh(glowGeo, glowMat);
    glowMesh.name = 'kansai-airports-apron-glow';
    group.add(glowMesh);
  }

  // Crisp, vivid jewel-colored additive airfield lighting points (runway edge/centerline/TDZ, PAPI, ALSF-II, taxiways, wig-wags, floodlights)
  const lightGeo = new THREE.BufferGeometry();
  lightGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.lightPos, 3));
  lightGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.lightCol, 3));
  lightGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(b.lightSize, 1));
  lightGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(b.lightPhase, 1));
  lightGeo.computeBoundingSphere();

  const lightMat = createAirfieldLightsMaterial(env);
  const lights = new THREE.Points(lightGeo, lightMat);
  lights.name = 'kansai-airports-lights';
  group.add(lights);

  // Thousands of 3D 4-legged concrete Tetrapods ringing KIX 1, KIX 2 & Kobe Airport seawalls (2 culled InstancedMeshes sharing 1 material)
  group.add(buildKansaiTetrapodReefMesh(env, islandGround));

  return group;
}

function createAirportSolidMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -3,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aEmit;
      attribute float aGlass;
      attribute float aSurf;
      varying vec3 vWorld, vNormal, vColor;
      varying float vEmit, vGlass, vSurf;
      void main(){
        vWorld = (modelMatrix * vec4(position, 1.)).xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vEmit = aEmit;
        vGlass = aGlass;
        vSurf = aSurf;
        gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${CLOUD_SHADOW_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform float uWetness;
      varying vec3 vWorld, vNormal, vColor;
      varying float vEmit, vGlass, vSurf;
      void main(){
        vec3 n = normalize(vNormal);
        vec3 baseCol = vColor;
        float sf = floor(vSurf + .5);
        vec2 p = vWorld.xz;
        float fp = max(length(dFdx(p)), length(dFdy(p)));
        float windowBand = 1.;
        float bayLit = 1.;
        float slabSeam = 0.;
        float floorGrad = 1.;

        if (sf == 1.) {
          // Grooved runway/taxiway asphalt: fine aggregate grain + subtle weathering patches
          float g1 = mix(.5, vnoise(p * .08), 1. - smoothstep(3., 14., fp));
          float g2 = mix(.5, vnoise(p * 1.15), 1. - smoothstep(.2, .85, fp * 1.15));
          baseCol *= .84 + .22 * g1 + .14 * g2;
        } else if (sf == 2.) {
          // Concrete apron: realistic expansion-joint slab grid (12 m bays) + gentle tyre/oil wear
          vec2 cell = fract(p / 12.);
          float edge = min(min(cell.x, 1. - cell.x), min(cell.y, 1. - cell.y));
          float seamFade = 1. - smoothstep(.35, 1.8, fp / 12. * 14.);
          slabSeam = (1. - smoothstep(0., .045, edge)) * seamFade;
          float seam = 1. - slabSeam * .18;
          float stain = mix(.5, vnoise(p * .035), 1. - smoothstep(4., 18., fp));
          baseCol *= (.86 + .24 * stain) * seam;
        } else if (sf == 3.) {
          // Reclaimed airport island mowed coastal grass/turf: multi-octave organic greens & mowing strips
          float broad = vnoise(p * .014 + 3.1);
          float med = mix(.5, vnoise(p * .065 + 11.7), 1. - smoothstep(2.5, 14., fp));
          float fine = mix(.5, vnoise(p * .35), 1. - smoothstep(.4, 2.2, fp));
          float stripe = .5 + .5 * sin((p.x * .6 + p.y * .8) * .18) * (1. - smoothstep(2., 10., fp));
          vec3 dryGrass = vec3(.24, .25, .17);
          vec3 lushGrass = vec3(.14, .22, .12);
          baseCol = mix(lushGrass, dryGrass, broad * .65 + .2 * med) * (.82 + .22 * fine + .07 * stripe);
        } else if (sf == 4.) {
          // Coastal seawall concrete / riprap block texture
          float blk = mix(.5, vnoise(vec2(p.x + p.y, vWorld.y * 2.2) * .45), 1. - smoothstep(.5, 3., fp));
          baseCol *= .78 + .42 * blk;
        } else if (sf == 5.) {
          // Architectural terminal glass curtain wall: multi-story concourse bands, dark floor slabs & warm backlit bays
          float along = abs(n.x) > abs(n.z) ? p.y : p.x;
          float fy = fract(vWorld.y / 4.2);
          float fx = fract(along / 3.2);
          float bayX = floor(along / 3.2);
          float bayY = floor(vWorld.y / 4.2);
          float bayRnd = hash12(vec2(bayX, bayY + 7.3));
          float spandrel = smoothstep(.14, .23, fy) * (1. - smoothstep(.85, .93, fy));
          float mullion = smoothstep(.045, .105, fx) * (1. - smoothstep(.895, .955, fx));
          // Active departure concourses stay brightly lit across most bays with natural occupancy variation
          bayLit = smoothstep(0., .24, max(uLit, .42) - bayRnd * .42 + .34);
          floorGrad = mix(.72, 1.18, smoothstep(.20, .82, fy));
          windowBand = mix(.18, .98, spandrel * mullion);
          baseCol = mix(vec3(.18, .20, .23), pow(baseCol, vec3(2.0)), windowBand);
        } else if (sf == 6.) {
          // Corrugated steel hangar cladding & roof ribs in calibrated linear reflectance
          float rib = .5 + .5 * sin((p.x + p.y) * 1.4) * (1. - smoothstep(.4, 2.5, fp));
          baseCol = pow(baseCol, vec3(1.9)) * (.86 + .18 * rib);
        } else if (sf == 7.) {
          // Touchdown zone vulcanized tire-skid rubber: layered organic streak grain over grooved asphalt
          float streak = mix(.5, vnoise(p * .16 + 4.3), 1. - smoothstep(2.2, 12., fp));
          float micro = mix(.5, vnoise(p * .92 + 11.1), 1. - smoothstep(.25, 1.1, fp));
          baseCol *= .76 + .30 * streak + .16 * micro;
        }

        // Winter plowed-airfield differentiation: keep grass infields bright white with snow while
        // plowing active runways, taxiways & touchdown rubber into dark wet brine asphalt with subtle windblown drifts!
        float effSnow = uSnow * uSnowLatScale;
        float snowAmt = 0.;
        float plowedWet = 0.;
        if (effSnow > .001) {
          float rawSnow = snowCoverAt(n, vWorld, 0.);
          if (sf == 3.) {
            // Unplowed airfield turf/infield carries full thick winter snow blanket
            snowAmt = clamp(rawSnow * 1.18 + effSnow * .22 * smoothstep(.5, .95, n.y), 0., 1.);
          } else if (sf == 1. || sf == 7.) {
            // Plowed runways & taxiways: clear ~86% of snow into dark wet de-iced asphalt with wispy snow drifts
            float drift = smoothstep(.50, .86, vnoise(p * .026 + 7.4) * .65 + vnoise(p * .085 - 3.1) * .35);
            snowAmt = rawSnow * (.05 + .22 * drift);
            plowedWet = smoothstep(.08, .55, effSnow) * (1. - snowAmt * 1.4);
          } else if (sf == 2.) {
            // Concrete aprons: cleared gate stands with subtle slush clinging along 12 m slab seams
            snowAmt = rawSnow * (.15 + .24 * slabSeam);
            plowedWet = smoothstep(.10, .60, effSnow) * .55 * (1. - snowAmt);
          } else if (sf == 4.) {
            // Armored seawall riprap: keep dark wet tidal zone bare & dust only the dry upper rock slope with winter snow
            snowAmt = rawSnow * smoothstep(1.35, 2.35, vWorld.y) * smoothstep(.35, .85, n.y) * .42;
            plowedWet = (1. - smoothstep(.35, 1.65, vWorld.y)) * .65;
          } else {
            // Markings, jetbridges, roofs & signs keep painted numbers and yellow lines cleanly readable
            snowAmt = rawSnow * (n.y > .85 ? .16 : .06);
          }
        }
        float surfWet = clamp(max(uWetness, plowedWet), 0., 1.);
        vec3 surfAlb = snowAmt > .005 ? snowMixAlbedo(baseCol, vWorld, snowAmt) : baseCol;
        if (sf == 1. || sf == 7. || sf == 2.) {
          // Wet/brine-treated runways & concrete aprons deepen cleanly like wet real-world tarmac
          surfAlb *= 1. - surfWet * (sf == 2. ? .22 : .46);
        }

        float sh = cloudShadow(vWorld);
        vec3 lit = shade(surfAlb, n, vWorld, sh);
        if (sf == 1. || sf == 7. || sf == 2.) {
          // Grazing live sky+cloud/sun/moon wet runway reflection sheen (stronger on plowed winter & rainy tarmac!)
          vec3 vA = normalize(vWorld - cameraPosition);
          vec3 rA = reflect(vA, n);
          vec3 rAn = normalize(vec3(rA.x, max(rA.y, .02), rA.z));
          float fresBase = pow(1. - clamp(dot(-vA, n), 0., 1.), mix(4.2, 3.0, surfWet));
          float wetBoost = mix(1., sf == 2. ? 1.85 : 2.65, surfWet);
          float fresA = (.018 + .18 * fresBase) * wetBoost * (1. - snowAmt * .82);
          float sheenPow = mix(sf == 7. ? 42. : 24., 64., surfWet);
          float sunSheen = pow(max(dot(rAn, uSunDir), 0.), sheenPow) * smoothstep(.01, .28, uSunDir.y) * mix(sf == 7. ? .26 : .16, .48, surfWet);
          float moonSheen = pow(max(dot(rAn, uMoonDir), 0.), 40.) * smoothstep(.02, .22, uMoonDir.y) * .35 * surfWet;
          lit += (reflectSkyAndClouds(rAn, vWorld, mix(.42, .22, surfWet)) * mix(.20, .42, surfWet) + uSunLight * sh * sunSheen + uMoonLight * moonSheen) * fresA;
        }
        if (vGlass > .05) {
          vec3 v = normalize(vWorld - cameraPosition);
          vec3 r = reflect(v, n);
          r.y = clamp(r.y + .06, -.05, 1.);
          vec3 rn = normalize(r);
          float fres = .08 + .34 * pow(1. - clamp(dot(-v, n), 0., 1.), 3.4);
          lit += reflectSkyAndClouds(rn, vWorld, .14) * fres * vGlass * windowBand;
          lit += uSunLight * sh * pow(max(dot(rn, uSunDir), 0.), 52.) * .42 * vGlass * windowBand;
        }
        float isTerminalGlass = (sf == 5. && vEmit < .95) ? 1. : 0.;
        float litScale = mix(1., (.42 + .58 * clamp(uLit, 0., 1.)) * (.52 + .68 * bayLit) * floorGrad, isTerminalGlass);
        vec3 warmConcourse = vec3(1.0, .74, .34);
        vec3 coolTower = vec3(.72, .88, 1.0);
        vec3 emitCol = mix(mix(vec3(1., .80, .50), coolTower, vGlass * .45), warmConcourse, isTerminalGlass);
        float emitBand = mix(.22 + .26 * windowBand, .08 + .72 * windowBand, isTerminalGlass);
        vec3 emit = emitCol * vEmit * emitBand * uCity * litScale;
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-solid-v2';
  return mat;
}

function createAirportApronGlowMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
    vertexShader: /* glsl */ `
      attribute vec2 aUv;
      attribute vec3 aColor;
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vWorld;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorld = wp.xyz;
        vUv = aUv;
        vColor = aColor;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vWorld;
      void main(){
        float r2 = dot(vUv, vUv);
        if (r2 > 1.) discard;
        float core = exp(-r2 * 6.5);
        float broad = exp(-r2 * 2.4);
        float falloff = (.48 * core + .52 * broad) * (1. - smoothstep(.62, 1., r2));
        float night = smoothstep(.04, .42, uCity);
        float dist = length(vWorld - cameraPosition);
        float distFade = 1. - smoothstep(4500., 12500., dist);
        vec3 col = vColor * falloff * night * distFade * .38;
        gl_FragColor = vec4(col, 1.);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-apron-glow-v1';
  return mat;
}

function createAirfieldLightsMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aPhase;
      uniform float uTime;
      uniform float uCity;
      uniform vec3 uPapiEye;
      uniform float uPapiActive;
      varying vec3 vColor;
      varying float vAlpha;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 mv = viewMatrix * wp;
        float dist = max(12., -mv.z);
        // Vivid jewel-colored airfield optics across dusk & night.
        float nightGain = smoothstep(.02, .34, uCity);
        float pulse = 1.;
        float maxDist0 = 10000., maxDist1 = 26000.;
        vec3 baseColor = aColor;
        float sizeScale = 1.0;
        if (aPhase >= 3.9) {
          // Runway Guard Lights ("wig-wags"): crisp alternating golden-amber flash at taxiway holding points
          pulse = .22 + 1.38 * smoothstep(-.1, .55, sin(uTime * 5.2 + (aPhase - 4.0) * 6.28318));
          nightGain = max(nightGain, .32);
        } else if (aPhase >= 2.9) {
          // Sequenced ALSF-II cyan-white rabbit strobe sweeping rapidly toward threshold
          float wave = fract(uTime * 2.1 - (aPhase - 3.0));
          pulse = smoothstep(.0, .06, wave) * (1. - smoothstep(.06, .18, wave)) * 3.1;
          nightGain = max(nightGain, uPapiActive > .5 ? .92 : .45);
          sizeScale = uPapiActive > .5 ? 1.32 : 1.0;
        } else if (aPhase >= 1.9) {
          // Rotating emerald/white aerodrome beacon atop control tower
          pulse = .42 + 1.75 * pow(max(0., sin(uTime * 2.1)), 4.5);
          nightGain = max(nightGain, .32);
        } else if (aPhase >= 0.9) {
          // Restrained red ATC obstruction beacon (realistic shorter atmospheric fade)
          pulse = .25 + .75 * smoothstep(.15, .85, sin(uTime * 3.1));
          nightGain = max(nightGain, .20);
          maxDist0 = 4500.;
          maxDist1 = 13500.;
        } else if (aPhase >= 0.38) {
          // Live ICAO PAPI during airliner flight: dynamically red/white vs 3.50°/3.17°/2.83°/2.50° thresholds!
          if (uPapiActive > .5) {
            float papiIdx = clamp(floor((aPhase - 0.39) / 0.06), 0.0, 3.0);
            float thresh = 0.06116 - papiIdx * 0.00583;
            vec3 toPlane = uPapiEye - wp.xyz;
            float slope = toPlane.y / max(1.0, length(toPlane.xz));
            float isWhite = smoothstep(thresh - 0.0018, thresh + 0.0018, slope);
            baseColor = mix(vec3(1.0, 0.08, 0.04), vec3(1.0, 0.98, 0.90), isWhite) * 1.65;
            nightGain = 1.0;
            sizeScale = 2.45;
          } else {
            // PAPI remains distinctly visible even in overcast/daytime final approach!
            nightGain = max(nightGain, .52);
          }
        } else if (uPapiActive > .5) {
          // Keep runway edge, centerline, threshold and approach barrettes readable on daytime final approach.
          nightGain = max(nightGain, .64);
          sizeScale = 1.32;
        }
        // Attenuate distant additive point pileup so faraway airports (e.g. Kobe seen from KIX) sparkle cleanly without blooming white.
        float farAtten = mix(1.0, .14, smoothstep(3200., 13500., dist));
        vColor = baseColor * (.62 + .78 * nightGain) * farAtten;
        vAlpha = nightGain * pulse * (1. - smoothstep(maxDist0, maxDist1, dist));
        float minPx = (uPapiActive > .5 && aPhase >= 0.38 && aPhase < 0.9 && dist < 5000.) ? 3.8 : 1.15;
        gl_PointSize = clamp(aSize * sizeScale * 460. / dist + .75, minPx, 14.5);
        gl_Position = vAlpha > .01 ? projectionMatrix * mv : vec4(2., 2., 2., 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vAlpha;
      void main(){
        vec2 d = gl_PointCoord - .5;
        float r2 = dot(d, d);
        if (r2 > .25) discard;
        float core = exp(-r2 * 26.);
        float halo = exp(-r2 * 6.5) * .36;
        // Keep chromatic halo deeply saturated so emerald, sapphire, amber & ruby runway optics stay vividly colorful
        vec3 haloCol = pow(clamp(vColor, 0., 1.), vec3(1.25)) * max(vColor.r, max(vColor.g, vColor.b));
        gl_FragColor = vec4(vColor * core + haloCol * halo, vAlpha);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-airfield-lights-v1';
  return mat;
}

export function buildKansaiAirports(env: Env, ground: GroundFn): THREE.Group {
  const steps = buildKansaiAirportsSteps(env, ground);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export async function buildKansaiAirportsAsync(env: Env, ground: GroundFn): Promise<THREE.Group> {
  const steps = buildKansaiAirportsSteps(env, ground);
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    if (step.done) return step.value;
    await yieldFrameWork(performance.now() - start);
  }
}

const NATIONWIDE_AIRPORT_MOUNT_M = 48_000;
const NATIONWIDE_AIRPORT_UNMOUNT_M = 66_000;
const NATIONWIDE_AIRPORT_REDRAPE_EPS_M = 2.5;
const APPROACH_REDRAPE_EPS_M = 6;
const NATIONWIDE_AIRPORT_REDRAPE_MIN_INTERVAL_S = 0.5;
const AMBIENT_JET_COUNT = NATIONWIDE_TRAFFIC_COUNT;
const AMBIENT_LIGHTS_PER_JET = 5;
const AI_AIRLINER_GLB_URL = '/models/ai-airliner-a350.glb';

interface AirportElevationProbe {
  x: number;
  z: number;
  minGround: number;
}

type AirportRunwayTrafficTrack = NationwideRunwayTrack;

interface NationwideAirportDescriptor {
  id: AirportId;
  meta: AirportMeta;
  cx: number;
  cz: number;
  sx: number;
  sy: number;
  runways: readonly RunwaySpec[];
  tower: AtcTowerSpec | null;
  terminal: AirportTerminalSpec | null;
  bridges: readonly OffshoreBridgeSpec[];
  probes: readonly AirportElevationProbe[];
  trafficTracks: readonly AirportRunwayTrafficTrack[];
  tx: number;
  tz: number;
}

interface MountedNationwideAirport {
  desc: NationwideAirportDescriptor;
  runwayNode: THREE.Group;
  towerNode: THREE.Group;
  beaconNode: THREE.Group | null;
  geometries: THREE.BufferGeometry[];
  bakedProbeYs: number[];
  provisionalElevation: boolean;
  lastRedrapeSec: number;
  lastGroundAt: GroundFn;
  lastSampleGround?: (wx: number, wz: number) => GroundElevationSample;
}

interface SharedAirportMaterials {
  solid: THREE.ShaderMaterial;
  glow: THREE.ShaderMaterial;
  lights: THREE.ShaderMaterial;
  beaconHousing: THREE.MeshBasicMaterial;
  beaconGreen: THREE.MeshBasicMaterial;
  beaconWhite: THREE.MeshBasicMaterial;
}

function pushOffshoreApronDeck(
  b: MeshBuilder,
  f: LocalFrame,
  lenM: number,
  widthM: number,
  acrossOffset: number,
  deckY = -0.04,
) {
  const concreteDeck: RGB = [0.42, 0.44, 0.46];
  const seawallSide: RGB = [0.34, 0.36, 0.38];
  pushBox(b, f, 0, acrossOffset, deckY - 3.6, lenM, widthM, 3.6, seawallSide, {
    topRgb: concreteDeck,
    surf: SURF.seawall,
    topSurf: SURF.concrete,
    skipBottom: true,
  });
}

/**
 * Merge low-poly airport ramp Ground Support Equipment (GSE) directly into the airport's shared
 * MeshBuilder (0 extra draw calls): yellow towbarless pushback tug + glowing amber rooftop beacon,
 * yellow mobile GPU cart, and alternating high-lift catering truck or baggage tractor + twin dollies.
 */
function pushGateSupportEquipment(
  b: MeshBuilder,
  f: LocalFrame,
  standAlong: number,
  dockAcross: number,
  taxiSide: 1 | -1,
  seed: number,
) {
  const gseYellow: RGB = [0.90, 0.68, 0.08];
  const gseAmber: RGB = [1.0, 0.72, 0.14];
  const gseDark: RGB = [0.14, 0.16, 0.19];
  const gseWhite: RGB = [0.86, 0.88, 0.90];
  const gseTeal: RGB = [0.10, 0.42, 0.52];
  const gseAlloy: RGB = [0.64, 0.68, 0.72];

  // 1. Yellow towbarless pushback tug + smoked cab + rooftop amber beacon (grounded flush at yBottom = 0)
  const tugAlong = standAlong + 5.8;
  const tugAcross = dockAcross - taxiSide * 5.2;
  pushBox(b, f, tugAlong, tugAcross, 0.0, 5.4, 2.5, 1.25, gseYellow, { skipBottom: true });
  pushBox(b, f, tugAlong - 0.9, tugAcross, 1.25, 2.2, 2.1, 0.65, gseDark, { skipBottom: true });
  pushBox(b, f, tugAlong - 0.9, tugAcross, 1.90, 0.48, 0.48, 0.36, gseAmber, { emit: 0.95, skipBottom: true });

  // 2. Compact yellow GPU / air-start cart tucked near the opposite nose quadrant (grounded flush at yBottom = 0)
  const gpuAlong = standAlong - 5.2;
  const gpuAcross = dockAcross - taxiSide * 6.0;
  pushBox(b, f, gpuAlong, gpuAcross, 0.0, 2.3, 1.35, 1.35, gseYellow, { skipBottom: true });
  pushBox(b, f, gpuAlong, gpuAcross, 0.35, 2.38, 0.95, 0.55, gseDark, { skipBottom: true });

  // 3. Alternate high-lift catering van vs. baggage tractor + twin covered dollies across adjacent gates
  if ((Math.abs(seed) & 1) === 0) {
    const catAlong = standAlong - 9.8;
    const catAcross = dockAcross - taxiSide * 13.5;
    // Grounded dark chassis + wheels under high-lift catering body so truck never floats from low cockpit angles
    pushBox(b, f, catAlong, catAcross + taxiSide * 0.7, 0.0, 2.15, 7.9, 0.55, gseDark, { skipBottom: true });
    pushBox(b, f, catAlong, catAcross, 0.55, 2.4, 6.8, 2.65, gseWhite, { skipBottom: true });
    pushBox(b, f, catAlong, catAcross, 1.65, 2.48, 6.84, 0.45, gseTeal, { skipBottom: true });
    pushBox(b, f, catAlong, catAcross + taxiSide * 4.3, 0.35, 2.25, 1.9, 2.2, gseWhite, { skipBottom: true });
    pushBox(b, f, catAlong, catAcross + taxiSide * 4.5, 1.35, 2.30, 1.55, 0.72, gseDark, { skipBottom: true });
  } else {
    const bagAlong = standAlong + 10.8;
    const bagAcross = dockAcross - taxiSide * 15.5;
    // Grounded baggage tractor + proud teal upper cab (rises cleanly above white chassis!)
    pushBox(b, f, bagAlong, bagAcross + taxiSide * 4.2, 0.0, 1.65, 2.8, 1.25, gseWhite, { skipBottom: true });
    pushBox(b, f, bagAlong, bagAcross + taxiSide * 4.35, 1.25, 1.58, 1.45, 0.72, gseTeal, { skipBottom: true });
    // Twin tandem covered baggage dollies grounded cleanly on dark wheel skirts
    for (let d = 0; d < 2; d++) {
      const dAcross = bagAcross - taxiSide * (d * 3.4);
      pushBox(b, f, bagAlong, dAcross, 0.0, 1.35, 2.25, 0.30, gseDark, { skipBottom: true });
      pushBox(b, f, bagAlong, dAcross, 0.30, 1.55, 2.55, 1.30, gseAlloy, { topRgb: gseWhite, skipBottom: true });
    }
  }
}

/**
 * Paint airside gate stand lead-in centerlines, triple nosewheel stop bars, red ERA clearance boxes,
 * and ramp GSE fleets along Kansai airports (ITM, KIX T1/T2, UKB) where terminals come from PLATEAU.
 * Zero extra draw calls — merges directly into the shared Kansai airport MeshBuilder.
 */
function pushKansaiApronGateRow(
  b: MeshBuilder,
  f: LocalFrame,
  startAlong: number,
  endAlong: number,
  count: number,
  dockAcross: number,
  taxilaneAcross: number,
  taxiSide: 1 | -1,
  seedOffset: number,
) {
  // Kansai aprons sit directly on real GSI orthophoto terrain (`ground + 0.0 m`) without a 0.45 m raised runway slab,
  // so use a grounded apron LocalFrame (`cy = 0.02`) so markings & GSE vehicles sit flush on the pavement!
  const apronF: LocalFrame = { ...f, cy: 0.02 };
  const apronYellow: RGB = [0.84, 0.68, 0.15];
  const apronWhite: RGB = [0.88, 0.89, 0.90];
  const apronRed: RGB = [0.72, 0.18, 0.14];
  const lineContrast: RGB = [0.16, 0.17, 0.19];

  const n = Math.max(1, count);
  const leadStartAcross = dockAcross - taxiSide * 3.5;
  const rawSpan = Math.abs(leadStartAcross - taxilaneAcross);
  const leadLen = Math.max(22, rawSpan);
  const leadMidAcross = (leadStartAcross + taxilaneAcross) * 0.5;
  const eraDepth = Math.min(36, Math.max(20, leadLen - 4));
  const eraMidAcross = leadStartAcross - taxiSide * (eraDepth * 0.5);
  const eraHalfAlong = 18;
  const eraHalfAcross = eraDepth * 0.5;

  for (let i = 0; i < n; i++) {
    const frac = n === 1 ? 0.5 : i / (n - 1);
    const standAlong = startAlong + (endAlong - startAlong) * frac;

    pushStripTop(b, apronF, standAlong, leadMidAcross, 0.115, 1.05, leadLen, lineContrast);
    pushStripTop(b, apronF, standAlong, leadMidAcross, 0.145, 0.55, leadLen, apronYellow);
    for (let sb = 0; sb < 3; sb++) {
      const stopAcross = dockAcross - taxiSide * (6.5 + sb * 3.5);
      pushStripTop(b, apronF, standAlong, stopAcross, 0.155, 4.0, 0.45, sb === 1 ? apronWhite : apronYellow);
    }
    // Red ERA safety box sits 13 mm below yellow centerline to eliminate any Z-fighting where they cross
    pushStripTop(b, apronF, standAlong - eraHalfAlong, eraMidAcross, 0.132, 0.38, eraDepth, apronRed);
    pushStripTop(b, apronF, standAlong + eraHalfAlong, eraMidAcross, 0.132, 0.38, eraDepth, apronRed);
    pushStripTop(b, apronF, standAlong, eraMidAcross + eraHalfAcross, 0.132, eraHalfAlong * 2, 0.38, apronRed);
    pushStripTop(b, apronF, standAlong, eraMidAcross - eraHalfAcross, 0.132, eraHalfAlong * 2, 0.38, apronRed);

    // Illuminated yellow gate-stand number placard box beside docking stand (like 218L / 18 in SkyHaul!)
    pushBox(b, apronF, standAlong + 7.5, dockAcross - taxiSide * 1.4, 0.0, 2.8, 0.65, 1.35, lineContrast, { skipBottom: true });
    pushBox(b, apronF, standAlong + 7.5, dockAcross - taxiSide * 1.78, 0.20, 2.35, 0.14, 0.92, apronYellow, {
      emit: 0.78,
      skipBottom: true,
    });
    // Warm overhead gate floodlight pool illuminating concrete stand & parked jet at night
    pushApronGlow(b, apronF, standAlong, eraMidAcross, 52, 46, [0.28, 0.23, 0.15], 0.32);

    pushGateSupportEquipment(b, apronF, standAlong, dockAcross, taxiSide, seedOffset + i);
  }
}

/**
 * Merge sculpted low-draw-call airport terminal concourse, glazed jetbridge fingers,
 * and flanking corrugated steel maintenance hangars directly into the airport's single
 * batched MeshBuilder (0 extra draw calls!).
 */
function pushProceduralTerminalComplex(
  b: MeshBuilder,
  f: LocalFrame,
  apronAcross: number,
  taxiSide: 1 | -1,
  spec: AirportTerminalSpec,
) {
  const L = spec.concourseLengthM;
  const D = spec.concourseDepthM;
  const H = spec.concourseHeightM;
  const alongOffset = spec.alongOffsetM ?? 0;
  const termAcross = apronAcross + taxiSide * (D * 0.5 + 56);

  const concreteBase: RGB = [0.54, 0.56, 0.58];
  const roofSilver: RGB = [0.76, 0.78, 0.81];
  const trimSlate: RGB = [0.30, 0.34, 0.38];
  const mullionCol: RGB = [0.42, 0.46, 0.51];
  const terminalGlass: RGB = [0.10, 0.17, 0.24];
  const bridgeGlass: RGB = [0.14, 0.22, 0.28];
  const parapetGlass: RGB = [0.20, 0.30, 0.38];
  const hvacBody: RGB = [0.58, 0.60, 0.64];
  const hvacLouver: RGB = [0.24, 0.27, 0.31];
  const bumperDark: RGB = [0.12, 0.13, 0.15];
  const hangarWall: RGB = [0.62, 0.65, 0.68];
  const hangarRoof: RGB = [0.50, 0.54, 0.58];
  const hangarDoor: RGB = [0.18, 0.20, 0.23];
  const apronYellow: RGB = [0.84, 0.68, 0.15];
  const apronWhite: RGB = [0.88, 0.89, 0.90];
  const apronRed: RGB = [0.72, 0.18, 0.14];
  const lineContrast: RGB = [0.16, 0.17, 0.19];

  // Concrete terminal gate apron pad + continuous airside apron taxilane centerline
  pushStripTop(b, f, alongOffset, apronAcross + taxiSide * 18, 0.07, L + 180, 118, [0.44, 0.46, 0.48], 0, SURF.concrete);
  const taxilaneAcross = apronAcross - taxiSide * 30;
  pushStripTop(b, f, alongOffset, taxilaneAcross, 0.13, L + 140, 0.75, apronYellow);

  // 1. Sculpted terminal concourse (curved multi-wing hub OR sleek linear concourse)
  if (spec.style === 'curved') {
    const segCount = 7;
    const segLen = L / segCount;
    for (let i = 0; i < segCount; i++) {
      const u = (i / (segCount - 1)) * 2 - 1; // -1 .. +1
      const along = alongOffset + u * (L * 0.5 - segLen * 0.5);
      // Gentle landside sweep creating an iconic curved Japanese airport concourse silhouette
      const curveBack = u * u * 26;
      const centerFactor = 1 - Math.abs(u) * 0.65;
      const segH = H * (0.76 + 0.28 * centerFactor);
      const segD = D * (0.78 + 0.26 * centerFactor);
      const segAcross = termAcross + taxiSide * curveBack;

      // Ground operations podium
      pushBox(b, f, along, segAcross, -1.2, segLen + 2.5, segD, 5.2, concreteBase, {
        topRgb: concreteBase,
        surf: SURF.concrete,
        skipBottom: true,
      });
      // Main glazed concourse departure level (warm interior night glow matching env.uLit!)
      pushBox(b, f, along, segAcross, 4.0, segLen + 2.2, segD * 0.94, segH - 4.0, terminalGlass, {
        topRgb: roofSilver,
        emit: 0.80,
        topEmit: 0.08,
        glass: 0.88,
        surf: SURF.terminalGlass,
        skipBottom: true,
      });
      // Vertical structural exterior steel mullions / facade columns along airside & landside glass walls
      const mullionCols = Math.max(3, Math.round(segLen / 24));
      for (let m = 0; m < mullionCols; m++) {
        const mAlong = along + ((m + 0.5) / mullionCols - 0.5) * (segLen - 4);
        for (const fSide of [-1, 1] as const) {
          pushBox(
            b,
            f,
            mAlong,
            segAcross + fSide * (segD * 0.47 + 0.35),
            4.0,
            0.85,
            0.95,
            segH - 4.0,
            mullionCol,
            { skipBottom: true },
          );
        }
      }
      // Cantilevered sculpted silver wing-roof overhang
      pushBox(b, f, along, segAcross - taxiSide * 3.5, segH, segLen + 4.0, segD + 11, 2.2, roofSilver, {
        topRgb: roofSilver,
        emit: 0.14,
      });
      // Observation-deck glazed parapet rail along roof edges (strictly below skylight peak!)
      const airsideParapetAcross = segAcross - taxiSide * (segD * 0.5 + 8.1);
      pushBox(b, f, along, airsideParapetAcross, segH + 2.2, segLen + 2.0, 0.45, 1.30, parapetGlass, {
        glass: 0.78,
        emit: 0.14,
        surf: SURF.terminalGlass,
        skipBottom: true,
      });
      pushBox(b, f, along, airsideParapetAcross, segH + 3.50, segLen + 2.2, 0.60, 0.20, roofSilver);
      if (i !== 3) {
        const landParapetAcross = segAcross + taxiSide * (segD * 0.5 + 1.2);
        pushBox(b, f, along, landParapetAcross, segH + 2.2, segLen + 1.0, 0.45, 1.25, parapetGlass, {
          glass: 0.72,
          emit: 0.10,
          surf: SURF.terminalGlass,
          skipBottom: true,
        });
      }
      // Rooftop HVAC chiller / mechanical units on mid-wings (strictly below skylight peak!)
      if (i === 1 || i === 2 || i === 4 || i === 5) {
        pushBox(b, f, along, segAcross + taxiSide * 2.0, segH + 2.2, 13.5, 7.2, 1.85, hvacBody, {
          topRgb: roofSilver,
          skipBottom: true,
        });
        pushBox(b, f, along, segAcross + taxiSide * 2.0, segH + 4.05, 11.6, 5.4, 0.35, hvacLouver, {
          skipBottom: true,
        });
      }
    }
    // Central grand skylight spine & observation terrace crown
    pushBox(b, f, alongOffset, termAcross, H + 2.4, L * 0.30, D * 0.42, 4.2, terminalGlass, {
      topRgb: roofSilver,
      emit: 0.84,
      glass: 0.92,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
  } else {
    // Sleek linear glazed concourse (regional hubs like Sendai & Hiroshima)
    pushBox(b, f, alongOffset, termAcross, -1.2, L, D, 5.0, concreteBase, {
      topRgb: concreteBase,
      surf: SURF.concrete,
      skipBottom: true,
    });
    pushBox(b, f, alongOffset, termAcross, 3.8, L - 2, D * 0.92, H - 3.8, terminalGlass, {
      topRgb: roofSilver,
      emit: 0.78,
      topEmit: 0.08,
      glass: 0.86,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
    // Vertical structural glass mullions along both airside & landside linear facades
    const linCols = Math.max(8, Math.round(L / 24));
    for (let m = 0; m < linCols; m++) {
      const mAlong = alongOffset + ((m + 0.5) / linCols - 0.5) * (L - 8);
      for (const fSide of [-1, 1] as const) {
        pushBox(
          b,
          f,
          mAlong,
          termAcross + fSide * (D * 0.46 + 0.35),
          3.8,
          0.85,
          0.95,
          H - 3.8,
          mullionCol,
          { skipBottom: true },
        );
      }
    }
    pushBox(b, f, alongOffset, termAcross - taxiSide * 3.0, H, L + 12, D + 10, 2.0, roofSilver, {
      topRgb: roofSilver,
      emit: 0.14,
    });
    // Observation-deck glazed parapet rail + flanking rooftop HVAC chiller units (below atrium peak)
    const linAirParapet = termAcross - taxiSide * (D * 0.5 + 7.2);
    pushBox(b, f, alongOffset, linAirParapet, H + 2.0, L + 8, 0.45, 1.30, parapetGlass, {
      glass: 0.78,
      emit: 0.14,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
    pushBox(b, f, alongOffset, linAirParapet, H + 3.30, L + 8, 0.60, 0.20, roofSilver);
    for (const hSide of [-1, 1] as const) {
      const uAlong = alongOffset + hSide * (L * 0.31);
      pushBox(b, f, uAlong, termAcross + taxiSide * 1.5, H + 2.0, 12.5, 6.8, 1.75, hvacBody, {
        topRgb: roofSilver,
        skipBottom: true,
      });
      pushBox(b, f, uAlong, termAcross + taxiSide * 1.5, H + 3.75, 10.6, 5.0, 0.35, hvacLouver, {
        skipBottom: true,
      });
    }
    // Central departure hall atrium rise
    pushBox(b, f, alongOffset, termAcross, H + 2.0, L * 0.32, D * 0.65, 3.8, terminalGlass, {
      topRgb: roofSilver,
      emit: 0.82,
      glass: 0.90,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
  }

  // Landside elevated departure drop-off canopy + curbside roadway deck + viaduct support columns
  const canopyAcross = termAcross + taxiSide * (D * 0.5 + 14);
  const canopyLen = L * 0.68;
  pushBox(b, f, alongOffset, canopyAcross, 5.6, canopyLen, 13, 1.4, trimSlate, {
    topRgb: roofSilver,
    emit: 0.35,
  });
  pushStripTop(b, f, alongOffset, canopyAcross + taxiSide * 1.5, 0.09, L * 0.74, 14, [0.15, 0.16, 0.17], 0, SURF.asphalt);
  pushBox(b, f, alongOffset, canopyAcross - taxiSide * 4.5, -0.2, canopyLen, 3.4, 0.65, [0.66, 0.68, 0.70], {
    surf: SURF.concrete,
    skipBottom: true,
  });
  const colCount = Math.max(6, Math.round(canopyLen / 38));
  for (let c = 0; c < colCount; c++) {
    const frac = colCount === 1 ? 0.5 : c / (colCount - 1);
    const cAlong = alongOffset + (frac - 0.5) * (canopyLen - 16);
    pushBox(b, f, cAlong, canopyAcross + taxiSide * 5.2, -1.2, 1.55, 1.55, 6.8, [0.62, 0.64, 0.67], {
      surf: SURF.concrete,
      skipBottom: true,
    });
    const cY = baseYAt(f, cAlong, canopyAcross);
    addLight(b, toWorldFixedY(f, cAlong, canopyAcross, cY + 5.35), [1.0, 0.90, 0.72], 3.4, 0);
  }

  // 2. Glazed jetbridge boarding fingers protruding airside toward stands + painted apron stand markings
  const jbCount = Math.max(2, spec.jetbridgeCount);
  const jbSpan = L * 0.84;
  for (let i = 0; i < jbCount; i++) {
    const frac = jbCount === 1 ? 0.5 : i / (jbCount - 1);
    const u = frac * 2 - 1;
    const along = alongOffset + u * jbSpan * 0.5;
    const curveBack = spec.style === 'curved' ? u * u * 26 : 0;
    const facadeAcross = termAcross + taxiSide * (curveBack - D * 0.45);
    const bridgeLen = 34;
    const bridgeMidAcross = facadeAcross - taxiSide * (bridgeLen * 0.5);
    const dockAcross = facadeAcross - taxiSide * bridgeLen;

    // Gate rotunda node at terminal facade
    pushBox(b, f, along, facadeAcross - taxiSide * 2.5, -0.8, 7.2, 7.2, 9.2, trimSlate, {
      topRgb: roofSilver,
      emit: 0.66,
      glass: 0.72,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
    // Elevated glazed boarding corridor
    pushBox(b, f, along, bridgeMidAcross, 4.6, 4.2, bridgeLen, 3.3, bridgeGlass, {
      topRgb: roofSilver,
      emit: 0.60,
      glass: 0.82,
      surf: SURF.terminalGlass,
    });
    // Articulated bellows steel tunnel ribs along boarding corridor
    for (const rFrac of [-0.36, -0.12, 0.12, 0.36]) {
      pushBox(b, f, along, bridgeMidAcross + rFrac * bridgeLen, 4.45, 4.75, 0.85, 3.62, mullionCol);
    }
    // Support pier leg + twin drive wheel bogie pods under jetbridge
    pushBox(b, f, along, dockAcross + taxiSide * 5.5, -0.8, 2.2, 2.2, 5.4, concreteBase, {
      skipBottom: true,
    });
    pushBox(b, f, along, dockAcross + taxiSide * 5.5, -0.2, 3.4, 1.5, 1.05, bumperDark, {
      skipBottom: true,
    });
    // Aircraft docking cab head + rubberized accordion docking bumper collar
    pushBox(b, f, along + 1.5, dockAcross, 4.4, 5.6, 4.8, 3.4, trimSlate, {
      topRgb: roofSilver,
      emit: 0.42,
    });
    pushBox(b, f, along + 1.5, dockAcross - taxiSide * 2.6, 4.65, 3.2, 0.95, 2.85, bumperDark);

    // Painted apron stand lead-in centerline, nosewheel stop bars & red ERA safety clearance box
    const standAlong = along + 3.2;
    const leadStartAcross = dockAcross - taxiSide * 4.5;
    const leadLen = Math.max(24, Math.abs(leadStartAcross - taxilaneAcross));
    const leadMidAcross = (leadStartAcross + taxilaneAcross) * 0.5;
    pushStripTop(b, f, standAlong, leadMidAcross, 0.115, 1.05, leadLen, lineContrast);
    pushStripTop(b, f, standAlong, leadMidAcross, 0.145, 0.55, leadLen, apronYellow);
    for (let sb = 0; sb < 3; sb++) {
      const stopAcross = dockAcross - taxiSide * (7.5 + sb * 3.5);
      pushStripTop(b, f, standAlong, stopAcross, 0.155, 4.0, 0.45, sb === 1 ? apronWhite : apronYellow);
    }
    const eraDepth = Math.min(38, Math.max(24, leadLen - 4));
    const eraMidAcross = leadStartAcross - taxiSide * (eraDepth * 0.5);
    const eraHalfAlong = 18;
    const eraHalfAcross = eraDepth * 0.5;
    pushStripTop(b, f, standAlong - eraHalfAlong, eraMidAcross, 0.132, 0.38, eraDepth, apronRed);
    pushStripTop(b, f, standAlong + eraHalfAlong, eraMidAcross, 0.132, 0.38, eraDepth, apronRed);
    pushStripTop(b, f, standAlong, eraMidAcross + eraHalfAcross, 0.132, eraHalfAlong * 2, 0.38, apronRed);
    pushStripTop(b, f, standAlong, eraMidAcross - eraHalfAcross, 0.132, eraHalfAlong * 2, 0.38, apronRed);

    // Illuminated yellow gate stand number sign board facing approaching aircraft
    pushBox(b, f, standAlong + 7.5, dockAcross - taxiSide * 1.8, 0.0, 2.8, 0.65, 1.35, lineContrast, { skipBottom: true });
    pushBox(b, f, standAlong + 7.5, dockAcross - taxiSide * 2.18, 0.20, 2.35, 0.14, 0.92, apronYellow, {
      emit: 0.78,
      skipBottom: true,
    });
    // Warm overhead gate floodlight pool illuminating concrete stand & parked jet at night
    pushApronGlow(b, f, standAlong, eraMidAcross, 54, 48, [0.30, 0.24, 0.16], 0.42);

    // Warm stand guidance light right at the jetbridge nose + ramp GSE support vehicles (0 extra draw calls!)
    const standAnchorY = baseYAt(f, along, dockAcross);
    addLight(b, toWorldFixedY(f, along, dockAcross - taxiSide * 2.5, standAnchorY + 8.6), [1.0, 0.88, 0.64], 4.2, 0);
    pushGateSupportEquipment(b, f, standAlong, dockAcross, taxiSide, i + Math.round(alongOffset));
  }

  // 3. Flanking corrugated-steel maintenance hangars with structural truss ribs, recessed bay jambs & airline fascia stripe
  const hangarAcross = apronAcross + taxiSide * (D * 0.5 + 52);
  const hangarSides = spec.hangarCount >= 2 ? [-1, 1] : [1];
  for (const hSide of hangarSides) {
    const hAlong = alongOffset + hSide * (L * 0.5 + 96);
    const hLen = 86;
    const hWid = 62;
    const hHeight = 22;
    const airFace = hangarAcross - taxiSide * (hWid * 0.5);
    const airlineStripe: RGB = hSide < 0 ? [0.08, 0.24, 0.56] : [0.66, 0.12, 0.14];

    // Main corrugated steel hangar shell
    pushBox(b, f, hAlong, hangarAcross, -1.2, hLen, hWid, hHeight, hangarWall, {
      topRgb: hangarRoof,
      surf: SURF.hangarMetal,
      topSurf: SURF.hangarMetal,
      skipBottom: true,
    });
    // Raised arched/trapezoidal roof crown ridge + 6 structural steel truss ribs
    pushBox(b, f, hAlong, hangarAcross, hHeight - 0.5, hLen - 6, hWid * 0.62, 3.6, hangarRoof, {
      topRgb: hangarRoof,
      surf: SURF.hangarMetal,
      topSurf: SURF.hangarMetal,
      skipBottom: true,
    });
    for (let r = 0; r < 6; r++) {
      const rAlong = hAlong + ((r + 0.5) / 6 - 0.5) * (hLen - 12);
      pushBox(b, f, rAlong, hangarAcross, hHeight + 2.95, 1.4, hWid * 0.66, 0.85, [0.40, 0.44, 0.49], {
        surf: SURF.hangarMetal,
        skipBottom: true,
      });
    }
    // Airside recessed sliding bay door + heavy dark steel door jamb pilasters, header lintel & leaf mullions
    pushBox(b, f, hAlong, airFace - taxiSide * 0.4, 0, hLen * 0.78, 1.4, hHeight * 0.72, hangarDoor, {
      emit: 0.35,
      skipBottom: true,
    });
    for (const jSide of [-1, 1] as const) {
      pushBox(b, f, hAlong + jSide * (hLen * 0.40), airFace - taxiSide * 0.8, -0.8, 2.2, 2.2, hHeight * 0.75 + 0.8, trimSlate, {
        skipBottom: true,
      });
    }
    pushBox(b, f, hAlong, airFace - taxiSide * 0.8, hHeight * 0.71, hLen * 0.83, 2.2, 1.4, trimSlate);
    for (const mFrac of [-0.26, -0.09, 0.09, 0.26]) {
      pushBox(b, f, hAlong + mFrac * hLen, airFace - taxiSide * 0.65, 0, 0.65, 1.7, hHeight * 0.71, [0.28, 0.31, 0.35], {
        skipBottom: true,
      });
    }
    // Warm interior clerestory flood strip + subtle blue/red airline fascia stripe along upper hangar lip
    pushBox(b, f, hAlong, airFace - taxiSide * 0.7, hHeight * 0.74, hLen * 0.76, 1.2, 2.2, terminalGlass, {
      emit: 0.86,
      glass: 0.75,
      surf: SURF.terminalGlass,
      skipBottom: true,
    });
    pushBox(b, f, hAlong, airFace - taxiSide * 0.45, hHeight - 2.2, hLen + 0.8, 0.9, 1.35, airlineStripe);
    for (const sSide of [-1, 1] as const) {
      pushBox(b, f, hAlong + sSide * (hLen * 0.5 + 0.35), hangarAcross, hHeight - 2.2, 0.7, hWid + 0.6, 1.35, airlineStripe);
    }
    // Red aviation obstruction lights on hangar roof corners
    const hY = baseYAt(f, hAlong, hangarAcross);
    addLight(b, toWorldFixedY(f, hAlong - hLen * 0.44, hangarAcross, hY + hHeight + 3.8), [1.0, 0.12, 0.08], 3.8, 1.0);
    addLight(b, toWorldFixedY(f, hAlong + hLen * 0.44, hangarAcross, hY + hHeight + 3.8), [1.0, 0.12, 0.08], 3.8, 1.0);
    // Hangar apron floodlight mast
    pushApronFloodlight(b, f, hAlong, apronAcross, 22, [1.0, 0.86, 0.56], 95);
  }
}

/**
 * Merge a surveyed offshore access bridge (Centrair Ohashi road/rail truss or Haneda D-Runway
 * marine taxiway trestle) directly into an airport's metric-compensated MeshBuilder (0 extra draw calls).
 */
function pushNationwideOffshoreBridge(
  b: MeshBuilder,
  desc: NationwideAirportDescriptor,
  bridge: OffshoreBridgeSpec,
) {
  const aAbs = toLocal(bridge.start[0], bridge.start[1]);
  const cAbs = toLocal(bridge.end[0], bridge.end[1]);
  const mAbs = bridge.mid
    ? toLocal(bridge.mid[0], bridge.mid[1])
    : { x: (aAbs.x + cAbs.x) * 0.5, z: (aAbs.z + cAbs.z) * 0.5 };

  const a = { x: aAbs.x - desc.cx, z: aAbs.z - desc.cz };
  const c = { x: cAbs.x - desc.cx, z: cAbs.z - desc.cz };
  const m = { x: mAbs.x - desc.cx, z: mAbs.z - desc.cz };

  const evalXZ = (t: number) => {
    const u = 1 - t;
    return {
      x: u * u * a.x + 2 * u * t * m.x + t * t * c.x,
      z: u * u * a.z + 2 * u * t * m.z + t * t * c.z,
    };
  };

  const approxLenM =
    Math.hypot((m.x - a.x) * desc.sx, (m.z - a.z) * desc.sy) +
    Math.hypot((c.x - m.x) * desc.sx, (c.z - m.z) * desc.sy);
  const steps = Math.max(14, Math.round(approxLenM / 110));
  const isTruss = bridge.kind === 'road-rail-truss';
  const deckCol: RGB = isTruss ? [0.19, 0.20, 0.22] : [0.13, 0.14, 0.15];
  const trussCol: RGB = [0.50, 0.55, 0.60];
  const pierCol: RGB = isTruss ? [0.46, 0.47, 0.46] : [0.36, 0.40, 0.44];
  const yellow: RGB = [0.80, 0.66, 0.16];

  const yAt = (t: number) => {
    const endFade =
      Math.sin(Math.min(1, t / 0.14) * Math.PI * 0.5) *
      Math.sin(Math.min(1, (1 - t) / 0.14) * Math.PI * 0.5);
    if (isTruss) {
      const u = (t - 0.5) / 0.28;
      return 3.5 + (10.5 - 3.5) * endFade + (bridge.peakHeightM - 10.5) * Math.exp(-u * u * 1.4);
    }
    return 4.2 + (bridge.peakHeightM - 4.2) * endFade;
  };

  const makeMetricFrame = (p0: { x: number; z: number }, p1: { x: number; z: number }) => {
    const dxM = (p1.x - p0.x) * desc.sx;
    const dzM = (p1.z - p0.z) * desc.sy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const uxM = dxM / lenM;
    const uzM = dzM / lenM;
    const rxM = -uzM;
    const rzM = uxM;
    const frame: LocalFrame = {
      cx: (p0.x + p1.x) * 0.5,
      cy: 0,
      cz: (p0.z + p1.z) * 0.5,
      ux: uxM / desc.sx,
      uz: uzM / desc.sy,
      rx: rxM / desc.sx,
      rz: rzM / desc.sy,
    };
    return { frame, lenM };
  };

  for (let i = 0; i < steps; i++) {
    const t0 = i / steps;
    const t1 = (i + 1) / steps;
    const tm = (t0 + t1) * 0.5;
    const { frame, lenM } = makeMetricFrame(evalXZ(t0), evalXZ(t1));
    const ym = yAt(tm);
    const segLen = lenM + 2.4;

    pushBox(b, frame, 0, 0, ym - 2.4, segLen, bridge.widthM, 2.5, deckCol, {
      topRgb: deckCol,
      topSurf: SURF.asphalt,
    });
    if (isTruss) {
      pushBox(b, frame, 0, 0, ym - 7.4, segLen, bridge.widthM * 0.72, 5.0, trussCol, {
        skipBottom: true,
      });
      for (const side of [-1, 1]) {
        pushBox(b, frame, 0, side * (bridge.widthM * 0.5 - 0.7), ym + 0.1, segLen, 1.2, 1.4, [0.66, 0.68, 0.70]);
        addLight(b, toWorldFixedY(frame, 0, side * (bridge.widthM * 0.44), ym + 4.6), [1.0, 0.80, 0.40], 4.2, 0);
      }
      if (i % 3 === 0) {
        pushApronGlow(b, frame, 0, 0, segLen * 1.5, bridge.widthM * 1.35, [0.50, 0.38, 0.18], ym + 0.45);
      }
    } else {
      // Offshore dual-taxiway trestle deck (Haneda D-Runway connector)
      for (const laneOff of [-bridge.widthM * 0.22, bridge.widthM * 0.22]) {
        pushStripTop(b, frame, 0, laneOff, ym + 0.22, segLen, 0.9, yellow);
        addLight(b, toWorldFixedY(frame, 0, laneOff, ym + 0.9), [0.06, 1.0, 0.38], 3.3, 0);
      }
      for (const side of [-1, 1]) {
        pushBox(b, frame, 0, side * (bridge.widthM * 0.5 - 0.8), ym + 0.1, segLen, 1.4, 1.2, [0.56, 0.60, 0.64]);
        addLight(b, toWorldFixedY(frame, 0, side * (bridge.widthM * 0.46), ym + 1.4), [0.08, 0.44, 1.0], 3.9, 0);
      }
    }
  }

  for (let i = 1; i < bridge.piers; i++) {
    const t = i / bridge.piers;
    const p0 = evalXZ(Math.max(0, t - 0.01));
    const p1 = evalXZ(Math.min(1, t + 0.01));
    const { frame } = makeMetricFrame(p0, p1);
    const pm = evalXZ(t);
    frame.cx = pm.x;
    frame.cz = pm.z;
    const ym = yAt(t);
    if (isTruss) {
      pushBox(b, frame, 0, 0, -4.0, 7.0, bridge.widthM * 0.56, ym - 3.2, pierCol);
    } else {
      // Twin steel jacket trestle bents supporting the offshore D-runway taxiway bridge
      for (const side of [-1, 1]) {
        pushBox(b, frame, 0, side * (bridge.widthM * 0.30), -4.5, 4.8, 5.4, ym + 2.2, pierCol);
      }
    }
  }
}

function buildAirportGeometriesFromBuilder(
  b: MeshBuilder,
  namePrefix: string,
  sharedMats: SharedAirportMaterials,
  targetGroup: THREE.Group,
  geometries: THREE.BufferGeometry[],
) {
  if (b.pos.length) {
    const solidGeo = new THREE.BufferGeometry();
    solidGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
    solidGeo.setAttribute('normal', new THREE.Float32BufferAttribute(b.nrm, 3));
    solidGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.col, 3));
    solidGeo.setAttribute('aEmit', new THREE.Float32BufferAttribute(b.emit, 1));
    solidGeo.setAttribute('aGlass', new THREE.Float32BufferAttribute(b.glass, 1));
    solidGeo.setAttribute('aSurf', new THREE.Float32BufferAttribute(b.surf, 1));
    solidGeo.computeBoundingSphere();
    releaseGeometryOnUpload(solidGeo);
    const solidMesh = new THREE.Mesh(solidGeo, sharedMats.solid);
    solidMesh.name = `${namePrefix}-solid`;
    targetGroup.add(solidMesh);
    geometries.push(solidGeo);
  }
  if (b.glowPos.length) {
    const glowGeo = new THREE.BufferGeometry();
    glowGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.glowPos, 3));
    glowGeo.setAttribute('aUv', new THREE.Float32BufferAttribute(b.glowUv, 2));
    glowGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.glowCol, 3));
    glowGeo.computeBoundingSphere();
    releaseGeometryOnUpload(glowGeo);
    const glowMesh = new THREE.Mesh(glowGeo, sharedMats.glow);
    glowMesh.name = `${namePrefix}-glow`;
    targetGroup.add(glowMesh);
    geometries.push(glowGeo);
  }
  if (b.lightPos.length) {
    const lightGeo = new THREE.BufferGeometry();
    lightGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.lightPos, 3));
    lightGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.lightCol, 3));
    lightGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(b.lightSize, 1));
    lightGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(b.lightPhase, 1));
    lightGeo.computeBoundingSphere();
    releaseGeometryOnUpload(lightGeo);
    const lights = new THREE.Points(lightGeo, sharedMats.lights);
    lights.name = `${namePrefix}-lights`;
    targetGroup.add(lights);
    geometries.push(lightGeo);
  }
}

function buildRotatingAerodromeBeacon(
  towerHeight: number,
  sharedMats: SharedAirportMaterials,
  geometries: THREE.BufferGeometry[],
): THREE.Group {
  const rig = new THREE.Group();
  rig.name = 'aerodrome-beacon';
  rig.position.set(7, towerHeight - 0.3, 0);

  const housingGeo = new THREE.BoxGeometry(1.1, 0.9, 1.8);
  const housing = new THREE.Mesh(housingGeo, sharedMats.beaconHousing);
  rig.add(housing);

  const greenGeo = new THREE.BoxGeometry(0.85, 0.72, 0.32);
  const greenLens = new THREE.Mesh(greenGeo, sharedMats.beaconGreen);
  greenLens.position.set(0, 0, 0.98);
  rig.add(greenLens);

  const whiteGeo = new THREE.BoxGeometry(0.85, 0.72, 0.32);
  const whiteLens = new THREE.Mesh(whiteGeo, sharedMats.beaconWhite);
  whiteLens.position.set(0, 0, -0.98);
  rig.add(whiteLens);

  geometries.push(housingGeo, greenGeo, whiteGeo);
  return rig;
}

/**
 * Sleek low-poly twin-engine ambient airliner (~120 tris, 1 draw call via InstancedMesh).
 * Local axes: -Z nose forward, +Y up, +X right (~44 m length, ~44 m wingspan).
 */
function buildAmbientAirlinerGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const livery: number[] = [];

  const pushTri = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    rgb: RGB,
    liv: number,
  ) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (const p of [a, b, c]) {
      pos.push(p[0], p[1], p[2]);
      nrm.push(nx, ny, nz);
      col.push(rgb[0], rgb[1], rgb[2]);
      livery.push(liv);
    }
  };

  const pushQuad3 = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number],
    d: readonly [number, number, number],
    rgb: RGB,
    liv = 0,
  ) => {
    pushTri(a, b, c, rgb, liv);
    pushTri(a, c, d, rgb, liv);
  };

  const pushBoxPart = (
    cx: number, cy: number, cz: number,
    wx: number, wy: number, wz: number,
    rgb: RGB,
    liv = 0,
  ) => {
    const hx = wx * 0.5, hy = wy * 0.5, hz = wz * 0.5;
    const p000: [number, number, number] = [cx - hx, cy - hy, cz - hz];
    const p100: [number, number, number] = [cx + hx, cy - hy, cz - hz];
    const p110: [number, number, number] = [cx + hx, cy + hy, cz - hz];
    const p010: [number, number, number] = [cx - hx, cy + hy, cz - hz];
    const p001: [number, number, number] = [cx - hx, cy - hy, cz + hz];
    const p101: [number, number, number] = [cx + hx, cy - hy, cz + hz];
    const p111: [number, number, number] = [cx + hx, cy + hy, cz + hz];
    const p011: [number, number, number] = [cx - hx, cy + hy, cz + hz];
    pushQuad3(p010, p011, p111, p110, rgb, liv); // top
    pushQuad3(p000, p100, p101, p001, rgb, liv); // bottom
    pushQuad3(p000, p010, p110, p100, rgb, liv); // front (-Z)
    pushQuad3(p101, p111, p011, p001, rgb, liv); // back (+Z)
    pushQuad3(p100, p110, p111, p101, rgb, liv); // right (+X)
    pushQuad3(p001, p011, p010, p000, rgb, liv); // left (-X)
  };

  const fuseWhite: RGB = [0.68, 0.71, 0.75];
  const bellyGrey: RGB = [0.42, 0.45, 0.50];
  const wingSilver: RGB = [0.58, 0.61, 0.66];
  const cockpitDark: RGB = [0.06, 0.09, 0.14];
  const engineGrey: RGB = [0.34, 0.37, 0.41];

  // Streamlined fuselage core + tapered nose & tailcone
  pushBoxPart(0, 0.4, 0, 4.4, 4.4, 28, fuseWhite, 0);
  pushBoxPart(0, -0.9, 0, 4.2, 1.8, 26, bellyGrey, 0.35);
  pushBoxPart(0, 1.35, -14.8, 3.3, 1.2, 3.6, cockpitDark, 0);
  // Tapered nose cone (-Z)
  const noseTip: [number, number, number] = [0, -0.3, -22.5];
  const nTL: [number, number, number] = [-2.1, 2.3, -14];
  const nTR: [number, number, number] = [2.1, 2.3, -14];
  const nBR: [number, number, number] = [2.1, -1.6, -14];
  const nBL: [number, number, number] = [-2.1, -1.6, -14];
  pushTri(noseTip, nTR, nTL, fuseWhite, 0);
  pushTri(noseTip, nBR, nTR, fuseWhite, 0);
  pushTri(noseTip, nBL, nBR, bellyGrey, 0);
  pushTri(noseTip, nTL, nBL, fuseWhite, 0);
  // Tapered tail cone (+Z)
  const tailTip: [number, number, number] = [0, 1.4, 22.8];
  const tTL: [number, number, number] = [-2.1, 2.5, 14];
  const tTR: [number, number, number] = [2.1, 2.5, 14];
  const tBR: [number, number, number] = [2.1, -1.5, 14];
  const tBL: [number, number, number] = [-2.1, -1.5, 14];
  pushTri(tailTip, tTL, tTR, fuseWhite, 0);
  pushTri(tailTip, tTR, tBR, fuseWhite, 0);
  pushTri(tailTip, tBR, tBL, bellyGrey, 0);
  pushTri(tailTip, tBL, tTL, fuseWhite, 0);

  // Swept wings & twin underwing nacelles + horizontal stabilizers
  for (const side of [-1, 1] as const) {
    const rF: [number, number, number] = [side * 2.1, -0.3, -5.2];
    const rA: [number, number, number] = [side * 2.1, -0.3, 3.6];
    const tF: [number, number, number] = [side * 21.8, 1.9, 5.2];
    const tA: [number, number, number] = [side * 21.8, 1.9, 7.6];
    const rFB: [number, number, number] = [side * 2.1, -1.2, -5.2];
    const rAB: [number, number, number] = [side * 2.1, -1.2, 3.6];
    const tFB: [number, number, number] = [side * 21.8, 1.5, 5.2];
    const tAB: [number, number, number] = [side * 21.8, 1.5, 7.6];
    if (side > 0) {
      pushQuad3(rF, rA, tA, tF, wingSilver, 0);
      pushQuad3(rFB, tFB, tAB, rAB, bellyGrey, 0);
      pushQuad3(rF, tF, tFB, rFB, wingSilver, 0);
      pushQuad3(rA, rAB, tAB, tA, wingSilver, 0);
    } else {
      pushQuad3(rF, tF, tA, rA, wingSilver, 0);
      pushQuad3(rFB, rAB, tAB, tFB, bellyGrey, 0);
      pushQuad3(rF, rFB, tFB, tF, wingSilver, 0);
      pushQuad3(rA, tA, tAB, rAB, wingSilver, 0);
    }
    // Underwing turbofan pod
    pushBoxPart(side * 7.8, -1.7, -2.2, 2.2, 2.2, 5.2, engineGrey, 0);

    // Swept horizontal stabilizer
    const hRF: [number, number, number] = [side * 1.1, 1.1, 15.6];
    const hRA: [number, number, number] = [side * 1.1, 1.1, 20.0];
    const hTF: [number, number, number] = [side * 8.2, 1.9, 19.6];
    const hTA: [number, number, number] = [side * 8.2, 1.9, 21.6];
    if (side > 0) {
      pushQuad3(hRF, hRA, hTA, hTF, wingSilver, 0);
      pushQuad3(hRF, hTF, hTA, hRA, bellyGrey, 0);
    } else {
      pushQuad3(hRF, hTF, hTA, hRA, wingSilver, 0);
      pushQuad3(hRF, hRA, hTA, hTF, bellyGrey, 0);
    }
  }

  // Swept vertical tailfin painted with per-instance airline livery color (`livery = 1`)
  const fL0: [number, number, number] = [-0.45, 2.0, 12.6];
  const fL1: [number, number, number] = [-0.45, 2.0, 20.6];
  const fL2: [number, number, number] = [-0.22, 10.6, 22.4];
  const fL3: [number, number, number] = [-0.22, 10.6, 18.6];
  const fR0: [number, number, number] = [0.45, 2.0, 12.6];
  const fR1: [number, number, number] = [0.45, 2.0, 20.6];
  const fR2: [number, number, number] = [0.22, 10.6, 22.4];
  const fR3: [number, number, number] = [0.22, 10.6, 18.6];
  pushQuad3(fL0, fL3, fL2, fL1, [1, 1, 1], 1);
  pushQuad3(fR0, fR1, fR2, fR3, [1, 1, 1], 1);
  pushQuad3(fL0, fR0, fR3, fL3, [1, 1, 1], 1);
  pushQuad3(fL1, fL2, fR2, fR1, [1, 1, 1], 1);

  const geo = new THREE.BufferGeometry();
  const vertCount = pos.length / 3;
  // Lift procedural fallback vertices by +3.45 m so nacelle/belly bottom clears runway deck at +0.65 m (matching GLB)
  for (let i = 1; i < pos.length; i += 3) pos[i] += 3.45;
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(vertCount * 2), 2));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aLivery', new THREE.Float32BufferAttribute(livery, 1));
  geo.computeBoundingSphere();
  releaseGeometryOnUpload(geo);
  return geo;
}

/**
 * Bake glTF scene node transforms (`mesh.matrixWorld`, un-normalizing `KHR_mesh_quantization` Int16
 * attributes into Float32) and any `KHR_texture_transform` UV matrix into a clean instanced-ready
 * BufferGeometry matching `createAmbientJetBodyMaterial`'s exact attribute layout.
 */
export function bakeAiAirlinerGlbGeometry(gltfScene: THREE.Object3D): {
  geometry: THREE.BufferGeometry;
  map: THREE.Texture | null;
} | null {
  gltfScene.updateMatrixWorld(true);
  let srcMesh: THREE.Mesh | null = null;
  gltfScene.traverse((obj) => {
    if (!srcMesh && obj instanceof THREE.Mesh) srcMesh = obj;
  });
  if (!srcMesh) return null;

  const mesh = srcMesh as THREE.Mesh;
  const srcGeo = mesh.geometry;
  const posAttr = srcGeo.getAttribute('position');
  if (!posAttr) return null;
  const nrmAttr = srcGeo.getAttribute('normal');
  const uvAttr = srcGeo.getAttribute('uv');
  const colAttr = srcGeo.getAttribute('color');
  const vCount = posAttr.count;

  const srcMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const map = (srcMat as THREE.MeshStandardMaterial | undefined)?.map ?? null;
  if (map) {
    map.flipY = false;
    map.updateMatrix();
  }

  const worldMat = mesh.matrixWorld;
  const normMat = new THREE.Matrix3().getNormalMatrix(worldMat);
  const v3 = new THREE.Vector3();
  const v2 = new THREE.Vector2();

  const outPos = new Float32Array(vCount * 3);
  const outNrm = new Float32Array(vCount * 3);
  const outUv = new Float32Array(vCount * 2);
  const aColor = new Float32Array(vCount * 3);
  const aLivery = new Float32Array(vCount);

  for (let i = 0; i < vCount; i++) {
    v3.fromBufferAttribute(posAttr, i).applyMatrix4(worldMat);
    outPos[i * 3] = v3.x;
    outPos[i * 3 + 1] = v3.y;
    outPos[i * 3 + 2] = v3.z;

    if (nrmAttr) {
      v3.fromBufferAttribute(nrmAttr, i).applyMatrix3(normMat).normalize();
      outNrm[i * 3] = v3.x;
      outNrm[i * 3 + 1] = v3.y;
      outNrm[i * 3 + 2] = v3.z;
    } else {
      outNrm[i * 3 + 1] = 1;
    }

    if (uvAttr) {
      v2.set(uvAttr.getX(i), uvAttr.getY(i));
      if (map) v2.applyMatrix3(map.matrix);
      outUv[i * 2] = v2.x;
      outUv[i * 2 + 1] = v2.y;
    }

    if (colAttr) {
      aColor[i * 3] = colAttr.getX(i);
      aColor[i * 3 + 1] = colAttr.getY(i);
      aColor[i * 3 + 2] = colAttr.getZ(i);
      aLivery[i] = colAttr.itemSize >= 4 ? colAttr.getW(i) : 0;
    } else {
      aColor[i * 3] = 0.88;
      aColor[i * 3 + 1] = 0.90;
      aColor[i * 3 + 2] = 0.92;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(outNrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));
  geo.setAttribute('aColor', new THREE.BufferAttribute(aColor, 3));
  geo.setAttribute('aLivery', new THREE.BufferAttribute(aLivery, 1));

  const srcIdx = srcGeo.getIndex();
  if (srcIdx) {
    const idxArray =
      vCount > 65535 ? new Uint32Array(srcIdx.count) : new Uint16Array(srcIdx.count);
    for (let i = 0; i < srcIdx.count; i++) idxArray[i] = srcIdx.getX(i);
    geo.setIndex(new THREE.BufferAttribute(idxArray, 1));
  }
  if (!nrmAttr) geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return { geometry: geo, map };
}

function createAmbientJetBodyMaterial(env: Env, placeholderTex: THREE.Texture): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uTex: { value: placeholderTex },
      uUseTex: { value: 0.0 },
    },
    transparent: true,
    depthWrite: true,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aLivery;
      attribute float aInstOpacity;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vInstColor;
      varying float vLivery;
      varying float vOpacity;
      void main() {
        #ifdef USE_INSTANCING_COLOR
          vec3 instCol = instanceColor;
        #else
          vec3 instCol = vec3(0.06, 0.24, 0.62);
        #endif
        vUv = uv;
        vColor = aColor;
        vInstColor = instCol;
        vLivery = aLivery;
        vOpacity = aInstOpacity;
        if (aInstOpacity < 0.02) {
          vWorld = vec3(0.0);
          vNormal = vec3(0.0, 1.0, 0.0);
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix * instanceMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${VALLEY_MIST_GLSL}
      uniform sampler2D uTex;
      uniform float uUseTex;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vInstColor;
      varying float vLivery;
      varying float vOpacity;
      void main() {
        vec3 n = normalize(vNormal);
        vec4 texel = texture2D(uTex, vUv);
        // GLTFLoader uploads baseColorTexture with SRGBColorSpace (WebGL2 hardware sRGB->linear decode)
        vec3 texLin = mix(vColor, texel.rgb, uUseTex);
        vec3 baseCol = mix(texLin, vInstColor, vLivery);
        vec3 lit = shade(baseCol, n, vWorld, 1.0);
        // Cabin passenger windows (alpha < 0.55 on GLB texture) glow warm amber at dusk/night
        float winMask = uUseTex * (1.0 - smoothstep(0.35, 0.70, texel.a));
        vec3 winEmit = vec3(1.0, 0.80, 0.44) * winMask * smoothstep(0.05, 0.55, uCity) * 1.15;
        vec3 tailEmit = vInstColor * vLivery * 0.28 * uCity;
        vec3 totalEmit = winEmit + tailEmit;
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, totalEmit, vWorld), totalEmit, vWorld), vOpacity);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-ambient-jet-v2';
  return mat;
}

function createAmbientJetLightsMaterial(env: Env): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aPhase;
      attribute float aAlpha;
      uniform float uTime;
      uniform float uCity;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vec4 mv = viewMatrix * wp;
        float dist = max(14.0, -mv.z);
        float nightGain = max(0.38, smoothstep(0.02, 0.35, uCity));
        float pulse = 1.0;
        if (aPhase >= 2.5) {
          // Daylight-visible nose landing light (modulated via aAlpha = landingLights * opacity)
          nightGain = 1.0;
        } else if (aPhase >= 1.5) {
          // Double-flash crisp white strobe light
          float w = fract(uTime * 0.95 + aPhase * 0.37);
          pulse = (w < 0.08 || (w > 0.16 && w < 0.24)) ? 1.85 : 0.08;
        } else if (aPhase >= 0.5) {
          // Anti-collision red beacon pulse
          pulse = sin(uTime * 3.8 + aPhase * 4.0) > 0.58 ? 1.55 : 0.10;
        }
        vColor = aColor * (0.78 + 0.65 * nightGain);
        vAlpha = aAlpha * nightGain * pulse * (1.0 - smoothstep(14000.0, 32000.0, dist));
        gl_PointSize = clamp(aSize * 440.0 / dist + 1.0, 1.5, 14.0);
        gl_Position = vAlpha > 0.02 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float glow = exp(-r2 * 22.0) + 0.35 * exp(-r2 * 6.0);
        gl_FragColor = vec4(vColor * glow, vAlpha);
      }
    `,
  });
  mat.customProgramCacheKey = () => 'airport-ambient-jet-lights-v2';
  return mat;
}

/**
 * Build accurate Kyoto-local world-space collision primitives (AABB/OBB boxes) matching the
 * rendered ATC control tower rooftops, curved/linear terminal concourse roofs, skylight crown,
 * elevated jetbridge fingers, landside drop-off canopy, flanking maintenance hangars, and
 * offshore access bridges for any nationwide airport (`HND`, `NRT`, `CTS`, `SDJ`, `NGO`, `HIJ`, `FUK`, `OKA`).
 */
export function buildAirportColliderPrimitives(
  airport: AirportMeta | AirportId | string,
  baseY?: number | ((wx: number, wz: number) => number),
): ColliderPrimitive[] {
  const meta = typeof airport === 'string' ? resolveAirportMeta(airport) : airport;
  if (!meta) return [];

  const minGround = meta.offshore ? 0.5 : 0;
  const resolveY = (wx: number, wz: number): number => {
    if (typeof baseY === 'function') {
      const sampled = baseY(wx, wz);
      return Number.isFinite(sampled) ? Math.max(minGround, sampled) : Math.max(minGround, meta.elevationM);
    }
    if (typeof baseY === 'number' && Number.isFinite(baseY)) {
      return Math.max(minGround, baseY);
    }
    return Math.max(minGround, meta.elevationM);
  };

  const primitives: ColliderPrimitive[] = [];

  // 1. Surveyed ATC Control Tower (matches `pushControlTower` geometry in true metres)
  const tower = ATC_TOWERS.find((t) => t.id === meta.id) ?? null;
  const centerPos = toLocal(meta.lat, meta.lon);
  const towerPos = tower ? toLocal(tower.lat, tower.lon) : centerPos;
  if (tower) {
    const { sx, sy } = metricScaleAtLat(tower.lat);
    const gy = resolveY(towerPos.x, towerPos.z);
    const shaftH = tower.height - 11.5;
    const podiumH = Math.min(14, tower.height * 0.24);
    const pushTowerBox = (lenM: number, widM: number, y0: number, y1: number, elevated = false) => {
      const hx = (lenM * 0.5) / sx;
      const hz = (widM * 0.5) / sy;
      primitives.push({
        kind: 'aabb',
        minX: towerPos.x - hx,
        maxX: towerPos.x + hx,
        minZ: towerPos.z - hz,
        maxZ: towerPos.z + hz,
        minY: gy + y0,
        maxY: gy + y1,
        ...(elevated ? { elevated: true } : {}),
      });
    };

    // Operations base podium (34 × 28 m)
    pushTowerBox(34, 28, -1.5, podiumH);
    // Fluted vertical concrete shaft + core ribs (13.6 × 13.6 m)
    pushTowerBox(13.6, 13.6, 0, shaftH);
    // Cantilevered equipment gallery + flared panoramic ATC cab (20.5 × 20.5 m)
    pushTowerBox(20.5, 20.5, shaftH - 3.2, shaftH + 7.8, true);
    // Overhanging sun-visor roof terrace (24.0 × 24.0 m — wide eagle perch deck)
    pushTowerBox(24.0, 24.0, shaftH + 7.8, shaftH + 9.6, true);
    // Upper white ASR radome rooftop housing (8.2 × 8.2 m)
    pushTowerBox(8.2, 8.2, shaftH + 9.6, shaftH + 14.4);
  }

  // 2. Procedural Terminal Concourse, Skylight Crown, Canopy, Jetbridges & Flanking Hangars
  const terminalSpec = getAirportTerminalSpec(meta.id);
  const defaultRwy = AIRPORT_RUNWAYS.find((r) => r.id === meta.defaultApproachRunwayId) ?? null;
  if (terminalSpec && defaultRwy) {
    const a = toLocal(defaultRwy.start[0], defaultRwy.start[1]);
    const b = toLocal(defaultRwy.end[0], defaultRwy.end[1]);
    const midX = (a.x + b.x) * 0.5;
    const midZ = (a.z + b.z) * 0.5;
    const midLat = (defaultRwy.start[0] + defaultRwy.end[0]) * 0.5;
    const { sx: rSx, sy: rSy } = metricScaleAtLat(midLat);
    const dxM = (b.x - a.x) * rSx;
    const dzM = (b.z - a.z) * rSy;
    const lenM = Math.hypot(dxM, dzM) || 1;
    const uxM = dxM / lenM;
    const uzM = dzM / lenM;
    const rxM = -uzM;
    const rzM = uxM;
    const taxiSide = resolveRunwayTaxiSide(
      defaultRwy,
      midX,
      midZ,
      rSx,
      rSy,
      rxM,
      rzM,
      towerPos.x,
      towerPos.z,
      terminalSpec,
      true,
    );

    const ax = uxM / rSx;
    const az = uzM / rSy;
    const bx = rxM / rSx;
    const bz = rzM / rSy;
    const aScale = Math.hypot(ax, az);
    const bScale = Math.hypot(bx, bz);
    const angle = Math.atan2(az, ax);

    const pushTerminalObb = (
      along: number,
      across: number,
      yBottom: number,
      boxLenM: number,
      boxWidM: number,
      h: number,
      elevated = false,
    ) => {
      const wx = midX + ax * along + bx * across;
      const wz = midZ + az * along + bz * across;
      const anchorY = resolveY(wx, wz) + defaultRwy.deckOffset;
      primitives.push({
        kind: 'obb',
        x: wx,
        z: wz,
        hx: boxLenM * 0.5 * aScale,
        hz: boxWidM * 0.5 * bScale,
        angle,
        yBase: anchorY + yBottom,
        yTop: anchorY + yBottom + h,
        ...(elevated ? { elevated: true } : {}),
      });
    };

    const alongOffset = terminalSpec.alongOffsetM ?? 0;
    const acrossOffset = terminalSpec.acrossOffsetM ?? 0;
    const apronAcross = taxiSide * (290 + acrossOffset);
    const L = terminalSpec.concourseLengthM;
    const D = terminalSpec.concourseDepthM;
    const H = terminalSpec.concourseHeightM;
    const termAcross = apronAcross + taxiSide * (D * 0.5 + 56);

    if (terminalSpec.style === 'curved') {
      const segCount = 7;
      const segLen = L / segCount;
      for (let i = 0; i < segCount; i++) {
        const u = (i / (segCount - 1)) * 2 - 1;
        const along = alongOffset + u * (L * 0.5 - segLen * 0.5);
        const curveBack = u * u * 26;
        const centerFactor = 1 - Math.abs(u) * 0.65;
        const segH = H * (0.76 + 0.28 * centerFactor);
        const segD = D * (0.78 + 0.26 * centerFactor);
        const segAcross = termAcross + taxiSide * curveBack;

        // Main podium + glazed departure concourse
        pushTerminalObb(along, segAcross, -1.2, segLen + 2.5, segD, segH + 1.2);
        // Cantilevered sculpted wing-roof slab
        pushTerminalObb(along, segAcross - taxiSide * 3.5, segH, segLen + 4.0, segD + 11, 2.2, true);
      }
      // Central grand skylight spine & observation terrace crown
      pushTerminalObb(alongOffset, termAcross, H + 2.4, L * 0.30, D * 0.42, 4.2);
    } else {
      pushTerminalObb(alongOffset, termAcross, -1.2, L, D, H + 1.2);
      pushTerminalObb(alongOffset, termAcross - taxiSide * 3.0, H, L + 12, D + 10, 2.0, true);
      pushTerminalObb(alongOffset, termAcross, H + 2.0, L * 0.32, D * 0.65, 3.8);
    }

    // Landside elevated departure drop-off canopy (elevated: true leaves roadway clearance underneath)
    pushTerminalObb(alongOffset, termAcross + taxiSide * (D * 0.5 + 14), 5.6, L * 0.68, 13, 1.4, true);

    // Glazed jetbridge boarding fingers: grounded rotunda + elevated corridor & docking cab
    const jbCount = Math.max(2, terminalSpec.jetbridgeCount);
    const jbSpan = L * 0.84;
    for (let i = 0; i < jbCount; i++) {
      const frac = jbCount === 1 ? 0.5 : i / (jbCount - 1);
      const u = frac * 2 - 1;
      const along = alongOffset + u * jbSpan * 0.5;
      const curveBack = terminalSpec.style === 'curved' ? u * u * 26 : 0;
      const facadeAcross = termAcross + taxiSide * (curveBack - D * 0.45);
      const bridgeLen = 34;
      const bridgeMidAcross = facadeAcross - taxiSide * (bridgeLen * 0.5);
      const dockAcross = facadeAcross - taxiSide * bridgeLen;

      // Grounded gate rotunda node at terminal facade
      pushTerminalObb(along, facadeAcross - taxiSide * 2.5, -0.8, 7.2, 7.2, 9.2);
      // Elevated boarding corridor (apron clearance underneath)
      pushTerminalObb(along, bridgeMidAcross, 4.6, 4.2, bridgeLen, 3.3, true);
      // Elevated aircraft docking cab
      pushTerminalObb(along + 1.5, dockAcross, 4.4, 5.6, 4.8, 3.4, true);
    }

    // Flanking corrugated-steel maintenance hangars
    const hangarAcross = apronAcross + taxiSide * (D * 0.5 + 52);
    const hangarSides = terminalSpec.hangarCount >= 2 ? [-1, 1] : [1];
    for (const hSide of hangarSides) {
      const hAlong = alongOffset + hSide * (L * 0.5 + 96);
      pushTerminalObb(hAlong, hangarAcross, -1.2, 86, 62, 23.2);
      pushTerminalObb(hAlong, hangarAcross, 21.5, 80, 62 * 0.62, 3.6);
    }
  }

  // 3. Offshore access & taxiway connector bridges (elevated decks + grounded marine piers)
  const bridges = getAirportOffshoreBridges(meta.id);
  if (bridges.length > 0) {
    const { sx: bSx, sy: bSy } = metricScaleAtLat(meta.lat);
    for (const bridge of bridges) {
      const a = toLocal(bridge.start[0], bridge.start[1]);
      const c = toLocal(bridge.end[0], bridge.end[1]);
      const m = bridge.mid
        ? toLocal(bridge.mid[0], bridge.mid[1])
        : { x: (a.x + c.x) * 0.5, z: (a.z + c.z) * 0.5 };
      const evalXZ = (t: number) => {
        const u = 1 - t;
        return {
          x: u * u * a.x + 2 * u * t * m.x + t * t * c.x,
          z: u * u * a.z + 2 * u * t * m.z + t * t * c.z,
        };
      };
      const approxLenM =
        Math.hypot((m.x - a.x) * bSx, (m.z - a.z) * bSy) +
        Math.hypot((c.x - m.x) * bSx, (c.z - m.z) * bSy);
      const steps = Math.max(14, Math.round(approxLenM / 110));
      const isTruss = bridge.kind === 'road-rail-truss';
      const yAt = (t: number) => {
        const endFade =
          Math.sin(Math.min(1, t / 0.14) * Math.PI * 0.5) *
          Math.sin(Math.min(1, (1 - t) / 0.14) * Math.PI * 0.5);
        if (isTruss) {
          const u = (t - 0.5) / 0.28;
          return 3.5 + (10.5 - 3.5) * endFade + (bridge.peakHeightM - 10.5) * Math.exp(-u * u * 1.4);
        }
        return 4.2 + (bridge.peakHeightM - 4.2) * endFade;
      };

      for (let i = 0; i < steps; i++) {
        const t0 = i / steps;
        const t1 = (i + 1) / steps;
        const tm = (t0 + t1) * 0.5;
        const p0 = evalXZ(t0);
        const p1 = evalXZ(t1);
        const dxM = (p1.x - p0.x) * bSx;
        const dzM = (p1.z - p0.z) * bSy;
        const lenM = Math.hypot(dxM, dzM) || 1;
        const uxM = dxM / lenM;
        const uzM = dzM / lenM;
        const rxM = -uzM;
        const rzM = uxM;
        const ax = uxM / bSx;
        const az = uzM / bSy;
        const bx = rxM / bSx;
        const bz = rzM / bSy;
        const aScale = Math.hypot(ax, az);
        const bScale = Math.hypot(bx, bz);
        const angle = Math.atan2(az, ax);
        const ym = yAt(tm);
        const segLen = lenM + 2.4;
        const midSegX = (p0.x + p1.x) * 0.5;
        const midSegZ = (p0.z + p1.z) * 0.5;

        if (isTruss) {
          // Full-width upper road/rail deck slab (clear beneath outer deck wings!)
          primitives.push({
            kind: 'obb',
            x: midSegX,
            z: midSegZ,
            hx: segLen * 0.5 * aScale,
            hz: bridge.widthM * 0.5 * bScale,
            angle,
            yBase: ym - 1.2,
            yTop: ym + 0.1,
            elevated: true,
          });
          // Narrower 72%-width lower steel truss box matching rendered truss geometry
          primitives.push({
            kind: 'obb',
            x: midSegX,
            z: midSegZ,
            hx: segLen * 0.5 * aScale,
            hz: bridge.widthM * 0.36 * bScale,
            angle,
            yBase: ym - 7.4,
            yTop: ym - 1.2,
            elevated: true,
          });
        } else {
          primitives.push({
            kind: 'obb',
            x: midSegX,
            z: midSegZ,
            hx: segLen * 0.5 * aScale,
            hz: bridge.widthM * 0.5 * bScale,
            angle,
            yBase: ym - 2.4,
            yTop: ym + 0.1,
            elevated: true,
          });
        }
      }

      for (let i = 1; i < bridge.piers; i++) {
        const t = i / bridge.piers;
        const p0 = evalXZ(Math.max(0, t - 0.01));
        const p1 = evalXZ(Math.min(1, t + 0.01));
        const pm = evalXZ(t);
        const dxM = (p1.x - p0.x) * bSx;
        const dzM = (p1.z - p0.z) * bSy;
        const lenM = Math.hypot(dxM, dzM) || 1;
        const uxM = dxM / lenM;
        const uzM = dzM / lenM;
        const rxM = -uzM;
        const rzM = uxM;
        const ax = uxM / bSx;
        const az = uzM / bSy;
        const bx = rxM / bSx;
        const bz = rzM / bSy;
        const aScale = Math.hypot(ax, az);
        const bScale = Math.hypot(bx, bz);
        const angle = Math.atan2(az, ax);
        const ym = yAt(t);

        if (isTruss) {
          primitives.push({
            kind: 'obb',
            x: pm.x,
            z: pm.z,
            hx: 3.5 * aScale,
            hz: bridge.widthM * 0.28 * bScale,
            angle,
            yBase: -4.0,
            yTop: ym - 7.2,
          });
        } else {
          for (const side of [-1, 1]) {
            const offAcross = side * (bridge.widthM * 0.30);
            primitives.push({
              kind: 'obb',
              x: pm.x + bx * offAcross,
              z: pm.z + bz * offAcross,
              hx: 2.4 * aScale,
              hz: 2.7 * bScale,
              angle,
              yBase: -4.5,
              yTop: ym - 2.3,
            });
          }
        }
      }
    }
  }

  return primitives;
}

/**
 * Lazy per-airport floating-origin streaming controller for the 8 major Japanese airports outside Kansai
 * (Haneda, Narita, New Chitose, Sendai, Centrair, Hiroshima, Fukuoka, Naha).
 *
 * - Shares the 3 airport ShaderMaterials (solid/structure/glass, apron glow, airfield lights) across all
 *   mounted airports and towers with explicit `customProgramCacheKey` and post-upload geometry buffer release.
 * - Merges procedural glazed terminals, jetbridges, hangars, and iconic offshore bridges (Centrair Ohashi &
 *   Haneda D-runway trestle) into each airport's batched meshes (0 extra draw calls).
 * - Multi-endpoint DEM redrape sampling (center + runway thresholds/midpoints) with 1 rebuild/frame rate cap,
 *   plus AIP ledger elevation anchoring when DEM is not loaded yet.
 * - Pilot Haneda (`HND`) control tower & terminal rooftop colliders registered/unregistered cleanly.
 * - Lightweight self-contained local ambient airliner traffic (4 live takeoff/landing jets + lights, 2 draw calls).
 * - `runwayGroup` mounts inside `nationwideMetricGroup`; `towerGroup` & `trafficGroup` mount inside `trueMetricGroup`.
 */
export function createNationwideAirports(
  env: SceneEnv,
  options: NationwideAirportsOptions = {},
): NationwideAirportsController {
  const runwayGroup = new THREE.Group();
  runwayGroup.name = 'nationwide-airports-runways';

  const towerGroup = new THREE.Group();
  towerGroup.name = 'nationwide-airports-towers';

  const trafficGroup = new THREE.Group();
  trafficGroup.name = 'nationwide-airports-traffic';
  trafficGroup.visible = false;

  let collider: BuildingColliderWorld | null = options.collider ?? null;
  const defaultSampleGround = options.sampleGround;

  const sharedMats: SharedAirportMaterials = {
    solid: createAirportSolidMaterial(env),
    glow: createAirportApronGlowMaterial(env),
    lights: createAirfieldLightsMaterial(env),
    beaconHousing: new THREE.MeshBasicMaterial({ color: 0x2b3036 }),
    beaconGreen: new THREE.MeshBasicMaterial({ color: 0x28ff78 }),
    beaconWhite: new THREE.MeshBasicMaterial({ color: 0xfff8e6 }),
  };

  // Self-contained lightweight ambient airliner fleet (2 draw calls total: 1 InstancedMesh + 1 Points)
  // Lazily upgrades geometry/texture to CC BY 4.0 A350 GLB (~56 KB meshopt+WebP) only when near a nationwide airport!
  const ambientPlaceholderTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  ambientPlaceholderTex.needsUpdate = true;
  let ambientGlbTex: THREE.Texture | null = null;
  let ambientGlbAbort: AbortController | null = null;
  let ambientGlbStarted = false;
  let ambientGlbLoaded = false;

  const jetOpacities = new Float32Array(AMBIENT_JET_COUNT).fill(1);
  const jetOpacityAttr = new THREE.InstancedBufferAttribute(jetOpacities, 1).setUsage(THREE.DynamicDrawUsage);
  let activeJetGeo: THREE.BufferGeometry = buildAmbientAirlinerGeometry();
  activeJetGeo.setAttribute('aInstOpacity', jetOpacityAttr);

  const ambientJetBodyMat = createAmbientJetBodyMaterial(env, ambientPlaceholderTex);
  const ambientJetMesh = new THREE.InstancedMesh(activeJetGeo, ambientJetBodyMat, AMBIENT_JET_COUNT);
  ambientJetMesh.name = 'nationwide-ambient-airliners';
  ambientJetMesh.frustumCulled = false;
  const liveryColors = NATIONWIDE_TRAFFIC_SLOTS.map((slot) => new THREE.Color(...slot.livery));
  for (let i = 0; i < AMBIENT_JET_COUNT; i++) {
    ambientJetMesh.setColorAt(i, liveryColors[i % liveryColors.length]);
  }
  if (ambientJetMesh.instanceColor) ambientJetMesh.instanceColor.needsUpdate = true;
  trafficGroup.add(ambientJetMesh);

  const totalAmbientLights = AMBIENT_JET_COUNT * AMBIENT_LIGHTS_PER_JET;
  const jetLightPos = new Float32Array(totalAmbientLights * 3);
  const jetLightCol = new Float32Array(totalAmbientLights * 3);
  const jetLightSize = new Float32Array(totalAmbientLights);
  const jetLightPhase = new Float32Array(totalAmbientLights);
  const jetLightAlpha = new Float32Array(totalAmbientLights).fill(1);
  for (let i = 0; i < AMBIENT_JET_COUNT; i++) {
    const base = i * AMBIENT_LIGHTS_PER_JET;
    // Port red wingtip
    jetLightCol.set([1.0, 0.12, 0.10], (base + 0) * 3);
    jetLightSize[base + 0] = 3.8;
    jetLightPhase[base + 0] = 0.0;
    // Starboard green wingtip
    jetLightCol.set([0.12, 1.0, 0.34], (base + 1) * 3);
    jetLightSize[base + 1] = 3.8;
    jetLightPhase[base + 1] = 0.0;
    // Tail white double-flash strobe
    jetLightCol.set([0.96, 0.98, 1.0], (base + 2) * 3);
    jetLightSize[base + 2] = 5.0;
    jetLightPhase[base + 2] = 1.6 + i * 0.45;
    // Fuselage red anti-collision beacon
    jetLightCol.set([1.0, 0.14, 0.10], (base + 3) * 3);
    jetLightSize[base + 3] = 4.2;
    jetLightPhase[base + 3] = 0.7 + i * 0.23;
    // Daylight-visible nose landing light (modulated live by approach/takeoff phase)
    jetLightCol.set([1.0, 0.96, 0.86], (base + 4) * 3);
    jetLightSize[base + 4] = 6.2;
    jetLightPhase[base + 4] = 3.0;
  }
  const jetLightPosAttr = new THREE.BufferAttribute(jetLightPos, 3).setUsage(THREE.DynamicDrawUsage);
  const jetLightAlphaAttr = new THREE.BufferAttribute(jetLightAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  const jetLightGeo = new THREE.BufferGeometry();
  jetLightGeo.setAttribute('position', jetLightPosAttr);
  jetLightGeo.setAttribute('aColor', new THREE.BufferAttribute(jetLightCol, 3));
  jetLightGeo.setAttribute('aSize', new THREE.BufferAttribute(jetLightSize, 1));
  jetLightGeo.setAttribute('aPhase', new THREE.BufferAttribute(jetLightPhase, 1));
  jetLightGeo.setAttribute('aAlpha', jetLightAlphaAttr);
  const ambientJetLightsMat = createAmbientJetLightsMaterial(env);
  const ambientJetLights = new THREE.Points(jetLightGeo, ambientJetLightsMat);
  ambientJetLights.name = 'nationwide-ambient-airliners-lights';
  ambientJetLights.frustumCulled = false;
  trafficGroup.add(ambientJetLights);

  const jetDummy = new THREE.Object3D();
  jetDummy.rotation.order = 'YXZ';
  const jetLightLocalFallback: readonly [number, number, number][] = [
    [-21.8, 5.35, 6.0], // Port red wingtip (+3.45 m gear clearance)
    [21.8, 5.35, 6.0],  // Starboard green wingtip
    [0, 14.05, 22.0],   // Tail white strobe
    [0, 6.15, -1.0],    // Dorsal red beacon
    [0, 4.35, -22.2],   // Nose landing light
  ];
  const jetLightLocalGlb: readonly [number, number, number][] = [
    [-28.8, 5.1, 1.5],  // Port red wingtip (A350 58 m span)
    [28.8, 5.1, 1.5],   // Starboard green wingtip
    [0, 15.2, 26.5],    // Tailfin white double-flash strobe
    [0, 6.3, -2.0],     // Dorsal red anti-collision beacon
    [0, 2.1, -26.8],    // Forward nose landing light
  ];
  const jetLightVec = new THREE.Vector3();
  const trafficPose = createNationwideTrafficPose();
  let ambientGlbRetries = 0;

  const ensureAmbientGlbLoaded = () => {
    if (ambientGlbStarted || ambientGlbLoaded || disposed || ambientGlbRetries >= 2 || typeof window === 'undefined' || typeof fetch !== 'function') return;
    ambientGlbStarted = true;
    const ctrl = new AbortController();
    ambientGlbAbort = ctrl;
    void (async () => {
      try {
        const res = await fetch(AI_AIRLINER_GLB_URL, { signal: ctrl.signal });
        if (!res.ok) {
          ambientGlbRetries += 1;
          ambientGlbStarted = false;
          return;
        }
        const buf = await res.arrayBuffer();
        if (disposed || ctrl.signal.aborted) return;
        const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
          import('three/addons/loaders/GLTFLoader.js'),
          import('three/addons/libs/meshopt_decoder.module.js'),
        ]);
        if (disposed || ctrl.signal.aborted) return;
        const loader = new GLTFLoader();
        loader.setMeshoptDecoder(MeshoptDecoder);
        const gltf = await loader.parseAsync(buf, '');
        if (disposed || ctrl.signal.aborted) {
          gltf.scene.traverse((obj) => {
            if (obj instanceof THREE.Mesh) {
              obj.geometry.dispose();
              const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
              for (const m of mats) {
                const map = (m as THREE.MeshStandardMaterial).map;
                if (map) {
                  if (typeof ImageBitmap !== 'undefined' && map.image instanceof ImageBitmap) map.image.close();
                  map.dispose();
                }
                m.dispose();
              }
            }
          });
          return;
        }
        const baked = bakeAiAirlinerGlbGeometry(gltf.scene);
        // Cleanly release source GLB geometries & wrapper PBR materials (preserving transferred texture)
        gltf.scene.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            obj.geometry.dispose();
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              const std = m as THREE.MeshStandardMaterial;
              if (std.map && std.map !== baked?.map) {
                if (typeof ImageBitmap !== 'undefined' && std.map.image instanceof ImageBitmap) std.map.image.close();
                std.map.dispose();
              }
              if (std.map === baked?.map) std.map = null;
              m.dispose();
            }
          }
        });
        if (!baked) return;
        const { geometry: geo, map } = baked;
        geo.setAttribute('aInstOpacity', jetOpacityAttr);
        releaseGeometryOnUpload(geo);

        if (map) {
          map.needsUpdate = true;
          map.onUpdate = () => {
            if (typeof ImageBitmap !== 'undefined' && map.image instanceof ImageBitmap) {
              const bmp = map.image;
              map.image = { width: bmp.width, height: bmp.height };
              bmp.close();
              map.onUpdate = null;
            }
          };
          ambientGlbTex = map;
          ambientJetBodyMat.uniforms.uTex.value = map;
          ambientJetBodyMat.uniforms.uUseTex.value = 1.0;
        }
        // Swap geometry on the existing single InstancedMesh (preserves exact 2 draw calls!)
        const prevGeo = activeJetGeo;
        prevGeo.deleteAttribute('aInstOpacity');
        activeJetGeo = geo;
        ambientJetMesh.geometry = geo;
        prevGeo.dispose();
        ambientGlbLoaded = true;
      } catch {
        if (!disposed && !ctrl.signal.aborted) {
          ambientGlbRetries += 1;
          ambientGlbStarted = false;
        }
      } finally {
        if (ambientGlbAbort === ctrl) ambientGlbAbort = null;
      }
    })();
  };

  const descriptors: NationwideAirportDescriptor[] = AIRPORTS_CATALOG.filter(
    (meta) => !isKansaiAirport(meta.id),
  ).map((meta) => {
    const center = toLocal(meta.lat, meta.lon);
    const { sx, sy } = metricScaleAtLat(meta.lat);
    const tower = ATC_TOWERS.find((t) => t.id === meta.id) ?? null;
    const towerPos = tower ? toLocal(tower.lat, tower.lon) : center;
    const terminal = getAirportTerminalSpec(meta.id);
    const runways = AIRPORT_RUNWAYS.filter((r) => r.airportId === meta.id);
    const probes: AirportElevationProbe[] = [
      { x: center.x, z: center.z, minGround: meta.offshore ? 0.5 : 0 },
      { x: towerPos.x, z: towerPos.z, minGround: meta.offshore ? 0.5 : 0 },
    ];
    const trafficTracks: AirportRunwayTrafficTrack[] = [];

    for (const rwy of runways) {
      const a = toLocal(rwy.start[0], rwy.start[1]);
      const b = toLocal(rwy.end[0], rwy.end[1]);
      const midX = (a.x + b.x) * 0.5;
      const midZ = (a.z + b.z) * 0.5;
      const minGround = rwy.offshore || meta.offshore ? 0.5 : 0;
      probes.push(
        { x: a.x, z: a.z, minGround },
        { x: midX, z: midZ, minGround },
        { x: b.x, z: b.z, minGround },
      );

      const midLat = (rwy.start[0] + rwy.end[0]) * 0.5;
      const { sx: rSx, sy: rSy } = metricScaleAtLat(midLat);
      const dxM = (b.x - a.x) * rSx;
      const dzM = (b.z - a.z) * rSy;
      const lenM = Math.hypot(dxM, dzM) || 1;
      const uxM = dxM / lenM;
      const uzM = dzM / lenM;
      const rxM = -uzM;
      const rzM = uxM;
      const taxiSide = resolveRunwayTaxiSide(
        rwy,
        midX,
        midZ,
        rSx,
        rSy,
        rxM,
        rzM,
        towerPos.x,
        towerPos.z,
        terminal,
        rwy.id === meta.defaultApproachRunwayId,
      );
      // Exclude short crossing GA runway (e.g. Sendai sdj-12, 1,200 m without parallel taxiway) from commercial jet traffic
      if (rwy.id === 'sdj-12' || lenM < 1600) continue;
      trafficTracks.push({
        midX,
        midZ,
        sx: rSx,
        sy: rSy,
        uxM,
        uzM,
        rxM,
        rzM,
        halfLenM: lenM * 0.5,
        deckOffset: rwy.deckOffset,
        minGround,
        // Pattern turns opposite the terminal/tower side for realistic clear airspace
        patternSide: taxiSide === 1 ? -1 : 1,
      });
    }

    return {
      id: meta.id,
      meta,
      cx: center.x,
      cz: center.z,
      sx,
      sy,
      runways,
      tower,
      terminal,
      bridges: getAirportOffshoreBridges(meta.id),
      probes,
      trafficTracks,
      tx: towerPos.x,
      tz: towerPos.z,
    };
  });

  const descriptorById = new Map<AirportId, NationwideAirportDescriptor>();
  for (const d of descriptors) descriptorById.set(d.id, d);

  const mounted = new Map<AirportId, MountedNationwideAirport>();
  const preparedRenderers = new WeakSet<object>();
  const preparing = new Map<AirportId, Promise<void>>();
  let disposed = false;

  /**
   * Resolve ground elevation at an airport coordinate:
   * - When `sampleGround` is supplied and reports `loaded === false`, anchor cleanly to the airport's
   *   surveyed AIP `elevationM` (e.g. Hiroshima 331 m) instead of collapsing to 0 m before DEM arrives.
   * - When `sampleGround` is omitted and `groundAt` returns a non-finite sentinel (`NaN`), fall back
   *   cleanly to `desc.meta.elevationM`; finite `groundAt` values preserve exact backward compatibility.
   */
  const resolveAirportGroundY = (
    desc: NationwideAirportDescriptor,
    wx: number,
    wz: number,
    minGround: number,
    groundAt: GroundFn,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ): number => {
    const sampler = sampleGround ?? defaultSampleGround;
    if (sampler) {
      const sample = sampler(wx, wz);
      if (sample.loaded && Number.isFinite(sample.y)) {
        return Math.max(minGround, sample.y);
      }
      return Math.max(minGround, desc.meta.elevationM);
    }
    const raw = groundAt(wx, wz);
    if (Number.isFinite(raw)) {
      return Math.max(minGround, raw);
    }
    return Math.max(minGround, desc.meta.elevationM);
  };

  const registerAirportCollider = (
    desc: NationwideAirportDescriptor,
    groundAt: GroundFn,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ) => {
    if (!collider) return;
    const minGround = desc.meta.offshore ? 0.5 : 0;
    const primitives = buildAirportColliderPrimitives(desc.meta, (wx, wz) =>
      resolveAirportGroundY(desc, wx, wz, minGround, groundAt, sampleGround),
    );
    collider.registerPrimitiveSource(airportColliderSourceId(desc.meta.iata), primitives);
  };

  const unregisterAirportCollider = (desc: NationwideAirportDescriptor) => {
    collider?.unregisterSource(airportColliderSourceId(desc.meta.iata));
  };

  const syncOrigin = (
    entry: MountedNationwideAirport,
    origin: RenderOriginLike,
    groundAt: GroundFn,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ) => {
    const { desc } = entry;
    entry.runwayNode.position.set(desc.cx - origin.ox, 0, desc.cz - origin.oz);
    const towerGroundY = resolveAirportGroundY(
      desc,
      desc.tx,
      desc.tz,
      desc.meta.offshore ? 0.5 : 0,
      groundAt,
      sampleGround,
    );
    entry.towerNode.position.set(
      (desc.tx - origin.ox) * origin.sx,
      towerGroundY,
      (desc.tz - origin.oz) * origin.sy,
    );
  };

  function usesLedger(desc: NationwideAirportDescriptor, sampleGround = defaultSampleGround): boolean {
    if (!sampleGround) return false;
    const center = sampleGround(desc.cx, desc.cz);
    return !center.loaded || center.source === 'airport-ledger';
  }

  const sampleLiveProbeYs = (
    desc: NationwideAirportDescriptor,
    groundAt: GroundFn,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ): number[] => {
    const out = new Array<number>(desc.probes.length);
    for (let i = 0; i < desc.probes.length; i++) {
      const p = desc.probes[i];
      out[i] = resolveAirportGroundY(desc, p.x, p.z, p.minGround, groundAt, sampleGround);
    }
    return out;
  };

  const maxProbeDelta = (baked: number[], live: number[]): number => {
    let maxD = 0;
    const n = Math.min(baked.length, live.length);
    for (let i = 0; i < n; i++) {
      const lv = live[i];
      const bv = baked[i];
      if (!Number.isFinite(lv)) continue;
      const d = Number.isFinite(bv) ? Math.abs(lv - bv) : Infinity;
      if (d > maxD) maxD = d;
    }
    return maxD;
  };

  function* mountAirportSteps(
    desc: NationwideAirportDescriptor,
    origin: RenderOriginLike,
    groundAt: GroundFn,
    lastRedrapeSec = -Infinity,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ): Generator<void, MountedNationwideAirport, void> {
    const liveProbes = sampleLiveProbeYs(desc, groundAt, sampleGround);
    const bakedProbeYs = liveProbes.map((y, i) =>
      Number.isFinite(y) ? y : Math.max(desc.probes[i].minGround, desc.meta.elevationM),
    );

    const geometries: THREE.BufferGeometry[] = [];

    // 1. Airport-local runways, offshore decks, taxiways, PAPI, ALSF-II, apron floodlights,
    //    procedural terminals/jetbridges/hangars, and iconic offshore bridges (0 extra draw calls)
    const runwayNode = new THREE.Group();
    runwayNode.name = `nationwide-airport-runways-${desc.id}`;
    const rb = createBuilder();

    const warmLamp: RGB = [1.0, 0.85, 0.50];
    const coolLamp: RGB = [0.86, 0.94, 1.0];

    for (const rwy of desc.runways) {
      const a = toLocal(rwy.start[0], rwy.start[1]);
      const b = toLocal(rwy.end[0], rwy.end[1]);
      const midX = (a.x + b.x) * 0.5;
      const midZ = (a.z + b.z) * 0.5;
      const midLat = (rwy.start[0] + rwy.end[0]) * 0.5;
      const { sx: rSx, sy: rSy } = metricScaleAtLat(midLat);
      const dxM = (b.x - a.x) * rSx;
      const dzM = (b.z - a.z) * rSy;
      const lenM = Math.hypot(dxM, dzM) || 1;
      const uxM = dxM / lenM;
      const uzM = dzM / lenM;
      const rxM = -uzM;
      const rzM = uxM;

      const isOffshore = Boolean(rwy.offshore || desc.meta.offshore);
      const minGround = isOffshore ? 0.5 : 0;
      const rwyDrape = (lx: number, lz: number) =>
        resolveAirportGroundY(desc, desc.cx + lx, desc.cz + lz, minGround, groundAt, sampleGround);

      // Pre-compensate frame basis by (1 / rSx, 1 / rSy) so nationwideMetricGroup's scale(sx, 1, sy)
      // renders exact true-metre widths, markings, PAPI spacings, and right angles at every latitude.
      const frame: LocalFrame = {
        cx: midX - desc.cx,
        cy: rwy.deckOffset,
        cz: midZ - desc.cz,
        ux: uxM / rSx,
        uz: uzM / rSy,
        rx: rxM / rSx,
        rz: rzM / rSy,
        drape: rwyDrape,
      };

      const isDefaultRunway = rwy.id === desc.meta.defaultApproachRunwayId;
      const taxiSide = resolveRunwayTaxiSide(
        rwy,
        midX,
        midZ,
        rSx,
        rSy,
        rxM,
        rzM,
        desc.tx,
        desc.tz,
        desc.terminal,
        isDefaultRunway,
      );

      if (rwy.id === 'hnd-05') {
        pushOffshoreApronDeck(rb, frame, lenM + 220, 220, taxiSide * 55);
      } else if (rwy.id === 'ngo-36') {
        pushOffshoreApronDeck(rb, frame, lenM + 320, 380, taxiSide * 120);
      } else if (rwy.id === 'oka-36L') {
        pushOffshoreApronDeck(rb, frame, lenM + 260, 260, taxiSide * 65);
      }

      const approachLen = lenM >= 2400 ? 540 : 280;
      const overWater = isOffshore || rwy.id === 'hnd-34R';
      pushRunway(rb, frame, lenM, rwy.width, 0, {
        approachLen,
        overWater,
        ilsFurnitureSide: taxiSide,
        designators: parseRunwayDesignators(rwy.id),
      });
      yield;

      if (rwy.id !== 'sdj-12') {
        const taxiAcross = taxiSide * (rwy.width >= 55 ? 160 : 145);
        const connectors = [-0.42, -0.22, 0, 0.22, 0.42].map((f) => Math.round(lenM * f));
        pushTaxiway(rb, frame, lenM + 100, taxiAcross, 0, connectors, 0, true, true);

        if (isDefaultRunway || rwy.id === 'hnd-34R' || rwy.id === 'nrt-34R') {
          const alongShift = isDefaultRunway
            ? (desc.terminal?.alongOffsetM ?? 0)
            : rwy.id === 'hnd-34R'
              ? -360
              : 0;
          const acrossShift = isDefaultRunway ? (desc.terminal?.acrossOffsetM ?? 0) : 0;
          const apronAcross = taxiSide * (290 + acrossShift);
          const span = Math.min(lenM * 0.48, 1300);
          const mastStep = 220;
          for (let s = -span * 0.5; s <= span * 0.5; s += mastStep) {
            const col = Math.abs(s) < 250 ? coolLamp : warmLamp;
            pushApronFloodlight(rb, frame, alongShift + s, apronAcross, 23, col, 115);
          }
          pushApronGlow(rb, frame, alongShift, apronAcross, span + 260, 260, [0.36, 0.31, 0.22], 0.62);

          // Merge sculpted terminal concourse, jetbridges & hangars along the primary runway apron
          if (isDefaultRunway && desc.terminal) {
            yield;
            pushProceduralTerminalComplex(rb, frame, apronAcross, taxiSide, desc.terminal);
          }
        }
      }
      yield;
    }

    // Merge iconic offshore access bridges (Centrair Ohashi & Haneda D-Runway trestle) into same batch
    for (const bridge of desc.bridges) {
      pushNationwideOffshoreBridge(rb, desc, bridge);
      yield;
    }

    buildAirportGeometriesFromBuilder(
      rb,
      `nationwide-airport-runways-${desc.id}`,
      sharedMats,
      runwayNode,
      geometries,
    );

    // 2. Sculpted glazed ATC control tower + rotating green/white aerodrome beacon in true metres
    const towerNode = new THREE.Group();
    towerNode.name = `nationwide-airport-tower-${desc.id}`;
    let beaconNode: THREE.Group | null = null;
    if (desc.tower) {
      const tb = createBuilder();
      const towerFrame: LocalFrame = { cx: 0, cy: 0, cz: 0, ux: 1, uz: 0, rx: 0, rz: 1 };
      pushControlTower(tb, towerFrame, 0, 0, 0, desc.tower.height);
      buildAirportGeometriesFromBuilder(
        tb,
        `nationwide-airport-tower-${desc.id}`,
        sharedMats,
        towerNode,
        geometries,
      );
      beaconNode = buildRotatingAerodromeBeacon(desc.tower.height, sharedMats, geometries);
      towerNode.add(beaconNode);
    }

    const entry: MountedNationwideAirport = {
      desc,
      runwayNode,
      towerNode,
      beaconNode,
      geometries,
      bakedProbeYs,
      provisionalElevation: usesLedger(desc, sampleGround),
      lastRedrapeSec,
      lastGroundAt: groundAt,
      lastSampleGround: sampleGround,
    };
    syncOrigin(entry, origin, groundAt, sampleGround);
    // Keep existing render nodes and colliders valid until the replacement is complete.
    if (mounted.has(desc.id)) unmountAirport(desc.id);
    runwayGroup.add(runwayNode);
    towerGroup.add(towerNode);
    mounted.set(desc.id, entry);
    registerAirportCollider(desc, groundAt, sampleGround);
    return entry;
  }

  function mountAirport(...args: Parameters<typeof mountAirportSteps>): MountedNationwideAirport {
    return finishSteps(mountAirportSteps(...args));
  }

  const unmountAirport = (id: AirportId) => {
    const entry = mounted.get(id);
    if (!entry) return;
    runwayGroup.remove(entry.runwayNode);
    towerGroup.remove(entry.towerNode);
    for (const geo of entry.geometries) geo.dispose();
    entry.geometries.length = 0;
    mounted.delete(id);
    unregisterAirportCollider(entry.desc);
  };

  const updateAmbientTraffic = (
    activeDesc: NationwideAirportDescriptor | null,
    origin: RenderOriginLike,
    groundAt: GroundFn,
    tSec: number,
    playerPos?: { x: number; y: number; z: number } | null,
    sampleGround?: (wx: number, wz: number) => GroundElevationSample,
  ) => {
    if (!activeDesc || origin.inKansai || activeDesc.trafficTracks.length === 0) {
      trafficGroup.visible = false;
      return;
    }
    trafficGroup.visible = true;
    ensureAmbientGlbLoaded();
    const tracks = activeDesc.trafficTracks;
    const lightLocal = ambientGlbLoaded ? jetLightLocalGlb : jetLightLocalFallback;

    for (let i = 0; i < AMBIENT_JET_COUNT; i++) {
      const slot = NATIONWIDE_TRAFFIC_SLOTS[i];
      const rwyIdx = resolveSlotRunwayIndex(i, tracks.length);
      if (rwyIdx < 0) {
        jetOpacities[i] = 0;
        for (let k = 0; k < AMBIENT_LIGHTS_PER_JET; k++) {
          jetLightAlpha[i * AMBIENT_LIGHTS_PER_JET + k] = 0;
        }
        continue;
      }
      const tr = tracks[rwyIdx];
      evalNationwideTrafficPose(
        tr,
        slot,
        tSec,
        (sxPt, szPt) =>
          resolveAirportGroundY(activeDesc, sxPt, szPt, tr.minGround, groundAt, sampleGround) + tr.deckOffset,
        origin.sx,
        origin.sy,
        playerPos,
        trafficPose,
      );

      const rx = (trafficPose.wx - origin.ox) * origin.sx;
      const rz = (trafficPose.wz - origin.oz) * origin.sy;
      jetDummy.position.set(rx, trafficPose.wy, rz);
      jetDummy.rotation.set(trafficPose.pitchRad, -trafficPose.yawRad, -trafficPose.bankRad);
      jetDummy.scale.setScalar(trafficPose.scale);
      jetDummy.updateMatrix();
      ambientJetMesh.setMatrixAt(i, jetDummy.matrix);
      jetOpacities[i] = trafficPose.opacity;

      for (let k = 0; k < AMBIENT_LIGHTS_PER_JET; k++) {
        const lc = lightLocal[k];
        jetLightVec.set(lc[0], lc[1], lc[2]).applyMatrix4(jetDummy.matrix);
        const lightIdx = i * AMBIENT_LIGHTS_PER_JET + k;
        const posIdx = lightIdx * 3;
        jetLightPos[posIdx] = jetLightVec.x;
        jetLightPos[posIdx + 1] = jetLightVec.y;
        jetLightPos[posIdx + 2] = jetLightVec.z;
        jetLightAlpha[lightIdx] =
          k === 4 ? trafficPose.opacity * trafficPose.landingLights : trafficPose.opacity;
      }
    }

    ambientJetMesh.instanceMatrix.needsUpdate = true;
    jetOpacityAttr.needsUpdate = true;
    jetLightPosAttr.needsUpdate = true;
    jetLightAlphaAttr.needsUpdate = true;
  };

  async function prepareShaders(renderer: THREE.WebGLRenderer, camera: THREE.Camera, targetScene?: THREE.Scene): Promise<void> {
    if (disposed || !renderer || preparedRenderers.has(renderer) || renderer.getContext?.()?.isContextLost?.()) return;
    preparedRenderers.add(renderer);
    const scratch = new THREE.Scene();
    scratch.add(...getWarmupGroup().children);
    if (!targetScene) scratch.add(new THREE.DirectionalLight(), new THREE.HemisphereLight());
    try {
      if (renderer.compileAsync) {
        await renderer.compileAsync(scratch, camera, targetScene ?? scratch);
      } else {
        renderer.compile(scratch, camera, targetScene ?? scratch);
      }
    } catch (error) {
      preparedRenderers.delete(renderer);
      throw error;
    } finally {
      const geometries = new Set<THREE.BufferGeometry>();
      for (const proxy of scratch.children) {
        if (proxy instanceof THREE.InstancedMesh) proxy.dispose();
        if (proxy instanceof THREE.Mesh || proxy instanceof THREE.Points) geometries.add(proxy.geometry);
      }
      for (const geo of geometries) geo.dispose();
    }
  }

  function getWarmupGroup(): THREE.Group {
    const scratch = new THREE.Group();
    // 1. Airport solid/surface/glass material
    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    sGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    sGeo.setAttribute('aColor', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
    sGeo.setAttribute('aEmit', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    sGeo.setAttribute('aGlass', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    sGeo.setAttribute('aSurf', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    scratch.add(new THREE.Mesh(sGeo, sharedMats.solid));

    // 2. Airport apron glow material
    const gGeo = new THREE.BufferGeometry();
    gGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3));
    gGeo.setAttribute('aUv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    gGeo.setAttribute('aColor', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
    scratch.add(new THREE.Mesh(gGeo, sharedMats.glow));

    // 3. Airfield lights Points material
    const lGeo = new THREE.BufferGeometry();
    lGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
    lGeo.setAttribute('aColor', new THREE.Float32BufferAttribute([1, 1, 1], 3));
    lGeo.setAttribute('aSize', new THREE.Float32BufferAttribute([3], 1));
    lGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute([0], 1));
    scratch.add(new THREE.Points(lGeo, sharedMats.lights));

    // 4. Beacon basic material
    for (const mat of [sharedMats.beaconHousing, sharedMats.beaconGreen, sharedMats.beaconWhite]) {
      scratch.add(new THREE.Mesh(sGeo, mat));
    }

    // 5. Ambient airliner instanced body + lights materials
    const jGeo = sGeo.clone();
    jGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    jGeo.setAttribute('aLivery', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    jGeo.setAttribute('aInstOpacity', new THREE.InstancedBufferAttribute(new Float32Array([1]), 1));
    const jInst = new THREE.InstancedMesh(jGeo, ambientJetBodyMat, 1);
    jInst.setColorAt(0, liveryColors[0]);
    scratch.add(jInst);
    const lGeoJet = lGeo.clone();
    lGeoJet.setAttribute('aAlpha', new THREE.Float32BufferAttribute([1], 1));
    scratch.add(new THREE.Points(lGeoJet, ambientJetLightsMat));

    for (const proxy of scratch.children) proxy.frustumCulled = false;
    return scratch;
  }

  return {
    runwayGroup,
    towerGroup,
    trafficGroup,
    getWarmupGroup,
    prepareShaders,
    setCollider(nextCollider) {
      if (collider === nextCollider) return;
      if (collider) {
        for (const entry of mounted.values()) {
          collider.unregisterSource(airportColliderSourceId(entry.desc.meta.iata));
        }
      }
      collider = nextCollider;
      if (collider) {
        for (const entry of mounted.values()) {
          registerAirportCollider(entry.desc, entry.lastGroundAt, entry.lastSampleGround);
        }
      }
    },
    update(camWx, camWz, origin, groundAt, tSec, playerPos = null, sampleGround) {
      let pendingRebuild: {
        kind: 'mount' | 'redrape';
        desc: NationwideAirportDescriptor;
        dist: number;
      } | null = null;
      let closestTrafficDesc: NationwideAirportDescriptor | null = null;
      let closestTrafficDist = Infinity;

      for (let i = 0; i < descriptors.length; i++) {
        const desc = descriptors[i];
        const dx = (camWx - desc.cx) * desc.sx;
        const dz = (camWz - desc.cz) * desc.sy;
        const dist = Math.hypot(dx, dz);
        const existing = mounted.get(desc.id);

        if (preparing.has(desc.id)) continue;
        if (!existing && dist <= NATIONWIDE_AIRPORT_MOUNT_M) {
          if (!pendingRebuild || dist < pendingRebuild.dist) {
            pendingRebuild = { kind: 'mount', desc, dist };
          }
        } else if (existing && dist > NATIONWIDE_AIRPORT_UNMOUNT_M) {
          unmountAirport(desc.id);
        } else if (existing) {
          const liveProbes = sampleLiveProbeYs(desc, groundAt, sampleGround);
          const delta = maxProbeDelta(existing.bakedProbeYs, liveProbes);
          const canRedrape =
            !Number.isFinite(existing.lastRedrapeSec) ||
            tSec - existing.lastRedrapeSec >= NATIONWIDE_AIRPORT_REDRAPE_MIN_INTERVAL_S ||
            tSec < existing.lastRedrapeSec;
          const onApproach = playerPos != null && dist < 12_000;
          // Reconcile the surveyed fallback once real terrain arrives, even while on approach.
          const firstDem = existing.provisionalElevation && !usesLedger(desc, sampleGround);
          const tolerance = firstDem ? 0.75 : onApproach ? APPROACH_REDRAPE_EPS_M : NATIONWIDE_AIRPORT_REDRAPE_EPS_M;
          if (delta > tolerance && canRedrape) {
            if (!pendingRebuild || dist < pendingRebuild.dist) {
              pendingRebuild = { kind: 'redrape', desc, dist };
            }
          }
        }
      }

      // Non-blocking frame budget: perform at most 1 airport mount or redrape per update() call
      if (pendingRebuild) {
        if (pendingRebuild.kind === 'redrape') {
          mountAirport(pendingRebuild.desc, origin, groundAt, tSec, sampleGround);
        } else {
          mountAirport(pendingRebuild.desc, origin, groundAt, -Infinity, sampleGround);
        }
      }

      for (const entry of mounted.values()) {
        entry.lastGroundAt = groundAt;
        entry.lastSampleGround = sampleGround;
        syncOrigin(entry, origin, groundAt, sampleGround);
        if (entry.beaconNode) {
          entry.beaconNode.rotation.y = tSec * 1.8;
        }
        const dx = (camWx - entry.desc.cx) * entry.desc.sx;
        const dz = (camWz - entry.desc.cz) * entry.desc.sy;
        const dist = Math.hypot(dx, dz);
        if (dist <= NATIONWIDE_AIRPORT_MOUNT_M && dist < closestTrafficDist) {
          closestTrafficDist = dist;
          closestTrafficDesc = entry.desc;
        }
      }

      updateAmbientTraffic(closestTrafficDesc, origin, groundAt, tSec, playerPos, sampleGround);
    },
    ensureAirport(airportId, origin, groundAt, sampleGround) {
      if (disposed) return;
      preparing.delete(airportId);
      const desc = descriptorById.get(airportId);
      if (!desc) return;
      let entry = mounted.get(airportId);
      if (!entry) {
        entry = mountAirport(desc, origin, groundAt, -Infinity, sampleGround);
      } else {
        entry.lastGroundAt = groundAt;
        entry.lastSampleGround = sampleGround;
        const liveProbes = sampleLiveProbeYs(desc, groundAt, sampleGround);
        if (maxProbeDelta(entry.bakedProbeYs, liveProbes) > NATIONWIDE_AIRPORT_REDRAPE_EPS_M) {
          entry = mountAirport(desc, origin, groundAt, -Infinity, sampleGround);
        }
      }
      syncOrigin(entry, origin, groundAt, sampleGround);
    },
    async ensureAirportAsync(airportId, origin, groundAt, sampleGround, signal) {
      const desc = descriptorById.get(airportId);
      if (!desc || disposed || signal?.aborted) return;
      const pending = preparing.get(airportId);
      if (pending) {
        await pending;
        if (disposed || signal?.aborted) return;
      }
      const existing = mounted.get(airportId);
      if (existing && maxProbeDelta(existing.bakedProbeYs, sampleLiveProbeYs(desc, groundAt, sampleGround)) <= NATIONWIDE_AIRPORT_REDRAPE_EPS_M) {
        existing.lastGroundAt = groundAt;
        existing.lastSampleGround = sampleGround;
        syncOrigin(existing, origin, groundAt, sampleGround);
        return;
      }
      const steps = mountAirportSteps(desc, origin, groundAt, -Infinity, sampleGround);
      const run = async () => {
        await yieldFrameWork();
        while (!disposed && !signal?.aborted && preparing.get(airportId) === work) {
          const start = performance.now();
          if (steps.next().done) return;
          await yieldFrameWork(performance.now() - start);
        }
      };
      const work = run();
      preparing.set(airportId, work);
      try {
        await work;
      } finally {
        if (preparing.get(airportId) === work) preparing.delete(airportId);
      }
    },
    getMountedIds() {
      return Array.from(mounted.keys());
    },
    dispose() {
      disposed = true;
      preparing.clear();
      for (const id of Array.from(mounted.keys())) {
        unmountAirport(id);
      }
      if (collider) {
        for (const desc of descriptors) {
          collider.unregisterSource(airportColliderSourceId(desc.meta.iata));
        }
      }
      trafficGroup.visible = false;
      ambientGlbAbort?.abort();
      ambientGlbAbort = null;
      activeJetGeo.dispose();
      ambientJetMesh.dispose();
      jetLightGeo.dispose();
      ambientPlaceholderTex.dispose();
      if (ambientGlbTex) {
        if (typeof ImageBitmap !== 'undefined' && ambientGlbTex.image instanceof ImageBitmap) {
          ambientGlbTex.image.close();
        }
        ambientGlbTex.dispose();
        ambientGlbTex = null;
      }
      ambientJetBodyMat.dispose();
      ambientJetLightsMat.dispose();
      sharedMats.solid.dispose();
      sharedMats.glow.dispose();
      sharedMats.lights.dispose();
      sharedMats.beaconHousing.dispose();
      sharedMats.beaconGreen.dispose();
      sharedMats.beaconWhite.dispose();
    },
  };
}
