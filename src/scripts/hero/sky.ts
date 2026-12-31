import * as THREE from 'three';
import { ENV_GLSL, NOISE_GLSL, type Env } from './env';
import { KYOTO } from './astro';
import { rng } from './util';
import type { StarCatalogBuffers } from './stars-data';
import { SKY_CONTRAILS_CIRRUS_GLSL, SKY_CONTRAIL_ALT_M, SKY_EARTH_RADIUS_M } from './sky-contrails-glsl.ts';
import { SKY_OPTICS_GLSL } from './sky-optics-glsl.ts';

/** Radius of the sky dome in metres: inside the camera's far plane, beyond the farthest mountains. */
export const RADIUS = 240000;
export const SKY_RADIUS = RADIUS;

/**
 * Optical atmospheric reddening for a rising/setting moon near the horizon (clean-room airmass curve).
 * Returns linear-friendly RGB multipliers: warm copper-amber near 0°, cool ivory-silver above ~16°.
 */
export function moonTint(altDeg: number): [number, number, number] {
  const t = THREE.MathUtils.smoothstep(altDeg, -1, 16);
  return [
    1.0,
    THREE.MathUtils.lerp(0.52, 0.98, t),
    THREE.MathUtils.lerp(0.24, 0.95, t),
  ];
}

/** Smoothly ramp starlight boost from 0 (daylight/twilight above -1 deg) to 1 (dark night below -9 deg). */
export function starlightNightFactor(altDeg: number): number {
  return 1 - THREE.MathUtils.smoothstep(altDeg, -9, -1);
}

/**
 * The sky dome: analytic sky, sun disc and a moon lit in 3D by the real sun direction
 * (so its phase and tilt are right). It follows the camera.
 */
export function buildSkyDome(env: Env) {
  const uniforms = {
    ...env,
    uAurora: env.uAurora,
    uReflectPass: env.uReflectPass,
    uMoonVis: { value: 0 },
    uMoonIllum: { value: 0 },
    uMoonTint: { value: new THREE.Vector3(1, 0.98, 0.95) },
  };
  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main(){
        vDir = position;
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec4 clip = projectionMatrix * viewMatrix * wp;
        gl_Position = clip.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      ${SKY_CONTRAILS_CIRRUS_GLSL}
      ${SKY_OPTICS_GLSL}
      uniform float uMoonVis;
      uniform float uMoonIllum;
      uniform vec3 uMoonTint;
      varying vec3 vDir;
      void main(){
        vec3 dir = normalize(vDir);
        // Compute curved 10.5 km tropopause shell coords in km via rationalized identity (zero FP32 cancellation / FP16 overflow)
        float rDotKm = ${(SKY_EARTH_RADIUS_M * 0.001).toFixed(1)} * max(dir.y, 0.01);
        float tShellKm = ${((2 * SKY_EARTH_RADIUS_M * SKY_CONTRAIL_ALT_M + SKY_CONTRAIL_ALT_M * SKY_CONTRAIL_ALT_M) * 1e-6).toFixed(2)} / (sqrt(rDotKm * rDotKm + ${((2 * SKY_EARTH_RADIUS_M * SKY_CONTRAIL_ALT_M + SKY_CONTRAIL_ALT_M * SKY_CONTRAIL_ALT_M) * 1e-6).toFixed(2)}) + rDotKm);
        vec2 skyKm = dir.xz * tShellKm;
        float shellPx = max(length(dFdx(skyKm)), length(dFdy(skyKm)));

        vec3 c = skyBackground(dir);

        // High-altitude aviation stratosphere deepening (above 1,400 m ASL — zero change at ground/Kyoto views):
        // zenith shifts toward deep cobalt while the distant curved horizon retains a luminous pale atmospheric limb.
        float altStrat = smoothstep(1400., 9500., cameraPosition.y) * smoothstep(.00, .14, uSunDir.y) * (1. - uReflectPass);
        if (altStrat > .001) {
          float zenFactor = smoothstep(.06, .68, max(dir.y, 0.));
          c *= mix(vec3(1.0), vec3(.58, .74, 1.06), altStrat * zenFactor * .58);
          float horLuma = clamp(dot(uHorizon, vec3(.2126, .7152, .0722)) * 1.4, 0., 1.);
          float limbBand = smoothstep(-.06, .01, dir.y) * (1. - smoothstep(.01, .13, dir.y));
          c += mix(uHorizon, vec3(.72, .88, 1.04) * horLuma, .45) * (limbBand * altStrat * .18);
        }

        // High-altitude cruising jet contrails (飛行機雲) & tropopause fibrous cirrus streaks (0 extra draw calls)
        // Suppress bright cirrus streaks in planar water reflections so open bays never show blotchy white bands.
        vec3 skyWithCirrus = addHighSkyContrailsAndCirrus(c, dir, skyKm, shellPx);
        c = mix(skyWithCirrus, c, uReflectPass * 0.96);

        // 22-deg cirrus ice halo & sundogs, post-rain double rainbow, and distant rain-shaft virga (0 extra draw calls)
        c = addSkyAtmosphericOptics(c, dir, skyKm, uCloudShadowCover, uCloudShadowClear);

        // Reflected Hokkaido northern aurora glow ONLY during planar water reflection passes
        // (the main sky pass renders the 0.4x volumetric aurora mesh separately).
        if (uAurora > .001 && uReflectPass > .5) c += auroraReflectionGlow(dir, uTime);

        // Multi-layer photographic sun: limb-darkened white-hot AgX core, creamy tight corona,
        // broad golden-apricot Mie aureole, and horizon sunset glow ribbon (attenuated in water reflections).
        float cosA = dot(dir, uSunDir);
        float sunAng = acos(clamp(cosA, -1.0, 1.0));
        float lowSun = 1.0 - smoothstep(0.02, 0.24, uSunDir.y);
        float sunVis = smoothstep(-0.04, 0.03, uSunDir.y);
        float sunPeak = max(uSunLight.r, max(uSunLight.g, uSunLight.b));
        if (sunVis > 0.001 && sunPeak > 0.001) {
          float sunPresence = smoothstep(0.02, 0.45, sunPeak);
          float reflAtten = mix(1.0, 0.42, uReflectPass);
          float sunR = mix(0.0086, 0.0130, lowSun);
          float discT = clamp(sunAng / sunR, 0.0, 1.0);
          float limb = discT < 0.9999 ? pow(max(1.0 - discT * discT, 0.0), 0.32) : 0.0;
          float discMask = 1.0 - smoothstep(0.92, 1.18, sunAng / sunR);
          vec3 coreCol = mix(uSunLight, vec3(1.0, 0.97, 0.91) * max(uSunLight.r, 1.2), 0.55 + 0.30 * limb);
          vec3 sunDisc = coreCol * (discMask * (0.35 + 0.65 * limb) * mix(10.5, 16.0, lowSun) * sunPresence);
          vec3 coronaCol = mix(uSunLight, vec3(1.0, 0.80, 0.46) * sunPeak, 0.45 * lowSun);
          float tightCorona = exp(-sunAng * mix(50.0, 28.0, lowSun)) * mix(0.55, 1.35, lowSun);
          vec3 aureoleCol = mix(uSunLight, vec3(1.0, 0.72, 0.38) * sunPeak, 0.55 * lowSun);
          float broadAureole = exp(-sunAng * mix(10.5, 5.2, lowSun)) * mix(0.14, 0.42, lowSun);
          float cPos = max(cosA, 0.0);
          float cPow5 = cPos * cPos;
          cPow5 = cPow5 * cPow5 * cPos;
          float horRibbon = exp(-abs(dir.y - max(uSunDir.y, 0.0)) * 10.5) * cPow5 * lowSun * 0.28;
          c += (sunDisc + coronaCol * tightCorona + aureoleCol * (broadAureole + horRibbon)) * (sunVis * reflAtten);
        }

        // moon: a sphere lit by the sun, reddened optically near the horizon
        vec3 m = normalize(uMoonDir);
        float mr = .0115;
        float along = dot(dir, m);
        vec3 tp = dir - m * along;
        float dd = length(tp);
        if (along > 0. && dd < mr * 1.05){
          float z = sqrt(max(mr * mr - dd * dd, 0.)) / mr;
          vec3 nrm = normalize(tp / mr - m * z);
          float lit = smoothstep(-.04, .12, dot(nrm, uSunDir));
          float maria = fbm(nrm.xy * 2.6 + nrm.z * 1.7 + 3.);
          vec3 alb = vec3(.92, .9, .85) * (.62 + .45 * smoothstep(.38, .68, maria)) * uMoonTint;
          float edge = 1. - smoothstep(mr * .97, mr * 1.03, dd);
          // the dark side only shows faint earthshine, and the sky in front of the moon stays:
          // a new moon is invisible instead of a dark hole next to the sun
          float earthshine = .012 * (1. - uMoonIllum) * smoothstep(.3, .9, uMoonVis);
          c += alb * (lit * 1.5 + earthshine) * uMoonVis * edge;
        }
        c += vec3(.45, .5, .6) * uMoonTint * pow(max(along, 0.), 1800.) * .09 * uMoonIllum * uMoonVis;

        gl_FragColor = vec4(c, 1.);
      }
    `,
    side: THREE.BackSide,
    depthTest: true,
    depthFunc: THREE.LessEqualDepth,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(RADIUS, 64, 32), material);
  mesh.renderOrder = 50;
  mesh.frustumCulled = false;

  return { mesh, uniforms };
}

/**
 * Stars and the Milky Way on a celestial sphere that turns with sidereal time
 * about the pole star, 35° above the northern horizon in Kyoto.
 */
export function buildCelestial(env: Env, quality: number) {
  const group = new THREE.Group();
  const r = rng(1969);
  // the bright stars, then a crowd of faint ones that only come out on a dark, moonless night
  const bright = Math.round(2600 * quality + 600);
  const count = bright + Math.round(3200 * quality + 400);
  const pos = new Float32Array(count * 3);
  const col = new Float32Array(count * 3);
  const mag = new Float32Array(count);
  const faint = new Float32Array(count);
  const R = RADIUS * 0.9;
  for (let i = 0; i < count; i++) {
    const u = r() * 2 - 1;
    const th = r() * Math.PI * 2;
    const s = Math.sqrt(1 - u * u);
    pos.set([s * Math.cos(th) * R, s * Math.sin(th) * R, u * R], i * 3);
    const warm = r();
    col.set(warm < 0.2 ? [0.75, 0.85, 1] : warm > 0.85 ? [1, 0.78, 0.55] : [1, 0.96, 0.9], i * 3);
    mag[i] = Math.pow(r(), 7);
    faint[i] = i < bright ? 0 : 1;
  }
  let starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  starGeo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  starGeo.setAttribute('aMag', new THREE.BufferAttribute(mag, 1));
  starGeo.setAttribute('aFaint', new THREE.BufferAttribute(faint, 1));
  const starBoost = { value: 0 };
  const starMat = new THREE.ShaderMaterial({
    uniforms: { uStars: env.uStars, uTime: env.uTime, uDpr: { value: 1 }, uStarBoost: starBoost },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aMag;
      attribute float aFaint;
      uniform float uStars;
      uniform float uTime;
      uniform float uDpr;
      uniform float uStarBoost;
      varying vec3 vColor;
      varying float vA;
      varying float vHalo;
      void main(){
        vec4 wp = modelMatrix * vec4(position, 1.);
        vec3 dir = normalize(wp.xyz - cameraPosition);
        float horizon = smoothstep(.015, .18, dir.y);
        float lowAir = 1. - smoothstep(.02, .35, dir.y);
        float phase = position.x * .37 + position.y * .19 + position.z * .29;
        float twRate = mix(1.8, 6.2, lowAir);
        float tw = mix(
          .84 + .16 * sin(uTime * 1.9 + phase),
          .62 + .38 * sin(uTime * twRate + phase) * cos(uTime * (twRate * .71) - phase * .6),
          lowAir
        );
        // Light pollution & moonlight hide faint stars first; starlight boost lifts faint magnitudes.
        float visible = smoothstep(0., .38, uStars + uStarBoost * .38 - (1. - aMag) * .45);
        visible *= mix(1., smoothstep(.55, 1.15, uStars + uStarBoost * .62) * mix(.48, 1.18, uStarBoost), aFaint);
        vec3 scint = mix(
          vec3(1.),
          vec3(1. + .18 * sin(uTime * 7.1 + phase), 1., 1. - .18 * sin(uTime * 7.1 + phase)),
          lowAir * smoothstep(.45, .85, aMag)
        );
        vA = (.18 + pow(aMag, 1.4) * 3.1) * tw * horizon * uStars * (1. + .35 * uStarBoost) * visible;
        vHalo = smoothstep(.48, .92, aMag) * (1. - aFaint);
        vColor = aColor * scint;
        gl_PointSize = clamp((1.15 + pow(aMag, 1.5) * 3.0 * (1. - .55 * aFaint) + uStarBoost * .35 * aMag) * uDpr, 1.0, 9.0);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vA;
      varying float vHalo;
      void main(){
        float r = length(gl_PointCoord - .5) * 2.;
        float core = exp(-r * r * 7.2);
        float halo = exp(-r * r * 2.1) * .22 * vHalo;
        float a = (core + halo) * vA;
        if (a < .002) discard;
        gl_FragColor = vec4(vColor * a, 1.);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const stars = new THREE.Points(starGeo, starMat);
  stars.frustumCulled = false;
  stars.renderOrder = -1;

  // Milky Way, drawn in equatorial coordinates on the same sphere
  const ngp = equatorial(192.86, 27.13);
  const gc = equatorial(266.4, -28.94);
  const mwMat = new THREE.ShaderMaterial({
    uniforms: { uStars: env.uStars, uNgp: { value: ngp }, uGc: { value: gc }, uStarBoost: starBoost },
    vertexShader: /* glsl */ `
      varying vec3 vLocal;
      varying vec3 vWorldDir;
      void main(){
        vLocal = normalize(position);
        vec4 wp = modelMatrix * vec4(position, 1.);
        vWorldDir = normalize(wp.xyz - cameraPosition);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${NOISE_GLSL}
      uniform float uStars;
      uniform float uStarBoost;
      uniform vec3 uNgp;
      uniform vec3 uGc;
      varying vec3 vLocal;
      varying vec3 vWorldDir;
      void main(){
        float b = dot(vLocal, uNgp);
        float band = exp(-b * b / .018);
        float off = max(1. - dot(vLocal, uGc), 0.);
        float core = exp(-off * off * 1.6);
        vec2 q = vec2(atan(vLocal.y, vLocal.x) * 3., vLocal.z * 6.);
        float dust = smoothstep(.35, .75, fbm(q * 2.2));
        float lane = 1. - .7 * exp(-b * b / .0012) * smoothstep(.45, .7, fbm(q * 4. + 7.));
        float strength = uStars * (.045 * uStars + .06 * uStarBoost);
        float a = band * (.35 + .65 * dust) * lane * (.5 + core) * strength * smoothstep(.04, .28, vWorldDir.y);
        gl_FragColor = vec4(vec3(.62, .66, .8) * a, 1.);
      }
    `,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const milky = new THREE.Mesh(new THREE.SphereGeometry(RADIUS * 0.92, 48, 32), mwMat);
  milky.frustumCulled = false;
  milky.renderOrder = -1;
  group.add(milky, stars);

  // Equatorial frame → scene: x toward the meridian on the equator (south, (90°-lat) up),
  // y toward east, z toward the celestial pole (north, lat° up).
  const bx = new THREE.Vector3();
  const by = new THREE.Vector3(1, 0, 0);
  const bz = new THREE.Vector3();
  const basis = new THREE.Matrix4();
  const spin = new THREE.Matrix4();
  const m = new THREE.Matrix4();
  let currentLat = KYOTO.lat;
  let currentLst = 0;

  const updateBasis = (latDeg: number) => {
    const phi = (latDeg * Math.PI) / 180;
    const c = Math.cos(phi);
    const s = Math.sin(phi);
    bx.set(0, c, s);
    bz.set(0, s, -c);
    basis.makeBasis(bx, by, bz);
  };
  updateBasis(currentLat);

  const applyOrientation = () => {
    spin.makeRotationZ(-currentLst);
    m.multiplyMatrices(basis, spin);
    group.quaternion.setFromRotationMatrix(m);
  };

  const setSidereal = (lst: number) => {
    currentLst = lst;
    applyOrientation();
  };

  const setLatitude = (latDeg: number) => {
    if (!Number.isFinite(latDeg)) return;
    const nextLat = THREE.MathUtils.clamp(latDeg, -89.9, 89.9);
    if (Math.abs(nextLat - currentLat) <= 0.05) return;
    currentLat = nextLat;
    updateBasis(currentLat);
    applyOrientation();
  };
  const setCatalog = (cat: StarCatalogBuffers) => {
    const nextGeo = new THREE.BufferGeometry();
    nextGeo.setAttribute('position', new THREE.BufferAttribute(cat.positions, 3));
    nextGeo.setAttribute('aColor', new THREE.BufferAttribute(cat.colors, 3));
    nextGeo.setAttribute('aMag', new THREE.BufferAttribute(cat.magnitudes, 1));
    nextGeo.setAttribute('aFaint', new THREE.BufferAttribute(cat.faint, 1));
    nextGeo.computeBoundingSphere();
    starGeo.dispose();
    starGeo = nextGeo;
    stars.geometry = nextGeo;
  };
  const setBoost = (boost: number) => {
    starBoost.value = THREE.MathUtils.clamp(boost, 0, 1);
  };
  return { group, setSidereal, setLatitude, setCatalog, setBoost, starUniforms: starMat.uniforms };
}

/** Unit vector for right ascension / declination in degrees (equatorial frame). */
function equatorial(raDeg: number, decDeg: number) {
  const ra = (raDeg * Math.PI) / 180;
  const dec = (decDeg * Math.PI) / 180;
  return new THREE.Vector3(Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec));
}
