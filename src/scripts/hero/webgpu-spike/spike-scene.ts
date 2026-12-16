import * as THREE from 'three';
import { BundleGroup, MeshBasicNodeMaterial, WebGPURenderer } from 'three/webgpu';
import { uniform, vec3 } from 'three/tsl';
import { createEnv, type Env } from '../env.ts';
import {
  KYOTO,
  directionFrom,
  jstDateFromYMD,
  localSiderealAngle,
  moonPosition,
  sunPosition,
} from '../astro.ts';
import { createLook, lookAt, windowsLit } from '../palette.ts';
import { RADIUS as SKY_RADIUS, buildCelestial, buildSkyDome, moonTint, starlightNightFactor } from '../sky.ts';
import { parseStarCatalog, type StarCatalogBuffers } from '../stars-data.ts';
import {
  loadBinary,
  loadJSON,
  loadTexture,
  type BasinSheet,
  type TerrainMeta,
} from '../data.ts';
import { loadHeightfield, type Heightfield } from '../heightfield.ts';
import { initialNormals } from '../initial-normals.ts';
import { buildTerrain, normalTexture } from '../terrain.ts';
import { loadBuildings, type BoxBuilding, type PolyBuilding } from '../buildings-data.ts';
import { buildCitySteps, buildResidentCity, residentHouseBatch } from '../buildings.ts';
import { buildOcclusion, occlusionFile, occlusionTexture } from '../building-occlusion.ts';
import { loadLines, type LineFeature } from '../lines-data.ts';
import { withoutTunnels } from '../tunnels.ts';
import { createKamoChannel, kamoMask } from '../kamo-channel.ts';
import { buildRoadField } from '../roads.ts';
import { decodeTreeCover } from '../tree-cover.ts';
import { buildWoodlandTextureAsync } from '../woodland-texture.ts';
import type { Woodland } from '../woodland.ts';
import { SHADOW_LAYER, createSunShadow } from '../shadow.ts';
import { createGpuFrameTimer } from '../gpu-timer.ts';
import { finishSteps } from '../task-yield.ts';
import { BUILDINGS_BOX, ORIGIN, toLocal, type Box } from '../geo.ts';
import { VIEWS } from '../views.ts';
import { inflate, json as kansaiJson } from '../../kansai/sources.ts';
import { lonLat, tileXY } from '../../kansai/coordinates.ts';
import { facadeKind } from '../../kansai/city-footprint.ts';
import type { PlacedHouse } from '../panorama-blocks.ts';
import {
  computeSpikeCameraPose,
  parseSpikeConfig,
  resolveRendererBackend,
  summarizeFrameSamples,
  type CameraPose,
  type FrameSampleSummary,
  type ResolvedRendererMode,
  type SpikeConfig,
  type SpikeViewPreset,
} from './spike-config.ts';
import { createTslEnv } from './tsl-env.ts';
import { buildTslCelestial, buildTslSkyDome } from './tsl-sky.ts';
import { buildTslRoadField, buildTslTerrain } from './tsl-terrain.ts';
import {
  createTslDistrictHouseMaterial,
  createTslInstanceBuildingMaterial,
  createTslInstanceDepthMaterial,
  createTslPolyBuildingMaterial,
} from './tsl-buildings.ts';

const RAD = Math.PI / 180;

interface CitySurveyEntry {
  id: string;
  box?: Box;
  buildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] };
}

interface DistrictRecord {
  key: string;
  pitched: boolean;
  houses: PlacedHouse[];
  slots: number[];
}

interface SharedSpikeAssets {
  meta: TerrainMeta;
  hf: Heightfield;
  normalFar: THREE.DataTexture;
  normalNear: THREE.DataTexture;
  regionalNormal?: THREE.DataTexture;
  outerNormal?: THREE.DataTexture;
  aerialWide: THREE.Texture;
  aerialBasin: { texture: THREE.Texture; sheets: BasinSheet[] };
  aerialOuter: THREE.Texture | null;
  woodlandRaster: { texture: THREE.Texture; box: Box };
  coreBuilt: THREE.DataTexture;
  lines: LineFeature[];
  coreBuildings: { boxes: BoxBuilding[]; polys: PolyBuilding[] };
  residentSurveys: CitySurveyEntry[];
  districtRecords: DistrictRecord[];
  starCatalog: StarCatalogBuffers | null;
}

interface LayerVisibility {
  terrain: boolean;
  coreBoxes: boolean;
  steppedRoofs: boolean;
  polys: boolean;
  residentSurveys: boolean;
  regionalDistricts: boolean;
  shadows: boolean;
}

interface PaneRuntime {
  id: string;
  mode: ResolvedRendererMode;
  backendLabel: string;
  gpuAdapter: string;
  compileMs: number;
  firstRenderMs: number;
  setSize(width: number, height: number, dpr: number): void;
  setPose(pose: CameraPose): void;
  setMinutes(minutes: number): void;
  setLayers(layers: LayerVisibility): void;
  renderFrame(elapsedSec: number): {
    cpuSubmitMs: number;
    drawCalls: number;
    triangles: number;
    gpuFrameMs: number | null;
  };
  pollAsyncGpuMs(): Promise<number | null>;
  dispose(): void;
}

type NavigatorWithWebGPU = Navigator & {
  gpu?: {
    requestAdapter(options?: Record<string, unknown>): Promise<unknown>;
  };
};

function clearUploadReleaseCallbacks(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    const geo = mesh.geometry;
    if (!geo || !(geo instanceof THREE.BufferGeometry)) return;
    for (const attr of Object.values(geo.attributes)) {
      const target = attr instanceof THREE.InterleavedBufferAttribute ? attr.data : attr;
      target.onUpload(() => {});
    }
    geo.index?.onUpload(() => {});
  });
}

/**
 * Patch a production ShaderMaterial so direct-to-canvas forward rendering applies the exact same
 * Three.js ACESFilmicToneMapping + SRGBTransfer that NodeMaterial applies on WebGPURenderer.
 */
function patchDirectCanvasToneMapping(root: THREE.Object3D) {
  const patched = new Set<THREE.ShaderMaterial>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh && !(obj instanceof THREE.Points)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!(mat instanceof THREE.ShaderMaterial) || patched.has(mat)) continue;
      patched.add(mat);
      const fs = mat.fragmentShader;
      if (fs.includes('tonemapping_fragment')) continue;
      const lastBrace = fs.lastIndexOf('}');
      if (lastBrace > 0) {
        mat.fragmentShader =
          fs.slice(0, lastBrace) +
          '\n  #include <tonemapping_fragment>\n  #include <colorspace_fragment>\n}\n';
        mat.toneMapped = true;
        mat.needsUpdate = true;
      }
    }
  });
}

async function loadDistrictRecords(
  groundAt: (x: number, z: number) => number,
  maxTiles: number,
): Promise<DistrictRecord[]> {
  try {
    const { tiles, profiled = [] } = await kansaiJson<{
      tiles: Record<string, number>;
      profiled?: string[];
    }>('neighborhoods/index.json');
    const surveySet = new Set(profiled);
    const [tx, ty] = tileXY(ORIGIN.lon, ORIGIN.lat, 12);
    const candidates: { key: string; x: number; y: number; dist: number }[] = [];
    for (let j = -2; j <= 2; j++) {
      for (let i = -2; i <= 2; i++) {
        const ax = Math.floor(tx) + i;
        const ay = Math.floor(ty) + j;
        const key = `${ax}/${ay}`;
        if (!tiles[key]) continue;
        candidates.push({ key, x: ax, y: ay, dist: Math.hypot(ax + 0.5 - tx, ay + 0.5 - ty) });
      }
    }
    candidates.sort((a, b) => a.dist - b.dist);
    const chosen = candidates.slice(0, maxTiles);

    const out: DistrictRecord[] = [];
    await Promise.all(
      chosen.map(async (t) => {
        const res = await fetch(`/kansai/neighborhoods/${t.x}-${t.y}.bin.gz`);
        if (!res.ok) return;
        const bytes = new Uint8Array(await inflate(new Uint8Array(await res.arrayBuffer())));
        const count = tiles[t.key];
        const strideBytes = surveySet.has(t.key) ? 10 : 8;
        if (bytes.length !== count * strideBytes) return;
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const flatHouses: PlacedHouse[] = [];
        const flatSlots: number[] = [];
        const pitchedHouses: PlacedHouse[] = [];
        const pitchedSlots: number[] = [];

        for (let i = 0; i < count; i++) {
          const k = i * strideBytes;
          const u = dv.getUint16(k, true) / 65535;
          const v = dv.getUint16(k + 2, true) / 65535;
          const [lon, lat] = lonLat(t.x + u, t.y + v, 12);
          const { x, z } = toLocal(lat, lon);
          // Skip footprints inside core Kyoto BUILDINGS_BOX where core buildings already render
          if (
            x >= BUILDINGS_BOX[0] + 200 &&
            x <= BUILDINGS_BOX[2] - 200 &&
            z >= BUILDINGS_BOX[1] + 200 &&
            z <= BUILDINGS_BOX[3] - 200
          ) {
            continue;
          }
          const h = bytes[k + 6];
          const w = bytes[k + 4];
          const d = bytes[k + 5];
          const base = groundAt(x, z);
          const kind = strideBytes === 10 ? bytes[k + 8] : facadeKind(false, w * d, h);
          const code = strideBytes === 10 ? bytes[k + 9] : 255;
          const roof = code === 255 ? undefined : { type: (code >> 6) as 0 | 1 | 2, rh: (code & 63) * 0.25 };
          const isPitched = roof ? roof.type > 0 : (kind & 3) === 0;
          const angle = (bytes[k + 7] * Math.PI) / 256;
          const b: BoxBuilding = { x, z, w, d, h, kind, angle, ground: 0, roof };
          const slot = Math.min(15, Math.floor(v * 16)) * 16 + Math.min(15, Math.floor(u * 16));
          const placed: PlacedHouse = { b, y: base, seed: (u * 71.31 + v * 13.17) % 1 };
          if (isPitched) {
            pitchedHouses.push(placed);
            pitchedSlots.push(slot);
          } else {
            flatHouses.push(placed);
            flatSlots.push(slot);
          }
        }
        if (flatHouses.length) out.push({ key: `${t.key}:flat`, pitched: false, houses: flatHouses, slots: flatSlots });
        if (pitchedHouses.length) {
          out.push({ key: `${t.key}:pitched`, pitched: true, houses: pitchedHouses, slots: pitchedSlots });
        }
      }),
    );
    return out;
  } catch (err) {
    console.warn('[spike] Regional district tiles unavailable', err);
    return [];
  }
}

async function loadSharedSpikeAssets(
  qualityTier: 'phone' | 'desktop',
  onStatus: (msg: string) => void,
): Promise<SharedSpikeAssets> {
  const isPhone = qualityTier === 'phone';
  const builtSize = isPhone ? 1024 : 2048;
  const aniso = 8;

  onStatus('Loading Kyoto DEM & building footprints...');
  const metaPromise = loadJSON<TerrainMeta>('terrain.json');
  const coreBuildingsPromise = loadBuildings();
  const coveragePromise = loadBinary(occlusionFile('buildings.bin', builtSize))
    .then((b) => (b.length === builtSize * builtSize ? b : null))
    .catch(() => null);
  const woodlandBytesPromise = loadBinary('woodland.json.gz');
  const treeCoverPromise = loadBinary('tree-cover.bin').then(decodeTreeCover).catch(() => null);
  const starsPromise = loadBinary('stars.bin')
    .then((bytes) => parseStarCatalog(bytes, SKY_RADIUS * 0.9, isPhone ? 3200 : 5000))
    .catch(() => null);
  const regionsIndexPromise = loadJSON<{
    regions: { id: string; box: Box; buildings: { meta: string; file: string } }[];
  }>('regions.json').catch(() => ({ regions: [] }));

  const meta = await metaPromise;
  const waterFiles = [...(meta.arashiyama ? [meta.arashiyama.water.file] : []), 'water-kamo.json.gz'];
  const linesPromise = withoutTunnels(loadLines(waterFiles));
  const hfPromise = loadHeightfield(meta);
  const widePromise = loadTexture(meta.aerialWide.file, aniso);
  const outerPromise = meta.aerialOuter
    ? loadTexture('kansai/basin-mobile.webp', aniso).catch(() => null)
    : Promise.resolve(null);

  const atlas = meta.aerialBasin;
  const variant = atlas ? (isPhone ? atlas.mobile : atlas.compact) : undefined;
  const citySheet: BasinSheet = { id: 'city', box: meta.aerialCity.box, uv: [0, 0, 1, 1] };
  const basinPromise = variant
    ? loadTexture(variant.file, aniso)
        .then((texture) => ({ texture, sheets: variant.sheets }))
        .catch(async () => ({ texture: await loadTexture(meta.aerialCity.file, aniso), sheets: [citySheet] }))
    : loadTexture(meta.aerialCity.file, aniso).then((texture) => ({ texture, sheets: [citySheet] }));

  const [hf, aerialWide, aerialOuter, aerialBasin, coreBuildings, lines, woodlandBytes, treeCover, coverage, starCatalog] =
    await Promise.all([
      hfPromise,
      widePromise,
      outerPromise,
      basinPromise,
      coreBuildingsPromise,
      linesPromise,
      woodlandBytesPromise,
      treeCoverPromise,
      coveragePromise,
      starsPromise,
    ]);

  onStatus('Baking terrain normals, woodland & resident basin surveys...');
  const normalGrids = [meta.far, meta.near];
  if (meta.arashiyama) normalGrids.push(meta.arashiyama.elevation);
  if (meta.outer && meta.aerialOuter) normalGrids.push(meta.outer);

  const woodlandData = JSON.parse(new TextDecoder().decode(woodlandBytes)) as { polygons: Woodland[] };

  const regionsIndex = await regionsIndexPromise;
  const loadSurveyById = async (id: string): Promise<CitySurveyEntry | null> => {
    const reg = regionsIndex.regions.find((r) => r.id === id);
    if (!reg) return null;
    try {
      const b = await loadBuildings(reg.buildings.meta, reg.buildings.file);
      return { id, box: reg.box, buildings: b };
    } catch {
      return null;
    }
  };
  const otokuniPromise = loadBuildings('buildings-otokuni.json', 'buildings-otokuni.bin')
    .then((b): CitySurveyEntry => ({ id: 'otokuni', buildings: b }))
    .catch(() => null);

  const [maps, woodlandRaster, southSurvey, yamashinaSurvey, otokuniSurvey, districtRecords] = await Promise.all([
    initialNormals(hf, normalGrids),
    buildWoodlandTextureAsync(woodlandData.polygons, meta.aerialWide.box, treeCover, 4096),
    loadSurveyById('south'),
    loadSurveyById('yamashina'),
    otokuniPromise,
    loadDistrictRecords((x, z) => hf.height(x, z), isPhone ? 6 : 8),
  ]);

  const normalFar = normalTexture(meta.far, maps[meta.far.file]);
  const normalNear = normalTexture(meta.near, maps[meta.near.file]);
  const regionalNormal = meta.arashiyama ? normalTexture(meta.arashiyama.elevation, maps[meta.arashiyama.elevation.file]) : undefined;
  const outerNormal =
    aerialOuter && meta.outer ? normalTexture(meta.outer, maps[meta.outer.file]) : undefined;

  const coreBuilt = coverage
    ? occlusionTexture(coverage, builtSize)
    : buildOcclusion(coreBuildings, BUILDINGS_BOX, builtSize);

  const residentSurveys = [southSurvey, yamashinaSurvey, otokuniSurvey].filter(
    (s): s is CitySurveyEntry => s !== null,
  );

  return {
    meta,
    hf,
    normalFar,
    normalNear,
    regionalNormal,
    outerNormal,
    aerialWide,
    aerialBasin,
    aerialOuter,
    woodlandRaster,
    coreBuilt,
    lines,
    coreBuildings,
    residentSurveys,
    districtRecords,
    starCatalog,
  };
}

function updateEnvForMinutes(
  env: Env,
  minutes: number,
  elapsedSec: number,
  skyUniforms: {
    uMoonVis: { value: number };
    uMoonIllum: { value: number };
    uMoonTint: { value: THREE.Vector3 };
  },
  setBoost: (b: number) => void,
  setSidereal: (lst: number) => void,
): { directSun: number; exposure: number } {
  const look = createLook();
  const date = jstDateFromYMD(2026, 5, 16, minutes);
  const sun = sunPosition(date);
  const alt = sun.altitude / RAD;
  lookAt(alt, look);

  env.uTime.value = elapsedSec;
  env.uSunDir.value.set(...directionFrom(sun));
  env.uZenith.value.copy(look.zenith);
  env.uMid.value.copy(look.mid);
  env.uHorizon.value.copy(look.horizon);
  env.uGlow.value.copy(look.glow).multiplyScalar(look.glowAmt);

  const directSun = look.sunAmt * THREE.MathUtils.smoothstep(alt, -1.2, 1.2);
  env.uSunLight.value.copy(look.sun).multiplyScalar(directSun);
  env.uSunbreak.value = directSun > 0 ? 0.52 * THREE.MathUtils.smoothstep(alt, 1.5, 16) : 0;
  env.uCloudLight.value.copy(look.cloud).multiplyScalar(look.cloudAmt);
  env.uCity.value = look.city;
  env.uLit.value = windowsLit(minutes);
  env.uClock.value = minutes / 60;
  env.uVenus.value =
    THREE.MathUtils.smoothstep(alt, -8, -2) * (1 - THREE.MathUtils.smoothstep(alt, 1, 5));

  const moon = moonPosition(date);
  env.uMoonDir.value.set(...directionFrom(moon));
  const moonUp = THREE.MathUtils.smoothstep(moon.altitude, -0.02, 0.03);
  const mTint = moonTint(moon.altitude / RAD);
  skyUniforms.uMoonTint.value.set(mTint[0], mTint[1], mTint[2]);
  const dark = look.stars;
  skyUniforms.uMoonVis.value = moonUp * (0.3 + 0.7 * dark);
  skyUniforms.uMoonIllum.value = moon.illumination;
  env.uMoonLight.value
    .setRGB(
      0.5 * (0.4 + 0.6 * mTint[0]),
      0.58 * (0.35 + 0.65 * mTint[1]),
      0.78 * (0.3 + 0.7 * mTint[2]),
    )
    .multiplyScalar(0.07 * moon.illumination * moonUp * dark);

  const moonlight = Math.pow(moon.illumination, 2) * moonUp;
  env.uStars.value = dark * (1.3 - 0.65 * moonlight);
  const starlightNight = starlightNightFactor(alt);
  setBoost(starlightNight);
  setSidereal(localSiderealAngle(date, KYOTO.lon));

  const exposure = look.exposure * (1 + 0.18 * starlightNight);
  return { directSun, exposure };
}

function applyPoseToCamera(camera: THREE.PerspectiveCamera, pose: CameraPose) {
  camera.position.set(pose.eye.x, pose.eye.y, pose.eye.z);
  if (camera.fov !== pose.fovDeg || camera.near !== pose.near) {
    camera.fov = pose.fovDeg;
    camera.near = pose.near;
    camera.updateProjectionMatrix();
  }
  const euler = new THREE.Euler(pose.pitchDeg * RAD, -pose.yawDeg * RAD, -pose.rollDeg * RAD, 'YXZ');
  camera.quaternion.setFromEuler(euler);
  camera.updateMatrixWorld();
}

async function createWebGLPane(
  canvas: HTMLCanvasElement,
  assets: SharedSpikeAssets,
  config: SpikeConfig,
): Promise<PaneRuntime> {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  if (import.meta.env.PROD) renderer.debug.checkShaderErrors = false;

  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpuAdapter = String(
    (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? 'WebGL2',
  );
  const gpuTimer = createGpuFrameTimer(gl);

  const isPhone = config.quality === 'phone';
  const qualityNum = isPhone ? 0.85 : 1.0;
  const env = createEnv();
  env.uBuilt.value = assets.coreBuilt;
  env.uBuiltBox.value.set(...BUILDINGS_BOX);
  env.uBuiltTexel.value = (BUILDINGS_BOX[2] - BUILDINGS_BOX[0]) / assets.coreBuilt.image.width;
  env.uBuiltOn.value = 1;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 20, 150000);

  const sky = buildSkyDome(env);
  const celestial = buildCelestial(env, qualityNum);
  if (assets.starCatalog) celestial.setCatalog(assets.starCatalog);
  scene.add(sky.mesh, celestial.group);

  const shadowSize = isPhone ? 2048 : 3072;
  const shadow = createSunShadow(renderer, scene, env, shadowSize);

  const terrain = buildTerrain(
    env,
    assets.hf,
    VIEWS.shogunzuka.eye,
    {
      aerialWide: assets.aerialWide,
      aerialWideBox: assets.meta.aerialWide.box,
      aerialCity: assets.aerialBasin.texture,
      sheets: assets.aerialBasin.sheets,
      aerialCityBox: assets.meta.aerialCity.box,
      normalFar: assets.normalFar,
      normalFarBox: assets.meta.far.box,
      normalNear: assets.normalNear,
      normalNearBox: assets.meta.near.box,
      regional:
        assets.meta.arashiyama && assets.regionalNormal
          ? { box: assets.meta.arashiyama.box, normal: assets.regionalNormal }
          : undefined,
      outer:
        assets.aerialOuter && assets.meta.outer && assets.outerNormal
          ? { box: assets.meta.outer.box, normal: assets.outerNormal, photo: assets.aerialOuter }
          : undefined,
      // Stay within WebGL2's 16-sampler fragment limit (matching buildTslTerrain which composites basin sheets + wide + outer)
      photos: [],
    },
    isPhone ? 480 : 576,
  );
  const channel = createKamoChannel(assets.lines, (x, z) => assets.hf.height(x, z));
  terrain.setChannel(channel, kamoMask(channel));
  terrain.uniforms.uWoodland.value = assets.woodlandRaster.texture;
  terrain.uniforms.uWoodlandBox.value.set(...assets.woodlandRaster.box);
  terrain.uniforms.uWoodlandOn.value = 1;

  const roadField = buildRoadField(renderer, assets.lines, isPhone ? 2048 : 3072, BUILDINGS_BOX, true);
  terrain.uniforms.uRoads.value = roadField.texture;
  terrain.uniforms.uRoadBox.value.set(...BUILDINGS_BOX);
  terrain.uniforms.uRoadsOn.value = 1;
  clearUploadReleaseCallbacks(terrain.mesh);
  terrain.mesh.traverse((c) => (c as THREE.Mesh).isMesh && c.layers.enable(SHADOW_LAYER));
  scene.add(terrain.mesh);

  // Core Kyoto city (flat, pitched, stepped box houses + extruded polygon outlines)
  const city = finishSteps(
    buildCitySteps(
      env,
      assets.hf,
      assets.coreBuildings,
      () => true,
      qualityNum,
      () => false,
      undefined,
      undefined,
      false,
    ),
  );
  clearUploadReleaseCallbacks(city.group);
  city.group.traverse((c) => (c as THREE.Mesh).isMesh && c.layers.enable(SHADOW_LAYER));
  scene.add(city.group);

  const [instMat, polyMat, stepMat] = city.materials;
  const boxMeshes: { mesh: THREE.Mesh; isStepped: boolean }[] = [];
  const polyMeshes: THREE.Mesh[] = [];
  city.group.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return;
    if (c.material === polyMat) polyMeshes.push(c);
    else if (c.material === instMat || c.material === stepMat) {
      boxMeshes.push({ mesh: c, isStepped: c.material === stepMat });
    }
  });

  // Resident basin surveys (south, yamashina, otokuni)
  const residentGroup = new THREE.Group();
  residentGroup.name = 'resident-basin-surveys';
  for (const survey of assets.residentSurveys) {
    const built = await buildResidentCity(env, assets.hf, survey.buildings, survey.box);
    clearUploadReleaseCallbacks(built.mesh);
    residentGroup.add(built.mesh);
  }
  scene.add(residentGroup);

  // Regional distant neighborhood box houses (residentHouseBatch with uNearby 16x16 mask)
  const regionalGroup = new THREE.Group();
  regionalGroup.name = 'regional-district-houses';
  const activeDetailBox = { value: new THREE.Vector4(...BUILDINGS_BOX) };
  const districtMasks: THREE.DataTexture[] = [];
  for (const rec of assets.districtRecords) {
    const mask = new THREE.DataTexture(new Uint8Array(256), 16, 16, THREE.RedFormat);
    mask.minFilter = THREE.NearestFilter;
    mask.magFilter = THREE.NearestFilter;
    mask.needsUpdate = true;
    districtMasks.push(mask);
    const mesh = await residentHouseBatch(env, rec.houses, rec.pitched, rec.slots, mask, activeDetailBox);
    clearUploadReleaseCallbacks(mesh);
    regionalGroup.add(mesh);
  }
  scene.add(regionalGroup);

  // Match NodeMaterial direct-to-canvas ACESFilmic + sRGB transfer without extra EffectComposer passes
  patchDirectCanvasToneMapping(scene);

  let currentMinutes = config.minutes;
  let currentDirectSun = 1;
  let currentLayers: LayerVisibility = {
    terrain: config.showTerrain,
    coreBoxes: config.showCoreBoxes,
    steppedRoofs: config.showSteppedRoofs,
    polys: config.showPolys,
    residentSurveys: config.showResidentSurveys,
    regionalDistricts: config.showRegionalDistricts,
    shadows: config.shadows,
  };
  let currentPose = computeSpikeCameraPose(config.view, (x, z) => assets.hf.height(x, z), 0);

  const syncEnv = (elapsedSec: number) => {
    const { directSun, exposure } = updateEnvForMinutes(
      env,
      currentMinutes,
      elapsedSec,
      sky.uniforms,
      celestial.setBoost,
      celestial.setSidereal,
    );
    currentDirectSun = directSun;
    renderer.toneMappingExposure = exposure;
  };

  const applyLayerFlags = () => {
    terrain.mesh.visible = currentLayers.terrain;
    residentGroup.visible = currentLayers.residentSurveys;
    regionalGroup.visible = currentLayers.regionalDistricts;
    for (const pm of polyMeshes) pm.visible = currentLayers.polys;

    if (!currentLayers.coreBoxes) {
      for (const bm of boxMeshes) bm.mesh.visible = false;
    } else if (currentLayers.steppedRoofs) {
      // Restore distance-based stepped/far visibility via updateLod without streaming 1-per-frame detail meshes
      city.updateLod({ x: currentPose.eye.x + 0.01, y: currentPose.eye.y, z: currentPose.eye.z }, 0, () => {});
      city.updateLod(currentPose.eye, 0, () => {});
    } else {
      // Force all roof chunks to use pitched 14-tri slope instead of 54-tri stepped stairs
      for (const bm of boxMeshes) bm.mesh.visible = !bm.isStepped;
    }
  };

  syncEnv(0);
  applyPoseToCamera(camera, currentPose);
  applyLayerFlags();

  // Apply the same per-unique-material proxy precompilation on WebGLRenderer for apples-to-apples compileMs
  const tCompile0 = performance.now();
  {
    const proxyScene = new THREE.Scene();
    const seenMats = new Set<THREE.Material>();
    scene.traverseVisible((obj) => {
      if (obj instanceof THREE.Points) {
        const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        if (mat && !seenMats.has(mat)) {
          seenMats.add(mat);
          const pts = new THREE.Points(obj.geometry, mat);
          pts.frustumCulled = false;
          proxyScene.add(pts);
        }
        return;
      }
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!mat || seenMats.has(mat)) return;
      seenMats.add(mat);
      const pm = new THREE.Mesh(obj.geometry, mat);
      pm.frustumCulled = false;
      proxyScene.add(pm);
    });
    if (typeof renderer.compileAsync === 'function') {
      await renderer.compileAsync(proxyScene, camera);
    } else {
      renderer.compile(proxyScene, camera);
    }
  }
  const compileMs = +(performance.now() - tCompile0).toFixed(1);

  if (currentLayers.shadows) shadow.update(env.uSunDir.value, currentDirectSun);
  else env.uShadowOn.value = 0;

  const tFirst0 = performance.now();
  renderer.render(scene, camera);
  const firstRenderMs = +(performance.now() - tFirst0).toFixed(1);

  return {
    id: 'webgl',
    mode: 'webgl',
    backendLabel: 'WebGLRenderer (Production GLSL)',
    gpuAdapter,
    compileMs,
    firstRenderMs,
    setSize(width, height, dpr) {
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
      camera.aspect = Math.max(1, width) / Math.max(1, height);
      camera.updateProjectionMatrix();
      celestial.starUniforms.uDpr.value = dpr;
    },
    setPose(pose) {
      currentPose = pose;
      applyPoseToCamera(camera, pose);
      if (currentLayers.coreBoxes && currentLayers.steppedRoofs) {
        if (city.updateLod(pose.eye, 0, () => {})) shadow.invalidate(false);
      }
    },
    setMinutes(minutes) {
      currentMinutes = minutes;
      syncEnv(env.uTime.value);
      shadow.invalidate(true);
    },
    setLayers(layers) {
      const shadowToggled = layers.shadows !== currentLayers.shadows;
      currentLayers = { ...layers };
      applyLayerFlags();
      if (shadowToggled) shadow.invalidate(true);
    },
    renderFrame(elapsedSec) {
      syncEnv(elapsedSec);
      if (currentLayers.shadows) {
        shadow.update(env.uSunDir.value, currentDirectSun);
      } else {
        env.uShadowOn.value = 0;
      }
      sky.mesh.position.copy(camera.position);
      celestial.group.position.copy(camera.position);

      gpuTimer.begin();
      const t0 = performance.now();
      renderer.render(scene, camera);
      const cpuSubmitMs = performance.now() - t0;
      gpuTimer.end();

      return {
        cpuSubmitMs,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        gpuFrameMs: gpuTimer.gpuMs,
      };
    },
    async pollAsyncGpuMs() {
      return gpuTimer.gpuMs;
    },
    dispose() {
      gpuTimer.dispose();
      roadField.dispose();
      city.dispose();
      for (const m of districtMasks) m.dispose();
      renderer.dispose();
    },
  };
}

async function createWebGPUPane(
  canvas: HTMLCanvasElement,
  assets: SharedSpikeAssets,
  config: SpikeConfig,
  forceWebGLFallback: boolean,
): Promise<PaneRuntime> {
  const renderer = new WebGPURenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    forceWebGL: forceWebGLFallback,
    trackTimestamp: true,
  });
  await renderer.init();

  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.info.autoReset = false;

  // Inspect active backend (WebGPUBackend vs automatic WebGLBackend fallback)
  const backend = (renderer as unknown as {
    backend: {
      isWebGPUBackend?: boolean;
      isWebGLBackend?: boolean;
      gl?: WebGL2RenderingContext;
      device?: { adapterInfo?: Record<string, string> };
      compatibilityMode?: boolean;
    };
  }).backend;

  const isActualWebGLBackend = Boolean(backend.isWebGLBackend);
  const mode: ResolvedRendererMode = isActualWebGLBackend ? 'webgpu-webgl' : 'webgpu';

  let gpuAdapter = isActualWebGLBackend ? 'WebGLBackend (WebGL2)' : 'WebGPUBackend';
  const navGpu = typeof navigator !== 'undefined' ? (navigator as NavigatorWithWebGPU).gpu : undefined;
  if (!isActualWebGLBackend && navGpu) {
    try {
      const adp = await navGpu.requestAdapter({ powerPreference: 'high-performance' });
      const info = (adp as unknown as { info?: { description?: string; vendor?: string; architecture?: string } })?.info;
      if (info) {
        gpuAdapter = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || gpuAdapter;
      }
    } catch {
      // Keep default label
    }
  } else if (isActualWebGLBackend && backend.gl) {
    const dbg = backend.gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) gpuAdapter = String(backend.gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || gpuAdapter);
  }

  const hasTimestampFeature = (() => {
    try {
      return renderer.hasFeature('timestamp-query');
    } catch {
      return false;
    }
  })();

  const isPhone = config.quality === 'phone';
  const qualityNum = isPhone ? 0.85 : 1.0;

  // Orthographic sun shadow target for WebGPURenderer
  const shadowSize = isPhone ? 2048 : 3072;
  const shadowDepth = new THREE.DepthTexture(shadowSize, shadowSize);
  shadowDepth.compareFunction = config.emulateAndroidShadowCompare ? null : THREE.LessEqualCompare;
  shadowDepth.minFilter = THREE.LinearFilter;
  shadowDepth.magFilter = THREE.LinearFilter;
  const shadowTarget = new THREE.RenderTarget(shadowSize, shadowSize, {
    depthTexture: shadowDepth,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const shadowCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 4000);
  shadowCamera.layers.set(SHADOW_LAYER);

  const env = createEnv();
  env.uBuilt.value = assets.coreBuilt;
  env.uBuiltBox.value.set(...BUILDINGS_BOX);
  env.uBuiltTexel.value = (BUILDINGS_BOX[2] - BUILDINGS_BOX[0]) / assets.coreBuilt.image.width;
  env.uBuiltOn.value = 1;
  env.uShadowTexel.value.set(1 / shadowSize, 1 / shadowSize);

  const tenv = createTslEnv(shadowDepth);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 20, 150000);

  const sky = buildTslSkyDome(tenv);
  const celestial = buildTslCelestial(tenv, qualityNum);
  if (assets.starCatalog) celestial.setCatalog(assets.starCatalog);
  scene.add(sky.mesh, celestial.group);

  const terrain = buildTslTerrain(
    tenv,
    assets.hf,
    VIEWS.shogunzuka.eye,
    {
      aerialWide: assets.aerialWide,
      aerialWideBox: assets.meta.aerialWide.box,
      aerialCity: assets.aerialBasin.texture,
      sheets: assets.aerialBasin.sheets,
      aerialCityBox: assets.meta.aerialCity.box,
      normalFar: assets.normalFar,
      normalFarBox: assets.meta.far.box,
      normalNear: assets.normalNear,
      normalNearBox: assets.meta.near.box,
      regional:
        assets.meta.arashiyama && assets.regionalNormal
          ? { box: assets.meta.arashiyama.box, normal: assets.regionalNormal }
          : undefined,
      outer:
        assets.aerialOuter && assets.meta.outer && assets.outerNormal
          ? { box: assets.meta.outer.box, normal: assets.outerNormal, photo: assets.aerialOuter }
          : undefined,
    },
    isPhone ? 480 : 576,
  );
  const channel = createKamoChannel(assets.lines, (x, z) => assets.hf.height(x, z));
  terrain.setChannelMask(kamoMask(channel), channel.box);
  terrain.setWoodland(assets.woodlandRaster.texture, assets.woodlandRaster.box);

  const roadField = buildTslRoadField(renderer, assets.lines, isPhone ? 2048 : 3072, BUILDINGS_BOX);
  terrain.setRoads(roadField.texture, BUILDINGS_BOX);
  clearUploadReleaseCallbacks(terrain.mesh);
  terrain.mesh.traverse((c) => (c as THREE.Mesh).isMesh && c.layers.enable(SHADOW_LAYER));
  scene.add(terrain.mesh);

  // Build identical city geometries via buildings.ts, then swap ShaderMaterials to TSL NodeMaterials
  const city = finishSteps(
    buildCitySteps(
      env,
      assets.hf,
      assets.coreBuildings,
      () => true,
      qualityNum,
      () => false,
      undefined,
      undefined,
      false,
    ),
  );
  clearUploadReleaseCallbacks(city.group);

  const [origInstMat, origPolyMat, origStepMat, origDetailMat] = city.materials;
  const tslInstMat = createTslInstanceBuildingMaterial(tenv, { stepped: false });
  const tslStepMat = createTslInstanceBuildingMaterial(tenv, { stepped: true });
  const tslPolyMat = createTslPolyBuildingMaterial(tenv);
  const tslInstDepth = createTslInstanceDepthMaterial({ stepped: false });
  const tslStepDepth = createTslInstanceDepthMaterial({ stepped: true });
  const tslPolyDepth = new MeshBasicNodeMaterial();
  tslPolyDepth.colorNode = vec3(1.0);
  tslPolyDepth.toneMapped = false;

  const boxMeshes: { mesh: THREE.Mesh; isStepped: boolean }[] = [];
  const polyMeshes: THREE.Mesh[] = [];
  const glslToDispose = new Set<THREE.Material>([origInstMat, origPolyMat, origStepMat, origDetailMat]);

  city.group.traverse((c) => {
    if (!(c instanceof THREE.Mesh)) return;
    c.layers.enable(SHADOW_LAYER);
    if (c.userData.depthMaterial instanceof THREE.Material) {
      glslToDispose.add(c.userData.depthMaterial);
      delete c.userData.depthMaterial;
    }
    if (c.material === origPolyMat) {
      c.material = tslPolyMat;
      c.userData.tslDepthMaterial = tslPolyDepth;
      polyMeshes.push(c);
    } else if (c.material === origStepMat) {
      c.material = tslStepMat;
      c.userData.tslDepthMaterial = tslStepDepth;
      boxMeshes.push({ mesh: c, isStepped: true });
    } else if (c.material === origInstMat) {
      c.material = tslInstMat;
      c.userData.tslDepthMaterial = tslInstDepth;
      boxMeshes.push({ mesh: c, isStepped: false });
    }
  });

  // Resident basin surveys (south, yamashina, otokuni)
  const residentContainer: THREE.Group = config.useBundle ? new BundleGroup() : new THREE.Group();
  residentContainer.name = 'tsl-resident-basin-surveys';
  const residentMaterials: MeshBasicNodeMaterial[] = [];
  for (const survey of assets.residentSurveys) {
    const built = await buildResidentCity(env, assets.hf, survey.buildings, survey.box);
    clearUploadReleaseCallbacks(built.mesh);
    const detailU = survey.box ? uniform(new THREE.Vector4(0, 0, 0, 0)) : undefined;
    const rInst = createTslInstanceBuildingMaterial(tenv, { regionalOverviewDetailBox: detailU });
    const rPoly = createTslPolyBuildingMaterial(tenv, detailU);
    residentMaterials.push(rInst, rPoly);
    built.mesh.traverse((c) => {
      if (!(c instanceof THREE.Mesh)) return;
      if (c.material instanceof THREE.Material) glslToDispose.add(c.material);
      c.material = c.geometry instanceof THREE.InstancedBufferGeometry ? rInst : rPoly;
    });
    residentContainer.add(built.mesh);
  }

  // Regional distant neighborhood box houses (residentHouseBatch with uNearby)
  const regionalContainer: THREE.Group = config.useBundle ? new BundleGroup() : new THREE.Group();
  regionalContainer.name = 'tsl-regional-district-houses';
  const activeDetailBox = { value: new THREE.Vector4(...BUILDINGS_BOX) };
  const tslDetailBoxU = uniform(new THREE.Vector4(...BUILDINGS_BOX));
  const districtMasks: THREE.DataTexture[] = [];
  const districtMats: MeshBasicNodeMaterial[] = [];
  for (const rec of assets.districtRecords) {
    const mask = new THREE.DataTexture(new Uint8Array(256), 16, 16, THREE.RedFormat);
    mask.minFilter = THREE.NearestFilter;
    mask.magFilter = THREE.NearestFilter;
    mask.needsUpdate = true;
    districtMasks.push(mask);
    const mesh = await residentHouseBatch(env, rec.houses, rec.pitched, rec.slots, mask, activeDetailBox);
    clearUploadReleaseCallbacks(mesh);
    if (mesh.material instanceof THREE.Material) glslToDispose.add(mesh.material);
    const tslDistMat = createTslDistrictHouseMaterial(tenv, mask, tslDetailBoxU);
    districtMats.push(tslDistMat);
    (mesh as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material = tslDistMat;
    regionalContainer.add(mesh);
  }

  for (const m of glslToDispose) m.dispose();

  const cityRoot: THREE.Group = config.useBundle ? new BundleGroup() : new THREE.Group();
  cityRoot.add(city.group);
  scene.add(cityRoot, residentContainer, regionalContainer);

  // Sun shadow pass helper for WebGPURenderer
  const shadowRegion = new THREE.Box3(new THREE.Vector3(-7500, 0, -6000), new THREE.Vector3(3200, 450, 6000));
  const shadowCenter = new THREE.Vector3();
  const shadowCorner = new THREE.Vector3();
  const shadowDir = new THREE.Vector3();
  let shadowDirty = true;
  const lastShadowSun = new THREE.Vector3(0, -1, 0);

  const renderSunShadow = (sunDir: THREE.Vector3, directSun: number) => {
    env.uShadowOn.value = directSun > 0 ? 1 : 0;
    if (directSun <= 0) {
      shadowDirty = true;
      return;
    }
    if (!shadowDirty && lastShadowSun.dot(sunDir) > Math.cos(0.002)) return;
    shadowDirty = false;
    lastShadowSun.copy(sunDir);

    shadowRegion.getCenter(shadowCenter);
    shadowDir.copy(sunDir);
    if (shadowDir.y < 0.018) {
      const hLen = Math.hypot(shadowDir.x, shadowDir.z) || 1;
      const clampedH = Math.sqrt(1 - 0.018 * 0.018);
      shadowDir.set((shadowDir.x / hLen) * clampedH, 0.018, (shadowDir.z / hLen) * clampedH);
    }
    shadowCamera.position.copy(shadowCenter).addScaledVector(shadowDir, 20000);
    shadowCamera.up.set(0, 1, 0);
    if (Math.abs(shadowDir.y) > 0.98) shadowCamera.up.set(0, 0, -1);
    shadowCamera.lookAt(shadowCenter);
    shadowCamera.updateMatrixWorld();
    shadowCamera.coordinateSystem = renderer.coordinateSystem;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < 8; i++) {
      shadowCorner.set(
        i & 1 ? shadowRegion.max.x : shadowRegion.min.x,
        i & 2 ? shadowRegion.max.y : shadowRegion.min.y,
        i & 4 ? shadowRegion.max.z : shadowRegion.min.z,
      );
      shadowCorner.applyMatrix4(shadowCamera.matrixWorldInverse);
      minX = Math.min(minX, shadowCorner.x); maxX = Math.max(maxX, shadowCorner.x);
      minY = Math.min(minY, shadowCorner.y); maxY = Math.max(maxY, shadowCorner.y);
      minZ = Math.min(minZ, shadowCorner.z); maxZ = Math.max(maxZ, shadowCorner.z);
    }
    shadowCamera.left = minX;
    shadowCamera.right = maxX;
    shadowCamera.bottom = minY;
    shadowCamera.top = maxY;
    shadowCamera.near = Math.max(1, -maxZ - 16000);
    shadowCamera.far = -minZ + 50;
    shadowCamera.updateProjectionMatrix();

    env.uShadowMatrix.value.multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse);
    env.uShadowWorld.value = Math.max(maxX - minX, maxY - minY) / shadowSize;
    const grazing = 1 + 2.5 * Math.max(0, 1 - shadowDir.y / 0.12);
    env.uShadowBias.value = (1.5 * grazing) / (shadowCamera.far - shadowCamera.near);

    const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    scene.traverseVisible((node) => {
      const m = node as THREE.Mesh;
      if (m.isMesh && node.layers.isEnabled(SHADOW_LAYER)) {
        swapped.push([m, m.material]);
        m.material = (node.userData.tslDepthMaterial as THREE.Material | undefined) ?? tslPolyDepth;
      }
    });

    const prevTarget = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(shadowTarget);
      renderer.render(scene, shadowCamera);
    } finally {
      for (const [m, orig] of swapped) m.material = orig;
      renderer.setRenderTarget(prevTarget);
    }
  };

  let currentMinutes = config.minutes;
  let currentDirectSun = 1;
  let currentLayers: LayerVisibility = {
    terrain: config.showTerrain,
    coreBoxes: config.showCoreBoxes,
    steppedRoofs: config.showSteppedRoofs,
    polys: config.showPolys,
    residentSurveys: config.showResidentSurveys,
    regionalDistricts: config.showRegionalDistricts,
    shadows: config.shadows,
  };
  let currentPose = computeSpikeCameraPose(config.view, (x, z) => assets.hf.height(x, z), 0);

  const isWebGPUClip = renderer.coordinateSystem === THREE.WebGPUCoordinateSystem;

  const syncEnv = (elapsedSec: number) => {
    const { directSun, exposure } = updateEnvForMinutes(
      env,
      currentMinutes,
      elapsedSec,
      sky.uniforms,
      celestial.setBoost,
      celestial.setSidereal,
    );
    currentDirectSun = directSun;
    renderer.toneMappingExposure = exposure;
    tenv.syncFromEnv(env, isWebGPUClip);
  };

  const markBundlesDirty = () => {
    if (!config.useBundle) return;
    for (const g of [cityRoot, residentContainer, regionalContainer]) {
      if ((g as BundleGroup).isBundleGroup) (g as BundleGroup).needsUpdate = true;
    }
  };

  const applyLayerFlags = () => {
    terrain.mesh.visible = currentLayers.terrain;
    residentContainer.visible = currentLayers.residentSurveys;
    regionalContainer.visible = currentLayers.regionalDistricts;
    for (const pm of polyMeshes) pm.visible = currentLayers.polys;

    if (!currentLayers.coreBoxes) {
      for (const bm of boxMeshes) bm.mesh.visible = false;
    } else if (currentLayers.steppedRoofs) {
      city.updateLod({ x: currentPose.eye.x + 0.01, y: currentPose.eye.y, z: currentPose.eye.z }, 0, () => {});
      city.updateLod(currentPose.eye, 0, () => {});
    } else {
      for (const bm of boxMeshes) bm.mesh.visible = !bm.isStepped;
    }
    markBundlesDirty();
  };

  syncEnv(0);
  applyPoseToCamera(camera, currentPose);
  applyLayerFlags();

  if (currentLayers.shadows) {
    renderSunShadow(env.uSunDir.value, currentDirectSun);
  } else {
    env.uShadowOn.value = 0;
  }
  tenv.syncFromEnv(env, isWebGPUClip);

  // Precompile one representative RenderObject per unique material instead of calling compileAsync(scene)
  // on 400+ chunk meshes (three@0.186.0 Renderer.compileAsync awaits yieldToMain() sequentially per mesh!).
  const tCompile0 = performance.now();
  {
    const proxyScene = new THREE.Scene();
    const seenMats = new Set<THREE.Material>();
    scene.traverseVisible((obj) => {
      if (obj instanceof THREE.Sprite) {
        if (!seenMats.has(obj.material)) {
          seenMats.add(obj.material);
          const sp = new THREE.Sprite(obj.material);
          sp.count = 1;
          sp.frustumCulled = false;
          proxyScene.add(sp);
        }
        return;
      }
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!mat || seenMats.has(mat)) return;
      seenMats.add(mat);
      const pm = new THREE.Mesh(obj.geometry, mat);
      pm.frustumCulled = false;
      proxyScene.add(pm);
    });
    await renderer.compileAsync(proxyScene, camera);
  }
  const compileMs = +(performance.now() - tCompile0).toFixed(1);

  renderer.info.reset();
  const tFirst0 = performance.now();
  renderer.render(scene, camera);
  const firstRenderMs = +(performance.now() - tFirst0).toFixed(1);

  let latestAsyncGpuMs: number | null = null;
  let resolvingTimestamp = false;

  const backendDesc = isActualWebGLBackend
    ? 'WebGPURenderer (WebGL2 Fallback Backend, TSL->GLSL)'
    : `WebGPURenderer (WebGPU Backend, TSL->WGSL${config.useBundle ? ' + BundleGroup' : ''})`;

  return {
    id: forceWebGLFallback ? 'webgpu-webgl' : 'webgpu',
    mode,
    backendLabel: backendDesc,
    gpuAdapter,
    compileMs,
    firstRenderMs,
    setSize(width, height, dpr) {
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
      camera.aspect = Math.max(1, width) / Math.max(1, height);
      camera.updateProjectionMatrix();
      celestial.starUniforms.uDpr.value = dpr;
    },
    setPose(pose) {
      currentPose = pose;
      applyPoseToCamera(camera, pose);
      if (currentLayers.coreBoxes && currentLayers.steppedRoofs) {
        if (city.updateLod(pose.eye, 0, () => {})) {
          shadowDirty = true;
          markBundlesDirty();
        }
      }
    },
    setMinutes(minutes) {
      currentMinutes = minutes;
      shadowDirty = true;
      syncEnv(env.uTime.value);
    },
    setLayers(layers) {
      const shadowToggled = layers.shadows !== currentLayers.shadows;
      currentLayers = { ...layers };
      applyLayerFlags();
      if (shadowToggled) shadowDirty = true;
    },
    renderFrame(elapsedSec) {
      syncEnv(elapsedSec);
      if (currentLayers.shadows) {
        renderSunShadow(env.uSunDir.value, currentDirectSun);
        tenv.syncFromEnv(env, isWebGPUClip);
      } else {
        env.uShadowOn.value = 0;
        tenv.u.uShadowOn.value = 0;
      }
      sky.mesh.position.copy(camera.position);
      celestial.group.position.copy(camera.position);

      renderer.info.reset();
      const t0 = performance.now();
      renderer.render(scene, camera);
      const cpuSubmitMs = performance.now() - t0;

      if (hasTimestampFeature && !resolvingTimestamp) {
        resolvingTimestamp = true;
        renderer
          .resolveTimestampsAsync(THREE.TimestampQuery.RENDER)
          .then((ms) => {
            if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms < 500) {
              latestAsyncGpuMs = latestAsyncGpuMs === null ? ms : latestAsyncGpuMs * 0.8 + ms * 0.2;
            }
          })
          .catch(() => {})
          .finally(() => {
            resolvingTimestamp = false;
          });
      }

      return {
        cpuSubmitMs,
        drawCalls: renderer.info.render.drawCalls,
        triangles: renderer.info.render.triangles,
        gpuFrameMs: latestAsyncGpuMs,
      };
    },
    async pollAsyncGpuMs() {
      if (hasTimestampFeature && !resolvingTimestamp) {
        try {
          const ms = await renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER);
          if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms < 500) {
            latestAsyncGpuMs = ms;
          }
        } catch {
          // Ignore
        }
      }
      return latestAsyncGpuMs;
    },
    dispose() {
      shadowTarget.dispose();
      shadowDepth.dispose();
      roadField.dispose();
      terrain.dispose();
      tenv.dispose();
      for (const m of [tslInstMat, tslStepMat, tslPolyMat, tslInstDepth, tslStepDepth, tslPolyDepth, ...residentMaterials, ...districtMats]) {
        m.dispose();
      }
      for (const m of districtMasks) m.dispose();
      renderer.dispose();
    },
  };
}

export interface SpikeAutomationApi {
  ready: boolean;
  config: SpikeConfig;
  fellBack: boolean;
  fallbackReason: string | null;
  loadSec: number;
  panes: {
    id: string;
    mode: ResolvedRendererMode;
    backendLabel: string;
    gpuAdapter: string;
    compileMs: number;
    firstRenderMs: number;
  }[];
  datasetCounts: {
    coreBoxes: number;
    corePolys: number;
    residentSurveys: number;
    residentSurveyBoxes: number;
    districtBatches: number;
    districtHouses: number;
  };
  setView(preset: SpikeViewPreset, elapsedSec?: number): void;
  setMinutes(minutes: number): void;
  setLayers(partial: Partial<LayerVisibility>): void;
  getLayers(): LayerVisibility;
  sample(durationMs?: number): Promise<Record<string, FrameSampleSummary>>;
}

declare global {
  interface Window {
    __SPIKE?: SpikeAutomationApi;
  }
}

export async function mountWebGPUSpike() {
  const tStart = performance.now();
  const coarse = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)').matches : false;
  const config = parseSpikeConfig(location.search, coarse);

  const statusEl = document.getElementById('spike-status');
  const hudBodyEl = document.getElementById('spike-telemetry');
  const benchOutEl = document.getElementById('spike-bench-out');
  const stageSingle = document.getElementById('spike-stage-single');
  const stageSplit = document.getElementById('spike-stage-split');
  const canvasSingle = document.getElementById('spike-canvas-single') as HTMLCanvasElement | null;
  const canvasLeft = document.getElementById('spike-canvas-left') as HTMLCanvasElement | null;
  const canvasRight = document.getElementById('spike-canvas-right') as HTMLCanvasElement | null;

  const setStatus = (msg: string) => {
    if (statusEl) statusEl.textContent = msg;
  };

  if (!canvasSingle || !canvasLeft || !canvasRight || !stageSingle || !stageSplit) return;

  // Probe WebGPU adapter + WebGL2 availability
  let hasWebGPUAdapter = false;
  const navGpu = typeof navigator !== 'undefined' ? (navigator as NavigatorWithWebGPU).gpu : undefined;
  if (navGpu) {
    try {
      const adapter = await navGpu.requestAdapter({
        powerPreference: 'high-performance',
        featureLevel: 'compatibility',
      });
      hasWebGPUAdapter = adapter !== null;
    } catch {
      try {
        const adapter = await navGpu.requestAdapter();
        hasWebGPUAdapter = adapter !== null;
      } catch {
        hasWebGPUAdapter = false;
      }
    }
  }
  const probeCanvas = document.createElement('canvas');
  const hasWebGL2 = Boolean(probeCanvas.getContext('webgl2'));

  const resolved = resolveRendererBackend(config.requestedRenderer, { hasWebGPUAdapter, hasWebGL2 });

  const assets = await loadSharedSpikeAssets(config.quality, setStatus);
  const panes: PaneRuntime[] = [];
  let fellBack = resolved.fellBack;
  let fallbackReason = resolved.reason;

  if (config.compare === 'split') {
    stageSingle.hidden = true;
    stageSplit.hidden = false;
    setStatus('Compiling WebGL2 (left) + WebGPU TSL (right) shaders...');
    const leftPane = await createWebGLPane(canvasLeft, assets, config);
    panes.push(leftPane);
    if (hasWebGPUAdapter) {
      try {
        const rightPane = await createWebGPUPane(canvasRight, assets, config, false);
        panes.push(rightPane);
      } catch (err) {
        fellBack = true;
        fallbackReason = `WebGPU init failed (${String(err)}); right pane running WebGPURenderer WebGL2 fallback`;
        const fresh = canvasRight.cloneNode(false) as HTMLCanvasElement;
        canvasRight.replaceWith(fresh);
        panes.push(await createWebGPUPane(fresh, assets, config, true));
      }
    } else {
      fellBack = true;
      fallbackReason = 'WebGPU unavailable; right pane running WebGPURenderer WebGL2 fallback';
      panes.push(await createWebGPUPane(canvasRight, assets, config, true));
    }
  } else {
    stageSingle.hidden = false;
    stageSplit.hidden = true;
    setStatus(`Compiling ${resolved.mode} shaders...`);
    if (resolved.mode === 'webgl') {
      panes.push(await createWebGLPane(canvasSingle, assets, config));
    } else if (resolved.mode === 'webgpu-webgl') {
      panes.push(await createWebGPUPane(canvasSingle, assets, config, true));
    } else {
      try {
        panes.push(await createWebGPUPane(canvasSingle, assets, config, false));
      } catch (err) {
        fellBack = true;
        fallbackReason = `WebGPURenderer init failed (${String(err)}); fell back to production WebGL2`;
        const fresh = canvasSingle.cloneNode(false) as HTMLCanvasElement;
        canvasSingle.replaceWith(fresh);
        panes.push(await createWebGLPane(fresh, assets, config));
      }
    }
  }

  let activeView: SpikeViewPreset = config.view;
  let yawOffsetDeg = 0;
  let pitchOffsetDeg = 0;
  let layers: LayerVisibility = {
    terrain: config.showTerrain,
    coreBoxes: config.showCoreBoxes,
    steppedRoofs: config.showSteppedRoofs,
    polys: config.showPolys,
    residentSurveys: config.showResidentSurveys,
    regionalDistricts: config.showRegionalDistricts,
    shadows: config.shadows,
  };

  const fitSize = () => {
    const maxDpr = config.quality === 'phone' ? 2.0 : 2.0;
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    if (config.compare === 'split') {
      const halfW = Math.max(2, Math.floor(window.innerWidth / 2));
      const h = Math.max(2, window.innerHeight);
      for (const p of panes) p.setSize(halfW, h, dpr);
    } else {
      const w = Math.max(2, window.innerWidth);
      const h = Math.max(2, window.innerHeight);
      for (const p of panes) p.setSize(w, h, dpr);
    }
  };
  fitSize();
  window.addEventListener('resize', fitSize);

  // Touch / pointer drag look around
  const viewportEl = document.getElementById('spike-viewport');
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  viewportEl?.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('#spike-hud')) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    yawOffsetDeg -= dx * 0.16;
    pitchOffsetDeg = THREE.MathUtils.clamp(pitchOffsetDeg - dy * 0.14, -45, 35);
  });
  window.addEventListener('pointerup', () => {
    dragging = false;
  });

  const groundAt = (x: number, z: number) => assets.hf.height(x, z);
  const updatePose = (elapsedSec: number) => {
    const base = computeSpikeCameraPose(activeView, groundAt, elapsedSec);
    const pose: CameraPose = {
      ...base,
      yawDeg: base.yawDeg + yawOffsetDeg,
      pitchDeg: THREE.MathUtils.clamp(base.pitchDeg + pitchOffsetDeg, -75, 45),
    };
    for (const p of panes) p.setPose(pose);
  };

  let clockStart = performance.now();
  let lastFrameAt = clockStart;
  let smoothFps = 60;
  let latestMetrics: Record<string, { cpuSubmitMs: number; drawCalls: number; triangles: number; gpuFrameMs: number | null }> = {};

  interface ActiveSampler {
    endAt: number;
    t0: number;
    deltas: number[];
    perPane: Record<string, { cpus: number[]; gpus: number[]; callsSum: number; trisSum: number; count: number }>;
    resolve: (res: Record<string, FrameSampleSummary>) => void;
  }
  let activeSampler: ActiveSampler | null = null;
  let fixedTimeOverrideSec: number | null = null;

  const loadSec = +((performance.now() - tStart) / 1000).toFixed(2);
  setStatus(
    fellBack && fallbackReason
      ? `Ready (${loadSec}s) — Fallback: ${fallbackReason}`
      : `Ready in ${loadSec}s`,
  );

  let hudTick = 0;
  const tick = (now: number) => {
    const dtMs = now - lastFrameAt;
    lastFrameAt = now;
    if (dtMs > 0 && dtMs < 1000) {
      const instFps = 1000 / dtMs;
      smoothFps = smoothFps * 0.9 + instFps * 0.1;
    }
    const elapsedSec = fixedTimeOverrideSec ?? (now - clockStart) / 1000;
    updatePose(elapsedSec);

    for (const p of panes) {
      const m = p.renderFrame(elapsedSec);
      latestMetrics[p.id] = m;
      if (activeSampler) {
        const rec = activeSampler.perPane[p.id];
        rec.cpus.push(m.cpuSubmitMs);
        if (m.gpuFrameMs !== null) rec.gpus.push(m.gpuFrameMs);
        rec.callsSum += m.drawCalls;
        rec.trisSum += m.triangles;
        rec.count++;
      }
    }

    if (activeSampler) {
      activeSampler.deltas.push(dtMs);
      if (now >= activeSampler.endAt) {
        const done = activeSampler;
        activeSampler = null;
        // Skip first delta in case sample() started mid-frame
        const cleanDeltas = done.deltas.length > 2 ? done.deltas.slice(1) : done.deltas;
        const totalDur = now - done.t0;
        const summaries: Record<string, FrameSampleSummary> = {};
        for (const p of panes) {
          const rec = done.perPane[p.id];
          summaries[p.id] = summarizeFrameSamples({
            frameDeltasMs: cleanDeltas,
            cpuSubmitMs: rec.cpus,
            gpuFrameMs: rec.gpus,
            totalDurationMs: totalDur,
            callsPerFrame: rec.count ? rec.callsSum / rec.count : 0,
            trisPerFrame: rec.count ? rec.trisSum / rec.count : 0,
          });
        }
        done.resolve(summaries);
      }
    }

    if (hudBodyEl && ++hudTick % 12 === 0) {
      const lines = panes.map((p) => {
        const m = latestMetrics[p.id];
        const gpuStr = m?.gpuFrameMs != null ? `${m.gpuFrameMs.toFixed(2)} ms` : 'n/a';
        const trisM = m ? (m.triangles / 1e6).toFixed(2) : '0';
        return `[${p.id}] ${p.backendLabel}\n  GPU: ${p.gpuAdapter}\n  Compile: ${p.compileMs} ms | 1st draw: ${p.firstRenderMs} ms\n  FPS: ${smoothFps.toFixed(1)} | CPU submit: ${(m?.cpuSubmitMs ?? 0).toFixed(2)} ms | GPU: ${gpuStr}\n  Draws: ${m?.drawCalls ?? 0} | Tris: ${trisM}M`;
      });
      hudBodyEl.textContent = lines.join('\n\n');
    }

    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const api: SpikeAutomationApi = {
    ready: true,
    config,
    fellBack,
    fallbackReason,
    loadSec,
    panes: panes.map((p) => ({
      id: p.id,
      mode: p.mode,
      backendLabel: p.backendLabel,
      gpuAdapter: p.gpuAdapter,
      compileMs: p.compileMs,
      firstRenderMs: p.firstRenderMs,
    })),
    datasetCounts: {
      coreBoxes: assets.coreBuildings.boxes.length,
      corePolys: assets.coreBuildings.polys.length,
      residentSurveys: assets.residentSurveys.length,
      residentSurveyBoxes: assets.residentSurveys.reduce((s, r) => s + r.buildings.boxes.length, 0),
      districtBatches: assets.districtRecords.length,
      districtHouses: assets.districtRecords.reduce((s, r) => s + r.houses.length, 0),
    },
    setView(preset, elapsedOverride) {
      activeView = preset;
      yawOffsetDeg = 0;
      pitchOffsetDeg = 0;
      fixedTimeOverrideSec = typeof elapsedOverride === 'number' ? elapsedOverride : null;
      if (fixedTimeOverrideSec === null) clockStart = performance.now();
      updatePose(fixedTimeOverrideSec ?? 0);
    },
    setMinutes(minutes) {
      for (const p of panes) p.setMinutes(minutes);
    },
    setLayers(partial) {
      layers = { ...layers, ...partial };
      for (const p of panes) p.setLayers(layers);
    },
    getLayers() {
      return { ...layers };
    },
    sample(durationMs = 6000) {
      return new Promise<Record<string, FrameSampleSummary>>((resolve) => {
        const perPane: ActiveSampler['perPane'] = {};
        for (const p of panes) {
          perPane[p.id] = { cpus: [], gpus: [], callsSum: 0, trisSum: 0, count: 0 };
        }
        const now = performance.now();
        activeSampler = {
          t0: now,
          endAt: now + durationMs,
          deltas: [],
          perPane,
          resolve,
        };
      });
    },
  };

  window.__SPIKE = api;
  document.dispatchEvent(new CustomEvent('spike:ready'));

  // Wire up interactive HUD controls for real-phone testing
  const navWithParams = (patch: Record<string, string | null>) => {
    const u = new URL(location.href);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) u.searchParams.delete(k);
      else u.searchParams.set(k, v);
    }
    location.href = u.toString();
  };

  document.querySelectorAll<HTMLButtonElement>('[data-spike-renderer]').forEach((btn) => {
    const r = btn.dataset.spikeRenderer!;
    const isSplit = r === 'split';
    const active = isSplit
      ? config.compare === 'split'
      : config.compare === 'single' && config.requestedRenderer === r;
    btn.classList.toggle('is-active', active);
    btn.addEventListener('click', () => {
      if (isSplit) navWithParams({ compare: 'split', renderer: 'webgpu' });
      else navWithParams({ compare: null, renderer: r });
    });
  });

  const bundleBtn = document.querySelector<HTMLButtonElement>('[data-spike-bundle]');
  if (bundleBtn) {
    bundleBtn.classList.toggle('is-active', config.useBundle);
    bundleBtn.addEventListener('click', () => {
      navWithParams({ bundle: config.useBundle ? '0' : '1' });
    });
  }

  const syncViewBtns = () => {
    document.querySelectorAll<HTMLButtonElement>('[data-spike-view]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.spikeView === activeView);
    });
  };
  syncViewBtns();
  document.querySelectorAll<HTMLButtonElement>('[data-spike-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      api.setView(btn.dataset.spikeView as SpikeViewPreset);
      syncViewBtns();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-spike-time]').forEach((btn) => {
    btn.addEventListener('click', () => {
      api.setMinutes(Number(btn.dataset.spikeTime));
      document.querySelectorAll<HTMLButtonElement>('[data-spike-time]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
    });
  });

  const syncLayerBtns = () => {
    document.querySelectorAll<HTMLButtonElement>('[data-spike-layer]').forEach((btn) => {
      const k = btn.dataset.spikeLayer as keyof LayerVisibility;
      btn.classList.toggle('is-active', layers[k]);
    });
  };
  syncLayerBtns();
  document.querySelectorAll<HTMLButtonElement>('[data-spike-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.spikeLayer as keyof LayerVisibility;
      api.setLayers({ [k]: !layers[k] });
      syncLayerBtns();
    });
  });

  const sampleBtn = document.getElementById('spike-run-sample') as HTMLButtonElement | null;
  sampleBtn?.addEventListener('click', async () => {
    sampleBtn.disabled = true;
    sampleBtn.textContent = 'Sampling 6s...';
    if (benchOutEl) benchOutEl.textContent = 'Measuring 6.0 s steady window...';
    try {
      const res = await api.sample(6000);
      if (benchOutEl) {
        benchOutEl.textContent = Object.entries(res)
          .map(
            ([id, s]) =>
              `[${id}] ${s.fps} fps | frame p50 ${s.p50Ms} ms, p95 ${s.p95Ms} ms, worst ${s.worstMs} ms | CPU p50 ${s.cpuP50Ms} ms | GPU p50 ${s.gpuP50Ms ?? 'n/a'} ms | ${s.calls} draws, ${(s.tris / 1e6).toFixed(2)}M tris`,
          )
          .join('\n');
      }
    } finally {
      sampleBtn.disabled = false;
      sampleBtn.textContent = 'Measure 6s';
    }
  });

  const collapseBtn = document.getElementById('spike-hud-toggle');
  const hudEl = document.getElementById('spike-hud');
  collapseBtn?.addEventListener('click', () => {
    hudEl?.classList.toggle('is-collapsed');
  });
}
