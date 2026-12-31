import * as THREE from 'three';
import {finishSteps,hasFrameBudget,prepareSteps,yieldFrameWork} from './task-yield';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env';
import { SURFACE_WEATHER_GLSL, VALLEY_MIST_GLSL } from './valley-mist-glsl';
import type { Heightfield } from './heightfield';
import { CLASS, type BoxBuilding, type PolyBuilding } from './buildings-data';
import { hash1 } from './util';
import { inCampus, type Box } from './geo';
import { panoramaHouses, type PlacedHouse } from './panorama-blocks';
import { isDetailed } from './campus';
import { BUILT_GLSL, CITY_HEIGHT_GLSL } from './building-occlusion';
import { DetailList, WALL_GLSL, boxDetails, detailMaterial, detailMesh, polyDetails } from './building-details';
import { releaseAttributeOnUpload, releaseGeometryOnUpload } from './geometry-memory.ts';
import type { QualityTier } from './adaptive-quality.ts';
import {
  DEFAULT_FOCAL_PIXELS,
  buildingLodBudgetForTier,
  classifyPolyForFarLod,
  mergeFarBlockHouses,
  selectChunkFarLod,
  selectDetailRadiiSq,
  selectRoofLod,
  simplifyFootprintRing,
  type RoofLod,
} from './building-lod.ts';

/*
 * The city: every PLATEAU building at its measured height.
 * Rectangles are instanced from two unit shapes, a flat-topped block and a pitched roof
 * (gabled for houses, hipped for big wooden halls such as temple buildings); other outlines
 * are extruded. Walls get windows that light up at night. Everything is split into 1.5 km
 * chunks so the parts behind the camera are culled.
 */

const CHUNK = 1500;
/** Edge of one block of the voxel finish, metres. */
const VOXEL = 0.75;
/** Duration (seconds) of the screen-door dithered cross-fade between chunk LOD levels. */
const LOD_FADE_SECONDS = 0.28;
/** Size of the tiles facade details are modelled and shown in. */
const DETAIL_TILE = 400;
/** Walls run this far below the ground so buildings on slopes never float. */
const FOOTING = 6;

export interface CityLodOptions {
  tier?: QualityTier;
  focalPixels?: number;
  groundY?: number;
  dt?: number;
}

/**
 * Neighbouring houses often have the same measured height, and their fitted rectangles overlap
 * a little, so two roofs (or two street fronts) can lie in exactly the same plane and fight over
 * every pixel as the camera moves. Each building gets its own few centimetres of extra height
 * and inset so one of them always wins.
 */
const separation = (seed: number) => ({ lift: 0.06 + 0.42 * ((seed * 97.13) % 1), inset: 0.04 + 0.22 * ((seed * 57.71) % 1) });

/* ---------- unit shapes ---------- */

interface Face {
  pts: number[][];
  n: number[];
  role: number;
  /** stepped roofs: half the width of the block this face belongs to, in coded units */
  level?: number;
}

/**
 * Unit shapes in a coded space: x and z in -0.5..0.5 (x along the long side), y = 0 ground,
 * 1 eaves (or the top of a flat block), 2 ridge. The vertex shader turns codes into metres.
 * role: 0 wall, 1 roof slope on a long side, 2 end of a pitched roof (gable wall or hip), 3 flat roof.
 */
function unitShape(faces: Face[]) {
  const pos: number[] = [];
  const nrm: number[] = [];
  const role: number[] = [];
  const level: number[] = [];
  const indices: number[] = [];
  const corners = new Map<number[], number>();
  const tri = (a: number[], b: number[], c: number[], n: number[], r: number, l: number) => {
    // wind counter-clockwise around the outward normal
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cx = ab[1] * ac[2] - ab[2] * ac[1];
    const cy = ab[2] * ac[0] - ab[0] * ac[2];
    const cz = ab[0] * ac[1] - ab[1] * ac[0];
    const flip = cx * n[0] + cy * n[1] + cz * n[2] < 0;
    for (const p of flip ? [a, c, b] : [a, b, c]) {
      const corner = corners.get(p);
      indices.push(corner ?? role.length);
      if (corner !== undefined) continue;
      corners.set(p, role.length);
      pos.push(...p);
      nrm.push(...n);
      role.push(r);
      level.push(l);
    }
  };
  for (const f of faces) {
    corners.clear(); // Different faces have different normals, even at a shared corner.
    const l = f.level ?? 0.5;
    if (f.pts.length === 3) tri(f.pts[0], f.pts[1], f.pts[2], f.n, f.role, l);
    else {
      tri(f.pts[0], f.pts[1], f.pts[2], f.n, f.role, l);
      tri(f.pts[0], f.pts[2], f.pts[3], f.n, f.role, l);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('aRole', new THREE.Float32BufferAttribute(role, 1));
  g.setAttribute('aLevel', new THREE.Float32BufferAttribute(level, 1));
  return g;
}

const walls = (top: number): Face[] => [
  { pts: [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, top, 0.5], [-0.5, top, 0.5]], n: [0, 0, 1], role: 0 },
  { pts: [[0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, top, -0.5], [0.5, top, -0.5]], n: [0, 0, -1], role: 0 },
  { pts: [[0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, top, -0.5], [0.5, top, 0.5]], n: [1, 0, 0], role: 0 },
  { pts: [[-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, top, 0.5], [-0.5, top, -0.5]], n: [-1, 0, 0], role: 0 },
];

function flatShape(sides = walls(1)) {
  return unitShape([...sides, { pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, 1, 0], role: 3 }]);
}

function pitchedShape(sides = walls(1)) {
  return unitShape([
    ...sides,
    { pts: [[-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 2, 0], [-0.5, 2, 0]], n: [0, 1, 1], role: 1 },
    { pts: [[0.5, 1, -0.5], [-0.5, 1, -0.5], [-0.5, 2, 0], [0.5, 2, 0]], n: [0, 1, -1], role: 1 },
    { pts: [[0.5, 1, 0.5], [0.5, 1, -0.5], [0.5, 2, 0]], n: [1, 0, 0], role: 2 },
    { pts: [[-0.5, 1, -0.5], [-0.5, 1, 0.5], [-0.5, 2, 0]], n: [-1, 0, 0], role: 2 },
  ]);
}

/** Steps in a stepped roof. */
const ROOF_STEPS = 3;

/**
 * The pitched roof built from blocks, the way a voxel game builds one: each course is a slab a
 * little narrower than the one below, so gables and hips become stairs. Codes as above, except
 * that y runs 1..2 continuously over the roof and `level` carries each course's half-width
 * (the vertex shader pulls hips in from the ends by the same amount).
 */
function steppedShape() {
  const faces: Face[] = [...walls(1)];
  const N = ROOF_STEPS;
  for (let k = 0; k < N; k++) {
    const w = 0.5 * (1 - k / N);
    const inner = k < N - 1 ? 0.5 * (1 - (k + 1) / N) : 0;
    const y0 = 1 + k / N, y1 = 1 + (k + 1) / N;
    const level = w;
    // the treads left uncovered by the next course up, on both long sides
    faces.push({ pts: [[-0.5, y1, inner], [0.5, y1, inner], [0.5, y1, w], [-0.5, y1, w]], n: [0, 1, 0], role: 1, level });
    if (inner > 0) faces.push({ pts: [[-0.5, y1, -w], [0.5, y1, -w], [0.5, y1, -inner], [-0.5, y1, -inner]], n: [0, 1, 0], role: 1, level });
    else faces.push({ pts: [[-0.5, y1, -w], [0.5, y1, -w], [0.5, y1, 0], [-0.5, y1, 0]], n: [0, 1, 0], role: 1, level });
    // treads at the ends, which only show on a hip (there the next course is shorter as well);
    // x = ±0.25 marks the next course's end
    if (inner > 0) {
      faces.push({ pts: [[0.5, y1, -inner], [0.5, y1, inner], [0.25, y1, inner], [0.25, y1, -inner]], n: [0, 1, 0], role: 1, level });
      faces.push({ pts: [[-0.25, y1, -inner], [-0.25, y1, inner], [-0.5, y1, inner], [-0.5, y1, -inner]], n: [0, 1, 0], role: 1, level });
    }
    // risers on the long sides
    faces.push({ pts: [[-0.5, y0, w], [0.5, y0, w], [0.5, y1, w], [-0.5, y1, w]], n: [0, 0, 1], role: 1, level });
    faces.push({ pts: [[0.5, y0, -w], [-0.5, y0, -w], [-0.5, y1, -w], [0.5, y1, -w]], n: [0, 0, -1], role: 1, level });
    // ends: a stepped gable wall, or the stairs of a hip
    faces.push({ pts: [[0.5, y0, w], [0.5, y0, -w], [0.5, y1, -w], [0.5, y1, w]], n: [1, 0, 0], role: 2, level });
    faces.push({ pts: [[-0.5, y0, -w], [-0.5, y0, w], [-0.5, y1, w], [-0.5, y1, -w]], n: [-1, 0, 0], role: 2, level });
  }
  // the underside of the eaves course, which overhangs the walls
  faces.push({ pts: [[-0.5, 1, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]], n: [0, -1, 0], role: 1, level: 0.5 });
  return unitShape(faces);
}

/* ---------- shaders ---------- */

const EMPTY_NEARBY_TEX = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();
const EMPTY_DETAIL_BOX = new THREE.Vector4();

export interface BuildingAerialUniforms {
  uAerialCityTex: { value: THREE.Texture };
  uAerialCityBox: { value: THREE.Vector4 };
  uHasAerialCity: { value: number };
  uAerialWideTex: { value: THREE.Texture };
  uAerialWideBox: { value: THREE.Vector4 };
  uHasAerialWide: { value: number };
}

export function createBuildingAerialUniforms(): BuildingAerialUniforms {
  return {
    uAerialCityTex: { value: EMPTY_NEARBY_TEX },
    uAerialCityBox: { value: new THREE.Vector4(0, 0, 0, 0) },
    uHasAerialCity: { value: 0 },
    uAerialWideTex: { value: EMPTY_NEARBY_TEX },
    uAerialWideBox: { value: new THREE.Vector4(0, 0, 0, 0) },
    uHasAerialWide: { value: 0 },
  };
}

export function updateBuildingAerialUniforms(
  u: BuildingAerialUniforms,
  primary: { photo: THREE.Texture; box: Box } | null,
  broad: { photo: THREE.Texture; box: Box } | null,
): void {
  if (primary && primary.box[2] > primary.box[0] && primary.box[3] > primary.box[1]) {
    u.uAerialCityTex.value = primary.photo;
    u.uAerialCityBox.value.fromArray(primary.box);
    u.uHasAerialCity.value = 1;
  } else {
    u.uAerialCityTex.value = EMPTY_NEARBY_TEX;
    u.uAerialCityBox.value.set(0, 0, 0, 0);
    u.uHasAerialCity.value = 0;
  }
  if (broad && broad.box[2] > broad.box[0] && broad.box[3] > broad.box[1]) {
    u.uAerialWideTex.value = broad.photo;
    u.uAerialWideBox.value.fromArray(broad.box);
    u.uHasAerialWide.value = 1;
  } else {
    u.uAerialWideTex.value = EMPTY_NEARBY_TEX;
    u.uAerialWideBox.value.set(0, 0, 0, 0);
    u.uHasAerialWide.value = 0;
  }
}

function buildingUniforms(
  env: Env,
  overrides: {
    stepped?: boolean;
    blockOverview?: boolean;
    blockOverviewShadow?: boolean;
    farBox?: boolean;
    districtHouses?: boolean;
    regionalOverview?: boolean;
    nearby?: THREE.DataTexture;
    detail?: { value: THREE.Vector4 };
    detailBox?: { value: THREE.Vector4 };
    aerial?: BuildingAerialUniforms;
  } = {},
) {
  const aerial = overrides.aerial ?? createBuildingAerialUniforms();
  return {
    ...env,
    ...aerial,
    uStepped: { value: overrides.stepped ? 1 : 0 },
    uBlockOverview: { value: overrides.blockOverview ? 1 : 0 },
    uBlockOverviewShadow: { value: overrides.blockOverviewShadow ? 1 : 0 },
    uFarBox: { value: overrides.farBox ? 1 : 0 },
    uDistrictHouses: { value: overrides.districtHouses ? 1 : 0 },
    uRegionalOverview: { value: overrides.regionalOverview ? 1 : 0 },
    uLodCut: { value: 0 },
    uNearby: { value: overrides.nearby ?? EMPTY_NEARBY_TEX },
    uDetail: overrides.detail ?? { value: EMPTY_DETAIL_BOX },
    uDetailBox: overrides.detailBox ?? { value: EMPTY_DETAIL_BOX },
  };
}

/** Instanced placement: decode the unit shape into metres and turn it to the building's angle. */
const INSTANCE_VS = /* glsl */ `
  attribute float iSlot;
  uniform sampler2D uNearby;
  uniform vec4 uDetail;
  uniform vec3 uSunDir;
  uniform float uStepped;
  uniform float uBlockOverview;
  uniform float uBlockOverviewShadow;
  uniform float uFarBox;
  uniform float uDistrictHouses;
  attribute float aRole;
  attribute float aLevel;
  attribute vec3 iPos;    // x, ground, z
  attribute vec3 iSize;   // long side, height, short side
  attribute float iRot;
  attribute vec4 iMeta;   // kind, seed, roof (0 flat, 1 gable, 2 hip), roof height
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vWall;
  flat varying vec4 vInfo;
  flat varying vec2 vHalfRoof;

  void main(){
    if (uDistrictHouses > .5) {
      vec2 uv=(vec2(mod(iSlot,16.),floor(iSlot/16.))+.5)/16.;
      if(texture2D(uNearby,uv).r>.5 || (all(greaterThanEqual(iPos.xz,uDetail.xy)) && all(lessThan(iPos.xz,uDetail.zw)))){
        gl_Position=vec4(2.,2.,2.,1.);return;
      }
    }
    vec3 p = position;
    vec3 face = normal;
    float c = cos(iRot), s = sin(iRot);
    if (uBlockOverview > .5 && aRole == 0.) {
      // This mesh submits two walls. Rotate each canonical wall to the camera-facing
      // side of its house (or sun-facing side in the orthographic shadow pass), preserving
      // winding and the original window coordinates.
      vec2 eye = uBlockOverviewShadow > .5 ? uSunDir.xz : cameraPosition.xz - iPos.xz;
      vec2 axis = face.x > .5 ? vec2(c, s) : vec2(-s, c);
      if (dot(eye, axis) < 0.) { p.xz = -p.xz; face.xz = -face.xz; }
    }
    float w = iSize.x, h = iSize.y, d = iSize.z;
    float roof = iMeta.z;
    float rh = iMeta.w;
    float hip = step(1.5, roof);
    float eave = roof > .5 ? h - rh * .5 : h;
    vec3 n = face;
    float y;
    vec2 xz = p.xz * vec2(w, d);
    if (uStepped > .5) {
      y = p.y < .5 ? -${FOOTING.toFixed(1)} : eave + max(p.y - 1., 0.) * rh;
      if (aRole > .5){
        // each course's ends: the full length on a gable, pulled in like the sides on a hip
        float lv = aLevel - (abs(p.x) < .4 ? .5 / float(${ROOF_STEPS}) : 0.);
        float halfLen = max(w * .5 - hip * (.5 - lv) * d, min(w * .5, lv * d));
        xz.x = sign(p.x) * halfLen;
        // the eaves course overhangs the walls a little
        float oh = min(.55, d * .07) * step(.49, aLevel);
        xz.x += sign(p.x) * oh;
        xz.y += sign(p.z) * step(.49, abs(p.z)) * oh;
      }
    } else if (uFarBox > .5) {
      // Compact 6-triangle distant building box: walls rise seamlessly to the mean roof elevation
      // and pitched houses keep kawara roof shading (role = 1) while flat roofs keep concrete (role = 3).
      float topY = roof > .5 ? eave + rh * .55 : h;
      y = p.y < .5 ? -${FOOTING.toFixed(1)} : topY;
    } else {
      y = p.y < .5 ? -${FOOTING.toFixed(1)} : (p.y < 1.5 ? eave : eave + rh);
      if (p.y > 1.5){
        xz = vec2(sign(p.x) * max(w * .5 - hip * d * .5, 0.), 0.);
      }
      // roofs overhang the walls a little
      float oh = min(.55, d * .07);
      if (aRole == 1.){
        if (p.y < 1.5){ xz += sign(p.xz) * oh * vec2(1., 1.); y -= oh * rh / max(d * .5, 1.); }
        else xz.x += sign(p.x) * oh * (1. - hip);
      }
      if (aRole == 2. && hip > .5 && p.y < 1.5){ xz += sign(p.xz) * oh; y -= oh * rh / max(d * .5, 1.); }

      if (aRole == 1.) n = normalize(vec3(0., d * .5, sign(p.z) * rh));
      if (aRole == 2. && hip > .5) n = normalize(vec3(sign(p.x) * rh, d * .5, 0.));
    }

    mat2 R = mat2(c, s, -s, c);
    vec2 wxz = R * xz;
    vec2 wn = R * n.xz;
    vec3 world = vec3(iPos.x + wxz.x, iPos.y + y, iPos.z + wxz.y);
    vWorld = world;
    vNormal = normalize(vec3(wn.x, n.y, wn.y));
    float along = abs(face.x) > .5 ? p.z * d + 31. * sign(face.x) : p.x * w + 17. * sign(face.z);
    // level faces are laid out across their plane, so the blocks of a roof run both ways
    vWall = abs(normal.y) > .5 ? xz : vec2(along, y);
    float role = aRole;
    if (uStepped > .5 && aRole == 2. && hip > .5) role = 1.;
    if (uFarBox > .5 && aRole > 2.5 && roof > .5) role = 1.;
    vHalfRoof = vec2(w, d) * .5;
    vInfo = vec4(iMeta.x, iMeta.y, h, role);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.);
  }
`;

/** Extruded outlines: positions are already in metres. */
const POLY_VS = /* glsl */ `
  attribute vec2 aWall;   // distance along the outline, height above ground
  attribute vec4 aInfo;   // kind, seed, height, role
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vWall;
  flat varying vec4 vInfo;
  void main(){
    vWorld = position;
    vNormal = normal;
    vWall = aWall;
    vInfo = aInfo;
    gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.);
  }
`;

export const BUILDING_FS = /* glsl */ `
  ${ENV_GLSL}
  ${SHADOW_GLSL}
  ${VALLEY_MIST_GLSL}
  ${SURFACE_WEATHER_GLSL}
  ${BUILT_GLSL}
  ${CITY_HEIGHT_GLSL}
  uniform sampler2D uSignTex;
  uniform float uSignTexOn;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vWall;
  flat varying vec4 vInfo;
  ${WALL_GLSL}
  #ifdef BOX_FOOTPRINT
    flat varying vec2 vHalfRoof;
  #endif
  uniform float uRegionalOverview;
  uniform vec4 uDetailBox;
  uniform float uLodCut;
  uniform sampler2D uAerialCityTex;
  uniform vec4 uAerialCityBox;
  uniform float uHasAerialCity;
  uniform sampler2D uAerialWideTex;
  uniform vec4 uAerialWideBox;
  uniform float uHasAerialWide;

  vec4 sampleBuildingAerial(vec2 p) {
    vec4 raw = vec4(0.);
    bool sampled = false;
    if (uHasAerialCity > .5) {
      vec2 uv = (p - uAerialCityBox.xy) / max(uAerialCityBox.zw - uAerialCityBox.xy, vec2(.001));
      if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
        raw = textureLod(uAerialCityTex, vec2(uv.x, 1. - uv.y), 0.);
        if (raw.a > .5) sampled = true;
      }
    }
    if (!sampled && uHasAerialWide > .5) {
      vec2 uv = (p - uAerialWideBox.xy) / max(uAerialWideBox.zw - uAerialWideBox.xy, vec2(.001));
      if (all(greaterThanEqual(uv, vec2(0.))) && all(lessThanEqual(uv, vec2(1.)))) {
        raw = textureLod(uAerialWideTex, vec2(uv.x, 1. - uv.y), 0.);
        if (raw.a > .5) sampled = true;
      }
    }
    if (!sampled) return vec4(0.);
    vec3 rgb = raw.a < .99 ? clamp(raw.rgb / max(raw.a, .01), 0., 1.) : raw.rgb;
    float luma = dot(rgb, vec3(.2126, .7152, .0722));
    float greenExcess = rgb.g - max(rgb.r, rgb.b);
    if (luma < .055 || luma > .86 || (greenExcess > .045 && rgb.b < rgb.g * .62 && luma < .21)) return vec4(0.);
    vec3 lifted = max(vec3(0.), mix(vec3(luma), rgb, 1.44));
    return vec4(lifted * (clamp(luma, .075, .68) / max(luma, .001)), 1.);
  }

  void main(){
    vec3 n = normalize(vNormal);
    // everything that takes screen-space derivatives runs first, before any branch or discard
    float sh = sunShadow(vWorld, n);
    vec2 fwWall = fwidth(vWall);
    // which way along a wall its coordinate runs, for the depth of the window recesses
    vec3 across = normalize(vec3(-n.z, 0., n.x) + 1e-5);
    vec2 dWall = vec2(dFdx(vWall.x), dFdy(vWall.x));
    float alongSign = dot(dFdx(vWorld), across) * dWall.x + dot(dFdy(vWorld), across) * dWall.y < 0. ? -1. : 1.;
    vec4 bldgAerial = sampleBuildingAerial(vWorld.xz - (n.y > .5 ? vec2(0.) : n.xz * 1.6));
    if (uRegionalOverview > .5 && all(greaterThanEqual(vWorld.xz, uDetailBox.xy)) && all(lessThan(vWorld.xz, uDetailBox.zw))) discard;
    // the detailed campus model (campus.ts) stands in for these blocks up close
    if (vInfo.x > 767.5 && uCampusDetail > .5) discard;
    // Complementary 4x4 Bayer screen-door cross-fade during brief chunk LOD transitions.
    // Default 0.0 skips the test completely (safe for steady meshes and shaders that do not bind uLodCut).
    if (uLodCut != 0.) {
      vec2 bp = mod(floor(gl_FragCoord.xy), 4.);
      int bi = int(bp.y) * 4 + int(bp.x);
      float bayer = (bi == 0 ? .5 : bi == 1 ? 8.5 : bi == 2 ? 2.5 : bi == 3 ? 10.5
                   : bi == 4 ? 12.5 : bi == 5 ? 4.5 : bi == 6 ? 14.5 : bi == 7 ? 6.5
                   : bi == 8 ? 3.5 : bi == 9 ? 11.5 : bi == 10 ? 1.5 : bi == 11 ? 9.5
                   : bi == 12 ? 15.5 : bi == 13 ? 7.5 : bi == 14 ? 13.5 : 5.5) / 16.;
      if (uLodCut > 0. ? bayer > 1. - uLodCut : bayer <= -uLodCut) discard;
    }
    float campus = step(255.5, vInfo.x) * uHighlight;
    // codes arrive through interpolation, so 4.0 can turn up as 3.99999: round before taking them
    // apart, or a house flips between wood and concrete from one pixel to the next
    float code = floor(vInfo.x + .5);
    float kind = mod(code, 256.);
    float cls = mod(kind, 4.);
    float use = floor(kind / 4. + .01);
    // Building identity is constant across the primitive. Perspective interpolation
    // perturbs a seed by a few ULPs, enough for the window hash to flip on/off.
    float seed = vInfo.y;
    float H = vInfo.z;
    float role = floor(vInfo.w + .5);
    vec3 v = normalize(vWorld - cameraPosition);
    float r1 = fract(seed * 13.17);
    float r2 = fract(seed * 71.31);
    bool wooden = cls < .5;
    bool urban = !wooden && cls < 2.5 && !(use == 1. && H <= 10.5);
    bool roof = role > 2.5 || (role > .5 && role < 1.5) || (role > .5 && n.y > .2);

    // Close up, every surface is built of blocks, like a voxel game: each block has its own
    // shade and a slightly darker edge, and windows snap to whole blocks. Blocks smaller than a
    // few pixels would shimmer, so they fade to the plain surface with distance.
    vec2 vq = vWall / ${VOXEL.toFixed(2)};
    vec2 vcell = floor(vq);
    vec2 ve = min(fract(vq), 1. - fract(vq));
    vec2 vfw = fwWall / ${VOXEL.toFixed(2)};
    float vox = 1. - smoothstep(.1, .34, max(vfw.x, vfw.y));
    float vjit = hash12(vcell + vec2(seed * 57.3 + n.x * 7.1, n.y * 19.3 + n.z * 3.7)) - .5;
    float vedge = smoothstep(0., .08 + max(vfw.x, vfw.y), min(ve.x, ve.y));
    float voxShade = 1. + vox * (vjit * .18 - (1. - vedge) * .1);
    // (only the old wooden houses: concrete walls get real window recesses instead, below)
    vec2 wallAt = mix(vWall, (vcell + .5) * ${VOXEL.toFixed(2)}, wooden ? vox : 0.);

    vec3 albedo;
    vec3 emit = vec3(0.);
    vec3 specRefl = vec3(0.);
    float modernGlass = 0.;
    if (roof){
      if (wooden || role < 2.5){
        // kawara: crisp silver-blue ibushi tiles, a few newer brown or slate roofs, grounded in live orthophoto
        albedo = pick4(r1, vec3(.064, .072, .088), vec3(.092, .102, .118), vec3(.052, .060, .078), vec3(.096, .074, .058));
        if (bldgAerial.a > .5) {
          albedo = mix(albedo, clamp(bldgAerial.rgb * .90, vec3(.04), vec3(.64)), .58);
        }
        // rows of tiles, faded to their average strictly below Nyquist to prevent orbit moire
        float rows = 1. - smoothstep(.10, .26, max(fwWall.x * .6, fwWall.y * 3.));
        albedo *= .9 + .25 * mix(.5, vnoise(vWall * vec2(.6, 3.)), rows);
      } else {
        // flat concrete roofs: waterproof membrane tone + real orthophoto roof color + mid/far equipment texture
        float area = 0.;
        #ifdef BOX_FOOTPRINT
          area = 4. * vHalfRoof.x * vHalfRoof.y;
        #endif
        albedo = urban ? terraceColor(seed, H, area)
                       : pick4(r1, vec3(.15, .162, .178), vec3(.215, .205, .185), vec3(.125, .148, .168), vec3(.265, .252, .228));
        if (bldgAerial.a > .5) {
          albedo = mix(albedo, clamp(bldgAerial.rgb, vec3(.06), vec3(.72)), .74);
        }
        float rFoot = max(fwWall.x, fwWall.y);
        float fineR = 1. - smoothstep(.2, .55, rFoot * .15);
        float medR = 1. - smoothstep(.25, .85, rFoot * .055);
        // Subtle membrane seam grid & rooftop mechanical pad variation visible at mid-range overlooks
        vec2 roofCell = vWorld.xz * .085 + vec2(seed * 19.3, seed * 37.1);
        float equip = step(.72, hash12(floor(roofCell))) * smoothstep(.15, .32, min(fract(roofCell.x), 1. - fract(roofCell.x)))
                    * smoothstep(.15, .32, min(fract(roofCell.y), 1. - fract(roofCell.y)));
        float patchVar = mix(.5, vnoise(vWorld.xz * .045 + seed * 11.), medR);
        float fineVar = mix(.5, vnoise(vWorld.xz * .16 + seed), fineR);
        albedo *= .78 + .26 * patchVar + .18 * fineVar;
        albedo *= 1. - .20 * equip * medR;
        #ifdef BOX_FOOTPRINT
          if (urban && H >= 4.8) {
            vec2 edge = vHalfRoof - abs(vWall);
            float dist = min(edge.x, edge.y);
            float rim = 1. - smoothstep(.40 - rFoot, .50 + rFoot, dist);
            float inner = 1. - smoothstep(.70 - rFoot, .95 + rFoot, dist);
            float resolved = 1. - smoothstep(.55, 2.8, rFoot);
            albedo *= 1. - .18 * inner * resolved;
            albedo = mix(albedo, mix(wallColor(kind, seed, H), vec3(.58), .4), rim * resolved);
          }
        #endif
      }
    } else {
      vec3 wall = wallColor(kind, seed, H);
      if (bldgAerial.a > .5) {
        float aLuma = dot(bldgAerial.rgb, vec3(.2126, .7152, .0722));
        float wLuma = dot(wall, vec3(.2126, .7152, .0722));
        float targetLuma = mix(wLuma, clamp(aLuma * 1.12, .14, .64), .45);
        vec3 tinted = bldgAerial.rgb * (targetLuma / max(.09, aLuma));
        wall = mix(wall, clamp(tinted, vec3(.11), vec3(.76)), wooden ? .18 : .30);
      }
      // Vertical architectural massing: darker lobby/plinth base, brighter upper exposure, crisp roof crown/parapet.
      float hNorm = clamp(vWall.y / max(H, 4.), 0., 1.);
      float podiumH = urban ? min(.46 * H, 4.2 + 2. * fract(seed * 29.53)) : min(5.2, max(2.2, H * .16));
      wall *= mix(.64, 1., smoothstep(0., podiumH, vWall.y));
      wall *= mix(.86, 1.08, hNorm);
      float crownH = urban ? min(.20 * H, 1.6 + 1.4 * fract(seed * 43.17)) : clamp(H * .065, 1.2, 3.8);
      float inCrown = smoothstep(H - crownH, H - crownH * .35, vWall.y);
      float corniceLine = smoothstep(H - crownH - 1.4, H - crownH - .2, vWall.y) * (1. - inCrown);
      wall *= 1. - .28 * corniceLine;
      vec3 coping = urban ? mix(wall, vec3(.56, .55, .52), .38) * 1.1 : wall * (.78 + .32 * r2);
      wall = mix(wall, coping, inCrown * (wooden ? .35 : .85));
      // in densely built blocks the lower floors look onto narrow alleys and get little sky
      float block = smoothstep(.15, .65, builtAt(vWorld.xz, 30.));
      wall *= 1. - .38 * block * (1. - smoothstep(1., 11., vWall.y));

      // windows on a floor grid with directional anti-aliasing (oblique angles keep horizontal floor ribbons crisp!)
      float floorH = wooden ? 2.9 : (use == 4. || H > 28. ? 3.6 : 3.15);
      float cellW = wooden ? 2.4 : (use == 2. ? 3.4 : 2.85);
      vec2 g = vec2(wallAt.x / cellW, (wallAt.y - .5) / floorH);
      vec2 id = floor(g);
      vec2 f = fract(g);
      vec2 fw = fwWall / vec2(cellW, floorH);
      float wx = smoothstep(.16 - fw.x, .16 + fw.x, f.x) * (1. - smoothstep(.84 - fw.x, .84 + fw.x, f.x));
      float wy = smoothstep(.28 - fw.y, .28 + fw.y, f.y) * (1. - smoothstep(.86 - fw.y, .86 + fw.y, f.y));
      // Separate X and Y anti-aliasing so oblique walls preserve crisp horizontal window strips
      // instead of collapsing to a flat monotone box at 500 m.
      float tinyX = smoothstep(.16, .46, fw.x);
      float tinyY = smoothstep(.16, .46, fw.y);
      float tiny = tinyX * tinyY;
      float valid = mix(step(0., id.y) * step((id.y + 1.) * floorH, H - crownH * .45 + .5), step(1.2, vWall.y) * (1. - inCrown * .85), tinyY);
      float paneX = mix(wx, .62, tinyX);
      float paneY = mix(wy, .52, tinyY);
      float pane = paneX * paneY * valid;
      // old wooden houses only have a window here and there
      if (wooden) pane *= mix(step(.45, hash12(id + seed * 7.)), .55, max(tinyX, tinyY));

      // Concrete walls: each window sits in a recess. Seen at an angle the glass slides back from
      // the opening, so the opening's side and head show as darker concrete; the head also shades
      // the top of the glass, and a mullion splits the pane. Only while a window is big on screen.
      float deep = wooden ? 0. : 1. - smoothstep(.05, .16, max(fw.x, fw.y));
      float reveal = 0., head = 0., mullion = 0.;
      if (deep > 0.){
        float vn = max(dot(-v, n), .15);
        vec2 slide = vec2(dot(v, across) * alongSign, v.y) * .3 / vn / vec2(cellW, floorH);
        vec2 q = g - id + slide;
        float seen = step(.16, q.x) * step(q.x, .84) * step(.28, q.y) * step(q.y, .86);
        float hole = wx * wy * valid;
        reveal = hole * (1. - seen) * deep;
        head = smoothstep(.66, .86, q.y) * seen * deep;
        mullion = (1. - smoothstep(.008, .02, abs(q.x - .5))) * seen * deep;
        pane = mix(pane, pane * seen, deep);
      }

      float curtain = urban ? curtainWall(use, seed, H) : 0.;
      modernGlass = urban ? mix(.15, 1., curtain) : 0.;
      if (urban && curtain < .5 && fract(seed * 41.9) > .46) {
        float strip = mix(smoothstep(.06 - fw.x, .06 + fw.x, f.x) * (1. - smoothstep(.94 - fw.x, .94 + fw.x, f.x)), .88, tinyX);
        pane = strip * paneY * valid;
      }
      if (curtain > .01) {
        // Curtain-wall glass spans wider across each floor with sleek aluminum mullions & dark spandrel bands.
        float cwX = mix(smoothstep(.04 - fw.x, .04 + fw.x, f.x) * (1. - smoothstep(.96 - fw.x, .96 + fw.x, f.x)), .82, tinyX);
        float cwY = mix(smoothstep(.15 - fw.y, .15 + fw.y, f.y) * (1. - smoothstep(.93 - fw.y, .93 + fw.y, f.y)), .68, tinyY);
        pane = mix(pane, cwX * cwY * valid, curtain * .85);
      }

      float midMask = smoothstep(.30, .95, max(tinyX, tinyY));
      if (urban && midMask > 0.) {
        vec2 macro = macroFacade(g, fw, curtain);
        pane = mix(pane, macro.x * valid, midMask * .82);
        wall *= mix(1., macro.y, midMask * valid);
      }

      // Per-pane & per-floor glass tint variation + subtle recessed room depth & venetian blinds on close-up walls.
      float roomHash = hash12(id + seed * 19.3);
      float paneVar = mix(.85 + .30 * roomHash, .92 + .16 * hash12(floor(id * vec2(.25, .5)) + seed * 13.7), tiny);
      float roomDetail = (1. - midMask) * (1. - max(tinyX, tinyY));
      float blindDrop = step(.48, fract(roomHash * 7.13)) * mix(.22, .68, fract(roomHash * 13.9));
      float winNormY = clamp((f.y - .20) / .72, 0., 1.);
      float inBlind = smoothstep(1. - blindDrop - .04, 1. - blindDrop + .02, winNormY) * step(.01, blindDrop) * roomDetail * (wooden ? 0. : 1.);
      float roomY = clamp(winNormY + clamp(v.y, -.45, .45) * .20, 0., 1.);
      float ceilBand = smoothstep(.76, .95, roomY) * roomDetail;
      float floorShade = (1. - smoothstep(.05, .26, roomY)) * roomDetail;

      vec3 glassTint = mix(vec3(.022, .028, .036), wall * .44, curtain);
      vec3 glass = glassTint * paneVar;
      vec3 blindTone = mix(vec3(.22, .23, .24), vec3(.32, .30, .27), fract(roomHash * 11.7));
      glass = mix(glass, blindTone, inBlind * mix(.40, .28, curtain));
      glass *= 1. - .18 * floorShade + .08 * ceilBand;
      glass *= 1. - .52 * head * (1. - curtain * .65);
      glass = mix(glass, wall * .52, mullion * (1. - curtain * .55));
      float paneCoverage = pane * mix(.68 - .16 * tiny, .88 - .10 * tiny, modernGlass);
      albedo = mix(wall, glass, paneCoverage);
      albedo = mix(albedo, wall * (.42 + .2 * max(n.y, 0.)), reveal * (1. - curtain * .7));

      bool commercialFront = urban && (use == 3. || use == 4. || use == 5. || (use == 0. && H >= 12. && fract(seed * 11.37) > .42));
      vec3 signFasciaCol = vec3(0.);
      float signFasciaMask = 0.;
      if (commercialFront) {
        // 1F Japanese commercial storefront: high-res uSignTex fascia (y = 2.46..3.42 m) + striped awning overhang
        float fasciaX = smoothstep(.06 - fw.x, .08 + fw.x, f.x) * (1. - smoothstep(.92 - fw.x, .94 + fw.x, f.x));
        float fascia = fasciaX
                     * smoothstep(2.46 - fwWall.y, 2.50 + fwWall.y, vWall.y)
                     * (1. - smoothstep(3.38 - fwWall.y, 3.42 + fwWall.y, vWall.y)) * (1. - tinyY);
        float awningX = smoothstep(.04 - fw.x, .06 + fw.x, f.x) * (1. - smoothstep(.94 - fw.x, .96 + fw.x, f.x));
        float awningMask = awningX
                         * smoothstep(2.14 - fwWall.y, 2.18 + fwWall.y, vWall.y)
                         * (1. - smoothstep(2.44 - fwWall.y, 2.48 + fwWall.y, vWall.y)) * (1. - tinyY);
        float awnUnderSh = awningX
                         * smoothstep(1.74 - fwWall.y, 2.12 + fwWall.y, vWall.y)
                         * (1. - smoothstep(2.12, 2.18 + fwWall.y, vWall.y)) * (1. - tinyY);
        albedo *= 1. - .32 * awnUnderSh;
        if (awningMask > .005) {
          float awnSeed = fract(seed * 29.3 + id.x * .17);
          vec3 awnBase =
            awnSeed < .22 ? vec3(.068, .122, .235) :
            awnSeed < .44 ? vec3(.315, .072, .080) :
            awnSeed < .66 ? vec3(.064, .185, .108) :
            awnSeed < .84 ? vec3(.385, .185, .072) :
                            vec3(.110, .112, .120);
          bool stripedAwn = fract(seed * 53.7 + id.x * .23) < .58;
          float stripeF = fract(vWall.x / .24);
          float stripeFade = 1. - smoothstep(.06, .20, fwWall.x);
          float stripe = stripedAwn ? smoothstep(.42, .52 + fwWall.x * 3.5, stripeF) * stripeFade : 0.;
          vec3 awnCol = mix(awnBase, vec3(.60, .57, .50), stripe * .72);
          float hem = 1. - smoothstep(2.14, 2.22 + fwWall.y, vWall.y);
          albedo = mix(albedo, awnCol * (1. - .18 * hem), awningMask);
        }
        if (fascia > .005) {
          vec3 signCol = fasciaColor(seed);
          float camDistSign = length(vWorld - cameraPosition);
          float signFade = uSignTexOn
                         * (1. - smoothstep(140., 265., camDistSign))
                         * (1. - smoothstep(.10, .28, max(fw.x, fw.y)));
          if (signFade > .01) {
            float tileIdx = floor(fract(seed * 23.7 + id.x * .37) * 8.0);
            float colIdx = mod(tileIdx, 4.0);
            float rowIdx = floor(tileIdx / 4.0);
            vec2 locUv = vec2(
              clamp((f.x - .07) / .86, .04, .96),
              clamp((vWall.y - 2.46) / .96, .05, .95)
            );
            vec2 atlasUv = vec2((colIdx + locUv.x) * .25, 1.0 - (rowIdx + (1.0 - locUv.y)) * .25);
            float signMip = clamp(log2(max(max(fwWall.x, fwWall.y) * 28.0, 1.0)), 0.0, 3.0);
            vec3 texSign = textureLod(uSignTex, atlasUv, signMip).rgb;
            signCol = mix(signCol, texSign, signFade * .94);
          }
          albedo = mix(albedo, signCol, fascia);
          signFasciaCol = signCol;
          signFasciaMask = fascia;
        }
        paneCoverage *= (1. - fascia) * (1. - awningMask);
      }

      // Glass reflection: per-pane micro-tilt wobble, Schlick grazing Fresnel, live clouds, opposite skyline & solar/lunar glints.
      if (paneCoverage > .001) {
        float camDistG = length(vWorld - cameraPosition);
        vec3 nRefl = n;
        float wobbleFade = (1. - smoothstep(260., 960., camDistG)) * (wooden ? 0. : 1.) * (1. - abs(n.y));
        if (wobbleFade > .01) {
          float tiltU = (fract(roomHash * 17.3) - .5) * mix(.024, .048, modernGlass) * wobbleFade;
          float tiltV = (fract(roomHash * 31.7) - .5) * mix(.018, .036, modernGlass) * wobbleFade;
          nRefl = normalize(n + across * tiltU + vec3(0., tiltV, 0.));
        }
        float ndotv = clamp(dot(-v, nRefl), 0., 1.);
        float omv = 1. - ndotv;
        float omv2 = omv * omv;
        float omv5 = omv2 * omv2 * omv;
        float f0 = mix(.05, .18, modernGlass);
        float fresnel = f0 + (mix(.48, .92, modernGlass) - f0) * omv5;
        vec3 reflDir = reflect(v, nRefl);
        float reflElev = reflDir.y;
        vec3 rNorm = normalize(reflDir);
        vec3 skyDir = normalize(vec3(reflDir.x, clamp(reflElev + .025, .004, 1.), reflDir.z));
        vec3 skyRefl = reflectSkyAndClouds(skyDir, vWorld, mix(.22, .06, modernGlass));
        float dayKeep = 1. - uCity;
        // Procedural opposite-skyline silhouettes, warm sunset glass-to-glass bounce & night city window glints below horizon.
        if (reflElev < .18) {
          vec2 rxz = length(rNorm.xz) > 1e-4 ? rNorm.xz : vec2(1., 0.);
          float azRefl = atan(rxz.y, rxz.x);
          float cityCol1 = floor(azRefl * 18.0 + 3.1);
          float cityCol2 = floor(azRefl * 42.0 + 11.7);
          float skyLineH = -0.02 + 0.11 * hash12(vec2(cityCol1, 4.7)) * step(0.28, hash12(vec2(cityCol1, 9.2)))
                                 + 0.06 * hash12(vec2(cityCol2, 2.3));
          float inOppTower = 1.0 - smoothstep(skyLineH - 0.02, skyLineH + 0.02, reflElev);
          vec2 sunXz = length(uSunDir.xz) > 1e-4 ? normalize(uSunDir.xz) : vec2(1., 0.);
          float oppSunSide = clamp(dot(normalize(rxz), sunXz) * 0.5 + 0.5, 0.0, 1.0);
          float goldenRefl = smoothstep(-0.06, 0.04, uSunDir.y) * (1.0 - smoothstep(0.16, 0.44, uSunDir.y));
          vec3 oppBase = mix(uZenith * 0.18 + vec3(0.018, 0.022, 0.030), uHorizon * 0.42 + uSunLight * (0.14 + 0.12 * goldenRefl), oppSunSide * 0.72 * dayKeep);
          float oppBand = smoothstep(0.35, 0.75, fract(reflElev * 52.0 + hash12(vec2(cityCol2, 7.1))));
          float oppWin = step(0.55, hash12(vec2(cityCol2, floor(reflElev * 52.0))));
          vec3 oppBounce = uSunLight * vec3(1.08, 0.84, 0.54) * oppBand * oppWin * oppSunSide * 0.16 * goldenRefl * dayKeep;
          vec3 oppNight = vec3(0.95, 0.62, 0.28) * oppBand * oppWin * 0.34 * uCity;
          float oppDepth = mix(0.66, 1.0, smoothstep(-0.40, -0.02, reflElev));
          vec3 oppCol = oppBase * (0.72 + 0.28 * oppBand) * oppDepth + oppBounce + oppNight;
          skyRefl = mix(skyRefl, oppCol, inOppTower * 0.88);
        }
        // Direct specular reflection added after diffuse shading so curtain-wall & mid-rise windows genuinely mirror the sky & sun.
        float skyscraperBoost = 1. + .34 * smoothstep(46., 110., H) * modernGlass;
        float reflAmt = fresnel * mix(.52, .94, modernGlass) * paneCoverage * (1. - mullion * .7) * (1. - .32 * inBlind) * skyscraperBoost;
        float sunDotRaw = clamp(dot(rNorm, uSunDir), 0., 1.);
        float sunDot = max(sunDotRaw, 1e-4);
        float sunCore = (sunDotRaw > 1e-4 ? pow(sunDot, 160.) : 0.) * (.36 + 1.24 * modernGlass);
        float sunSheen = (sunDotRaw > 1e-4 ? pow(sunDot, 28.) : 0.) * (.10 + .34 * modernGlass);
        float sunGlint = dayKeep > .01 ? (sunCore + sunSheen) * skyscraperBoost * dayKeep : 0.;
        float moonDot = clamp(dot(rNorm, uMoonDir), 0., 1.);
        float moonGlint = (uCity > .01 && moonDot > 1e-4) ? pow(max(moonDot, 1e-4), 60.) * (1.1 + 1.8 * modernGlass) * uCity : 0.;
        specRefl = skyRefl * reflAmt * paneVar * mix(1., .86, tiny)
                 + (uSunLight * sunGlint + uMoonLight * moonGlint) * paneCoverage * (1. - mullion * .7) * sh;
      }

      // Lit windows at night: crisp amber homes/hotels and cool offices across near, mid, AND far skylines
      // calibrated against the 0.12 night bloom threshold so cities sparkle vividly without fogging out.
      if (uCity > .001) {
        float awake = step(.16, fract(seed * 5.31));
        float urbanTall = smoothstep(14., 38., H);
        float effLit = max(uLit, .22);
        float rate = effLit * (wooden ? .48 : (.56 + .22 * urbanTall)) * (use == 4. ? 1.18 : 1.) * awake;
        // Multi-scale window-cluster LOD: preserve crisp illuminated window dashes/points across every distance
        // (1x1 near -> 2x1 -> 4x2 -> 8x2 far) without collapsing brightness or causing bloom whiteout.
        float cells = max(fw.x, fw.y);
        rate *= mix(1., .36, smoothstep(.2, 1.4, cells));
        float lod = clamp(log2(max(cells * 2.8, 1.)), 0., 3.);
        vec2 k0 = vec2(exp2(floor(lod)), 1.), k1 = vec2(min(k0.x * 2., 8.), 1.);
        k0.y = max(1., min(2., k0.x * .5)); k1.y = max(1., min(2., k1.x * .5));
        float lit0 = step(hash12(floor(id / k0) * vec2(1.7, 3.1) + seed * 31. + (k0.x - 1.) * .37), rate);
        float lit1 = step(hash12(floor(id / k1) * vec2(1.7, 3.1) + seed * 31. + (k1.x - 1.) * .37), rate);
        float lit = mix(lit0, lit1, fract(lod));
        lit = mix(lit, rate * .52, smoothstep(3.0, 6.5, cells));
        float coolMix = ((use == 4. || urbanTall > .45) ? .68 : .18) * mix(step(.38, hash12(id + seed)), .58, tiny);
        float litPane = mix(pane, max(pane, .64 * valid), smoothstep(.18, .55, cells));
        float farBoost = 1. + .16 * smoothstep(.25, 1.2, cells) * (wooden ? .2 : .75);
        float roomLum = mix(1.0, (.80 + .40 * ceilBand - .18 * floorShade) * (1. - .36 * inBlind), roomDetail);
        emit += cityWindowRadiance(coolMix, wooden) * lit * litPane * (1. - mullion) * farBoost * roomLum * .58;
        // Street-level commercial shopfronts & hotel/office lobbies glow warmly along urban blocks.
        float groundFloor = 1. - smoothstep(floorH * 1.1 - fwWall.y, floorH * 1.1 + fwWall.y, vWall.y - .4);
        if (commercialFront) {
          float shopFade = mix(.42, .09, smoothstep(.2, 1.6, cells));
          emit += WARM_WINDOW * groundFloor * mix(smoothstep(.1, .5, f.y), .75, tinyY) * step(0., vWall.y) * shopFade * uCity;
          if (signFasciaMask > .01) {
            float signLit = step(.24, fract(seed * 19.1 + id.x * .31));
            vec3 signEmit = signFasciaCol * vec3(1.06, .98, .88) * (signFasciaMask * signLit * smoothstep(.12, .52, uCity) * .95);
            float sPeak = max(max(signEmit.r, signEmit.g), signEmit.b);
            if (sPeak > 1.42) signEmit *= 1.42 / sPeak;
            emit += signEmit;
          }
        }
        // Select tall skyscrapers (>=52 m) get subtle architectural parapet/crown accent uplighting at night.
        if (!wooden && H >= 52. && fract(seed * 17.31) > .56) {
          float crownAccent = smoothstep(H - 2.6, H - .5, vWall.y);
          vec3 crownCol = fract(seed * 41.7) > .45 ? vec3(.86, .92, 1.0) : vec3(1.0, .82, .56);
          emit += crownCol * crownAccent * .18 * uCity;
        }
        emit *= cityLightShimmer(vWorld);
      }
    }

    albedo *= voxShade;

    // the campus, when it is in focus: clean white facades and a gentle distant teal accent (fades out once close-up detailed campus is active)
    if (campus > 0.){
      float campusFar = campus * clamp(1.0 - uCampusDetail, 0.0, 1.0);
      albedo = mix(albedo, vec3(.62, .66, .66), campusFar * .55);
      float roofline = smoothstep(H - 1.2, H - .2, vWall.y) * (roof ? 0. : 1.);
      vec3 teal = vec3(.39, .86, .9);
      emit += teal * roofline * campusFar * (0.18 + 0.16 * uCity);
      emit += teal * .07 * campusFar * (roof ? .4 : 1.) * (.4 + uCity);
    }

    float snowCov = uSnow > .001 && uSnowLatScale > .001 ? snowCoverAt(n, vWorld, 0.) : 0.;
    vec3 surfAlbedo = snowCov > .01 ? snowMixAlbedo(albedo, vWorld, snowCov) : albedo;
    float cityAglY = roof ? H : max(vWall.y, 0.);
    float cityAo = cityHeightAO(vec3(vWorld.x, cityAglY, vWorld.z));
    sh *= cityHeightShadow(vec3(vWorld.x + n.x * 3.0, cityAglY, vWorld.z + n.z * 3.0), uSunDir);
    vec3 col = shade(surfAlbedo * cityAo, n, vWorld, sh) + specRefl;
    if (snowCov > .01) col = applySnowShading(col, n, vWorld, sh, snowCov);
    if (uWetness > .004) col = applySurfaceRainWeather(col, albedo, n, vWorld, sh, snowCov);
    gl_FragColor = vec4(applyValleyMistEmit(applyHaze(col, emit, vWorld), emit, vWorld), 1.);
  }
`;

// Surveyed regional meshes also consume BUILDING_FS and have no box extents.
const BOX_FS = '#define BOX_FOOTPRINT\n' + BUILDING_FS;

const DEPTH_FS = /* glsl */ `
  #include <packing>
  uniform float uCampusDetail;
  flat varying vec4 vInfo;
  void main(){
    if (vInfo.x > 767.5 && uCampusDetail > .5) discard;
    gl_FragColor = packDepthToRGBA(gl_FragCoord.z);
  }
`;

/**
 * Shared material for Japanese rooftop aviation obstacle lights (航空障害灯) on high-rises.
 * Medium-intensity red beacons (>=115 m) pulse crisply; low-intensity red beacons (65–115 m)
 * burn faintly nearby and dissolve naturally into atmospheric haze at distance.
 */
export function aviationBeaconMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      attribute vec2 aBeacon; // x: phase [0..1], y: flash (1 = pulsing medium-intensity, 0 = steady low-intensity)
      varying float vPower;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 mv = viewMatrix * wp;
        float dist = max(35., -mv.z);
        float night = smoothstep(.18, .68, uCity);
        bool isMedium = aBeacon.y > .5;
        float pulse = isMedium
          ? (.12 + .88 * pow(.5 + .5 * sin(uTime * 3.1 + aBeacon.x * 6.28318), 3.0))
          : (.86 + .14 * sin(uTime * 1.4 + aBeacon.x * 12.566));
        // Realistic atmospheric distance falloff: low-intensity 32 cd bulbs fade by 5.2 km,
        // medium-intensity 2,000 cd flashing beacons soften cleanly before 11.5 km overlooks.
        float farFade = isMedium
          ? (1. - smoothstep(3800., 11500., dist))
          : (1. - smoothstep(1800., 5200., dist));
        vPower = night * pulse * farFade * (isMedium ? .68 : .42);
        float basePx = isMedium ? 680. : 420.;
        gl_PointSize = isMedium
          ? clamp(basePx / dist + 1.2, 1.5, 4.6)
          : clamp(basePx / dist + 1.0, 1.3, 3.4);
        gl_Position = vPower > .015 ? projectionMatrix * mv : vec4(2., 2., 2., 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vPower;
      void main(){
        vec2 d = gl_PointCoord - .5;
        float r2 = dot(d, d);
        if (r2 > .25) discard;
        float core = exp(-r2 * 34.);
        float halo = exp(-r2 * 9.0) * .18;
        vec3 red = mix(vec3(1.0, .07, .03), vec3(1.0, .34, .18), core * .55);
        gl_FragColor = vec4(red * (core * 1.15 + halo) * vPower, 1.);
      }
    `,
  });
}

/** Build a lightweight Points cloud for rooftop aviation obstacle lights. */
export function aviationBeaconPoints(
  positions: Float32Array,
  meta: Float32Array,
  material: THREE.ShaderMaterial,
): THREE.Points | null {
  if (!positions.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aBeacon', new THREE.BufferAttribute(meta, 2));
  geo.computeBoundingSphere();
  const pts = new THREE.Points(geo, material);
  pts.name = 'aviation-beacons';
  return pts;
}

/* ---------- building the meshes ---------- */

function roofFor(b: BoxBuilding) {
  if (b.roof) return b.roof;
  if ((b.kind & 3) !== CLASS.wooden || b.h > 16) return { type: 0, rh: 0 };
  const area = b.w * b.d;
  if (area > 260) {
    // temple halls and big old buildings: tall hipped roofs
    return { type: 2, rh: Math.min(b.h * 0.55, b.d * 0.42) };
  }
  return { type: 1, rh: Math.min(Math.max(b.d * 0.26, 1.2), b.h * 0.4) };
}

function* instancedSteps(shape: THREE.InstancedBufferGeometry, list: PlacedHouse[], pitched: boolean, releaseBuffers = true) {
  const n = list.length;
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(shape.index);
  for (const name of ['position', 'normal', 'aRole']) geo.setAttribute(name, shape.getAttribute(name));
  const pos = new Float32Array(n * 3);
  const size = new Float32Array(n * 3);
  const rot = new Float32Array(n);
  const meta = new Float32Array(n * 4);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxY = -Infinity, minY = Infinity;
  for(let i=0;i<n;i++){
    if(i && i%512===0)yield;
    const {b,y,seed,roofSource}=list[i];
    const r = pitched ? roofFor(roofSource ?? b) : { type: 0, rh: 0 };
    const { lift, inset } = separation(seed);
    const o3 = i * 3, o4 = i * 4;
    pos[o3] = b.x; pos[o3 + 1] = y; pos[o3 + 2] = b.z;
    size[o3] = Math.max(1, b.w - 2 * inset); size[o3 + 1] = b.h + lift; size[o3 + 2] = Math.max(1, b.d - 2 * inset);
    rot[i] = b.angle;
    const campus = inCampus(b.x, b.z) ? 256 + (isDetailed(b.kind, b.h, b.x, b.z) ? 512 : 0) : 0;
    meta[o4] = b.kind + campus; meta[o4 + 1] = seed; meta[o4 + 2] = r.type; meta[o4 + 3] = r.rh;
    if (b.x < minX) minX = b.x; if (b.x > maxX) maxX = b.x;
    if (b.z < minZ) minZ = b.z; if (b.z > maxZ) maxZ = b.z;
    const bottom = y - FOOTING, top = y + b.h + r.rh;
    if (bottom < minY) minY = bottom; if (top > maxY) maxY = top;
  }
  geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(pos, 3));
  geo.setAttribute('iSize', new THREE.InstancedBufferAttribute(size, 3));
  geo.setAttribute('iRot', new THREE.InstancedBufferAttribute(rot, 1));
  geo.setAttribute('iMeta', new THREE.InstancedBufferAttribute(meta, 4));
  geo.instanceCount = n;
  const box = new THREE.Box3(new THREE.Vector3(minX - 40, minY, minZ - 40), new THREE.Vector3(maxX + 40, maxY, maxZ + 40));
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  if (releaseBuffers) {
    releaseAttributeOnUpload(geo.getAttribute('iPos') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iSize') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iRot') as THREE.BufferAttribute);
    releaseAttributeOnUpload(geo.getAttribute('iMeta') as THREE.BufferAttribute);
  }
  return geo;
}

function instanced(shape:THREE.InstancedBufferGeometry,list:PlacedHouse[],pitched:boolean,releaseBuffers=true){
  return finishSteps(instancedSteps(shape,list,pitched,releaseBuffers));
}

function bindLodFade(mesh: THREE.Mesh, mat: THREE.ShaderMaterial) {
  mesh.userData.lodFade = 1;
  mesh.onBeforeRender = (_r, _s, _c, _g, activeMat) => {
    if (activeMat !== mat) return;
    const fade = (mesh.userData.lodFade as number | undefined) ?? 1;
    // Map lodFade (1 = steady, (0,1) = fading in, (-1,0) = fading out) to zero-default uLodCut.
    const cut = fade >= 0.999 ? 0 : fade >= 0 ? 1 - fade : fade;
    const u = mat.uniforms.uLodCut;
    if (u && u.value !== cut) {
      u.value = cut;
      mat.uniformsNeedUpdate = true;
    }
  };
  mesh.onAfterRender = (_r, _s, _c, _g, activeMat) => {
    if (activeMat !== mat) return;
    const u = mat.uniforms.uLodCut;
    if (u && u.value !== 0) {
      u.value = 0;
      mat.uniformsNeedUpdate = true;
    }
  };
}

function splitPolysForFarLod(
  polys: readonly { p: PolyBuilding; y: number; seed: number }[],
): { compactBoxes: PlacedHouse[]; complexPolys: { p: PolyBuilding; y: number; seed: number }[] } {
  const compactBoxes: PlacedHouse[] = [];
  const complexPolys: { p: PolyBuilding; y: number; seed: number }[] = [];
  for (const entry of polys) {
    const cls = classifyPolyForFarLod(entry.p.ring);
    if (cls.compact) {
      compactBoxes.push({
        b: {
          x: cls.cx,
          z: cls.cz,
          w: cls.w,
          d: cls.d,
          angle: cls.angle,
          h: entry.p.h,
          ground: entry.p.ground,
          kind: entry.p.kind,
          roof: { type: 0, rh: 0 },
        },
        y: entry.y,
        seed: entry.seed,
      });
    } else {
      const simplified = simplifyFootprintRing(entry.p.ring, 2.4);
      complexPolys.push({
        p: simplified === entry.p.ring ? entry.p : { ...entry.p, ring: simplified },
        y: entry.y,
        seed: entry.seed,
      });
    }
  }
  return { compactBoxes, complexPolys };
}

/** Distant regional streets share Kyoto's panorama unit meshes, window shader and roof profiles. */
export async function residentHouseBatch(env:Env,houses:PlacedHouse[],pitched:boolean,slots:number[],
  nearby:THREE.DataTexture,detail:{value:THREE.Vector4}){
  const sides=walls(1).filter(face=>face.n[0]>0 || face.n[2]>0);
  const shape=pitched?pitchedShape(sides):flatShape(sides);
  const geometry=await prepareSteps(instancedSteps(shape,houses,pitched));
  shape.dispose();
  const slotAttr = new THREE.InstancedBufferAttribute(new Uint8Array(slots), 1);
  releaseAttributeOnUpload(slotAttr);
  geometry.setAttribute('iSlot', slotAttr);
  const material=new THREE.ShaderMaterial({
    uniforms:buildingUniforms(env,{blockOverview:true,districtHouses:true,nearby,detail}),
    vertexShader:INSTANCE_VS,fragmentShader:BOX_FS});
  material.customProgramCacheKey=()=>'building-inst-color';
  const mesh=new THREE.Mesh(geometry,material);
  if (pitched) {
    // Share the exact per-house GPU buffers and compiled program with a 6-triangle far box for distant zoom-12 districts.
    const farShape = flatShape(sides);
    const farGeo = instanceShape(farShape, geometry);
    farGeo.setAttribute('iSlot', slotAttr);
    farShape.dispose();
    const farMat = new THREE.ShaderMaterial({
      uniforms: buildingUniforms(env, { blockOverview: true, districtHouses: true, farBox: true, nearby, detail }),
      vertexShader: INSTANCE_VS,
      fragmentShader: BOX_FS,
    });
    farMat.customProgramCacheKey = () => 'building-inst-color';
    mesh.userData.farLod = {
      nearGeo: geometry,
      nearMat: material,
      farGeo,
      farMat,
      isFar: false,
      setFar(far: boolean) {
        if (this.isFar === far) return;
        this.isFar = far;
        mesh.geometry = far ? farGeo : geometry;
        mesh.material = far ? farMat : material;
      },
      dispose() {
        // Restore near before caller disposes mesh.geometry/material, and dispose far extras once.
        mesh.geometry = geometry;
        mesh.material = material;
        for (const name of ['iPos', 'iSize', 'iRot', 'iMeta', 'iSlot']) farGeo.deleteAttribute(name);
        farGeo.dispose();
        farMat.dispose();
      },
    };
  }
  return mesh;
}

/** Walls and a triangulated flat roof for each outline, merged into one geometry. */
function* extrudedSteps(list: { p: PolyBuilding; y: number; seed: number }[], keepForPanorama = false) {
  // Six wall vertices per edge and at most (m-2) roof triangles per simple ring.
  const capacity=list.reduce((n,{p})=>n+6*p.ring.length/2+3*Math.max(0,p.ring.length/2-2),0);
  const pos=new Float32Array(3*capacity),nrm=new Float32Array(3*capacity);
  const wall=new Float32Array(2*capacity),info=new Float32Array(4*capacity);
  let count=0,pointsSinceYield=0;
  /** Write one triangle of vertices (x,y,z,u,v) wound counter-clockwise around outward normal (nx,ny,nz). */
  const tri = (
    ax: number, ay: number, az: number, au: number, av: number,
    bx: number, by: number, bz: number, bu: number, bv: number,
    cx: number, cy: number, cz: number, cu: number, cv: number,
    nx: number, ny: number, nz: number,
    i0: number, i1: number, i2: number, i3: number,
  ) => {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const dot = (aby * acz - abz * acy) * nx + (abz * acx - abx * acz) * ny + (abx * acy - aby * acx) * nz;
    const flip = dot < 0;
    const p1x = flip ? cx : bx, p1y = flip ? cy : by, p1z = flip ? cz : bz, p1u = flip ? cu : bu, p1v = flip ? cv : bv;
    const p2x = flip ? bx : cx, p2y = flip ? by : cy, p2z = flip ? bz : cz, p2u = flip ? bu : cu, p2v = flip ? bv : cv;
    let o3 = count * 3, o2 = count * 2, o4 = count * 4;
    pos[o3] = ax; pos[o3 + 1] = ay; pos[o3 + 2] = az;
    pos[o3 + 3] = p1x; pos[o3 + 4] = p1y; pos[o3 + 5] = p1z;
    pos[o3 + 6] = p2x; pos[o3 + 7] = p2y; pos[o3 + 8] = p2z;
    nrm[o3] = nx; nrm[o3 + 1] = ny; nrm[o3 + 2] = nz;
    nrm[o3 + 3] = nx; nrm[o3 + 4] = ny; nrm[o3 + 5] = nz;
    nrm[o3 + 6] = nx; nrm[o3 + 7] = ny; nrm[o3 + 8] = nz;
    wall[o2] = au; wall[o2 + 1] = av;
    wall[o2 + 2] = p1u; wall[o2 + 3] = p1v;
    wall[o2 + 4] = p2u; wall[o2 + 5] = p2v;
    info[o4] = i0; info[o4 + 1] = i1; info[o4 + 2] = i2; info[o4 + 3] = i3;
    info[o4 + 4] = i0; info[o4 + 5] = i1; info[o4 + 6] = i2; info[o4 + 7] = i3;
    info[o4 + 8] = i0; info[o4 + 9] = i1; info[o4 + 10] = i2; info[o4 + 11] = i3;
    count += 3;
  };
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const { p, y, seed } of list) {
    const r = p.ring;
    const m = r.length / 2;
    if(pointsSinceYield>=256){yield;pointsSinceYield=0;}
    pointsSinceYield+=m;
    const top = y + p.h + separation(seed).lift;
    const bottom = y - FOOTING;
    // signed area decides which side of each edge is outside
    let area = 0;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      area += r[i * 2] * r[j * 2 + 1] - r[j * 2] * r[i * 2 + 1];
    }
    const out = area >= 0 ? 1 : -1;
    let along = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < m; i++) {
      cx += r[i * 2];
      cz += r[i * 2 + 1];
    }
    cx /= m; cz /= m;
    const campus = inCampus(cx, cz) ? 256 + (isDetailed(p.kind, p.h, cx, cz) ? 512 : 0) : 0;
    const i0 = p.kind + campus, i1 = seed, i2 = p.h;
    if (bottom < minY) minY = bottom;
    if (top > maxY) maxY = top;
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ax = r[i * 2], az = r[i * 2 + 1], bx = r[j * 2], bz = r[j * 2 + 1];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const nx = (out * (bz - az)) / len, nz = (-out * (bx - ax)) / len;
      const u0 = along, u1 = along + len;
      tri(ax, bottom, az, u0, -FOOTING, bx, bottom, bz, u1, -FOOTING, bx, top, bz, u1, p.h, nx, 0, nz, i0, i1, i2, 0);
      tri(ax, bottom, az, u0, -FOOTING, bx, top, bz, u1, p.h, ax, top, az, u0, p.h, nx, 0, nz, i0, i1, i2, 0);
      along = u1;
      if (ax < minX) minX = ax; if (ax > maxX) maxX = ax;
      if (az < minZ) minZ = az; if (az > maxZ) maxZ = az;
    }
    const contour: THREE.Vector2[] = new Array(m);
    for (let i = 0; i < m; i++) contour[i] = new THREE.Vector2(r[i * 2], r[i * 2 + 1]);
    for (const t of THREE.ShapeUtils.triangulateShape(contour, [])) {
      const a = contour[t[0]], b = contour[t[1]], c = contour[t[2]];
      tri(a.x, top, a.y, a.x, a.y, b.x, top, b.y, b.x, b.y, c.x, top, c.y, c.x, c.y, 0, 1, 0, i0, i1, i2, 3);
    }
  }
  const box = minX <= maxX ? new THREE.Box3(new THREE.Vector3(minX, minY, minZ), new THREE.Vector3(maxX, maxY, maxZ)) : new THREE.Box3();
  const geo = new THREE.BufferGeometry();
  // Copy trimmed slices so over-allocated worst-case scratch buffers are released immediately.
  geo.setAttribute('position', new THREE.BufferAttribute(pos.slice(0,count*3), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm.slice(0,count*3), 3));
  geo.setAttribute('aWall', new THREE.BufferAttribute(wall.slice(0,count*2), 2));
  geo.setAttribute('aInfo', new THREE.BufferAttribute(info.slice(0,count*4), 4));
  geo.boundingBox = box;
  geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
  // Central Kyoto keeps position & aInfo for async Shogunzuka panorama visibility baking;
  // normal & aWall (and all non-panorama districts) release CPU buffers right after GPU upload.
  releaseGeometryOnUpload(geo, keepForPanorama ? { keep: ['position', 'aInfo'], skipBounds: true } : { skipBounds: true });
  return geo;
}

/**
 * `keep` can thin out the boxes (phones leave out small houses far from the viewpoint);
 * `dressed` buildings have facades modelled elsewhere and get no facade or roof details.
 */
type PanoramaEye = { x: number; z: number };

/** Keep the same measured positions and facade seeds when changing the unit mesh. */
function instanceShape(shape: THREE.InstancedBufferGeometry, source: THREE.InstancedBufferGeometry) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(shape.index);
  for (const name of ['position', 'normal', 'aRole', 'aLevel']) geometry.setAttribute(name, shape.getAttribute(name));
  for (const name of ['iPos', 'iSize', 'iRot', 'iMeta']) geometry.setAttribute(name, source.getAttribute(name));
  geometry.instanceCount = source.instanceCount;
  geometry.boundingBox = source.boundingBox;
  geometry.boundingSphere = source.boundingSphere;
  return geometry;
}

export function* buildCitySteps(env: Env, hf: Pick<Heightfield,'height'>, data: CityData, keep: (b: BoxBuilding) => boolean, quality: number, dressed: CityPredicate=()=>false, panoramaEye?: PanoramaEye, replaceable?: ReadonlySet<BoxBuilding | PolyBuilding>, emitBeacons = true, aerial?: BuildingAerialUniforms) {
  const group = new THREE.Group();
  const fallback = new THREE.Group();
  if (replaceable) group.add(fallback);
  const detailMat = detailMaterial(env, VOXEL);
  const instMat = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { blockOverview: true, aerial }),
    vertexShader: INSTANCE_VS,
    fragmentShader: BOX_FS,
  });
  instMat.customProgramCacheKey = () => 'building-inst-color';
  const farBoxMat = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { blockOverview: true, farBox: true, aerial }),
    vertexShader: INSTANCE_VS,
    fragmentShader: BOX_FS,
  });
  farBoxMat.customProgramCacheKey = () => 'building-inst-color';
  const polyMat = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { aerial }),
    vertexShader: POLY_VS,
    fragmentShader: BUILDING_FS,
  });
  polyMat.customProgramCacheKey = () => 'building-poly-color';
  const instDepth = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { blockOverview: true, blockOverviewShadow: true }),
    vertexShader: INSTANCE_VS,
    fragmentShader: DEPTH_FS,
  });
  instDepth.customProgramCacheKey = () => 'building-inst-depth';
  const farBoxDepth = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { blockOverview: true, blockOverviewShadow: true, farBox: true }),
    vertexShader: INSTANCE_VS,
    fragmentShader: DEPTH_FS,
  });
  farBoxDepth.customProgramCacheKey = () => 'building-inst-depth';
  const polyDepth = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env),
    vertexShader: POLY_VS,
    fragmentShader: DEPTH_FS,
  });
  polyDepth.customProgramCacheKey = () => 'building-poly-depth';
  const stepMat = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { stepped: true, aerial }),
    vertexShader: INSTANCE_VS,
    fragmentShader: BOX_FS,
  });
  stepMat.customProgramCacheKey = () => 'building-inst-color';
  const stepDepth = new THREE.ShaderMaterial({
    uniforms: buildingUniforms(env, { stepped: true }),
    vertexShader: INSTANCE_VS,
    fragmentShader: DEPTH_FS,
  });
  stepDepth.customProgramCacheKey = () => 'building-inst-depth';
  const beaconMat = emitBeacons ? aviationBeaconMaterial(env) : null;
  const beaconPos: number[] = [];
  const beaconMeta: number[] = [];
  const facingWalls = walls(1).filter(face => face.n[0] > 0 || face.n[2] > 0);
  const flat = flatShape(facingWalls);
  const pitched = pitchedShape(facingWalls);
  const stepped = steppedShape();
  const overview = panoramaEye ? new THREE.Group() : null;
  const proxyShapes = overview ? { flat, pitched } : null;
  const proxyMaterial = overview ? new THREE.ShaderMaterial({ uniforms: buildingUniforms(env, { blockOverview: true, aerial }), vertexShader: INSTANCE_VS, fragmentShader: BOX_FS }) : null;
  if (proxyMaterial) proxyMaterial.customProgramCacheKey = () => 'building-inst-color';
  const blocks: { proxy: THREE.Group; originals: THREE.Mesh[]; distance: number }[] = [];
  let complete = false;
  try {
  type ChunkLod = {
    x: number;
    y: number;
    z: number;
    flatMesh: THREE.Mesh | null;
    polyMesh: THREE.Mesh | null;
    pitchedMesh: THREE.Mesh | null;
    steppedMesh: THREE.Mesh | null;
    farBoxMesh: THREE.Mesh | null;
    farPolyMesh: THREE.Mesh | null;
    roofState: RoofLod;
    isFar: boolean;
    fadeT: number;
    fadeOut: THREE.Mesh[];
    fadeIn: THREE.Mesh[];
  };
  const chunkLods: ChunkLod[] = [];

  type Chunk = { x: number; z: number; parent: THREE.Group; flat: PlacedHouse[]; pitched: PlacedHouse[]; polys: { p: PolyBuilding; y: number; seed: number }[] };
  const chunks = new Map<string, Chunk>();
  const chunkOf = (x: number, z: number, building: BoxBuilding | PolyBuilding) => {
    const proxy = replaceable?.has(building);
    const key = `${Math.floor(x / CHUNK)},${Math.floor(z / CHUNK)}${proxy ? ':fallback' : ''}`;
    let c = chunks.get(key);
    if (!c) chunks.set(key, (c = { x: (Math.floor(x / CHUNK) + .5) * CHUNK, z: (Math.floor(z / CHUNK) + .5) * CHUNK, parent: proxy ? fallback : group, flat: [], pitched: [], polys: [] }));
    return c;
  };
  for(let i=0;i<data.boxes.length;i++) {
    if(i && i%512===0)yield;
    const b=data.boxes[i];
    if (!keep(b)) continue;
    const y = hf.height(b.x, b.z) + b.ground;
    const seed = hash1(i * 7 + 3);
    const c = chunkOf(b.x, b.z, b);
    if (roofFor(b).type > 0) c.pitched.push({ b, y, seed });
    else c.flat.push({ b, y, seed });
    if (emitBeacons && b.h >= 65 && b.w * b.d >= 180 && (b.kind & 3) !== CLASS.wooden && !dressed(b)) {
      const top = y + b.h + 1.9;
      const flash = b.h >= 115 ? 1 : 0;
      const ca = Math.cos(b.angle), sa = Math.sin(b.angle);
      const hw = b.w * 0.42, hd = b.d * 0.42;
      if (b.h >= 135) {
        beaconPos.push(b.x + ca * hw - sa * hd, top, b.z + sa * hw + ca * hd);
        beaconMeta.push(seed, flash);
        beaconPos.push(b.x - ca * hw + sa * hd, top, b.z - sa * hw - ca * hd);
        beaconMeta.push(seed, flash);
      } else {
        beaconPos.push(b.x, top, b.z);
        beaconMeta.push(seed, flash);
      }
    }
  }
  for(let i=0;i<data.polys.length;i++) {
    if(i && i%512===0)yield;
    const p=data.polys[i];
    const cx = p.ring[0];
    const cz = p.ring[1];
    const y = hf.height(cx, cz) + p.ground;
    const seed = hash1(i * 13 + 5);
    chunkOf(cx, cz, p).polys.push({ p, y, seed });
    if (emitBeacons && p.h >= 65 && (p.kind & 3) !== CLASS.wooden && !dressed(p)) {
      let mx = 0, mz = 0, area2 = 0;
      const m = p.ring.length / 2;
      for (let k = 0; k < m; k++) {
        const j = (k + 1) % m;
        mx += p.ring[k * 2]; mz += p.ring[k * 2 + 1];
        area2 += p.ring[k * 2] * p.ring[j * 2 + 1] - p.ring[j * 2] * p.ring[k * 2 + 1];
      }
      if (Math.abs(area2) * 0.5 >= 180) {
        beaconPos.push(mx / m, y + p.h + 1.9, mz / m);
        beaconMeta.push(seed, p.h >= 115 ? 1 : 0);
      }
    }
  }

  /**
   * Facade and roof details, in tiles modelled the first time the camera comes near them: the
   * small parts (ledges, balconies) show close to the camera, the rest a little further out.
   * The parts are under a metre thick, finer than a texel of the sun's shadow map, so none casts one.
   */
  type Tile = { x: number; y: number; z: number; parent: THREE.Group; flat: Chunk['flat']; polys: Chunk['polys']; done: boolean; near: THREE.Mesh | null; mid: THREE.Mesh | null };
  const tiles = new Map<string, Tile>();
  const tileOf = (x: number, z: number, parent: THREE.Group) => {
    const kx = Math.floor(x / DETAIL_TILE), kz = Math.floor(z / DETAIL_TILE);
    const key = `${kx},${kz}${parent === fallback ? ':fallback' : ''}`;
    let t = tiles.get(key);
    if (!t) {
      const cx = (kx + 0.5) * DETAIL_TILE, cz = (kz + 0.5) * DETAIL_TILE;
      tiles.set(key, (t = { x: cx, y: hf.height(cx, cz), z: cz, parent, flat: [], polys: [], done: false, near: null, mid: null }));
    }
    return t;
  };
  let tiled=0;
  for (const c of chunks.values()) {
    for (const e of c.flat) { if(++tiled%512===0)yield; if (!inCampus(e.b.x, e.b.z) && !dressed(e.b)) tileOf(e.b.x, e.b.z, c.parent).flat.push(e); }
    for (const e of c.polys) { if(++tiled%512===0)yield; if (!inCampus(e.p.ring[0], e.p.ring[1]) && !dressed(e.p)) tileOf(e.p.ring[0], e.p.ring[1], c.parent).polys.push(e); }
  }
  const tileList = Array.from(tiles.values());
  const modelDetails = (t: Tile) => {
    const lists = { near: new DetailList(), mid: new DetailList() };
    for (const { b, y, seed } of t.flat) {
      const { lift, inset } = separation(seed);
      boxDetails(lists, b, Math.max(1, b.w - 2 * inset), Math.max(1, b.d - 2 * inset), b.h + lift, y, seed);
    }
    for (const { p, y, seed } of t.polys) polyDetails(lists, p.ring, p.kind, p.h + separation(seed).lift, y, seed);
    const mesh = (list: DetailList) => {
      if (!list.count) return null;
      const m = detailMesh(list, detailMat);
      m.visible = false;
      t.parent.add(m);
      return m;
    };
    t.near = mesh(lists.near);
    t.mid = mesh(lists.mid);
    t.flat.length = 0;
    t.polys.length = 0;
    t.done = true;
  };

  const keepForPanorama = Boolean(panoramaEye);
  const isProtected = (b: BoxBuilding) => dressed(b) || inCampus(b.x, b.z);
  const blockGeometry = (shape: THREE.InstancedBufferGeometry, full: THREE.InstancedBufferGeometry, houses: PlacedHouse[], hasRoofs: boolean) => {
    const compact = panoramaHouses(houses, isProtected);
    return compact.length === houses.length ? instanceShape(shape, full) : instanced(shape, compact, hasRoofs, !keepForPanorama);
  };
  for (const c of chunks.values()) {
    yield;
    const add = (geo: THREE.BufferGeometry, mat: THREE.ShaderMaterial, depth: THREE.ShaderMaterial) => {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.depthMaterial = depth;
      bindLodFade(mesh, mat);
      c.parent.add(mesh);
      return mesh;
    };
    let block: (typeof blocks)[number] | undefined;
    if (panoramaEye && overview && c.parent !== fallback && (c.flat.length || c.pitched.length)) {
      const west = panoramaEye.x - c.x, across = Math.abs(panoramaEye.z - c.z);
      const distance = Math.hypot(Math.max(0, west - CHUNK / 2), Math.max(0, across - CHUNK / 2));
      if (west > CHUNK / 2 && across < west * 1.25 && distance >= 850) {
        block = { proxy: new THREE.Group(), originals: [], distance };
        block.proxy.visible = false;
        overview.add(block.proxy);
        blocks.push(block);
      }
    }
    let flatMesh: THREE.Mesh | null = null;
    let polyMesh: THREE.Mesh | null = null;
    let pitchedMesh: THREE.Mesh | null = null;
    let steppedMesh: THREE.Mesh | null = null;
    let centerX = c.x;
    let centerY = hf.height(c.x, c.z);
    let centerZ = c.z;
    if (c.flat.length) {
      const full = instanced(flat, c.flat, false, !keepForPanorama);
      flatMesh = add(full, instMat, instDepth);
      if (full.boundingSphere) {
        centerX = full.boundingSphere.center.x;
        centerY = full.boundingSphere.center.y;
        centerZ = full.boundingSphere.center.z;
      }
      if (block && proxyShapes && proxyMaterial) {
        block.originals.push(flatMesh);
        block.proxy.add(new THREE.Mesh(blockGeometry(proxyShapes.flat, full, c.flat, false), proxyMaterial));
      }
    }
    if (c.polys.length) {
      const polyGeo = yield* extrudedSteps(c.polys, keepForPanorama);
      polyMesh = add(polyGeo, polyMat, polyDepth);
      if (!flatMesh && polyGeo.boundingSphere) {
        centerX = polyGeo.boundingSphere.center.x;
        centerY = polyGeo.boundingSphere.center.y;
        centerZ = polyGeo.boundingSphere.center.z;
      }
    }
    if (c.pitched.length) {
      const far = instanced(pitched, c.pitched, true, !keepForPanorama);
      // the stepped houses share the far set's per-house data
      const near = instanceShape(stepped, far);
      const center = far.boundingSphere!.center;
      centerX = center.x;
      centerY = center.y;
      centerZ = center.z;
      pitchedMesh = add(far, instMat, instDepth);
      steppedMesh = add(near, stepMat, stepDepth);
      steppedMesh.visible = false;
      if (block && proxyShapes && proxyMaterial) {
        block.originals.push(steppedMesh, pitchedMesh);
        block.proxy.add(new THREE.Mesh(blockGeometry(proxyShapes.pitched, far, c.pitched, true), proxyMaterial));
      }
    }
    // Build a single 6-triangle far-box batch merging flat, row-clustered pitched, and compact OBB polys,
    // plus a simplified extruded mesh only for large concave polygons in this chunk.
    const { compactBoxes, complexPolys } = c.polys.length ? splitPolysForFarLod(c.polys) : { compactBoxes: [], complexPolys: [] };
    const farHouses: PlacedHouse[] = [];
    if (c.flat.length) {
      for (const h of mergeFarBlockHouses(c.flat, isProtected)) farHouses.push(h);
    }
    if (c.pitched.length) {
      for (const h of mergeFarBlockHouses(c.pitched, isProtected)) farHouses.push(h);
    }
    for (const h of compactBoxes) farHouses.push(h);
    let farBoxMesh: THREE.Mesh | null = null;
    let farPolyMesh: THREE.Mesh | null = null;
    if (farHouses.length) {
      const farBoxGeo = instanced(flat, farHouses, true, true);
      farBoxMesh = add(farBoxGeo, farBoxMat, farBoxDepth);
      farBoxMesh.visible = false;
      if (block) block.originals.push(farBoxMesh);
    }
    if (complexPolys.length) {
      const farPolyGeo = yield* extrudedSteps(complexPolys, false);
      farPolyMesh = add(farPolyGeo, polyMat, polyDepth);
      farPolyMesh.visible = false;
      if (block) block.originals.push(farPolyMesh);
    }
    if (flatMesh || polyMesh || pitchedMesh || farBoxMesh || farPolyMesh) {
      chunkLods.push({
        x: centerX,
        y: centerY,
        z: centerZ,
        flatMesh,
        polyMesh,
        pitchedMesh,
        steppedMesh,
        farBoxMesh,
        farPolyMesh,
        roofState: 'pitched',
        isFar: false,
        fadeT: 1,
        fadeOut: [],
        fadeIn: [],
      });
    }
  }
  if (beaconMat && beaconPos.length) {
    const beacons = aviationBeaconPoints(new Float32Array(beaconPos), new Float32Array(beaconMeta), beaconMat);
    if (beacons) group.add(beacons);
  }
  let lastPanoramaScale = 0;
  let lastLodKey = '';
  let lastTileKey = '';
  let lastGroupVis = false, lastFallbackVis = false, hasPendingTile = true;
  let activeFades = 0;
  const activeMeshesOf = (l: ChunkLod, isFar: boolean, roof: RoofLod): THREE.Mesh[] => {
    const out: THREE.Mesh[] = [];
    if (isFar) {
      if (l.farBoxMesh) out.push(l.farBoxMesh);
      if (l.farPolyMesh) out.push(l.farPolyMesh);
    } else {
      if (l.flatMesh) out.push(l.flatMesh);
      if (l.polyMesh) out.push(l.polyMesh);
      if (l.pitchedMesh && l.steppedMesh) out.push(roof === 'stepped' ? l.steppedMesh : l.pitchedMesh);
    }
    return out;
  };
  const finishFade = (l: ChunkLod) => {
    for (let j = 0; j < l.fadeOut.length; j++) {
      l.fadeOut[j].visible = false;
      l.fadeOut[j].userData.lodFade = 1;
    }
    for (let j = 0; j < l.fadeIn.length; j++) {
      l.fadeIn[j].visible = true;
      l.fadeIn[j].userData.lodFade = 1;
    }
    l.fadeOut.length = 0;
    l.fadeIn.length = 0;
    l.fadeT = 1;
  };
  complete = true;
  return {
    group, overview, fallback,
    // Streamed street tiles also own materials for details that are created later.
    materials: [instMat, farBoxMat, polyMat, stepMat, detailMat],
    dispose(){
      tileList.length = 0;
      tiles.clear();
      group.traverse(object=>{if(object instanceof THREE.Mesh || object instanceof THREE.Points)object.geometry.dispose();});
      overview?.traverse(object=>{if(object instanceof THREE.Mesh)object.geometry.dispose();});
      for(const material of [instMat,farBoxMat,polyMat,stepMat,detailMat,instDepth,farBoxDepth,polyDepth,stepDepth,proxyMaterial,beaconMat])material?.dispose();
      flat.dispose();pitched.dispose();stepped.dispose();
    },
    /**
     * Swap stepped, pitched, and far block-proxy LODs, and show facade details, by distance,
     * altitude, screen focal length, and adaptive quality tier; call once a frame.
     * Returns true when chunk LODs changed (so the sun's shadow map can update).
     */
    updateLod(
      eye: { x: number; y: number; z: number },
      panoramaFocalPixels = 0,
      scheduleDetail?: (distance: number, build: () => void) => void,
      options?: CityLodOptions,
    ) {
      let changed = false;
      const tier: QualityTier = options?.tier ?? 4;
      const budget = buildingLodBudgetForTier(tier);
      const focalPixels = options?.focalPixels ?? (panoramaFocalPixels > 0 ? panoramaFocalPixels : DEFAULT_FOCAL_PIXELS);
      const groundY = options?.groundY ?? hf.height(eye.x, eye.z);
      const altitudeAgl = Math.max(0, eye.y - groundY);
      const dt = options?.dt ?? 0;
      const allowFar = panoramaFocalPixels <= 0;

      if (panoramaFocalPixels !== lastPanoramaScale) {
        lastPanoramaScale = panoramaFocalPixels;
        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i];
          // Keep full geometry where a 1.5 m detail still spans a screen pixel.
          const use = panoramaFocalPixels > 0 && block.distance > 1.5 * panoramaFocalPixels;
          if (use === block.proxy.visible) continue;
          block.proxy.visible = use;
          // Layer 1 still draws the measured buildings into the sun shadow map.
          for (let j = 0; j < block.originals.length; j++) {
            const mesh = block.originals[j];
            if (use) mesh.layers.disable(0); else mesh.layers.enable(0);
          }
        }
      }

      // Advance any in-flight dithered cross-fades even when the camera pauses mid-transition.
      if (activeFades > 0) {
        activeFades = 0;
        const step = dt > 0 ? dt / LOD_FADE_SECONDS : 1;
        for (let i = 0; i < chunkLods.length; i++) {
          const l = chunkLods[i];
          if (l.fadeT >= 1) continue;
          l.fadeT = Math.min(1, l.fadeT + step);
          if (l.fadeT >= 1) {
            finishFade(l);
          } else {
            for (let j = 0; j < l.fadeIn.length; j++) l.fadeIn[j].userData.lodFade = l.fadeT;
            for (let j = 0; j < l.fadeOut.length; j++) l.fadeOut[j].userData.lodFade = -l.fadeT;
            activeFades++;
          }
        }
      }

      const lodKey = `${eye.x.toFixed(1)},${eye.y.toFixed(1)},${eye.z.toFixed(1)},${tier},${Math.round(focalPixels)},${allowFar ? 1 : 0}`;
      if (lodKey !== lastLodKey) {
        lastLodKey = lodKey;
        for (let i = 0; i < chunkLods.length; i++) {
          const l = chunkLods[i];
          const dx = l.x - eye.x;
          const dy = l.y - eye.y;
          const dz = l.z - eye.z;
          const horizDist = Math.hypot(dx, dz);
          const dist3d = Math.hypot(horizDist, dy);
          const canFar = allowFar && Boolean(l.farBoxMesh || l.farPolyMesh);
          const nextRoof = l.pitchedMesh
            ? selectRoofLod(l.roofState, horizDist, dist3d, altitudeAgl, focalPixels, budget, canFar)
            : 'pitched';
          const nextFar = l.pitchedMesh
            ? nextRoof === 'far'
            : selectChunkFarLod(l.isFar, dist3d, altitudeAgl, focalPixels, budget, canFar);
          if (nextFar === l.isFar && nextRoof === l.roofState) continue;

          if (l.fadeT < 1) finishFade(l);
          const prevActive = activeMeshesOf(l, l.isFar, l.roofState);
          l.isFar = nextFar;
          l.roofState = nextRoof;
          const nextActive = activeMeshesOf(l, nextFar, nextRoof);
          const outMeshes = prevActive.filter(m => !nextActive.includes(m));
          const inMeshes = nextActive.filter(m => !prevActive.includes(m));

          if (dt > 0 && outMeshes.length && inMeshes.length) {
            const startT = Math.min(0.95, Math.max(0.06, dt / LOD_FADE_SECONDS));
            l.fadeOut = outMeshes;
            l.fadeIn = inMeshes;
            l.fadeT = startT;
            for (let j = 0; j < inMeshes.length; j++) {
              inMeshes[j].visible = true;
              inMeshes[j].userData.lodFade = startT;
            }
            for (let j = 0; j < outMeshes.length; j++) {
              outMeshes[j].visible = true;
              outMeshes[j].userData.lodFade = -startT;
            }
            activeFades++;
          } else {
            for (let j = 0; j < outMeshes.length; j++) {
              outMeshes[j].visible = false;
              outMeshes[j].userData.lodFade = 1;
            }
            for (let j = 0; j < inMeshes.length; j++) {
              inMeshes[j].visible = true;
              inMeshes[j].userData.lodFade = 1;
            }
          }
          changed = true;
        }
      }

      // one tile's details are modelled per frame, the nearest first, so flying into a new area never stalls
      const groupVis = group.visible;
      const fallbackVis = !replaceable || fallback.visible;
      const tileKey = `${eye.x.toFixed(1)},${eye.y.toFixed(1)},${eye.z.toFixed(1)},${tier},${Math.round(focalPixels)}`;
      if (tileKey !== lastTileKey || groupVis !== lastGroupVis || fallbackVis !== lastFallbackVis || hasPendingTile) {
        lastTileKey = tileKey;
        lastGroupVis = groupVis;
        lastFallbackVis = fallbackVis;
        const { midSq: detailMidSq, nearSq: detailNearSq } = selectDetailRadiiSq(altitudeAgl, focalPixels, budget, quality);
        let next: Tile | null = null, nextDistanceSq = detailMidSq;
        for (let i = 0; i < tileList.length; i++) {
          const t = tileList[i];
          if (!t.parent.visible) continue;
          const dx = t.x - eye.x, dy = t.y - eye.y, dz = t.z - eye.z;
          const distanceSq = dx * dx + dy * dy + dz * dz;
          if (!t.done && distanceSq < nextDistanceSq) {
            next = t;
            nextDistanceSq = distanceSq;
          }
          if (t.mid) t.mid.visible = distanceSq < detailMidSq;
          if (t.near) t.near.visible = distanceSq < detailNearSq;
        }
        hasPendingTile = next !== null;
        if (next) {
          const tile=next;
          const build=()=>{
            modelDetails(tile);
            if (tile.mid) tile.mid.visible = true;
            if (tile.near) tile.near.visible = nextDistanceSq < detailNearSq;
          };
          if(scheduleDetail)scheduleDetail(Math.sqrt(nextDistanceSq),build);else build();
        }
      }
      return changed;
    },
  };
  } finally {
    if(!complete){
      group.traverse(object=>{if(object instanceof THREE.Mesh || object instanceof THREE.Points)object.geometry.dispose();});
      overview?.traverse(object => { if (object instanceof THREE.Mesh) object.geometry.dispose(); });
      proxyMaterial?.dispose();
      beaconMat?.dispose();
      for(const material of [detailMat,instMat,farBoxMat,polyMat,instDepth,farBoxDepth,polyDepth,stepMat,stepDepth])material.dispose();
      flat.dispose();pitched.dispose();stepped.dispose();
    }
  }
}

export { prepareCityMaterials } from './city-materials.ts';

type CityData = { boxes: BoxBuilding[]; polys: PolyBuilding[] };
type CityPredicate = (b: BoxBuilding | PolyBuilding) => boolean;
export function buildCity(env:Env,hf:Pick<Heightfield,'height'>,data:CityData,keep:(b:BoxBuilding)=>boolean=()=>true,quality=1,dressed:CityPredicate=()=>false) {
  const steps=buildCitySteps(env,hf,data,keep,quality,dressed);
  for(;;){const step=steps.next();if(step.done)return step.value;}
}

/** Keep the renderer responsive while a neighbouring region builds its city. */
export async function buildCityAsync(env:Env,hf:Pick<Heightfield,'height'>,data:CityData,keep:(b:BoxBuilding)=>boolean,quality:number,current:()=>boolean,dressed:CityPredicate=()=>false,panoramaEye?:PanoramaEye,replaceable?:ReadonlySet<BoxBuilding | PolyBuilding>,emitBeacons=true,aerial?:BuildingAerialUniforms) {
  const steps=buildCitySteps(env,hf,data,keep,quality,dressed,panoramaEye,replaceable,emitBeacons,aerial);
  try {
    while(current()){
      const start=performance.now();
      do {const step=steps.next();if(step.done)return step.value;} while(current()&&hasFrameBudget(performance.now()-start));
      await yieldFrameWork(performance.now()-start);
    }
    return null;
  } finally {steps.return(undefined as never);}
}

/** Resident rooflines use the same outlines, roof shapes and night windows as the core.
 * Only nearby regional models need individual balconies, stepped tiles and shadow-map submissions. */
export async function buildResidentCity(env:Env,hf:Pick<Heightfield,'height'>,data:CityData,extent?:Box,step?:()=>Promise<void>) {
  const mesh=new THREE.Group();
  const lodMesh=new THREE.Group();
  const detailBox={value:new THREE.Vector4()};
  const regionalOverview=Boolean(extent);
  const houses=new THREE.ShaderMaterial({
    uniforms:buildingUniforms(env,{regionalOverview,blockOverview:true,detailBox}),
    vertexShader:INSTANCE_VS,fragmentShader:BOX_FS,
  });
  houses.customProgramCacheKey=()=>'building-inst-color';
  const farHousesMat=new THREE.ShaderMaterial({
    uniforms:buildingUniforms(env,{regionalOverview,blockOverview:true,farBox:true,detailBox}),
    vertexShader:INSTANCE_VS,fragmentShader:BOX_FS,
  });
  farHousesMat.customProgramCacheKey=()=>'building-inst-color';
  const polygons=new THREE.ShaderMaterial({
    uniforms:buildingUniforms(env,{regionalOverview,detailBox}),
    vertexShader:POLY_VS,fragmentShader:BUILDING_FS,
  });
  polygons.customProgramCacheKey=()=>'building-poly-color';
  const facingWalls=walls(1).filter(face=>face.n[0]>0 || face.n[2]>0);
  const flat=flatShape(facingWalls),pitched=pitchedShape(facingWalls);
  type Tile={x:number;z:number;flat:PlacedHouse[];pitched:PlacedHouse[];polys:{p:PolyBuilding;y:number;seed:number}[]};
  const tiles=new Map<string,Tile>();
  const tileAt=(x:number,z:number)=>{
    const kx=Math.floor(x/CHUNK),kz=Math.floor(z/CHUNK);
    const key=kx+','+kz;
    let t=tiles.get(key);
    if(!t){t={x:(kx+.5)*CHUNK,z:(kz+.5)*CHUNK,flat:[],pitched:[],polys:[]};tiles.set(key,t);}
    return t;
  };
  let sliceStart=performance.now();
  const checkSlice=async()=>{
    const elapsed=performance.now()-sliceStart;
    if(!hasFrameBudget(elapsed)){await yieldFrameWork(elapsed,step);sliceStart=performance.now();}
  };
  for(const [i,b] of data.boxes.entries()){
    const tile=tileAt(b.x,b.z);
    (roofFor(b).type?tile.pitched:tile.flat).push({b,y:hf.height(b.x,b.z)+b.ground,seed:hash1(i*7+3)});
    if((i&127)===127)await checkSlice();
  }
  for(const [i,p] of data.polys.entries()){
    const x=p.ring[0],z=p.ring[1];
    tileAt(x,z).polys.push({p,y:hf.height(x,z)+p.ground,seed:hash1(i*13+5)});
    if((i&127)===127)await checkSlice();
  }
  type ResidentTileLod={
    x:number;y:number;z:number;
    near:THREE.Mesh[];far:THREE.Mesh[];
    bounds:THREE.Box3;clipped:boolean;isFar:boolean;
  };
  const tileLods:ResidentTileLod[]=[];
  const batches:THREE.Mesh[]=[];
  for(const t of tiles.values()){
    const near:THREE.Mesh[]=[];
    const far:THREE.Mesh[]=[];
    const bounds=new THREE.Box3();
    const recordNear=(m:THREE.Mesh,mat:THREE.ShaderMaterial)=>{
      bindLodFade(m,mat);
      if(!m.geometry.boundingBox)m.geometry.computeBoundingBox();
      if(m.geometry.boundingBox)bounds.union(m.geometry.boundingBox);
      batches.push(m);near.push(m);mesh.add(m);
    };
    const recordFar=(m:THREE.Mesh,mat:THREE.ShaderMaterial)=>{
      bindLodFade(m,mat);
      if(!m.geometry.boundingBox)m.geometry.computeBoundingBox();
      m.visible=false;
      far.push(m);lodMesh.add(m);
    };
    if(t.flat.length)recordNear(new THREE.Mesh(instanced(flat,t.flat,false),houses),houses);
    if(t.pitched.length)recordNear(new THREE.Mesh(instanced(pitched,t.pitched,true),houses),houses);
    if(t.polys.length){
      const steps=extrudedSteps(t.polys);
      for(;;){
        const next=steps.next();
        if(next.done){recordNear(new THREE.Mesh(next.value,polygons),polygons);break;}
        await checkSlice();
      }
    }
    const {compactBoxes,complexPolys}=t.polys.length?splitPolysForFarLod(t.polys):{compactBoxes:[],complexPolys:[]};
    const farList:PlacedHouse[]=[];
    if(t.flat.length)for(const h of mergeFarBlockHouses(t.flat,()=>false))farList.push(h);
    if(t.pitched.length)for(const h of mergeFarBlockHouses(t.pitched,()=>false))farList.push(h);
    for(const h of compactBoxes)farList.push(h);
    if(farList.length)recordFar(new THREE.Mesh(instanced(flat,farList,true),farHousesMat),farHousesMat);
    if(complexPolys.length){
      const steps=extrudedSteps(complexPolys);
      for(;;){
        const next=steps.next();
        if(next.done){recordFar(new THREE.Mesh(next.value,polygons),polygons);break;}
        await checkSlice();
      }
    }
    if(near.length){
      tileLods.push({x:t.x,y:hf.height(t.x,t.z),z:t.z,near,far,bounds,clipped:false,isFar:false});
    }
    await checkSlice();
  }
  flat.dispose();pitched.dispose();
  let lastBox:Box|null=null;
  let lodActive=false;
  let lastLodKey='';
  const applyTileVisibility=(tl:ResidentTileLod)=>{
    if(tl.clipped){
      for(const m of tl.near)m.visible=false;
      for(const m of tl.far)m.visible=false;
      return;
    }
    const useFar=lodActive && tl.isFar && tl.far.length>0;
    for(const m of tl.near)m.visible=!useFar;
    for(const m of tl.far)m.visible=useFar;
  };
  return {
    mesh,
    lodMesh,
    materials:[houses,farHousesMat,polygons],
    setDetailBox(box:Box|null){
      lastBox=box;
      detailBox.value.fromArray(box??[0,0,0,0]);
      const vis=!(box&&extent&&box[0]<=extent[0]&&box[1]<=extent[1]&&box[2]>=extent[2]&&box[3]>=extent[3]);
      mesh.visible=vis;
      lodMesh.visible=vis;
      if(vis){
        for(const tl of tileLods){
          tl.clipped=Boolean(box&&tl.bounds.min.x>=box[0]&&tl.bounds.min.z>=box[1]&&tl.bounds.max.x<box[2]&&tl.bounds.max.z<box[3]);
          if(!lodActive){
            for(const m of tl.near){
              const bounds=m.geometry.boundingBox!;
              m.visible=!(box&&bounds.min.x>=box[0]&&bounds.min.z>=box[1]&&bounds.max.x<box[2]&&bounds.max.z<box[3]);
            }
          }else{
            applyTileVisibility(tl);
          }
        }
      }
    },
    updateLod(eye:{x:number;y:number;z:number},options?:CityLodOptions){
      if(!mesh.visible)return;
      lodActive=true;
      const tier:QualityTier=options?.tier??4;
      const focalPixels=options?.focalPixels??DEFAULT_FOCAL_PIXELS;
      const key=`${Math.round(eye.x/16)},${Math.round(eye.y/16)},${Math.round(eye.z/16)},${tier},${Math.round(focalPixels/16)}`;
      if(key===lastLodKey)return;
      lastLodKey=key;
      const budget=buildingLodBudgetForTier(tier);
      const groundY=options?.groundY??hf.height(eye.x,eye.z);
      const alt=Math.max(0,eye.y-groundY);
      for(let i=0;i<tileLods.length;i++){
        const tl=tileLods[i];
        if(tl.clipped)continue;
        const dist3d=Math.hypot(tl.x-eye.x,tl.y-eye.y,tl.z-eye.z);
        const nextFar=selectChunkFarLod(tl.isFar,dist3d,alt,focalPixels,budget,tl.far.length>0);
        tl.isFar=nextFar;
        applyTileVisibility(tl);
      }
      void lastBox;
    },
  };
}
