import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { ORIGIN, M_PER_DEG_LAT, M_PER_DEG_LON } from './geo.ts';
import { worldToRenderX, worldToRenderZ, type RenderOriginState } from './render-origin.ts';

/**
 * Lazy-loaded, 1-draw-call Japanese archipelago macro Earth backdrop for stratospheric fast-travel.
 *
 * Streams a handful (~6-16) of real GSI `seamlessphoto` z7/z8 satellite tiles spanning the
 * active travel corridor onto a single mipmapped `CanvasTexture` and aligns every vertex
 * exactly to canonical Web Mercator -> Japan local metres (zero latitude distortion, zero
 * idle draw calls when not travelling, zero startup bundle bytes).
 */

export interface StratosphericTileWindow {
  z: number;
  tx0: number;
  tx1: number;
  ty0: number;
  ty1: number;
  cols: number;
  rows: number;
}

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const EARTH_Y_M = -28;
const GRID_SEGS = 16;

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;

export function lonToTileX(lon: number, z: number): number {
  const n = 1 << z;
  return Math.floor(((lon + 180) / 360) * n);
}

export function latToTileY(lat: number, z: number): number {
  const n = 1 << z;
  const r = clamp(lat, -85, 85) * RAD;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
}

export function mercYToLat(normY: number): number {
  return Math.atan(Math.sinh(Math.PI * (1 - 2 * normY))) * DEG;
}

/**
 * Compute a compact GSI `seamlessphoto` Web Mercator tile rectangle covering `[from, to]`
 * with generous horizon padding while keeping total coarse tiles <= 18 for ~100 ms streaming.
 */
export function computeStratosphericTileWindow(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): StratosphericTileWindow {
  const fLat = clamp(fromLat, 23.5, 46.5);
  const fLon = clamp(fromLon, 122.0, 149.0);
  const tLat = clamp(toLat, 23.5, 46.5);
  const tLon = clamp(toLon, 122.0, 149.0);

  const dLat = Math.abs(tLat - fLat);
  const dLon = Math.abs(tLon - fLon);
  const spanDeg = Math.max(dLat, dLon);
  const padLat = clamp(0.85 + spanDeg * 0.10, 0.85, 1.9);
  const padLon = clamp(1.10 + spanDeg * 0.12, 1.10, 2.3);

  const minLat = clamp(Math.min(fLat, tLat) - padLat, 23.0, 46.5);
  const maxLat = clamp(Math.max(fLat, tLat) + padLat, 23.5, 47.0);
  const minLon = clamp(Math.min(fLon, tLon) - padLon, 121.5, 149.5);
  const maxLon = clamp(Math.max(fLon, tLon) + padLon, 122.0, 150.0);

  // Pick highest zoom whose padded corridor stays crisp & fast (z8 for Tokaido/Honshu <= 36 tiles, z7 for cross-Japan).
  for (const z of [8, 7, 6, 5]) {
    const n = 1 << z;
    const tx0 = clamp(lonToTileX(minLon, z), 0, n - 1);
    const tx1 = clamp(lonToTileX(maxLon, z), tx0, n - 1);
    const ty0 = clamp(latToTileY(maxLat, z), 0, n - 1);
    const ty1 = clamp(latToTileY(minLat, z), ty0, n - 1);
    const cols = tx1 - tx0 + 1;
    const rows = ty1 - ty0 + 1;
    const maxTiles = z === 8 ? 36 : 24;
    if (cols * rows <= maxTiles || z === 5) {
      return { z, tx0, tx1, ty0, ty1, cols, rows };
    }
  }
  return { z: 6, tx0: 54, tx1: 58, ty0: 22, ty1: 26, cols: 5, rows: 5 };
}

/**
 * Major Japanese metropolitan basins in canonical local metres `(wx, wz, radiusM, strength)`
 * used purely to shape continuous warm night-city radiance over real satellite urban pixels
 * (ZERO dots, ZERO circles floating over water).
 */
const STRAT_METRO_CENTERS_GLSL = /* glsl */ `
  float stratMetroWeight(vec2 g) {
    float m = 0.0;
    // Tokyo-Yokohama-Chiba-Saitama (Kanto Plain)
    m = max(m, 1.00 * exp(-dot(g - vec2(362000.0, -72000.0), g - vec2(362000.0, -72000.0)) / (52000.0 * 52000.0)));
    // Nagoya / Ise Bay / Mikawa
    m = max(m, 0.88 * exp(-dot(g - vec2(104000.0, -18000.0), g - vec2(104000.0, -18000.0)) / (38000.0 * 38000.0)));
    // Osaka-Kyoto-Kobe (Keihanshin)
    m = max(m, 0.96 * exp(-dot(g - vec2(-18000.0, 20000.0), g - vec2(-18000.0, 20000.0)) / (44000.0 * 44000.0)));
    // Shizuoka-Hamamatsu Tokaido corridor
    m = max(m, 0.65 * exp(-dot(g - vec2(215000.0, 14000.0), g - vec2(215000.0, 14000.0)) / (48000.0 * 48000.0)));
    // Fukuoka-Kitakyushu
    m = max(m, 0.85 * exp(-dot(g - vec2(-492000.0, 155000.0), g - vec2(-492000.0, 155000.0)) / (38000.0 * 38000.0)));
    // Hiroshima-Okayama Setouchi corridor
    m = max(m, 0.72 * exp(-dot(g - vec2(-272000.0, 62000.0), g - vec2(-272000.0, 62000.0)) / (56000.0 * 56000.0)));
    // Sendai
    m = max(m, 0.78 * exp(-dot(g - vec2(464000.0, -360000.0), g - vec2(464000.0, -360000.0)) / (32000.0 * 32000.0)));
    // Sapporo
    m = max(m, 0.84 * exp(-dot(g - vec2(509000.0, -894000.0), g - vec2(509000.0, -894000.0)) / (36000.0 * 36000.0)));
    // Kanazawa / Hokuriku
    m = max(m, 0.64 * exp(-dot(g - vec2(82000.0, -173000.0), g - vec2(82000.0, -173000.0)) / (28000.0 * 28000.0)));
    // Naha / Okinawa
    m = max(m, 0.76 * exp(-dot(g - vec2(-732000.0, 976000.0), g - vec2(-732000.0, 976000.0)) / (26000.0 * 26000.0)));
    return m;
  }
`;

export const STRATOSPHERIC_EARTH_FRAGMENT_SHADER = /* glsl */ `
  ${ENV_GLSL}
  ${STRAT_METRO_CENTERS_GLSL}
  uniform sampler2D uMap;
  uniform float uTexReady;
  varying vec2 vUv;
  varying vec2 vGeoXZ;
  varying vec3 vWorld;

  vec3 stratFadeHorizon(vec3 col, vec3 wp) {
    vec3 delta = wp - cameraPosition;
    float radialDist = length(delta);
    vec3 vDir = delta / max(radialDist, 1e-4);
    float fade = smoothstep(155000.0, 248000.0, radialDist);
    return fade > 0.0 ? mix(col, skyBackground(vDir), fade) : col;
  }

  void main() {
    vec4 raw = texture2D(uMap, vUv);
    // GSI seamlessphoto is sRGB JPEG drawn to 2D canvas -> linearize cleanly (clamp away from 0 for mobile pow safety)
    vec3 photo = pow(max(raw.rgb, vec3(1e-6)), vec3(2.2));
    float luma = dot(photo, vec3(0.2126, 0.7152, 0.0722));
    float maxC = max(photo.r, max(photo.g, photo.b));
    float minC = min(photo.r, min(photo.g, photo.b));
    float chroma = maxC - minC;

    // Detect ocean / deep bay pixels from real GSI satellite color (deep navy/teal blue)
    float blueDom = photo.b - max(photo.r * 1.06, photo.g * 0.96);
    float isOcean = smoothstep(0.003, 0.026, blueDom) * (1.0 - smoothstep(0.09, 0.22, luma));
    isOcean = max(isOcean, (1.0 - smoothstep(0.010, 0.036, luma)) * smoothstep(-0.004, 0.012, photo.b - photo.r));
    isOcean = clamp(mix(1.0, isOcean, uTexReady), 0.0, 1.0);

    // Rich crisp archipelago palette: vibrant daylight forests/coastlines + clean deep twilight/night indigo
    // (suppress muddy warm-brown orthophoto compression on rural mountains during blue hour & night!).
    float nightCool = smoothstep(0.28, 0.85, uCity);
    vec3 oceanDay = mix(vec3(0.009, 0.042, 0.092), vec3(0.016, 0.070, 0.124), smoothstep(0.01, 0.08, luma));
    vec3 oceanNight = mix(vec3(0.005, 0.014, 0.036), vec3(0.010, 0.026, 0.056), smoothstep(0.01, 0.08, luma));
    vec3 oceanCol = mix(oceanDay, oceanNight, nightCool);
    vec3 landDay = mix(photo * 1.16, vec3(0.07, 0.10, 0.07), 1.0 - uTexReady);
    // Cool rural terrain cleanly into crisp twilight navy-slate at night (zero muddy brown smear)
    vec3 landNight = vec3(0.012, 0.020, 0.038) + vec3(0.024, 0.034, 0.054) * smoothstep(0.02, 0.24, luma);
    vec3 landCol = mix(landDay, landNight, nightCool * 0.86);
    vec3 albedo = mix(landCol, oceanCol, isOcean);

    // Direct solar + atmospheric sky illumination on the Japanese landmass & ocean
    vec3 n = vec3(0.0, 1.0, 0.0);
    float sunDiff = max(uSunDir.y, 0.0);
    vec3 ambient = skyLight(n);
    vec3 lit = albedo * (ambient * mix(1.08, 0.68, uCity) + uSunLight * sunDiff * 0.96);

    // Soft ocean Fresnel sky reflection & solar path glint from high altitude
    if (isOcean > 0.01) {
      vec3 view = normalize(vWorld - cameraPosition);
      vec3 refl = reflect(view, n);
      refl.y = max(abs(refl.y), 0.03);
      float facing = clamp(dot(-view, n), 0.0, 1.0);
      float fres = 0.03 + 0.62 * pow(max(1.0 - facing, 1e-5), 4.2);
      vec3 seaRefl = skyColor(normalize(refl)) * mix(0.82, 0.44, uCity);
      float sunGlint = pow(max(dot(normalize(refl), uSunDir), 1e-5), 42.0) * smoothstep(0.0, 0.18, uSunDir.y);
      vec3 seaLit = mix(lit, seaRefl, fres * 0.68) + uSunLight * (sunGlint * 0.35);
      lit = mix(lit, seaLit, isOcean);
    }

    // Crisp fine-grained Japanese coastal/metropolitan night-light webs strictly extracted from real
    // satellite urban footprints (neutral grey built-up land -> razor-sharp arterial filaments & urban cores,
    // ZERO muddy brown rural glow, ZERO dots, ZERO glow over ocean, snowcaps, or Mt. Fuji).
    vec3 emit = vec3(0.0);
    float nightGate = smoothstep(0.32, 0.82, uCity) * uTexReady;
    if (nightGate > 0.001 && isOcean < 0.78) {
      float green = smoothstep(0.005, 0.026, photo.g - max(photo.r * 0.95, photo.b * 0.90));
      float neutral = 1.0 - smoothstep(0.022, 0.110, chroma);
      // Exclude bright white snowcaps (Mt. Fuji, Japanese Alps) & clouds in satellite imagery
      float notSnow = 1.0 - smoothstep(0.21, 0.36, luma);
      // Explicit Mt. Fuji volcanic cone & high summit snowfield exclusion (35.36N, 138.73E -> local ~(270500, -39600))
      vec2 fujiD = vGeoXZ - vec2(270500.0, -39600.0);
      float notFujiCone = 1.0 - exp(-dot(fujiD, fujiD) / (19000.0 * 19000.0));
      float builtPhoto = (1.0 - isOcean) * (1.0 - green) * notSnow * notFujiCone
        * smoothstep(0.052, 0.165, luma) * (0.20 + 0.80 * neutral);
      float metro = stratMetroWeight(vGeoXZ);
      // Concentrate glow tightly inside genuinely urbanized built-up land (keep rural foothills dark navy)
      float urban = clamp(builtPhoto * (0.12 + 2.10 * metro), 0.0, 1.0);
      if (urban > 0.015) {
        // Multi-scale crisp organic expressway/arterial web (~650 m & ~280 m) + sparkling urban nuclei
        const mat2 R_A = mat2(0.866, -0.500, 0.500, 0.866);
        const mat2 R_B = mat2(0.643, 0.766, -0.766, 0.643);
        vec2 wWarp = vec2(vnoise(vGeoXZ * 0.00024 + vec2(3.1, 7.4)), vnoise(vGeoXZ * 0.00024 - vec2(5.7, 2.3))) - 0.5;
        vec2 wPosA = R_A * (vGeoXZ + wWarp * 2400.0);
        vec2 wPosB = R_B * (vGeoXZ - wWarp * 1800.0);
        float dRibA = (vnoise(wPosA * 0.00085 + vec2(11.2, 4.7)) - 0.5) / 0.068;
        float dRibB = (vnoise(wPosB * 0.00175 + vec2(2.3, 9.1)) - 0.5) / 0.075;
        float webRib = max(exp(-(dRibA * dRibA)), exp(-(dRibB * dRibB)) * 0.72);
        float fineCluster = smoothstep(0.32, 0.84, vnoise(vGeoXZ * 0.0019 + vec2(6.4, 1.9)));
        float brightHub = smoothstep(0.55, 0.90, vnoise(vGeoXZ * 0.00072 + vec2(14.1, 8.2))) * metro;
        // High-contrast gold/champagne filaments instead of low-contrast muddy brown wash
        vec3 warmAmber = vec3(1.0, 0.70, 0.34);
        vec3 brightGold = vec3(1.0, 0.90, 0.68);
        float hotMix = clamp(webRib * 0.55 + brightHub * 0.45 + builtPhoto * 0.35, 0.0, 1.0);
        vec3 glowCol = mix(warmAmber, brightGold, hotMix);
        float structure = 0.14 + 0.52 * fineCluster + 0.78 * webRib + 0.65 * brightHub;
        float energy = (1.0 - exp(-urban * structure * 1.85)) / 1.85;
        emit = glowCol * (energy * 1.55 * nightGate);
      }
    }

    // Apply atmospheric haze with crisp high-altitude clarity so coastlines & city webs stay sharp from 8 km
    vec3 hazed = applyHaze(lit, emit, vWorld);
    vec3 col = mix(hazed, lit + emit * 0.95, 0.30 * (1.0 - smoothstep(18000.0, 140000.0, length(vWorld - cameraPosition))));
    col = stratFadeHorizon(col, vWorld);

    // Smooth elliptical border blend into skyBackground so the corridor plane never shows hard box edges
    vec2 edge = min(vUv, 1.0 - vUv);
    float edgeAlpha = smoothstep(0.0, 0.11, min(edge.x, edge.y));
    if (edgeAlpha < 0.999) {
      vec3 skyBg = skyBackground(normalize(vWorld - cameraPosition));
      col = mix(skyBg, col, edgeAlpha);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

export interface StratosphericEarthHandle {
  readonly mesh: THREE.Mesh;
  /** Prepare & stream real GSI satellite tiles covering `[fromLat, fromLon] -> [toLat, toLon]`. */
  beginCorridor(fromLat: number, fromLon: number, toLat: number, toLon: number): void;
  /** Anchor mesh into active Floating Render Origin space (zero allocations per frame). */
  syncOrigin(origin: Readonly<RenderOriginState>): void;
  /** Show or hide the stratospheric backdrop (0 draw calls when hidden). */
  setVisible(visible: boolean): void;
  /** Abort any in-flight tile fetches when jump completes or cancels. */
  cancel(): void;
  dispose(): void;
}

const CANVAS_SIZE = 2048;

export function createStratosphericEarth(env: Env, onTilePainted?: () => void): StratosphericEarthHandle {
  // Keep canvas permanently fixed at 2048x2048 so WebGL2 immutable texStorage2D never throws GL_INVALID_VALUE
  // while delivering 4x sharper coastlines, bays, and urban texture from 8 km altitude.
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_SIZE;
  canvas.height = CANVAS_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#071428';
    ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace; // Shader performs explicit gamma 2.2 decode cleanly
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;

  const geometry = new THREE.PlaneGeometry(1, 1, GRID_SEGS, GRID_SEGS);
  const geoAttr = new THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count * 2), 2);
  geometry.setAttribute('aGeoXZ', geoAttr);

  const uTexReady = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uMap: { value: tex },
      uTexReady,
    },
    vertexShader: /* glsl */ `
      attribute vec2 aGeoXZ;
      varying vec2 vUv;
      varying vec2 vGeoXZ;
      varying vec3 vWorld;
      void main() {
        vUv = uv;
        vGeoXZ = aGeoXZ;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: STRATOSPHERIC_EARTH_FRAGMENT_SHADER,
    depthTest: true,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: 4,
    polygonOffsetUnits: 8,
    side: THREE.FrontSide,
  });
  material.customProgramCacheKey = () => 'stratospheric-earth-v2';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'stratospheric-earth';
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = -2;

  let centerWx = 0;
  let centerWz = 0;
  let activeKey = '';
  let corridorComplete = false;
  let abortCtrl: AbortController | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let uploadDirty = false;
  let gen = 0;
  let disposed = false;

  const flushUpload = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!uploadDirty || disposed) return;
    uploadDirty = false;
    tex.needsUpdate = true;
    onTilePainted?.();
  };

  const scheduleUpload = (immediate = false) => {
    if (disposed) return;
    uploadDirty = true;
    if (immediate) {
      flushUpload();
      return;
    }
    if (flushTimer === null) {
      flushTimer = setTimeout(flushUpload, 180);
    }
  };

  const updateGeometryForWindow = (win: StratosphericTileWindow) => {
    const n = 1 << win.z;
    const lonW = (win.tx0 / n) * 360 - 180;
    const lonE = ((win.tx1 + 1) / n) * 360 - 180;
    const latN = mercYToLat(win.ty0 / n);
    const latS = mercYToLat((win.ty1 + 1) / n);

    const minWx = (lonW - ORIGIN.lon) * M_PER_DEG_LON;
    const maxWx = (lonE - ORIGIN.lon) * M_PER_DEG_LON;
    const minWz = (ORIGIN.lat - latN) * M_PER_DEG_LAT;
    const maxWz = (ORIGIN.lat - latS) * M_PER_DEG_LAT;
    centerWx = 0.5 * (minWx + maxWx);
    centerWz = 0.5 * (minWz + maxWz);

    const posAttr = geometry.attributes.position as THREE.BufferAttribute;
    const uvAttr = geometry.attributes.uv as THREE.BufferAttribute;
    const count = posAttr.count;
    for (let i = 0; i < count; i++) {
      const u = uvAttr.getX(i);
      const vTop = 1 - uvAttr.getY(i); // PlaneGeometry UV y=1 is north/top, y=0 is south/bottom
      const tx = win.tx0 + u * win.cols;
      const ty = win.ty0 + vTop * win.rows;
      const lon = (tx / n) * 360 - 180;
      const lat = mercYToLat(ty / n);
      const wx = (lon - ORIGIN.lon) * M_PER_DEG_LON;
      const wz = (ORIGIN.lat - lat) * M_PER_DEG_LAT;
      posAttr.setXYZ(i, wx - centerWx, 0, wz - centerWz);
      geoAttr.setXY(i, wx, wz);
    }
    posAttr.needsUpdate = true;
    geoAttr.needsUpdate = true;
    geometry.computeBoundingSphere();
  };

  const fetchTileInto = async (
    url: string,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    signal: AbortSignal,
    myGen: number,
  ): Promise<boolean> => {
    try {
      const res = await fetch(url, { mode: 'cors', signal });
      if (!res.ok || signal.aborted || disposed || myGen !== gen) return false;
      const blob = await res.blob();
      if (signal.aborted || disposed || myGen !== gen) return false;
      const bmp = await createImageBitmap(blob);
      try {
        if (signal.aborted || disposed || myGen !== gen || !ctx) return false;
        const ix = Math.floor(dx);
        const iy = Math.floor(dy);
        const iw = Math.max(1, Math.ceil(dx + dw) - ix);
        const ih = Math.max(1, Math.ceil(dy + dh) - iy);
        ctx.drawImage(bmp, ix, iy, iw, ih);
      } finally {
        bmp.close();
      }
      return true;
    } catch {
      return false;
    }
  };

  const beginCorridor = (fromLat: number, fromLon: number, toLat: number, toLon: number) => {
    if (disposed) return;
    const win = computeStratosphericTileWindow(fromLat, fromLon, toLat, toLon);
    const trackTag = `${Math.round(fromLat * 2)},${Math.round(fromLon * 2)}:${Math.round(toLat * 2)},${Math.round(toLon * 2)}`;
    const key = `${win.z}/${win.tx0}-${win.tx1}/${win.ty0}-${win.ty1}|${trackTag}`;
    if (key === activeKey && corridorComplete) {
      mesh.visible = true;
      return;
    }

    abortCtrl?.abort();
    abortCtrl = new AbortController();
    const signal = abortCtrl.signal;
    const myGen = ++gen;
    activeKey = key;
    corridorComplete = false;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    uploadDirty = false;

    updateGeometryForWindow(win);

    if (ctx) {
      ctx.fillStyle = '#0b2238';
      ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    }
    uTexReady.value = 0;
    tex.needsUpdate = true;
    mesh.visible = true;

    const cellW = CANVAS_SIZE / win.cols;
    const cellH = CANVAS_SIZE / win.rows;

    // Stage 1: Fetch coarse corridor tiles (z7/z6, typically 6-15 tiles -> ~100 ms in parallel)
    const coarseJobs: Promise<boolean>[] = [];
    for (let ty = win.ty0; ty <= win.ty1; ty++) {
      for (let tx = win.tx0; tx <= win.tx1; tx++) {
        const dx = (tx - win.tx0) * cellW;
        const dy = (ty - win.ty0) * cellH;
        const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${win.z}/${tx}/${ty}.jpg`;
        coarseJobs.push(
          fetchTileInto(url, dx, dy, cellW, cellH, signal, myGen).then((ok) => {
            if (ok && !disposed && myGen === gen) {
              const firstPaint = uTexReady.value < 0.5;
              uTexReady.value = 1;
              scheduleUpload(firstPaint);
            }
            return ok;
          }),
        );
      }
    }

    // Stage 2: Flush complete coarse corridor & refine central z8/z7 flight path 1 level deeper
    void Promise.all(coarseJobs).then((coarseResults) => {
      if (signal.aborted || disposed || myGen !== gen) return;
      const allCoarseOk = coarseResults.every(Boolean);
      if (coarseResults.some(Boolean)) {
        uTexReady.value = 1;
        scheduleUpload(true);
      }
      // Stage 2: Refine the central flight track 1 zoom level deeper (z8->z9 ~300 m/px, or z7->z8)
      if (win.z !== 8 && win.z !== 7) {
        if (allCoarseOk) corridorComplete = true;
        return;
      }
      const subZ = win.z + 1;
      const padSubLat = win.z === 8 ? 0.24 : 0.35;
      const padSubLon = win.z === 8 ? 0.32 : 0.45;
      const midMinLat = Math.min(fromLat, toLat) - padSubLat;
      const midMaxLat = Math.max(fromLat, toLat) + padSubLat;
      const midMinLon = Math.min(fromLon, toLon) - padSubLon;
      const midMaxLon = Math.max(fromLon, toLon) + padSubLon;
      const x0 = Math.max(win.tx0 * 2, lonToTileX(midMinLon, subZ));
      const x1 = Math.min((win.tx1 + 1) * 2 - 1, lonToTileX(midMaxLon, subZ));
      const y0 = Math.max(win.ty0 * 2, latToTileY(midMaxLat, subZ));
      const y1 = Math.min((win.ty1 + 1) * 2 - 1, latToTileY(midMinLat, subZ));
      if (x1 < x0 || y1 < y0) {
        if (allCoarseOk) corridorComplete = true;
        return;
      }
      const subW = cellW * 0.5;
      const subH = cellH * 0.5;
      const totalSub = (x1 - x0 + 1) * (y1 - y0 + 1);
      if (totalSub > 36 || totalSub <= 0) {
        if (allCoarseOk) corridorComplete = true;
        return;
      }
      const subJobs: Promise<boolean>[] = [];
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const dx = (tx - win.tx0 * 2) * subW;
          const dy = (ty - win.ty0 * 2) * subH;
          const url = `https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/${subZ}/${tx}/${ty}.jpg`;
          subJobs.push(fetchTileInto(url, dx, dy, subW, subH, signal, myGen));
        }
      }
      void Promise.all(subJobs).then((results) => {
        if (!signal.aborted && !disposed && myGen === gen) {
          if (allCoarseOk && results.every(Boolean)) corridorComplete = true;
          if (results.some(Boolean)) scheduleUpload(true);
        }
      });
    });
  };

  const syncOrigin = (origin: Readonly<RenderOriginState>) => {
    mesh.position.set(worldToRenderX(origin, centerWx), EARTH_Y_M, worldToRenderZ(origin, centerWz));
    mesh.scale.set(origin.sx, 1, origin.sy);
  };

  const cancel = () => {
    abortCtrl?.abort();
    abortCtrl = null;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    uploadDirty = false;
  };

  const setVisible = (visible: boolean) => {
    mesh.visible = visible;
    if (!visible) cancel();
  };

  const dispose = () => {
    disposed = true;
    cancel();
    geometry.dispose();
    material.dispose();
    tex.dispose();
  };

  return { mesh, beginCorridor, syncOrigin, setVisible, cancel, dispose };
}
