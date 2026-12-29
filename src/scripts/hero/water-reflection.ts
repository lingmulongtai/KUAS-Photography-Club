import * as THREE from 'three';
import { EMPTY_PLANAR_TEX, type Env } from './env.ts';
import { toLocal } from './geo.ts';
import { KAMO_BOX } from './kamo-channel.ts';
import { YOGO_BOUNDS } from './yogo-shoreline.ts';

export type KansaiReflectionSiteId = 'yogo' | 'biwaSouth' | 'biwaNorth' | 'osakaBay' | 'kamo';
export type NationwideReflectionSiteId =
  | 'kawaguchiko'
  | 'motosuko'
  | 'ashinoko'
  | 'tokyoBay'
  | 'yokohamaPort'
  | 'miyajima'
  | 'hakataBay'
  | 'hakodateBay'
  | 'hiroshimaRiver'
  | 'kagoshimaBay'
  | 'tsunoshimaSea'
  | 'otaruHarbor'
  | 'matsushimaBay'
  | 'enoshimaSagamiBay'
  | 'setoInlandSea'
  | 'manzamoReef';
export type ReflectionSiteId = KansaiReflectionSiteId | NationwideReflectionSiteId;

export interface ReflectionSite {
  id: ReflectionSiteId;
  kansai: boolean;
  x: number;
  z: number;
  y: number;
  radius: number;
  maxAlt: number;
  heightTol: number;
  maxMix: number;
  bounds: THREE.Box3;
}

export interface WaterReflectionOrigin {
  ox: number;
  oz: number;
  sx: number;
  sy: number;
  inKansai: boolean;
}

export interface WaterReflectionCreateOptions {
  deferOpeningFrames?: number;
  onReflectPass?: (active: boolean) => void;
  /** Optional custom render callback (e.g. `staticCuller.withFrustumCulling(cam, () => renderer.render(scene, cam))`). */
  renderScene?: (cam: THREE.Camera) => void;
  /** Idle duration (ms) with no active water site before disposing the reflection RT. Defaults to 6000 ms. */
  idleDisposeMs?: number;
  /** Disabled duration (ms) after fade-out completes before disposing the reflection RT. Defaults to 1500 ms. */
  disabledDisposeMs?: number;
  /** Minimum interval (ms) between continuous-motion reflection redraws (default 80 ms). */
  minMotionIntervalMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export interface WaterReflectionUpdateOptions {
  origin?: WaterReflectionOrigin;
  onReflectPass?: (active: boolean) => void;
  /** Optional per-call render callback overriding `createWaterReflection`'s `renderScene`. */
  renderScene?: (cam: THREE.Camera) => void;
}

const IDENTITY_ORIGIN: Readonly<WaterReflectionOrigin> = {
  ox: 0,
  oz: 0,
  sx: 1,
  sy: 1,
  inKansai: true,
};

const BIWA_BOUNDS = new THREE.Box3(new THREE.Vector3(9200, 80, -57000), new THREE.Vector3(47400, 91, 4300));
const YOGO_SITE_BOUNDS = new THREE.Box3(
  new THREE.Vector3(YOGO_BOUNDS[0] - 50, 132.8 - 6, YOGO_BOUNDS[1] - 50),
  new THREE.Vector3(YOGO_BOUNDS[2] + 50, 132.8 + 6, YOGO_BOUNDS[3] + 50),
);
const OSAKA_BAY_BOUNDS = new THREE.Box3(new THREE.Vector3(-85000, -5, 15000), new THREE.Vector3(-8000, 7, 85000));
const KAMO_SITE_BOUNDS = new THREE.Box3(
  new THREE.Vector3(KAMO_BOX[0], 32, KAMO_BOX[1]),
  new THREE.Vector3(KAMO_BOX[2], 56, KAMO_BOX[3]),
);

function makeNationwideSite(
  id: NationwideReflectionSiteId,
  lat: number,
  lon: number,
  y: number,
  halfX: number,
  halfZ: number,
  radius: number,
  maxAlt: number,
  heightTol: number,
  maxMix: number,
): ReflectionSite {
  const c = toLocal(lat, lon);
  const minY = y > 10 ? y - 6 : y - 5;
  const maxY = y > 10 ? y + 6 : y + 7;
  return {
    id,
    kansai: false,
    x: c.x,
    z: c.z,
    y,
    radius,
    maxAlt,
    heightTol,
    maxMix,
    bounds: new THREE.Box3(
      new THREE.Vector3(c.x - halfX, minY, c.z - halfZ),
      new THREE.Vector3(c.x + halfX, maxY, c.z + halfZ),
    ),
  };
}

export const REFLECTION_SITES: readonly ReflectionSite[] = [
  // Kansai core waters (Kyoto-local metres, kansai: true)
  { id: 'yogo', kansai: true, x: 39620, z: -57800, y: 132.8, radius: 5500, maxAlt: 650, heightTol: 4.5, maxMix: 0.92, bounds: YOGO_SITE_BOUNDS },
  { id: 'biwaSouth', kansai: true, x: 15500, z: -3200, y: 85.0, radius: 10500, maxAlt: 900, heightTol: 3.5, maxMix: 0.85, bounds: BIWA_BOUNDS },
  { id: 'biwaNorth', kansai: true, x: 38000, z: -31000, y: 85.0, radius: 22000, maxAlt: 900, heightTol: 3.5, maxMix: 0.85, bounds: BIWA_BOUNDS },
  { id: 'osakaBay', kansai: true, x: -24500, z: 37500, y: 0.4, radius: 20000, maxAlt: 900, heightTol: 4.0, maxMix: 0.78, bounds: OSAKA_BAY_BOUNDS },
  { id: 'kamo', kansai: true, x: 900, z: 0, y: 42.0, radius: 900, maxAlt: 150, heightTol: 4.5, maxMix: 0.65, bounds: KAMO_SITE_BOUNDS },
  // Iconic nationwide Japanese waters (kansai: false)
  // Lake Kawaguchi (~4.5 km x 2.5 km) for Sakasa-Fuji (逆さ富士) from the north shore
  makeNationwideSite('kawaguchiko', 35.515, 138.755, 830.5, 2250, 1250, 6500, 900, 5.0, 0.92),
  // Mt. Fuji mirrored in Lake Motosu and the lakeside torii at Hakone Shrine.
  makeNationwideSite('motosuko', 35.468, 138.584, 900.0, 2400, 2000, 7500, 900, 5.0, 0.94),
  makeNationwideSite('ashinoko', 35.203, 139.022, 724.5, 1800, 3200, 6500, 750, 5.0, 0.94),
  // Tokyo Bay / Odaiba / Rainbow Bridge / Shibaura waterfront (~8 km x 6 km)
  makeNationwideSite('tokyoBay', 35.632, 139.766, 0.0, 4000, 3000, 14000, 900, 4.0, 0.82),
  // Yokohama Port / Minato Mirai (~5 km x 5 km)
  makeNationwideSite('yokohamaPort', 35.455, 139.645, 0.0, 2500, 2500, 10000, 900, 4.0, 0.82),
  // Miyajima / Itsukushima Channel (~4 km x 4 km) for the Floating Torii & Shrine
  makeNationwideSite('miyajima', 34.298, 132.318, 0.0, 2000, 2000, 8500, 750, 4.0, 0.88),
  // Hakata Bay / Fukuoka Tower (~6 km x 5 km)
  makeNationwideSite('hakataBay', 33.600, 130.352, 0.0, 3000, 2500, 11000, 900, 4.0, 0.82),
  // Hakodate Bay (~6 km true E-W x 6 km N-S at 41.77 deg N)
  makeNationwideSite('hakodateBay', 41.770, 140.715, 0.0, 3300, 3000, 11000, 900, 4.0, 0.82),
  // Hiroshima Motoyasu River & Peace Memorial Park (~2 km x 2 km tidal river at sea level)
  makeNationwideSite('hiroshimaRiver', 34.3955, 132.4530, 0.0, 1200, 1400, 5000, 500, 4.0, 0.86),
  // Kagoshima Kinko Bay looking toward Sakurajima Volcano (~7 km x 6 km)
  makeNationwideSite('kagoshimaBay', 31.5880, 130.6000, 0.0, 3800, 3500, 14000, 1000, 4.0, 0.84),
  // Tsunoshima Bridge turquoise coastal strait (~4 km x 4 km)
  makeNationwideSite('tsunoshimaSea', 34.3547, 130.8925, 0.0, 2200, 2200, 8500, 750, 4.0, 0.88),
  // Otaru Harbor & Canal waterfront (~3 km x 3 km)
  makeNationwideSite('otaruHarbor', 43.2005, 141.0065, 0.0, 1800, 1800, 6500, 600, 4.0, 0.84),
  // Matsushima Bay pine-clad islands & Godaido (~6 km x 5 km)
  makeNationwideSite('matsushimaBay', 38.3680, 141.0720, 0.0, 3200, 2600, 10000, 750, 4.0, 0.88),
  // Enoshima & Sagami Bay looking toward Mt. Fuji (~6 km x 6 km)
  makeNationwideSite('enoshimaSagamiBay', 35.2990, 139.4780, 0.0, 3500, 3500, 12000, 850, 4.0, 0.86),
  // Seto Inland Sea / Seto Ohashi suspension span (~7 km x 7 km)
  makeNationwideSite('setoInlandSea', 34.3910, 133.8165, 0.0, 3800, 3800, 14000, 950, 4.0, 0.86),
  // Okinawa Cape Manzamo East China Sea coral reef (~5 km x 5 km)
  makeNationwideSite('manzamoReef', 26.5050, 127.8480, 0.0, 2600, 2600, 10000, 750, 4.0, 0.88),
];

const _invProj = new THREE.Matrix4();
const _projScreen = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _renderBounds = new THREE.Box3();
const _clipQ = new THREE.Vector4();
const _fwd = new THREE.Vector3();
const _lookAt = new THREE.Vector3();
const _worldPlane = new THREE.Plane();
const _viewPlane = new THREE.Plane();
const _upVec = new THREE.Vector3(0, 1, 0);
const _planeVec4 = new THREE.Vector4();
const _virtualCam = new THREE.PerspectiveCamera();

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function resolveOrigin(origin?: WaterReflectionOrigin): Readonly<WaterReflectionOrigin> {
  if (!origin) return IDENTITY_ORIGIN;
  const ox = Number.isFinite(origin.ox) ? origin.ox : 0;
  const oz = Number.isFinite(origin.oz) ? origin.oz : 0;
  const sx = Number.isFinite(origin.sx) && origin.sx > 0 ? origin.sx : 1;
  const sy = Number.isFinite(origin.sy) && origin.sy > 0 ? origin.sy : 1;
  const inKansai = Boolean(origin.inKansai);
  if (ox === 0 && oz === 0 && sx === 1 && sy === 1 && inKansai) return IDENTITY_ORIGIN;
  return { ox, oz, sx, sy, inKansai };
}

function isOriginObject(value: WaterReflectionOrigin | WaterReflectionUpdateOptions): value is WaterReflectionOrigin {
  return 'ox' in value;
}

export interface PlanarReflectionPolicyInput {
  enabled: boolean;
  quality: number;
  birdFlying?: boolean;
  cameraFlight?: boolean;
  hasSite: boolean;
  allowLiteOverride?: boolean;
}

/** Disable the costly second-scene planar reflection pass during bird flight or camera flights; fall back to procedural sky/shore reflection. */
export function shouldRenderPlanarReflection({
  enabled,
  quality,
  birdFlying = false,
  cameraFlight = false,
  hasSite,
  allowLiteOverride = false,
}: PlanarReflectionPolicyInput): boolean {
  return enabled && (quality >= 0.75 || allowLiteOverride) && !birdFlying && !cameraFlight && hasSite;
}

/** Fast frustum AABB test so nearby off-screen water bodies (e.g. Kamo River behind camera) skip the 2nd scene render. */
export function isReflectionSiteInFrustum(
  camera: THREE.PerspectiveCamera,
  site: ReflectionSite,
  origin?: WaterReflectionOrigin,
): boolean {
  const o = resolveOrigin(origin);
  camera.updateMatrixWorld();
  _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_projScreen);
  if (o === IDENTITY_ORIGIN) {
    return _frustum.intersectsBox(site.bounds);
  }
  _renderBounds.min.set(
    (site.bounds.min.x - o.ox) * o.sx,
    site.bounds.min.y,
    (site.bounds.min.z - o.oz) * o.sy,
  );
  _renderBounds.max.set(
    (site.bounds.max.x - o.ox) * o.sx,
    site.bounds.max.y,
    (site.bounds.max.z - o.oz) * o.sy,
  );
  return _frustum.intersectsBox(_renderBounds);
}

export function pickReflectionSite(
  pos: { x: number; y: number; z: number },
  forwardY: number,
  origin?: WaterReflectionOrigin,
): { site: ReflectionSite; weight: number } | null {
  if (forwardY >= 0.45) return null;
  const o = resolveOrigin(origin);
  let bestSite: ReflectionSite | null = null;
  let bestDist = Infinity;
  for (const site of REFLECTION_SITES) {
    if (site.kansai !== o.inKansai) continue;
    const siteRx = (site.x - o.ox) * o.sx;
    const siteRz = (site.z - o.oz) * o.sy;
    const d = Math.hypot(pos.x - siteRx, pos.z - siteRz);
    if (d >= site.radius) continue;
    if (pos.y <= site.y + 0.5 || pos.y >= site.y + site.maxAlt) continue;
    if (d < bestDist) {
      bestDist = d;
      bestSite = site;
    }
  }
  if (!bestSite) return null;
  const distWeight = 1 - smoothstep(0.72, 1.0, bestDist / bestSite.radius);
  const altWeight = 1 - smoothstep(bestSite.maxAlt * 0.65, bestSite.maxAlt, pos.y - bestSite.y);
  const lookWeight = 1 - smoothstep(0.25, 0.45, forwardY);
  const weight = distWeight * altWeight * lookWeight;
  if (weight <= 0.01) return null;
  return { site: bestSite, weight };
}

export function computeTerrainSunVisibility(
  origin: { x: number; y: number; z: number },
  sunDir: { x: number; y: number; z: number },
  ground: (x: number, z: number) => number,
  maxDist = 28000,
  scale?: { sx?: number; sy?: number },
): number {
  if (sunDir.y <= 0.002) return 0;
  if (sunDir.y >= 0.45) return 1;
  const horiz = Math.hypot(sunDir.x, sunDir.z);
  if (horiz <= 1e-5) return 1;
  const dx = sunDir.x / horiz;
  const dz = sunDir.z / horiz;
  const slope = sunDir.y / horiz;
  const invSx = scale?.sx !== undefined && Number.isFinite(scale.sx) && scale.sx > 0 ? 1 / scale.sx : 1;
  const invSy = scale?.sy !== undefined && Number.isFinite(scale.sy) && scale.sy > 0 ? 1 / scale.sy : 1;
  const minDist = 250;
  const steps = 20;
  let maxExcess = -Infinity;
  for (let i = 0; i < steps; i++) {
    const d = minDist * Math.pow(maxDist / minDist, i / (steps - 1));
    const gx = origin.x + dx * d * invSx;
    const gz = origin.z + dz * d * invSy;
    const rayY = origin.y + slope * d;
    const h = ground(gx, gz);
    if (!Number.isFinite(h)) continue;
    const excess = (h - rayY) / d;
    if (excess > maxExcess) maxExcess = excess;
  }
  if (maxExcess === -Infinity) return 1;
  return Math.max(0, Math.min(1, 1 - smoothstep(-0.008, 0.02, maxExcess)));
}

/**
 * Replace row 2 of `baseProjection` so the view-space water plane becomes the near clip plane
 * while preserving the far corner depth range (Lengyel oblique frustum clipping).
 */
export function computeObliqueClipProjection(
  baseProjection: THREE.Matrix4,
  viewSpacePlane: THREE.Vector4,
  out = new THREE.Matrix4(),
): THREE.Matrix4 {
  const nx = viewSpacePlane.x;
  const ny = viewSpacePlane.y;
  const nz = viewSpacePlane.z;
  const nw = viewSpacePlane.w;
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz) || !Number.isFinite(nw)) {
    return out.copy(baseProjection);
  }
  const inv = _invProj.copy(baseProjection).invert();
  const q = _clipQ.set(nx < 0 ? -1 : 1, ny < 0 ? -1 : 1, 1, 1).applyMatrix4(inv);
  if (!Number.isFinite(q.w) || Math.abs(q.w) <= 1e-8) {
    return out.copy(baseProjection);
  }
  q.divideScalar(q.w);
  const denom = nx * q.x + ny * q.y + nz * q.z + nw;
  if (!Number.isFinite(denom) || denom <= 1e-5) {
    return out.copy(baseProjection);
  }
  const be = baseProjection.elements;
  const m3q = be[3] * q.x + be[7] * q.y + be[11] * q.z + be[15];
  const scale = (2 * m3q) / denom;
  if (!Number.isFinite(scale) || scale <= 0) {
    return out.copy(baseProjection);
  }
  out.copy(baseProjection);
  const oe = out.elements;
  oe[2] = nx * scale - be[3];
  oe[6] = ny * scale - be[7];
  oe[10] = nz * scale - be[11];
  oe[14] = nw * scale - be[15];
  return out;
}

const DEFAULT_IDLE_DISPOSE_MS = 6000;
const DEFAULT_DISABLED_DISPOSE_MS = 1500;
const DEFAULT_MIN_MOTION_INTERVAL_MS = 80;
const REFL_CAM_MOVE_DIST = 6;
const REFL_CAM_MOVE_ANGLE = 0.006;

export function createWaterReflection(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  env: Env,
  quality: number,
  skyMesh: THREE.Object3D,
  celestialGroup: THREE.Object3D,
  hideExtras: readonly THREE.Object3D[] = [],
  deferOpeningFrames: number | WaterReflectionCreateOptions = 0,
  onReflectPass?: (active: boolean) => void,
) {
  const createOpts = typeof deferOpeningFrames === 'object' && deferOpeningFrames !== null ? deferOpeningFrames : undefined;
  const rawDefer = typeof deferOpeningFrames === 'number'
    ? deferOpeningFrames
    : (createOpts?.deferOpeningFrames ?? 0);
  const openingDeferFrames = Math.max(0, Math.floor(Number.isFinite(rawDefer) ? rawDefer : 0));
  const idleDisposeMs = Math.max(0, Number.isFinite(createOpts?.idleDisposeMs) ? createOpts!.idleDisposeMs! : DEFAULT_IDLE_DISPOSE_MS);
  const disabledDisposeMs = Math.max(0, Number.isFinite(createOpts?.disabledDisposeMs) ? createOpts!.disabledDisposeMs! : DEFAULT_DISABLED_DISPOSE_MS);
  const minMotionIntervalMs = Math.max(0, Number.isFinite(createOpts?.minMotionIntervalMs) ? createOpts!.minMotionIntervalMs! : DEFAULT_MIN_MOTION_INTERVAL_MS);
  const getNowMs = createOpts?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));

  let defaultOnReflectPass: ((active: boolean) => void) | undefined =
    onReflectPass ?? createOpts?.onReflectPass;
  let defaultRenderScene: ((cam: THREE.Camera) => void) | undefined = createOpts?.renderScene;
  const waterObjects = new Set<THREE.Object3D>();
  let target: THREE.WebGLRenderTarget | null = null;
  let targetW = 0;
  let targetH = 0;
  let frameCount = 0;

  // Sun-visibility raymarch cache state
  let lastSunX = 0;
  let lastSunY = 0;
  let lastSunZ = 0;
  let lastCamX = NaN;
  let lastCamY = NaN;
  let lastCamZ = NaN;
  let lastFwdX = NaN;
  let lastFwdY = NaN;
  let lastFwdZ = NaN;
  let lastOriginOx = NaN;
  let lastOriginOz = NaN;
  let lastOriginSx = NaN;
  let lastOriginSy = NaN;
  let lastOriginInKansai = true;
  let lastSunSiteId: string | null = null;
  let lastSunCheckAt = -Infinity;

  // Reflection pass pose/time cache (updated ONLY when a reflection pass actually renders)
  let lastReflSunX = NaN;
  let lastReflSunY = NaN;
  let lastReflSunZ = NaN;
  let lastReflRainbow = NaN;
  let lastReflMistDensity = NaN;
  let lastReflWetness = NaN;
  let lastReflCamX = NaN;
  let lastReflCamY = NaN;
  let lastReflCamZ = NaN;
  let lastReflFwdX = NaN;
  let lastReflFwdY = NaN;
  let lastReflFwdZ = NaN;
  let lastReflOriginOx = NaN;
  let lastReflOriginOz = NaN;
  let lastReflOriginSx = NaN;
  let lastReflOriginSy = NaN;
  let lastReflOriginInKansai = true;
  let lastSiteId: string | null = null;
  let lastRenderMs = -Infinity;
  let lastActiveMs = -Infinity;

  let runtimeScale = 0.5;
  let runtimeMaxWidth = 960;
  let budgetEnabled = true;
  let liteOverride = false;
  let planarStale = false;
  let fadeIn = false;

  const ensureTarget = (w: number, h: number) => {
    if (target && targetW === w && targetH === h) return target;
    target?.dispose();
    targetW = w;
    targetH = h;
    target = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    });
    return target;
  };

  const releaseTarget = (markFadeIn = false) => {
    if (target) {
      if (env.uPlanarTex.value === target.texture) {
        env.uPlanarTex.value = EMPTY_PLANAR_TEX;
      }
      target.dispose();
      target = null;
    } else {
      env.uPlanarTex.value = EMPTY_PLANAR_TEX;
    }
    targetW = 0;
    targetH = 0;
    env.uPlanarMix.value = 0;
    planarStale = true;
    if (markFadeIn) fadeIn = true;
    lastReflCamX = NaN;
    lastReflOriginOx = NaN;
    lastReflRainbow = NaN;
    lastReflMistDensity = NaN;
    lastReflWetness = NaN;
    lastSiteId = null;
    lastRenderMs = -Infinity;
  };

  const onContextLost = () => {
    releaseTarget(true);
  };
  const domElement = (renderer as { domElement?: EventTarget | null }).domElement ?? null;
  domElement?.addEventListener?.('webglcontextlost', onContextLost);

  return {
    registerWater(obj: THREE.Object3D | null | undefined) {
      if (obj) waterObjects.add(obj);
    },
    unregisterWater(obj: THREE.Object3D | null | undefined) {
      if (obj) waterObjects.delete(obj);
    },
    setOnReflectPass(cb: ((active: boolean) => void) | null | undefined) {
      defaultOnReflectPass = cb ?? undefined;
    },
    setRenderScene(cb: ((cam: THREE.Camera) => void) | null | undefined) {
      defaultRenderScene = cb ?? undefined;
    },
    hasTarget() {
      return target !== null;
    },
    getRenderTargetBytes(): number {
      if (!target || targetW <= 0 || targetH <= 0) return 0;
      // HalfFloat RGBA (8 B/px) + 24/32-bit depth renderbuffer (4 B/px), no mipmaps, samples = 0.
      return targetW * targetH * 12;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      return target ? [target.texture] : [];
    },
    setBudget(scale: number, maxWidth = 960, allowLiteOverride = false) {
      const hasScale = Number.isFinite(scale) && scale > 0;
      const hasWidth = Number.isFinite(maxWidth) && maxWidth > 0;
      budgetEnabled = hasScale && hasWidth;
      liteOverride = Boolean(allowLiteOverride);
      if (hasScale) runtimeScale = Math.max(0.25, Math.min(0.85, scale));
      if (hasWidth) runtimeMaxWidth = Math.max(320, Math.min(1600, Math.round(maxWidth)));
    },
    update(
      camera: THREE.PerspectiveCamera,
      width: number,
      height: number,
      pixelRatio: number,
      ground: (x: number, z: number) => number,
      enabled = true,
      birdFlying = false,
      allowSiteLookup = true,
      originOrOptions?: WaterReflectionOrigin | WaterReflectionUpdateOptions,
      onReflectPassOverride?: (active: boolean) => void,
    ) {
      frameCount++;
      const nowMs = getNowMs();
      if (!allowSiteLookup) {
        env.uWaterSunVis.value = 1;
        env.uPlanarMix.value = 0;
        env.uPlanarTex.value = EMPTY_PLANAR_TEX;
        planarStale = true;
        lastSiteId = null;
        lastSunSiteId = null;
        lastOriginOx = NaN;
        lastSunCheckAt = -Infinity;
        if (target && (!Number.isFinite(lastActiveMs) || nowMs - lastActiveMs >= idleDisposeMs)) {
          releaseTarget(true);
        }
        return;
      }

      let rawOrigin: WaterReflectionOrigin | undefined;
      let updateOnReflectPass: ((active: boolean) => void) | undefined = onReflectPassOverride;
      let updateRenderScene: ((cam: THREE.Camera) => void) | undefined;
      if (originOrOptions) {
        if (isOriginObject(originOrOptions)) {
          rawOrigin = originOrOptions;
        } else {
          rawOrigin = originOrOptions.origin;
          updateOnReflectPass ??= originOrOptions.onReflectPass;
          updateRenderScene = originOrOptions.renderScene;
        }
      }
      const o = resolveOrigin(rawOrigin);

      camera.getWorldDirection(_fwd);
      const picked = pickReflectionSite(camera.position, _fwd.y, o);
      const siteVisible = Boolean(picked && isReflectionSiteInFrustum(camera, picked.site, o));
      const sun = env.uSunDir.value;
      const sunMoved =
        Math.hypot(sun.x - lastSunX, sun.y - lastSunY, sun.z - lastSunZ) > 0.004;
      const originChanged =
        !Number.isFinite(lastOriginOx) ||
        o.ox !== lastOriginOx ||
        o.oz !== lastOriginOz ||
        Math.abs(o.sx - lastOriginSx) > 1e-5 ||
        Math.abs(o.sy - lastOriginSy) > 1e-5 ||
        o.inKansai !== lastOriginInKansai;
      const camMoved =
        !Number.isFinite(lastCamX) ||
        Math.hypot(camera.position.x - lastCamX, camera.position.y - lastCamY, camera.position.z - lastCamZ) > REFL_CAM_MOVE_DIST ||
        Math.hypot(_fwd.x - lastFwdX, _fwd.y - lastFwdY, _fwd.z - lastFwdZ) > REFL_CAM_MOVE_ANGLE;
      const siteId = picked?.site.id ?? null;

      if (sunMoved || originChanged || siteId !== lastSunSiteId || camMoved || frameCount - lastSunCheckAt >= 20) {
        const camWorldX = o.ox + camera.position.x / o.sx;
        const camWorldZ = o.oz + camera.position.z / o.sy;
        let sunOriginWorld: { x: number; y: number; z: number };
        if (picked) {
          sunOriginWorld = { x: picked.site.x, y: picked.site.y, z: picked.site.z };
        } else {
          const gY = ground(camWorldX, camWorldZ);
          sunOriginWorld = { x: camWorldX, y: Number.isFinite(gY) ? gY : 0, z: camWorldZ };
        }
        // Keep uWaterSunOrigin in render space so length(wp.xz - uWaterSunOrigin) matches water/sea shaders nationwide.
        env.uWaterSunOrigin.value.set(
          (sunOriginWorld.x - o.ox) * o.sx,
          (sunOriginWorld.z - o.oz) * o.sy,
        );
        env.uWaterSunVis.value = computeTerrainSunVisibility(sunOriginWorld, sun, ground, 28000, o);
        lastSunCheckAt = frameCount;
        lastSunSiteId = siteId;
        lastSunX = sun.x;
        lastSunY = sun.y;
        lastSunZ = sun.z;
        lastCamX = camera.position.x;
        lastCamY = camera.position.y;
        lastCamZ = camera.position.z;
        lastFwdX = _fwd.x;
        lastFwdY = _fwd.y;
        lastFwdZ = _fwd.z;
        lastOriginOx = o.ox;
        lastOriginOz = o.oz;
        lastOriginSx = o.sx;
        lastOriginSy = o.sy;
        lastOriginInKansai = o.inKansai;
      }

      const deferOpening = openingDeferFrames > 0 && frameCount <= openingDeferFrames;
      const planarEnabled = enabled && budgetEnabled;
      const qualityBlocked = quality < 0.75 && !liteOverride;
      if (deferOpening || !shouldRenderPlanarReflection({ enabled: planarEnabled, quality, birdFlying, hasSite: siteVisible, allowLiteOverride: liteOverride })) {
        planarStale = true;
        if (deferOpening || birdFlying || !planarEnabled || qualityBlocked) fadeIn = true;
        // Cross-fade smoothly into procedural environment/sky reflection when visible water loses planar budget;
        // when opening reflection is deferred or the site is out of frustum, drop mix/texture immediately.
        if (!deferOpening && target && siteVisible && (birdFlying || !planarEnabled || qualityBlocked) && env.uPlanarMix.value > 0.01) {
          env.uPlanarMix.value = Math.max(0, env.uPlanarMix.value - 0.12);
          if (env.uPlanarMix.value <= 0.01) {
            env.uPlanarMix.value = 0;
            env.uPlanarTex.value = EMPTY_PLANAR_TEX;
          }
        } else {
          env.uPlanarMix.value = 0;
          env.uPlanarTex.value = EMPTY_PLANAR_TEX;
        }
        // Release the 6-11 MB half-float + depth RT once faded out and idle (or disabled on Tier 0).
        if (target && env.uPlanarMix.value <= 0.01) {
          const ttl = (!planarEnabled || qualityBlocked) ? disabledDisposeMs : idleDisposeMs;
          if (!Number.isFinite(lastActiveMs) || nowMs - lastActiveMs >= ttl) {
            releaseTarget(true);
          }
        }
        lastSiteId = siteVisible && !deferOpening ? siteId : null;
        return;
      }

      lastActiveMs = nowMs;
      const prevMix = env.uPlanarMix.value;
      const maxH = Math.max(180, Math.round((runtimeMaxWidth * 9) / 16));
      const rtW = Math.max(160, Math.min(runtimeMaxWidth, Math.round(width * pixelRatio * runtimeScale)));
      const rtH = Math.max(90, Math.min(maxH, Math.round(height * pixelRatio * runtimeScale)));

      const reflSunMoved =
        !Number.isFinite(lastReflSunX) ||
        Math.hypot(sun.x - lastReflSunX, sun.y - lastReflSunY, sun.z - lastReflSunZ) > 0.004;
      const curRainbow = env.uRainbow?.value ?? 0;
      const reflRainbowChanged =
        !Number.isFinite(lastReflRainbow) ||
        Math.abs(curRainbow - lastReflRainbow) > 0.025 ||
        ((curRainbow <= 0.004) !== (lastReflRainbow <= 0.004));
      const curMistDensity = env.uValleyMist?.value.x ?? 0;
      const curWetness = env.uWetness?.value ?? 0;
      const reflWeatherChanged =
        !Number.isFinite(lastReflMistDensity) ||
        Math.abs(curMistDensity - lastReflMistDensity) > 0.00012 ||
        ((curMistDensity <= 1e-5) !== (lastReflMistDensity <= 1e-5)) ||
        !Number.isFinite(lastReflWetness) ||
        Math.abs(curWetness - lastReflWetness) > 0.04 ||
        ((curWetness <= 0.004) !== (lastReflWetness <= 0.004));
      const reflOriginChanged =
        !Number.isFinite(lastReflOriginOx) ||
        o.ox !== lastReflOriginOx ||
        o.oz !== lastReflOriginOz ||
        Math.abs(o.sx - lastReflOriginSx) > 1e-5 ||
        Math.abs(o.sy - lastReflOriginSy) > 1e-5 ||
        o.inKansai !== lastReflOriginInKansai;
      const reflCamMoved =
        !Number.isFinite(lastReflCamX) ||
        Math.hypot(camera.position.x - lastReflCamX, camera.position.y - lastReflCamY, camera.position.z - lastReflCamZ) > REFL_CAM_MOVE_DIST ||
        Math.hypot(_fwd.x - lastReflFwdX, _fwd.y - lastReflFwdY, _fwd.z - lastReflFwdZ) > REFL_CAM_MOVE_ANGLE;

      const forceRender =
        planarStale ||
        !target ||
        targetW !== rtW ||
        targetH !== rtH ||
        reflOriginChanged ||
        siteId !== lastSiteId;
      const motionDue = !Number.isFinite(lastRenderMs) || nowMs - lastRenderMs >= minMotionIntervalMs;
      const needRender = forceRender || ((reflCamMoved || reflSunMoved || reflRainbowChanged || reflWeatherChanged) && motionDue);
      const rt = needRender ? ensureTarget(rtW, rtH) : target!;
      const planeY = picked!.site.y;

      if (needRender) {
        _virtualCam.fov = camera.fov;
        _virtualCam.aspect = camera.aspect;
        _virtualCam.near = camera.near;
        _virtualCam.far = camera.far;
        _virtualCam.position.set(camera.position.x, 2 * planeY - camera.position.y, camera.position.z);
        _virtualCam.up.set(0, 1, 0);
        _lookAt.set(_virtualCam.position.x + _fwd.x, _virtualCam.position.y - _fwd.y, _virtualCam.position.z + _fwd.z);
        _virtualCam.lookAt(_lookAt);
        _virtualCam.updateProjectionMatrix();
        _virtualCam.updateMatrixWorld(true);

        _worldPlane.set(_upVec, -planeY);
        _viewPlane.copy(_worldPlane).applyMatrix4(_virtualCam.matrixWorldInverse);
        computeObliqueClipProjection(
          _virtualCam.projectionMatrix,
          _planeVec4.set(_viewPlane.normal.x, _viewPlane.normal.y, _viewPlane.normal.z, _viewPlane.constant),
          _virtualCam.projectionMatrix,
        );
        _virtualCam.projectionMatrixInverse.copy(_virtualCam.projectionMatrix).invert();

        const hiddenStates: [THREE.Object3D, boolean][] = [];
        for (const obj of waterObjects) {
          hiddenStates.push([obj, obj.visible]);
          obj.visible = false;
        }
        for (const extra of hideExtras) {
          hiddenStates.push([extra, extra.visible]);
          extra.visible = false;
        }
        const prevTarget = renderer.getRenderTarget();
        const prevShadow = renderer.shadowMap.enabled;
        const prevAutoClear = renderer.autoClear;
        const reflectPassCb = updateOnReflectPass ?? defaultOnReflectPass;
        const renderSceneCb = updateRenderScene ?? defaultRenderScene;
        let reflectPassActive = false;
        try {
          // Unbind rt before rendering into it so regional-ground & nationwide-ground (renderSea) never form a WebGL2 feedback loop.
          env.uPlanarTex.value = EMPTY_PLANAR_TEX;
          env.uPlanarMix.value = 0;
          skyMesh.position.copy(_virtualCam.position);
          celestialGroup.position.copy(_virtualCam.position);
          skyMesh.updateMatrixWorld();
          celestialGroup.updateMatrixWorld();
          renderer.shadowMap.enabled = false;
          renderer.autoClear = true;
          renderer.setRenderTarget(rt);
          if (reflectPassCb) {
            reflectPassActive = true;
            reflectPassCb(true);
          }
          if (renderSceneCb) {
            renderSceneCb(_virtualCam);
          } else {
            renderer.render(scene, _virtualCam);
          }
        } finally {
          try {
            if (reflectPassActive && reflectPassCb) {
              reflectPassCb(false);
            }
          } finally {
            for (const [obj, vis] of hiddenStates) obj.visible = vis;
            skyMesh.position.copy(camera.position);
            celestialGroup.position.copy(camera.position);
            skyMesh.updateMatrixWorld();
            celestialGroup.updateMatrixWorld();
            renderer.setRenderTarget(prevTarget);
            renderer.shadowMap.enabled = prevShadow;
            renderer.autoClear = prevAutoClear;
          }
        }
        lastReflSunX = sun.x;
        lastReflSunY = sun.y;
        lastReflSunZ = sun.z;
        lastReflRainbow = curRainbow;
        lastReflMistDensity = curMistDensity;
        lastReflWetness = curWetness;
        lastReflCamX = camera.position.x;
        lastReflCamY = camera.position.y;
        lastReflCamZ = camera.position.z;
        lastReflFwdX = _fwd.x;
        lastReflFwdY = _fwd.y;
        lastReflFwdZ = _fwd.z;
        lastReflOriginOx = o.ox;
        lastReflOriginOz = o.oz;
        lastReflOriginSx = o.sx;
        lastReflOriginSy = o.sy;
        lastReflOriginInKansai = o.inKansai;
        lastSiteId = siteId;
        lastRenderMs = nowMs;
        planarStale = false;
        env.uPlanarVP.value.multiplyMatrices(_virtualCam.projectionMatrix, _virtualCam.matrixWorldInverse);
      }

      const targetMix = picked!.site.maxMix * picked!.weight;
      env.uPlanarTex.value = rt.texture;
      env.uPlanarPlaneY.value = planeY;
      env.uPlanarTol.value = picked!.site.heightTol;
      if (fadeIn) {
        const nextMix = Math.min(targetMix, prevMix + 0.12);
        env.uPlanarMix.value = nextMix;
        if (nextMix >= targetMix - 1e-4) fadeIn = false;
      } else {
        env.uPlanarMix.value = targetMix;
      }
    },
    /** Request a fresh reflection pass on the next frame without disposing/reallocating the render target. */
    markDirty() {
      planarStale = true;
      lastReflCamX = NaN;
      lastRenderMs = -Infinity;
    },
    invalidate() {
      releaseTarget(false);
      planarStale = false;
      fadeIn = false;
      lastCamX = NaN;
      lastOriginOx = NaN;
      lastSunSiteId = null;
      lastSunCheckAt = -Infinity;
      lastActiveMs = -Infinity;
    },
    dispose() {
      domElement?.removeEventListener?.('webglcontextlost', onContextLost);
      releaseTarget(false);
      planarStale = false;
      fadeIn = false;
      waterObjects.clear();
      lastCamX = NaN;
      lastOriginOx = NaN;
      lastSunSiteId = null;
      lastSunCheckAt = -Infinity;
      lastActiveMs = -Infinity;
    },
  };
}
