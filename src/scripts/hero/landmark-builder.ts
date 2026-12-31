import * as THREE from 'three';
import { ENV_GLSL, SHADOW_GLSL, type Env } from './env';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl';
import { NIGHT_ROOMS_GLSL } from './landmark-night';

export type RGB = [number, number, number];
export type Vec3 = [number, number, number];
export type GroundFn = (x: number, z: number) => number;

/**
 * Shared vertex/light accumulator for high-detail Kansai architectural landmarks.
 * Material styles (aStyle):
 *   0: structural steel / stone / plaster / concrete cladding
 *   1: precision skyscraper curtain-wall glass (mullions, floor spandrels, varied office/hotel night glow)
 *   2: luminous sky-atrium / observatory / warm hall glazing
 *   3: architectural neon / LED / Ferris wheel crimson / golden ornament accents
 *   4: matte sculpted surfaces (traditional kawara roof tiles, cliff crag, greenery, theme-park facades)
 *   5: shimmering reflective park water (lagoons, ponds, reflecting basins)
 */
export interface LandmarkBuilder {
  pos: number[];
  nrm: number[];
  col: number[];
  emit: number[];
  glass: number[];
  style: number[];
  lightPos: number[];
  lightCol: number[];
  lightSize: number[];
  lightPhase: number[]; // 0: steady architectural accent, >=1: pulsing red aviation beacon
}

export function createLandmarkBuilder(): LandmarkBuilder {
  return {
    pos: [],
    nrm: [],
    col: [],
    emit: [],
    glass: [],
    style: [],
    lightPos: [],
    lightCol: [],
    lightSize: [],
    lightPhase: [],
  };
}

export interface LocalSite {
  ox: number;
  oy: number;
  oz: number;
  c: number;
  s: number;
}

export function sitePt(st: LocalSite, lx: number, ly: number, lz: number): Vec3 {
  return [st.ox + lx * st.c - lz * st.s, st.oy + ly, st.oz + lx * st.s + lz * st.c];
}

export function siteNrm(st: LocalSite, nx: number, ny: number, nz: number): Vec3 {
  const x = nx * st.c - nz * st.s;
  const z = nx * st.s + nz * st.c;
  const inv = 1 / (Math.hypot(x, ny, z) || 1);
  return [x * inv, ny * inv, z * inv];
}

export function pushTri(
  b: LandmarkBuilder,
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  n: Vec3,
  rgb: RGB,
  em = 0,
  gl = 0,
  st = 0,
) {
  for (const v of [p0, p1, p2]) {
    b.pos.push(v[0], v[1], v[2]);
    b.nrm.push(n[0], n[1], n[2]);
    b.col.push(rgb[0], rgb[1], rgb[2]);
    b.emit.push(em);
    b.glass.push(gl);
    b.style.push(st);
  }
}

export function pushQuad(
  b: LandmarkBuilder,
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  n: Vec3,
  rgb: RGB,
  em = 0,
  gl = 0,
  st = 0,
) {
  pushTri(b, p0, p1, p2, n, rgb, em, gl, st);
  pushTri(b, p0, p2, p3, n, rgb, em, gl, st);
}

export function addFrustum(
  b: LandmarkBuilder,
  site: LocalSite,
  lx: number,
  ly0: number,
  lz: number,
  rBottom: number,
  rTop: number,
  h: number,
  sides: number,
  rgb: RGB,
  opts?: {
    phase?: number;
    topRgb?: RGB;
    bottomRgb?: RGB;
    emit?: number;
    topEmit?: number;
    glass?: number;
    style?: number;
    capTop?: boolean;
    capBottom?: boolean;
  },
) {
  const phase = opts?.phase ?? 0;
  const em = opts?.emit ?? 0;
  const topEm = opts?.topEmit ?? em * 0.25;
  const gl = opts?.glass ?? 0;
  const st = opts?.style ?? (gl > 0.4 ? 1 : 0);
  const topRgb = opts?.topRgb ?? rgb;
  const botRgb = opts?.bottomRgb ?? [rgb[0] * 0.68, rgb[1] * 0.68, rgb[2] * 0.68];
  const slopeY = (rBottom - rTop) / (h || 1);

  const botPts: Vec3[] = [];
  const topPts: Vec3[] = [];
  for (let i = 0; i < sides; i++) {
    const a = phase + (i / sides) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    botPts.push(sitePt(site, lx + ca * rBottom, ly0, lz + sa * rBottom));
    topPts.push(sitePt(site, lx + ca * rTop, ly0 + h, lz + sa * rTop));
  }
  const topCenter = sitePt(site, lx, ly0 + h, lz);
  const botCenter = sitePt(site, lx, ly0, lz);

  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const midA = phase + ((i + 0.5) / sides) * Math.PI * 2;
    const n = siteNrm(site, Math.cos(midA), slopeY, Math.sin(midA));
    pushQuad(b, botPts[j], botPts[i], topPts[i], topPts[j], n, rgb, em, gl, st);
    if (opts?.capTop !== false && rTop > 1e-4) {
      pushTri(b, topCenter, topPts[j], topPts[i], [0, 1, 0], topRgb, topEm, gl * 0.2, st === 2 || st === 3 || st === 4 ? st : 0);
    }
    if (opts?.capBottom && rBottom > 1e-4) {
      pushTri(b, botCenter, botPts[i], botPts[j], [0, -1, 0], botRgb, em * 0.15, 0, st === 4 ? 4 : 0);
    }
  }
}

/** Smooth sphere or dome (Universal Globe, Discovery Restaurant dome, Tsutenkaku crown cap). */
export function addDome(
  b: LandmarkBuilder,
  site: LocalSite,
  lx: number,
  lyCenter: number,
  lz: number,
  rx: number,
  ry: number,
  rz: number,
  rings: number,
  sides: number,
  rgb: RGB,
  opts?: { latMin?: number; latMax?: number; emit?: number; glass?: number; style?: number },
) {
  const latMin = opts?.latMin ?? 0;
  const latMax = opts?.latMax ?? Math.PI * 0.5;
  const em = opts?.emit ?? 0;
  const gl = opts?.glass ?? 0;
  const st = opts?.style ?? 4;
  for (let r = 0; r < rings; r++) {
    const p0 = latMin + ((latMax - latMin) * r) / rings;
    const p1 = latMin + ((latMax - latMin) * (r + 1)) / rings;
    const cp0 = Math.cos(p0), sp0 = Math.sin(p0);
    const cp1 = Math.cos(p1), sp1 = Math.sin(p1);
    const pm = (p0 + p1) * 0.5;
    const cpm = Math.cos(pm), spm = Math.sin(pm);
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * Math.PI * 2;
      const a1 = ((i + 1) / sides) * Math.PI * 2;
      const am = ((i + 0.5) / sides) * Math.PI * 2;
      const q00 = sitePt(site, lx + Math.cos(a0) * cp0 * rx, lyCenter + sp0 * ry, lz + Math.sin(a0) * cp0 * rz);
      const q10 = sitePt(site, lx + Math.cos(a1) * cp0 * rx, lyCenter + sp0 * ry, lz + Math.sin(a1) * cp0 * rz);
      const q11 = sitePt(site, lx + Math.cos(a1) * cp1 * rx, lyCenter + sp1 * ry, lz + Math.sin(a1) * cp1 * rz);
      const q01 = sitePt(site, lx + Math.cos(a0) * cp1 * rx, lyCenter + sp1 * ry, lz + Math.sin(a0) * cp1 * rz);
      const n = siteNrm(site, (Math.cos(am) * cpm) / (rx || 1), spm / (ry || 1), (Math.sin(am) * cpm) / (rz || 1));
      pushQuad(b, q10, q00, q01, q11, n, rgb, em, gl, st);
    }
  }
}

export function addStrut(
  b: LandmarkBuilder,
  a: Vec3,
  c: Vec3,
  radiusA: number,
  radiusC: number,
  sides: number,
  rgb: RGB,
  em = 0,
  gl = 0,
  st = 0,
) {
  const dx = c[0] - a[0], dy = c[1] - a[1], dz = c[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-4) return;
  const ax = dx / len, ay = dy / len, az = dz / len;
  const refX = Math.abs(ay) > 0.9 ? 1 : 0;
  const refY = Math.abs(ay) > 0.9 ? 0 : 1;
  let ux = refY * az;
  let uy = -refX * az;
  let uz = refX * ay - refY * ax;
  const uInv = 1 / (Math.hypot(ux, uy, uz) || 1);
  ux *= uInv; uy *= uInv; uz *= uInv;
  const vx = ay * uz - az * uy;
  const vy = az * ux - ax * uz;
  const vz = ax * uy - ay * ux;

  const ringA: Vec3[] = [];
  const ringC: Vec3[] = [];
  for (let i = 0; i < sides; i++) {
    const ang = (i / sides) * Math.PI * 2 + Math.PI / sides;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const nx = ux * ca + vx * sa;
    const ny = uy * ca + vy * sa;
    const nz = uz * ca + vz * sa;
    ringA.push([a[0] + nx * radiusA, a[1] + ny * radiusA, a[2] + nz * radiusA]);
    ringC.push([c[0] + nx * radiusC, c[1] + ny * radiusC, c[2] + nz * radiusC]);
  }
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const ang = ((i + 0.5) / sides) * Math.PI * 2 + Math.PI / sides;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const n: Vec3 = [ux * ca + vx * sa, uy * ca + vy * sa, uz * ca + vz * sa];
    pushQuad(b, ringA[i], ringA[j], ringC[j], ringC[i], n, rgb, em, gl, st);
  }
}

export function addLight(b: LandmarkBuilder, p: Vec3, rgb: RGB, size: number, phase = 0) {
  b.lightPos.push(p[0], p[1], p[2]);
  b.lightCol.push(rgb[0], rgb[1], rgb[2]);
  b.lightSize.push(size);
  b.lightPhase.push(phase);
}

function buildLandmarkMeshGeometry(b: LandmarkBuilder): THREE.BufferGeometry | null {
  if (!b.pos.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(b.nrm, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.col, 3));
  geo.setAttribute('aEmit', new THREE.Float32BufferAttribute(b.emit, 1));
  geo.setAttribute('aGlass', new THREE.Float32BufferAttribute(b.glass, 1));
  geo.setAttribute('aStyle', new THREE.Float32BufferAttribute(b.style, 1));
  geo.computeBoundingSphere();
  return geo;
}

function buildLandmarkLightGeometry(b: LandmarkBuilder): THREE.BufferGeometry | null {
  if (!b.lightPos.length) return null;
  const lGeo = new THREE.BufferGeometry();
  lGeo.setAttribute('position', new THREE.Float32BufferAttribute(b.lightPos, 3));
  lGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(b.lightCol, 3));
  lGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(b.lightSize, 1));
  lGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(b.lightPhase, 1));
  lGeo.computeBoundingSphere();
  return lGeo;
}

/** Compile accumulated geometry & architectural lights into one GPU-batched Three.js group. */
export function finalizeLandmarkGroup(b: LandmarkBuilder, env: Env, name: string): THREE.Group {
  return finalizeLandmarkClusters([{ name, builder: b }], env, name);
}

/**
 * Compile multiple spatially distinct landmark builders into frustum-culled meshes sharing
 * one architectural shader material and one beacon material.
 */
export function finalizeLandmarkClusters(
  clusters: readonly { name: string; builder: LandmarkBuilder }[],
  env: Env,
  name: string,
): THREE.Group {
  const group = new THREE.Group();
  group.name = name;

  const mat = new THREE.ShaderMaterial({
    uniforms: env,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aEmit;
      attribute float aGlass;
      attribute float aStyle;
      varying vec3 vWorld, vNormal, vColor;
      varying float vEmit, vGlass, vStyle;
      void main(){
        vWorld = (modelMatrix * vec4(position, 1.)).xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vEmit = aEmit;
        vGlass = aGlass;
        vStyle = aStyle;
        gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SHADOW_GLSL}
      ${NIGHT_ROOMS_GLSL}
      ${VALLEY_MIST_GLSL}
      varying vec3 vWorld, vNormal, vColor;
      varying float vEmit, vGlass, vStyle;
      void main(){
        // Hoist screen derivatives and sunShadow in uniform control flow for ANGLE/D3D11 safety.
        vec3 n = normalize(vNormal);
        float sh = sunShadow(vWorld, n);
        float fp = max(length(dFdx(vWorld)), length(dFdy(vWorld)));
        vec3 fwWorld = fwidth(vWorld);

        vec3 col = pow(vColor, vec3(2.2));
        float st = floor(vStyle + .5);
        float win = 1.;
        float nightPattern = 1.;
        float warmRoom = .45;

        if (st == 5.) {
          // Shimmering park lagoon / imperial pond / reflecting basin water
          vec2 q = vWorld.xz;
          float t = uTime * .45;
          float w1 = vnoise(q * .16 + vec2(t, t * .6));
          float w2 = vnoise(q * .38 - vec2(t * .8, t * 1.1) + 7.3);
          float eps = max(.35, fp * .4);
          float wx = vnoise((q + vec2(eps, 0.)) * .16 + vec2(t, t * .6)) - w1;
          float wz = vnoise((q + vec2(0., eps)) * .16 + vec2(t, t * .6)) - w1;
          vec3 wn = normalize(vec3(wx / eps * .045, 1., wz / eps * .045));
          vec3 v = normalize(vWorld - cameraPosition);
          vec3 r = reflect(v, wn);
          r.y = clamp(abs(r.y) + .02, .02, 1.);
          vec3 rn = normalize(r);
          float fres = .05 + .88 * pow(1. - clamp(dot(-v, wn), 0., 1.), 4.4);
          vec3 ambient = skyLight(vec3(0., 1., 0.)) + uSunLight * max(uSunDir.y, 0.) * sh;
          vec3 waterCol = mix(col * ambient * .9, skyColor(rn), fres);
          waterCol += uSunLight * sh * (pow(max(dot(rn, uSunDir), 0.), 160.) * .55 + pow(max(dot(rn, uSunDir), 0.), 24.) * .06);
          waterCol += uMoonLight * (pow(max(dot(rn, uMoonDir), 0.), 140.) * 2.4);
          vec3 waterEmit = vec3(.95, .72, .38) * (.04 + .06 * w2) * vEmit * uCity * cityLightShimmer(vWorld);
          gl_FragColor = vec4(applyValleyMistEmit(applyHaze(waterCol, waterEmit, vWorld), waterEmit, vWorld), 1.);
          return;
        }

        if (st == 1.) {
          // High-precision skyscraper curtain-wall glass with crisp aluminum mullions, spandrel ribbons,
          // subtle per-floor reflection tint variation, and rich warm/cool office & hotel night windows.
          float along = abs(n.x) > abs(n.z) ? vWorld.z : vWorld.x;
          float fY = fract(vWorld.y / 4.0);
          float fX = fract(along / 2.8);
          float fwY = fwWorld.y / 4.0;
          float fwX = (abs(n.x) > abs(n.z) ? fwWorld.z : fwWorld.x) / 2.8;
          float tY = smoothstep(.18, .46, fwY);
          float tX = smoothstep(.18, .46, fwX);
          float bandY = mix(smoothstep(.13 - fwY, .13 + fwY, fY) * (1. - smoothstep(.87 - fwY, .87 + fwY, fY)), .74, tY);
          float bandX = mix(smoothstep(.06 - fwX, .06 + fwX, fX) * (1. - smoothstep(.94 - fwX, .94 + fwX, fX)), .84, tX);
          float macro = .5 + .5 * cos(6.28318 * vWorld.y / 12.0) * exp(-pow(fwY * .33, 2.) * 7.);
          win = mix(bandY * bandX, .58 + .26 * macro, tY * .75);
          float floorVar = hash12(vec2(floor(vWorld.y / 4.0), floor(along / 12.0)));
          vec3 mullionCol = vec3(.22, .25, .29);
          col = mix(mullionCol, col * (.38 + .14 * floorVar), win);
          vec2 id = vec2(floor(along / 4.4), floor(vWorld.y / 4.0));
          // Rooms and whole floors are lit by the hour, as the city's windows are: the share follows
          // uLit and each room keeps its own staggered shifts, so the lit windows change through the night.
          float share = roomsLitShare(0.);
          float roomLit = roomOn(id, 7.1, share * .85) * roomOn(vec2(id.y, 4.7), 11.3, .8);
          warmRoom = step(.58, hash12(id + 19.3));
          nightPattern = mix(roomLit * bandY * bandX, share * .6 * (.6 + .4 * macro), smoothstep(.6, 2.8, fp * .2));
        } else if (st == 0. && abs(n.y) < .5) {
          // Architectural cladding / stone & metal facade joints
          float grid = smoothstep(.04, .10, min(fract(vWorld.y / 4.2), 1. - fract(vWorld.y / 4.2)));
          col *= .86 + .14 * grid;
          nightPattern = .35;
        } else if (st == 4.) {
          // Matte sculpted surfaces: subtle kawara tile flutes on sloped Japanese roofs, quiet texture elsewhere
          if (n.y > .25 && n.y < .92) {
            float along = abs(n.x) > abs(n.z) ? vWorld.z : vWorld.x;
            float tile = .5 + .5 * sin(along * 7.5);
            float tileFade = 1. - smoothstep(.35, 1.4, fp);
            col *= 1. + (tile - .5) * .12 * tileFade;
          } else {
            float grain = (vnoise(vWorld.xz * .22 + vWorld.y * .18) - .5) * .08 * (1. - smoothstep(1.2, 5.0, fp));
            col *= 1. + grain;
          }
          nightPattern = .78;
        }
        // Floodlit walls and facades are lit from the street: their roofs stay dark at night.
        if ((st == 0. || st == 4.) && n.y > .5) nightPattern = .04;

        vec3 lit = shade(seasonalSurface(col, n, vWorld), n, vWorld, sh);
        if (vGlass > .05) {
          vec3 vDeltaL = vWorld - cameraPosition;
          float vDistL = length(vDeltaL);
          vec3 v = vDeltaL / max(vDistL, 1e-4);
          float glassCurtain = clamp(vGlass * (st == 1. ? 1. : .65), 0., 1.);
          vec3 nRefl = n;
          float wobbleFade = (1. - smoothstep(260., 960., vDistL)) * (1. - abs(n.y));
          if (wobbleFade > .01) {
            float alongL = abs(n.x) > abs(n.z) ? vWorld.z : vWorld.x;
            vec2 paneCell = vec2(floor(alongL / 2.8), floor(vWorld.y / 4.0));
            float pHash = hash12(paneCell + vec2(17.3, 5.9));
            vec2 wtL = vec2(-n.z, n.x);
            float wtLLen = length(wtL);
            vec3 tanL = wtLLen > 1e-4 ? vec3(wtL.x, 0., wtL.y) / wtLLen : vec3(1., 0., 0.);
            float tiltU = (fract(pHash * 17.3) - .5) * mix(.024, .048, glassCurtain) * wobbleFade;
            float tiltV = (fract(pHash * 31.7) - .5) * mix(.018, .036, glassCurtain) * wobbleFade;
            nRefl = normalize(n + tanL * tiltU + vec3(0., tiltV, 0.));
          }
          float ndotv = clamp(dot(-v, nRefl), 0., 1.);
          float omv = 1. - ndotv;
          float omv2 = omv * omv;
          float omv5 = omv2 * omv2 * omv;
          float f0 = mix(.06, .18, glassCurtain);
          float fres = f0 + (mix(.54, .92, glassCurtain) - f0) * omv5;
          vec3 reflDir = reflect(v, nRefl);
          float reflElev = reflDir.y;
          vec3 rn = normalize(reflDir);
          vec3 skyDir = normalize(vec3(reflDir.x, clamp(reflElev + .025, .004, 1.), reflDir.z));
          vec3 skyRefl = reflectSkyAndClouds(skyDir, vWorld, mix(.22, .06, glassCurtain));
          float dayKeep = 1. - uCity;
          if (reflElev < .18) {
            vec2 rxz = length(rn.xz) > 1e-4 ? rn.xz : vec2(1., 0.);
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
          float sunDotRaw = clamp(dot(rn, uSunDir), 0., 1.);
          float sunDot = max(sunDotRaw, 1e-4);
          float sunCore = (sunDotRaw > 1e-4 ? pow(sunDot, 160.) : 0.) * (.55 + 1.15 * glassCurtain);
          float sunSheen = (sunDotRaw > 1e-4 ? pow(sunDot, 28.) : 0.) * (.14 + .32 * glassCurtain);
          vec3 sunGlint = dayKeep > .01 ? uSunLight * sh * (sunCore + sunSheen) * dayKeep : vec3(0.);
          float moonDot = clamp(dot(rn, uMoonDir), 0., 1.);
          vec3 moonGlint = (uCity > .01 && moonDot > 1e-4) ? uMoonLight * pow(max(moonDot, 1e-4), 60.) * (1.0 + 1.2 * glassCurtain) * uCity : vec3(0.);
          lit += (skyRefl * fres * mix(.52, .94, glassCurtain) * mix(.45, 1., dayKeep) + sunGlint + moonGlint) * vGlass * win;
        }
        vec3 emitTint = st == 3. ? pow(vColor, vec3(1.5)) * .62
                      // Warm-toned glazing reads as lamplit rooms, cool-toned as glass atria and observatories.
                      : st == 2. ? mix(vec3(.56, .78, .98), vec3(1.0, .82, .52), step(vColor.b + .015, vColor.r))
                      : st == 4. ? mix(vec3(1.0, .74, .42), pow(vColor, vec3(1.4)), .35)
                      : mix(vec3(.68, .82, .98), vec3(.98, .76, .46), warmRoom);
        float emitScale = st == 3. ? .64 : st == 2. ? .40 : st == 4. ? .32 : .30;
        // Atria and observatories dim once the evening crowd has gone home.
        if (st == 2.) emitScale *= .35 + .65 * smoothstep(.1, .5, roomsLitShare(0.));
        vec3 emit = emitTint * vEmit * nightPattern * emitScale * uCity * cityLightShimmer(vWorld);
        gl_FragColor = vec4(applyValleyMistEmit(applyHaze(lit, emit, vWorld), emit, vWorld), 1.);
      }
    `,
  });
  for (const cluster of clusters) {
    const geo = buildLandmarkMeshGeometry(cluster.builder);
    if (!geo) continue;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `${cluster.name}-meshes`;
    group.add(mesh);
  }

  const lMat = new THREE.ShaderMaterial({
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
      varying vec3 vColor;
      varying float vAlpha;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 mv = viewMatrix * wp;
        float dist = max(25., -mv.z);
        float night = smoothstep(.14, .60, uCity);
        bool isBeacon = aPhase > .5;
        float pulse = isBeacon
          ? (.18 + .82 * pow(.5 + .5 * sin(uTime * 3.1 + aPhase * 4.), 2.6))
          : 1.;
        float farFade = isBeacon
          ? (1. - smoothstep(4500., 13500., dist))
          : (1. - smoothstep(10000., 24000., dist));
        vColor = aColor * (isBeacon ? .72 : .85);
        vAlpha = night * pulse * farFade;
        gl_PointSize = isBeacon
          ? clamp(aSize * 210. / dist + 1.1, 1.5, 4.8)
          : clamp(aSize * 280. / dist + 1.3, 1.8, 5.8);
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
        float core = exp(-r2 * 30.) + .24 * exp(-r2 * 8.);
        gl_FragColor = vec4(vColor * core, vAlpha);
      }
    `,
  });
  for (const cluster of clusters) {
    const lGeo = buildLandmarkLightGeometry(cluster.builder);
    if (!lGeo) continue;
    const pts = new THREE.Points(lGeo, lMat);
    pts.name = `${cluster.name}-lights`;
    group.add(pts);
  }

  return group;
}
