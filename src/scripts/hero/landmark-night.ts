import * as THREE from 'three';
import type { Env } from './env';

/**
 * Night lighting for the surveyed and modelled landmarks outside central Kyoto.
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

const VERTEX_HEAD = /* glsl */ `
varying vec3 vNightWorld;
varying vec3 vNightNormal;
`;
const VERTEX_BODY = /* glsl */ `
vNightWorld = (modelMatrix * vec4(transformed, 1.)).xyz;
vNightNormal = normalize(mat3(modelMatrix) * objectNormal);
`;
const FRAGMENT_HEAD = /* glsl */ `
uniform float uCity, uLit, uClock;
uniform float uNightRole, uNightBase, uNightSeed;
uniform vec2 uNightRooms;
uniform vec4 uNightFlood;
uniform vec3 uNightGlow;
varying vec3 vNightWorld;
varying vec3 vNightNormal;
${NIGHT_ROOMS_GLSL}
vec3 landmarkNight(vec3 albedo){
  vec3 n = normalize(vNightNormal);
  float wall = 1. - smoothstep(.45, .8, abs(n.y));
  float h = vNightWorld.y - uNightBase;
  float along = abs(n.x) > abs(n.z) ? vNightWorld.z : vNightWorld.x;
  vec2 cell = vec2(along / 3.4, h / 3.6);
  vec2 fw = fwidth(cell);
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
    vec2 a = smoothstep(vec2(.16, .22) - fw, vec2(.16, .22) + fw, f) * (1. - smoothstep(vec2(.84, .8) - fw, vec2(.84, .8) + fw, f));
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
`;

const LANDMARK_WHITE_MAP = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.userData = { sharedFallback: true };
  tex.needsUpdate = true;
  return tex;
})();

/**
 * Replace the flat emissive glow of a landmark model with rooms, floodlights and dark roofs.
 * `groundY` is the ground height under the model, where its floodlights stand.
 */
export function prepareLandmarkNight(model: THREE.Object3D, id: string, env: Env, groundY: number) {
  const look = nightLookFor(id);
  const flood = new THREE.Color(look.flood?.color ?? 0).multiplyScalar(look.flood?.strength ?? 0);
  const glow = new THREE.Color(look.glow?.color ?? 0).multiplyScalar(look.glow?.strength ?? 0);
  let seed = 0;
  for (const ch of id) seed = (seed * 31 + ch.charCodeAt(0)) % 997;
  const done = new Set<THREE.Material>();
  model.traverse(obj => {
    if (!(obj instanceof THREE.Mesh)) return;
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      if (!(mat instanceof THREE.MeshStandardMaterial) || done.has(mat)) continue;
      done.add(mat);
      mat.emissive.setRGB(0, 0, 0);
      // Bind a shared 1x1 white sRGB map on untextured PBR materials so textured and untextured
      // landmark primitives share one USE_MAP program (WebGL2 defaults unbound uv to (0,0)).
      if (!mat.map) {
        mat.map = LANDMARK_WHITE_MAP;
      }
      const role = surfaceRole(mat.name);
      mat.customProgramCacheKey = () => 'landmark-night';
      mat.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, {
          uCity: env.uCity, uLit: env.uLit, uClock: env.uClock,
          uNightRole: { value: role },
          uNightBase: { value: groundY },
          uNightSeed: { value: seed },
          uNightRooms: { value: new THREE.Vector2(look.rooms?.share ?? 0, SCHEDULE[look.rooms?.schedule ?? 'home']) },
          uNightFlood: { value: new THREE.Vector4(flood.r, flood.g, flood.b, look.flood?.reach ?? 1) },
          uNightGlow: { value: glow },
        });
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', `#include <common>\n${VERTEX_HEAD}`)
          .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${VERTEX_BODY}`);
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>\n${FRAGMENT_HEAD}`)
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += landmarkNight(diffuseColor.rgb);');
      };
      mat.needsUpdate = true;
    }
  });
}

/** Lightweight zero-network warmup proxies for both FrontSide and DoubleSide landmark PBR variants. */
export function createLandmarkNightWarmupGroup(env: Env): {
  group: THREE.Group;
  materials: THREE.Material[];
  disposeGeometry: () => void;
} {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  const frontMat = new THREE.MeshStandardMaterial({ side: THREE.FrontSide });
  const doubleMat = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geo, frontMat), new THREE.Mesh(geo, doubleMat));
  prepareLandmarkNight(group, 'osaka-keep', env, 0);
  return {
    group,
    materials: [frontMat, doubleMat],
    disposeGeometry: () => geo.dispose(),
  };
}
