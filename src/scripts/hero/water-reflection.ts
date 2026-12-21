import * as THREE from 'three';
import { EMPTY_PLANAR_TEX, type Env } from './env.ts';
import { KAMO_BOX } from './kamo-channel.ts';
import { YOGO_BOUNDS } from './yogo-shoreline.ts';

export interface ReflectionSite {
  id: 'yogo' | 'biwaSouth' | 'biwaNorth' | 'osakaBay' | 'kamo';
  x: number;
  z: number;
  y: number;
  radius: number;
  maxAlt: number;
  heightTol: number;
  maxMix: number;
  bounds: THREE.Box3;
}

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

export const REFLECTION_SITES: readonly ReflectionSite[] = [
  { id: 'yogo', x: 39620, z: -57800, y: 132.8, radius: 5500, maxAlt: 650, heightTol: 4.5, maxMix: 0.92, bounds: YOGO_SITE_BOUNDS },
  { id: 'biwaSouth', x: 15500, z: -3200, y: 85.0, radius: 10500, maxAlt: 900, heightTol: 3.5, maxMix: 0.85, bounds: BIWA_BOUNDS },
  { id: 'biwaNorth', x: 38000, z: -31000, y: 85.0, radius: 22000, maxAlt: 900, heightTol: 3.5, maxMix: 0.85, bounds: BIWA_BOUNDS },
  { id: 'osakaBay', x: -24500, z: 37500, y: 0.4, radius: 20000, maxAlt: 900, heightTol: 4.0, maxMix: 0.78, bounds: OSAKA_BAY_BOUNDS },
  { id: 'kamo', x: 900, z: 0, y: 42.0, radius: 1400, maxAlt: 260, heightTol: 4.5, maxMix: 0.65, bounds: KAMO_SITE_BOUNDS },
];

const _invProj = new THREE.Matrix4();
const _projScreen = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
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
export function isReflectionSiteInFrustum(camera: THREE.PerspectiveCamera, site: ReflectionSite): boolean {
  camera.updateMatrixWorld();
  _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_projScreen);
  return _frustum.intersectsBox(site.bounds);
}

export function pickReflectionSite(
  pos: { x: number; y: number; z: number },
  forwardY: number,
): { site: ReflectionSite; weight: number } | null {
  if (forwardY >= 0.45) return null;
  let bestSite: ReflectionSite | null = null;
  let bestDist = Infinity;
  for (const site of REFLECTION_SITES) {
    const d = Math.hypot(pos.x - site.x, pos.z - site.z);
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
): number {
  if (sunDir.y <= 0.002) return 0;
  if (sunDir.y >= 0.45) return 1;
  const horiz = Math.hypot(sunDir.x, sunDir.z);
  if (horiz <= 1e-5) return 1;
  const dx = sunDir.x / horiz;
  const dz = sunDir.z / horiz;
  const slope = sunDir.y / horiz;
  const minDist = 250;
  const steps = 14;
  let maxExcess = -Infinity;
  for (let i = 0; i < steps; i++) {
    const d = minDist * Math.pow(maxDist / minDist, i / (steps - 1));
    const gx = origin.x + dx * d;
    const gz = origin.z + dz * d;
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

export function createWaterReflection(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  env: Env,
  quality: number,
  skyMesh: THREE.Object3D,
  celestialGroup: THREE.Object3D,
  hideExtras: readonly THREE.Object3D[] = [],
  deferOpeningFrames = 0,
) {
  const openingDeferFrames = Math.max(0, Math.floor(Number.isFinite(deferOpeningFrames) ? deferOpeningFrames : 0));
  const waterObjects = new Set<THREE.Object3D>();
  let target: THREE.WebGLRenderTarget | null = null;
  let targetW = 0;
  let targetH = 0;
  let frameCount = 0;
  let lastSunX = 0;
  let lastSunY = 0;
  let lastSunZ = 0;
  let lastCamX = NaN;
  let lastCamY = NaN;
  let lastCamZ = NaN;
  let lastFwdX = NaN;
  let lastFwdY = NaN;
  let lastFwdZ = NaN;
  let lastSiteId: string | null = null;
  let lastSunSiteId: string | null = null;
  let lastSunCheckAt = -Infinity;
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

  return {
    registerWater(obj: THREE.Object3D | null | undefined) {
      if (obj) waterObjects.add(obj);
    },
    unregisterWater(obj: THREE.Object3D | null | undefined) {
      if (obj) waterObjects.delete(obj);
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
    ) {
      frameCount++;
      if (!allowSiteLookup) {
        env.uWaterSunVis.value = 1;
        env.uPlanarMix.value = 0;
        env.uPlanarTex.value = EMPTY_PLANAR_TEX;
        planarStale = true;
        lastSiteId = null;
        lastSunSiteId = null;
        lastSunCheckAt = -Infinity;
        return;
      }
      camera.getWorldDirection(_fwd);
      const picked = pickReflectionSite(camera.position, _fwd.y);
      const siteVisible = Boolean(picked && isReflectionSiteInFrustum(camera, picked.site));
      const sun = env.uSunDir.value;
      const sunMoved =
        Math.hypot(sun.x - lastSunX, sun.y - lastSunY, sun.z - lastSunZ) > 0.004;
      const camMoved =
        !Number.isFinite(lastCamX) ||
        Math.hypot(camera.position.x - lastCamX, camera.position.y - lastCamY, camera.position.z - lastCamZ) > 3 ||
        Math.hypot(_fwd.x - lastFwdX, _fwd.y - lastFwdY, _fwd.z - lastFwdZ) > 0.002;
      const siteId = picked?.site.id ?? null;

      if (sunMoved || siteId !== lastSunSiteId || camMoved || frameCount - lastSunCheckAt >= 20) {
        const sunOrigin = picked
          ? { x: picked.site.x, y: picked.site.y, z: picked.site.z }
          : { x: camera.position.x, y: ground(camera.position.x, camera.position.z), z: camera.position.z };
        env.uWaterSunOrigin.value.set(sunOrigin.x, sunOrigin.z);
        env.uWaterSunVis.value = computeTerrainSunVisibility(sunOrigin, sun, ground);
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
        lastSiteId = siteVisible && !deferOpening ? siteId : null;
        return;
      }

      const prevMix = env.uPlanarMix.value;
      const maxH = Math.max(180, Math.round((runtimeMaxWidth * 9) / 16));
      const rtW = Math.max(160, Math.min(runtimeMaxWidth, Math.round(width * pixelRatio * runtimeScale)));
      const rtH = Math.max(90, Math.min(maxH, Math.round(height * pixelRatio * runtimeScale)));
      const needRender = planarStale || !target || targetW !== rtW || targetH !== rtH || camMoved || sunMoved || siteId !== lastSiteId || frameCount % 6 === 0;
      const rt = ensureTarget(rtW, rtH);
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
        try {
          // Unbind rt before rendering into it so regional-ground (renderSea) never forms a WebGL2 feedback loop.
          env.uPlanarTex.value = EMPTY_PLANAR_TEX;
          env.uPlanarMix.value = 0;
          skyMesh.position.copy(_virtualCam.position);
          celestialGroup.position.copy(_virtualCam.position);
          renderer.shadowMap.enabled = false;
          renderer.autoClear = true;
          renderer.setRenderTarget(rt);
          renderer.render(scene, _virtualCam);
        } finally {
          for (const [obj, vis] of hiddenStates) obj.visible = vis;
          skyMesh.position.copy(camera.position);
          celestialGroup.position.copy(camera.position);
          renderer.setRenderTarget(prevTarget);
          renderer.shadowMap.enabled = prevShadow;
          renderer.autoClear = prevAutoClear;
        }
        lastSunX = sun.x;
        lastSunY = sun.y;
        lastSunZ = sun.z;
        lastCamX = camera.position.x;
        lastCamY = camera.position.y;
        lastCamZ = camera.position.z;
        lastFwdX = _fwd.x;
        lastFwdY = _fwd.y;
        lastFwdZ = _fwd.z;
        lastSiteId = siteId;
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
    invalidate() {
      target?.dispose();
      target = null;
      targetW = 0;
      targetH = 0;
      planarStale = false;
      fadeIn = false;
      env.uPlanarMix.value = 0;
      env.uPlanarTex.value = EMPTY_PLANAR_TEX;
      lastCamX = NaN;
      lastSiteId = null;
      lastSunSiteId = null;
      lastSunCheckAt = -Infinity;
    },
  };
}
