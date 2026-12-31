import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env.ts';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';

/**
 * Unified atmospheric, weather and night-lighting shader pipeline for surveyed and modelled
 * landmarks across Kyoto, Kansai and Expo 2025 Yumeshima.
 *
 * A building at night is not one lamp. Rooms behind its glazing are lit or dark by the hours its
 * users keep, floodlights wash the foot of its walls, and its roofs, gardens and water stay dark.
 * Each landmark names the hours it keeps and how it is lit; each of its materials is read as
 * glazing, wall or dark surface from the material name in the model.
 */

/** Whose hours the rooms keep: homes and hotels, offices, or museums and halls that close at dusk. */
export type RoomSchedule = 'home' | 'office' | 'hall';

export interface NightLook {
  /** Rooms behind glazing: the share lit at the busiest hour, and whose hours they keep. */
  rooms?: { share: number; schedule: RoomSchedule };
  /** Floodlights at the foot of the walls: strength, colour and how high the wash climbs (m). */
  flood?: { strength: number; color: number; reach: number };
  /** A structure lit all over by its own lamps, like Kobe Port Tower's LED lattice. */
  glow?: { strength: number; color: number };
}

export interface LandmarkShaderOptions {
  /** Landmark identifier used to look up night schedule / floodlights (defaults to generic flood). */
  id?: string;
  /** Ground elevation under the landmark (m ASL), where floodlights stand. */
  groundY?: number;
  /** Override material side (e.g. THREE.DoubleSide for thin Expo canopies & Grand Ring lattice). */
  side?: THREE.Side;
  /** Override whether vertex colors are enabled (must only be true when geometry has `color`). */
  hasVertexColors?: boolean;
  /** Optional texture anisotropy applied to owned base-color maps. */
  anisotropy?: number;
  /** Scale for procedural landmarkNight() emission (defaults to 1). */
  landmarkNight?: number;
  /** When true, zero out source `emissive` / `emissiveMap` (used to replace flat legacy GLB glow). */
  stripSourceEmissive?: boolean;
  /** Pre-computed look / seed override (used internally by prepareLandmarkNight). */
  look?: NightLook;
  seed?: number;
}

export interface PrepareLandmarkNightOptions {
  /** Override material side on converted meshes. */
  side?: THREE.Side;
  /** Optional texture anisotropy applied to owned base-color maps. */
  anisotropy?: number;
  /** Scale for procedural landmarkNight() emission (defaults to 1). */
  landmarkNight?: number;
  /** Keep source `emissive` / `emissiveMap` instead of stripping flat legacy GLB glow. */
  preserveSourceEmissive?: boolean;
}

export type LandmarkSourceMaterial =
  | THREE.MeshStandardMaterial
  | THREE.MeshPhysicalMaterial
  | THREE.MeshLambertMaterial
  | THREE.MeshPhongMaterial;

const WARM = 0xffc27a;
const LANTERN = 0xff9a48;
const COOL = 0xdcecff;
const temple: NightLook = { flood: { strength: .12, color: LANTERN, reach: 4 } };

const LOOKS: { [id: string]: NightLook } = {
  'kobe-port-tower': { glow: { strength: .42, color: 0xff2a18 } },
  // The white steel frame of the Maritime Museum is lit after dark.
  'kobe-maritime-museum': { flood: { strength: .9, color: COOL, reach: 40 }, rooms: { share: .6, schedule: 'hall' } },
  'kobe-harbor-hotel': { rooms: { share: .9, schedule: 'home' }, flood: { strength: .12, color: WARM, reach: 12 } },
  'kobe-city-museum': { flood: { strength: .6, color: WARM, reach: 18 }, rooms: { share: .5, schedule: 'hall' } },
  'osaka-keep': { flood: { strength: .9, color: WARM, reach: 45 } },
  'hikone-keep': { flood: { strength: .8, color: WARM, reach: 30 } },
  todaiji: { flood: { strength: .25, color: LANTERN, reach: 10 } },
  'todaiji-nandaimon': { flood: { strength: .25, color: LANTERN, reach: 10 } },
  'biwa-museum': { rooms: { share: .7, schedule: 'hall' }, flood: { strength: .1, color: WARM, reach: 6 } },
  // Glasshouses, the aviary and the rose garden close at dusk.
  'lotus-pavilion': { rooms: { share: .5, schedule: 'hall' } },
  'kitayama-conservatory': { rooms: { share: .5, schedule: 'hall' } },
  'tennoji-aviary': {},
  'nakanoshima-roses': {},
  'kyoto-aquarium': { rooms: { share: .6, schedule: 'hall' }, flood: { strength: .1, color: WARM, reach: 8 } },
  'kyoto-old-office': { rooms: { share: .6, schedule: 'office' }, flood: { strength: .35, color: WARM, reach: 16 } },
  'expo-2025': { flood: { strength: .22, color: WARM, reach: 18 } },
};

export function nightLookFor(id: string): NightLook {
  if (LOOKS[id]) return LOOKS[id];
  if (id.startsWith('nankinmachi-')) return { flood: { strength: .6, color: 0xff7a3a, reach: 10 } };
  if (id.startsWith('kasuga-')) return { flood: { strength: .2, color: LANTERN, reach: 5 } };
  if (id.startsWith('maya-cable-')) return { rooms: { share: .7, schedule: 'office' }, flood: { strength: .1, color: WARM, reach: 6 } };
  if (/^(daikakuji|nanzenji|kurama|eikando)-/.test(id)) return temple;
  return { flood: { strength: .1, color: WARM, reach: 6 } };
}

/**
 * How a material takes light at night: 0 dark (roofs, planting, water), 1 wall (floodlit only),
 * 2 glazing (rooms behind it), 3 a whole model in one material (rooms on its upper walls).
 */
export function surfaceRole(name: string): 0 | 1 | 2 | 3 {
  if (!name) return 3;
  if (/roof|tile|eaves|zinc|imagery|planting|leaves|lil(y|ies)|water|trunk|floor|bell/i.test(name)) return 0;
  if (/window|glass|glazing/i.test(name)) return 2;
  return 1;
}

const SCHEDULE: Record<RoomSchedule, number> = { home: 0, office: 1, hall: 2 };

/** Hash and room schedule shared by every landmark shader. Needs uClock and uLit. */
export const NIGHT_ROOMS_GLSL = /* glsl */ `
float nightHash(vec2 p){
  vec3 q = fract(p.xyx * .1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
// Share of rooms lit at this hour: 0 homes and hotels (as the city's windows), 1 offices, 2 museums and halls.
float roomsLitShare(float schedule){
  float h = uClock;
  float home = .16 + .8 * uLit;
  float office = .05 + .68 * smoothstep(7., 8.5, h) * (1. - smoothstep(18.5, 22., h));
  float hall = .03 + .7 * smoothstep(8.5, 9.5, h) * (1. - smoothstep(17., 19., h));
  return schedule < .5 ? home : schedule < 1.5 ? office : hall;
}
// One room's light. Rooms keep staggered two-hour shifts, so different windows are lit as the evening goes on.
float roomOn(vec2 room, float seed, float share){
  float shift = floor((uClock + 2. * nightHash(room + seed + 17.)) / 2.);
  return step(nightHash(room * vec2(1.7, 3.1) + seed + shift * 7.13), share);
}
`;

const LANDMARK_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
#if defined(USE_COLOR_ALPHA)
varying vec4 vColor;
#elif defined(USE_COLOR)
varying vec3 vColor;
#endif

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.);
  vWorld = wp.xyz;
  vec3 wn = mat3(modelMatrix) * normal;
  float wnLen2 = dot(wn, wn);
  vNormal = wnLen2 > 1e-8 ? wn * inversesqrt(wnLen2) : vec3(0., 1., 0.);
  vUv = uv;
  #if defined(USE_COLOR_ALPHA) || defined(USE_COLOR)
    vColor = color;
  #endif
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const LANDMARK_FRAGMENT_SHADER = /* glsl */ `
${ENV_GLSL}
${SHADOW_GLSL}
${VALLEY_MIST_GLSL}
${SURFACE_WEATHER_GLSL}
${NIGHT_ROOMS_GLSL}
uniform sampler2D uMap;
uniform float uHasMap;
uniform vec3 uBaseColor;
uniform sampler2D uEmissiveMap;
uniform float uHasEmissiveMap;
uniform vec3 uEmissive;
uniform float uAlphaTest;
uniform float uOpacity;
uniform float uLandmarkNight;
uniform float uNightRole;
uniform float uNightBase;
uniform float uNightSeed;
uniform vec2 uNightRooms;
uniform vec4 uNightFlood;
uniform vec3 uNightGlow;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
#if defined(USE_COLOR_ALPHA)
varying vec4 vColor;
#elif defined(USE_COLOR)
varying vec3 vColor;
#endif

vec3 landmarkNight(vec3 albedo, vec3 wp, vec3 n, vec2 cell, vec2 fw) {
  if (uCity <= .001) return vec3(0.);
  float wall = 1. - smoothstep(.45, .8, abs(n.y));
  float h = wp.y - uNightBase;
  vec3 e = uNightGlow;
  if (uNightRole > .5) {
    e += uNightFlood.rgb * albedo * wall * exp(-max(h, 0.) / max(uNightFlood.w, 1.));
  }
  if (uNightRole > 1.5 && uNightRooms.x > 0.) {
    vec2 room = floor(cell);
    float share = uNightRooms.x * roomsLitShare(uNightRooms.y);
    float on = roomOn(room, uNightSeed, share);
    // Modelled glazing lights whole; a model without separate glazing gets a pane in each room.
    vec2 f = fract(cell);
    vec2 a = smoothstep(vec2(.16, .22) - fw, vec2(.16, .22) + fw, f)
           * (1. - smoothstep(vec2(.84, .8) - fw, vec2(.84, .8) + fw, f));
    float pane = uNightRole > 2.5 ? a.x * a.y * wall * step(2.5, h) : 1.;
    // Far away the rooms average out instead of sparkling.
    float far = smoothstep(.35, 1., max(fw.x, fw.y));
    on = mix(on, share, far);
    pane = mix(pane, uNightRole > 2.5 ? .4 * wall : 1., far);
    vec3 tint = mix(vec3(1., .62, .3), vec3(.95, .86, .72), step(.65, nightHash(room + uNightSeed + 5.)));
    e += tint * .62 * on * pane;
  }
  return e * uCity;
}

void main() {
  float nLen2 = dot(vNormal, vNormal);
  vec3 n = nLen2 > 1e-8 ? vNormal * inversesqrt(nLen2) : vec3(0., 1., 0.);
  if (!gl_FrontFacing) n = -n;

  // Evaluate screen-space derivatives, shadows and texture fetches in uniform control flow
  // before any alpha-test discard so ANGLE/D3D11 gradients stay valid.
  float sh = sunShadow(vWorld, n);
  float along = abs(n.x) > abs(n.z) ? vWorld.z : vWorld.x;
  vec2 nightCell = vec2(along / 3.4, (vWorld.y - uNightBase) / 3.6);
  vec2 nightFw = max(fwidth(nightCell), vec2(1e-4));

  // WebGL2 uploads SRGBColorSpace glTF/WebP/KTX2 maps as SRGB8_ALPHA8 (or compressed sRGB),
  // so texture2D() hardware-decodes directly to linear RGB (matching survey-facade.ts & terrain.ts).
  vec4 tex = uHasMap > .5 ? texture2D(uMap, vUv) : vec4(1.);
  vec3 emTex = uHasEmissiveMap > .5 ? texture2D(uEmissiveMap, vUv).rgb : vec3(1.);

  vec3 albedo = uBaseColor * tex.rgb;
  float alpha = uOpacity * tex.a;
  #if defined(USE_COLOR_ALPHA)
    albedo *= vColor.rgb;
    alpha *= vColor.a;
  #elif defined(USE_COLOR)
    albedo *= vColor;
  #endif

  #ifdef USE_ALPHA_TEST
    if (alpha < uAlphaTest) discard;
  #endif

  float snowCov = (uSnow > .001 && uSnowLatScale > .001) ? snowCoverAt(n, vWorld, 0.) : 0.;
  vec3 surfAlbedo = snowCov > .01 ? snowMixAlbedo(albedo, vWorld, snowCov) : albedo;
  vec3 lit = shade(surfAlbedo, n, vWorld, sh);
  if (snowCov > .01) lit = applySnowShading(lit, n, vWorld, sh, snowCov);
  if (uWetness > .004) lit = applySurfaceRainWeather(lit, albedo, n, vWorld, sh, snowCov);

  vec3 nightEmit = landmarkNight(albedo, vWorld, n, nightCell, nightFw) * uLandmarkNight + uEmissive * emTex;
  vec3 outCol = applyValleyMistEmit(applyHaze(lit, nightEmit, vWorld), nightEmit, vWorld);
  gl_FragColor = vec4(outCol, alpha);
}
`;

const LANDMARK_WHITE_MAP = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.userData = { sharedFallback: true };
  tex.needsUpdate = true;
  return tex;
})();

function isConvertibleLandmarkMaterial(mat: THREE.Material | null | undefined): mat is LandmarkSourceMaterial {
  return (
    mat instanceof THREE.MeshStandardMaterial ||
    mat instanceof THREE.MeshLambertMaterial ||
    mat instanceof THREE.MeshPhongMaterial
  );
}

function landmarkSeed(id: string): number {
  let seed = 0;
  for (const ch of id) seed = (seed * 31 + ch.charCodeAt(0)) % 997;
  return seed;
}

/**
 * Convert a glTF/PLATEAU PBR or Lambert material into the unified hero landmark `ShaderMaterial`
 * sharing the exact `shade()`, `sunShadow()`, snow/rain weather, `applyHaze()`, and
 * `applyValleyMistEmit()` atmosphere pipeline as surrounding Kyoto & Kansai architecture.
 *
 * Uses uniform flags (`uHasMap`, `uHasEmissiveMap`) + shared 1x1 white fallback textures so
 * textured, untextured, and non-UV primitives share one cached GLSL program (`landmark-night`),
 * with `vertexColors` enabled only when the mesh actually carries a `color` attribute.
 */
export function createLandmarkShaderMaterial(
  source: LandmarkSourceMaterial,
  env: Env,
  options: LandmarkShaderOptions = {},
): THREE.ShaderMaterial {
  const id = options.id ?? '';
  const look = options.look ?? nightLookFor(id);
  const seed = options.seed ?? landmarkSeed(id);
  const groundY = options.groundY ?? 0;
  const flood = new THREE.Color(look.flood?.color ?? 0).multiplyScalar(look.flood?.strength ?? 0);
  const glow = new THREE.Color(look.glow?.color ?? 0).multiplyScalar(look.glow?.strength ?? 0);

  const rawMap = source.map;
  const ownMap = rawMap && !rawMap.userData?.sharedFallback ? rawMap : null;
  if (ownMap && options.anisotropy) {
    ownMap.anisotropy = options.anisotropy;
    ownMap.needsUpdate = true;
  }

  const rawEmissiveMap = source.emissiveMap;
  const ownEmissiveMap = rawEmissiveMap && !rawEmissiveMap.userData?.sharedFallback ? rawEmissiveMap : null;

  const stripEmissive = Boolean(options.stripSourceEmissive);
  const emissiveIntensity = typeof source.emissiveIntensity === 'number' ? source.emissiveIntensity : 1;
  const emissiveColor = stripEmissive
    ? new THREE.Color(0, 0, 0)
    : source.emissive.clone().multiplyScalar(emissiveIntensity);

  const baseColor = source.color ? source.color.clone() : new THREE.Color(1, 1, 1);
  const alphaTest = typeof source.alphaTest === 'number' ? source.alphaTest : 0;
  const useAlphaTest = alphaTest > 0.001;
  const opacity = typeof source.opacity === 'number' ? source.opacity : 1;
  const useVertexColors = options.hasVertexColors !== undefined
    ? Boolean(options.hasVertexColors && source.vertexColors)
    : Boolean(source.vertexColors);
  const role = surfaceRole(source.name);

  const material = new THREE.ShaderMaterial({
    name: source.name,
    side: options.side ?? source.side,
    transparent: Boolean(source.transparent),
    depthWrite: source.depthWrite,
    depthTest: source.depthTest,
    vertexColors: useVertexColors,
    ...(useAlphaTest ? { defines: { USE_ALPHA_TEST: 1 } } : {}),
    uniforms: {
      ...env,
      uMap: { value: ownMap ?? LANDMARK_WHITE_MAP },
      uHasMap: { value: ownMap ? 1 : 0 },
      uBaseColor: { value: baseColor },
      uEmissiveMap: { value: ownEmissiveMap ?? LANDMARK_WHITE_MAP },
      uHasEmissiveMap: { value: !stripEmissive && ownEmissiveMap ? 1 : 0 },
      uEmissive: { value: emissiveColor },
      uAlphaTest: { value: alphaTest },
      uOpacity: { value: opacity },
      uLandmarkNight: { value: options.landmarkNight ?? 1 },
      uNightRole: { value: role },
      uNightBase: { value: groundY },
      uNightSeed: { value: seed },
      uNightRooms: { value: new THREE.Vector2(look.rooms?.share ?? 0, SCHEDULE[look.rooms?.schedule ?? 'home']) },
      uNightFlood: { value: new THREE.Vector4(flood.r, flood.g, flood.b, look.flood?.reach ?? 1) },
      uNightGlow: { value: glow },
    },
    vertexShader: LANDMARK_VERTEX_SHADER,
    fragmentShader: LANDMARK_FRAGMENT_SHADER,
  });

  // Expose owned (non-fallback) textures as enumerable properties under non-Three.js names so
  // 3d-tiles-renderer's `for (key in material)` disposes tile KTX2 textures on eviction without
  // triggering Three.js `USE_MAP` program splits or ever disposing LANDMARK_WHITE_MAP.
  const owned = material as THREE.ShaderMaterial & {
    _ownedMap?: THREE.Texture;
    _ownedEmissiveMap?: THREE.Texture;
  };
  if (ownMap) owned._ownedMap = ownMap;
  if (ownEmissiveMap && ownEmissiveMap !== ownMap) owned._ownedEmissiveMap = ownEmissiveMap;

  const cacheKey = useVertexColors
    ? (useAlphaTest ? 'landmark-night-vc-alpha' : 'landmark-night-vc')
    : (useAlphaTest ? 'landmark-night-alpha' : 'landmark-night');
  material.customProgramCacheKey = () => cacheKey;
  return material;
}

/**
 * Migrate every PBR/Lambert material in a landmark or PLATEAU tile subtree onto the unified
 * hero `ShaderMaterial` (full `shade()`, `sunShadow()`, snow/rain weather, `applyHaze()`,
 * `applyValleyMistEmit()`, and per-landmark night rooms/floodlights), disposing replaced materials
 * cleanly without disposing textures transferred to the new shader material.
 * `groundY` is the ground height under the model, where its floodlights stand.
 */
export function prepareLandmarkNight(
  model: THREE.Object3D,
  id: string,
  env: Env,
  groundY: number,
  options: PrepareLandmarkNightOptions = {},
) {
  const look = nightLookFor(id);
  const seed = landmarkSeed(id);
  const convertedNoVc = new Map<LandmarkSourceMaterial, THREE.ShaderMaterial>();
  const convertedVc = new Map<LandmarkSourceMaterial, THREE.ShaderMaterial>();
  const replaced = new Map<LandmarkSourceMaterial, string>();

  const convert = (mat: THREE.Material, hasGeometryColor: boolean): THREE.Material => {
    if (!isConvertibleLandmarkMaterial(mat)) return mat;
    const useVc = Boolean(mat.vertexColors && hasGeometryColor);
    const cache = useVc ? convertedVc : convertedNoVc;
    let shaderMat = cache.get(mat);
    if (!shaderMat) {
      shaderMat = createLandmarkShaderMaterial(mat, env, {
        id,
        groundY,
        look,
        seed,
        side: options.side,
        anisotropy: options.anisotropy,
        landmarkNight: options.landmarkNight,
        hasVertexColors: useVc,
        stripSourceEmissive: !options.preserveSourceEmissive,
      });
      cache.set(mat, shaderMat);
      if (!replaced.has(mat)) {
        replaced.set(mat, shaderMat.customProgramCacheKey());
      }
    }
    return shaderMat;
  };

  model.traverse(obj => {
    if (!(obj instanceof THREE.Mesh)) return;
    const hasGeometryColor = Boolean(obj.geometry?.attributes?.color);
    if (Array.isArray(obj.material)) {
      let changed = false;
      const next = obj.material.map(m => {
        const out = convert(m, hasGeometryColor);
        if (out !== m) changed = true;
        return out;
      });
      if (changed) obj.material = next;
    } else if (obj.material) {
      const next = convert(obj.material, hasGeometryColor);
      if (next !== obj.material) obj.material = next;
    }
  });

  for (const [source, cacheKey] of replaced) {
    // Preserve shared fallback/key metadata on replaced source materials before disposal for
    // deterministic cache-key inspection; Material.dispose() never disposes transferred textures.
    source.customProgramCacheKey = () => cacheKey;
    if (!source.map) {
      source.map = LANDMARK_WHITE_MAP;
    }
    source.dispose();
  }
}

/**
 * Lightweight zero-network warmup proxies for FrontSide/DoubleSide and non-VC/VC landmark
 * `ShaderMaterial` variants so no-KHR devices compile all landmark programs cleanly upfront.
 */
export function createLandmarkNightWarmupGroup(env: Env): {
  group: THREE.Group;
  materials: THREE.Material[];
  disposeGeometry: () => void;
} {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));

  const vcGeo = new THREE.BufferGeometry();
  vcGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  vcGeo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  vcGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  vcGeo.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 4));

  const frontMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ side: THREE.FrontSide }));
  const doubleMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
  const vcFrontMesh = new THREE.Mesh(vcGeo, new THREE.MeshStandardMaterial({ side: THREE.FrontSide, vertexColors: true }));
  const vcDoubleMesh = new THREE.Mesh(vcGeo, new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, vertexColors: true }));

  const group = new THREE.Group();
  group.add(frontMesh, doubleMesh, vcFrontMesh, vcDoubleMesh);
  prepareLandmarkNight(group, 'osaka-keep', env, 0);

  return {
    group,
    materials: [
      frontMesh.material as THREE.Material,
      doubleMesh.material as THREE.Material,
      vcFrontMesh.material as THREE.Material,
      vcDoubleMesh.material as THREE.Material,
    ],
    disposeGeometry: () => {
      geo.dispose();
      vcGeo.dispose();
    },
  };
}
