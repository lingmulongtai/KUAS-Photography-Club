import {finishSteps} from './task-yield';
import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env';
import type { Box } from './geo';
import type { Heightfield } from './heightfield';
import { LINE, type LineFeature } from './lines-data';
import { ROAD_WIDTH as WIDTH } from './roads';
import { rng } from './util';
import { lightSpriteGeometry, LIGHT_SPRITE_VERTEX } from './light-sprites';

/* Street lamps along the real road network. */

/**
 * Filter road polylines to segments whose midpoint lies outside `box` (e.g. `BUILDINGS_BOX`),
 * preventing duplicate streetlamp placement when lighting basin transport extensions.
 */
export function filterRoadLinesOutsideBox(lines: readonly LineFeature[], box: Box): LineFeature[] {
  const [minX, minZ, maxX, maxZ] = box;
  const out: LineFeature[] = [];
  for (const f of lines) {
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1) continue;
    const p = f.pts;
    let run: number[] | null = null;
    for (let i = 0; i < p.length - 2; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2], bz = p[i + 3];
      const mx = (ax + bx) * 0.5;
      const mz = (az + bz) * 0.5;
      const inside = mx >= minX && mx <= maxX && mz >= minZ && mz <= maxZ;
      if (!inside) {
        if (!run) run = [ax, az, bx, bz];
        else run.push(bx, bz);
      } else if (run) {
        out.push({ kind: f.kind, attr: f.attr, pts: new Float32Array(run) });
        run = null;
      }
    }
    if (run) out.push({ kind: f.kind, attr: f.attr, pts: new Float32Array(run) });
  }
  return out;
}

const LAMP_SPRITE_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying vec3 vCoreColor;
  varying vec2 vLightUv;
  void main(){
    float r2 = dot(vLightUv, vLightUv);
    if (r2 >= 1. || dot(vColor + vCoreColor, vec3(1.)) < .0001) discard;
    float a = max(exp(-3. * r2) - exp(-3.), 0.);
    // Crisp pinpoint bulb filament core on select stationary streetlamps: fuels refined HDR starbursts
    // without inflating overall city bloom or turning distant avenues into clutter.
    float coreA = max(exp(-7.5 * r2) - exp(-7.5), 0.);
    gl_FragColor = vec4(vColor * a + vCoreColor * coreA, 1.);
  }
`;

/** Points spaced along every road: street lamps, brighter and closer together on the avenues. */
export function* buildLampsSteps(env: Env, hf: Heightfield, lines: LineFeature[], quality: number) {
  const r = rng(77);
  const pos: number[] = [];
  const tint: number[] = [];
  const spacing = [60, 46, 30, 24, 20].map((s) => s / quality);
  let scanned=0;
  for (const f of lines) {
    if(++scanned%128===0)yield;
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1) continue;
    const p = f.pts;
    let carry = r() * spacing[rank];
    for (let i = 0; i < p.length - 2; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2], bz = p[i + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.1) continue;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      let t = carry;
      while (t < len) {
        const side = rank >= 3 ? (r() < 0.5 ? -1 : 1) * WIDTH[rank] * 0.45 : 0;
        const x = ax + ((bx - ax) * t) / len + nx * side;
        const z = az + ((bz - az) * t) / len + nz * side;
        pos.push(x, hf.height(x, z) + 7, z);
        // white LED on the avenues, a mix of warm and white on side streets
        const warm = rank >= 3 ? r() < 0.25 : r() < 0.55;
        tint.push(warm ? 1 : 0.92, warm ? 0.66 : 0.86, warm ? 0.34 : 0.7);
        t += spacing[rank] * (0.8 + r() * 0.4);
      }
      carry = t - len;
    }
  }
  const geo = lightSpriteGeometry(new THREE.InstancedBufferAttribute(new Float32Array(pos),3));
  geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(new Float32Array(tint), 3));
  const uExcludeBox = { value: new THREE.Vector4(0, 0, 0, 0) };
  const uExcludeOn = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: { ...env, uScale: { value: 1 }, uDpr: { value: 1 }, uExcludeBox, uExcludeOn },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      ${LIGHT_SPRITE_VERTEX}
      attribute vec3 aTint;
      uniform vec4 uExcludeBox;
      uniform float uExcludeOn;
      varying vec3 vColor;
      varying vec3 vCoreColor;
      void main(){
        vec3 wp = (modelMatrix * vec4(aLightPosition, 1.)).xyz;
        if (uExcludeOn > .5 && aLightPosition.x >= uExcludeBox.x && aLightPosition.z >= uExcludeBox.y && aLightPosition.x < uExcludeBox.z && aLightPosition.z < uExcludeBox.w) {
          vColor = vec3(0.);
          vCoreColor = vec3(0.);
          vLightUv = vec2(2.);
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        vec4 mv = viewMatrix * vec4(wp, 1.);
        float dist = max(-mv.z,.01);
        // Gate streetlamp sprites cleanly to post-sunset twilight (zero bright dots during sunlit sunset at SUN 0 deg).
        float lampNight = smoothstep(.18, .66, uCity);
        // a lamp is ~0.4 m across but blooms: keep at least a pixel, fade through the haze
        float s = uScale / uDpr * 2.4 / dist;
        float core = clamp(s, 1.1, 3.6);
        float px = max(3.6, core * 1.8) + smoothstep(2000., 8000., dist) * 0.7;
        float tr = hazeTransmittance(wp);
        // lamps right below the viewpoint would flood the bloom: fade them by size
        float near = 1. - smoothstep(2.5, 4., s) * .6;
        // a far lamp is drawn larger than it is, so it dims with its true area: a distant town
        // then has the same glow per pixel on a narrow phone, where its lamps crowd together,
        // as on a wide screen. The gain keeps it bright enough to bloom without stacking into white glare.
        float fade = clamp(s / 1.2, .04, 1.);
        // Beyond ~8 km tens of thousands of boosted additive lamps stack into a white washout sheet;
        // taper smoothly so dense distant cities (e.g. central Kyoto from Tennozan) read as crisp golden avenues.
        float far = min(1., pow(fade, 1.85) * 3.4 * smoothstep(.06, .34, s) + s * s * .85);
        // Rural basins west of Arashiyama (Kameoka, Chiyokawa, Yagi, Sonobe) have sparser road grids:
        // boost arterial streetlamps there so Route 9, campus roads & town centers glow clearly through dawn mist.
        float ruralBoost = 1. + 1.05 * (1. - smoothstep(-13500., -10500., aLightPosition.x));
        vColor = aTint * lampNight * mix(tr, 1., .36) * cityLightShimmer(wp) * (2.25 * ruralBoost) * near * far * (core*core/(px*px));
        float lampHash = fract(sin(dot(floor(aLightPosition.xz * 0.25), vec2(127.1, 311.7))) * 43758.5453);
        float corePick = step(0.84, lampHash);
        float coreDist = smoothstep(24., 70., dist) * mix(1. - smoothstep(1400., 3400., dist), 1. - smoothstep(2400., 7000., dist), smoothstep(1.05, 1.9, ruralBoost));
        float coreStrength = mix(1.55, 2.25, fract(lampHash * 37.0));
        vCoreColor = aTint * lampNight * mix(tr, 1., .25) * corePick * coreDist * coreStrength;
        gl_Position = lightSprite(mv,px);
      }
    `,
    fragmentShader: LAMP_SPRITE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const points = new THREE.Mesh(geo, material);
  points.frustumCulled = false;
  return {
    points,
    uniforms: material.uniforms as typeof material.uniforms & {
      uScale: { value: number };
      uDpr: { value: number };
      uExcludeBox: { value: THREE.Vector4 };
      uExcludeOn: { value: number };
    },
    count: pos.length / 3,
    setExcludeBox(box: Box | null) {
      if (box) {
        uExcludeBox.value.set(box[0], box[1], box[2], box[3]);
        uExcludeOn.value = 1;
      } else {
        uExcludeOn.value = 0;
      }
    },
  };
}

export interface LampsBuffers {
  pos: Float32Array;
  tint: Float32Array;
}

/** Pure typed-array street lamp builder (worker-safe, zero DOM/WebGL). */
export function buildLampsBuffers(hf: Pick<Heightfield, 'height'>, lines: LineFeature[], quality: number): LampsBuffers {
  const r = rng(77);
  const pos: number[] = [];
  const tint: number[] = [];
  const spacing = [60, 46, 30, 24, 20].map((s) => s / quality);
  for (const f of lines) {
    if (f.kind !== LINE.road) continue;
    const rank = f.attr & 15;
    if (rank < 1) continue;
    const p = f.pts;
    let carry = r() * spacing[rank];
    for (let i = 0; i < p.length - 2; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2], bz = p[i + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.1) continue;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      let t = carry;
      while (t < len) {
        const side = rank >= 3 ? (r() < 0.5 ? -1 : 1) * WIDTH[rank] * 0.45 : 0;
        const x = ax + ((bx - ax) * t) / len + nx * side;
        const z = az + ((bz - az) * t) / len + nz * side;
        pos.push(x, hf.height(x, z) + 7, z);
        const warm = rank >= 3 ? r() < 0.25 : r() < 0.55;
        tint.push(warm ? 1 : 0.92, warm ? 0.66 : 0.86, warm ? 0.34 : 0.7);
        t += spacing[rank] * (0.8 + r() * 0.4);
      }
      carry = t - len;
    }
  }
  return { pos: new Float32Array(pos), tint: new Float32Array(tint) };
}

/** Assemble worker-built or sync street lamp buffers into a Three.js mesh with optional smooth fade-in. */
export function lampsFromBuffers(env: Env, buffers: LampsBuffers, fadeStart = -10) {
  const geo = lightSpriteGeometry(new THREE.InstancedBufferAttribute(buffers.pos, 3));
  geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(buffers.tint, 3));
  const uFadeStart = { value: fadeStart };
  const uExcludeBox = { value: new THREE.Vector4(0, 0, 0, 0) };
  const uExcludeOn = { value: 0 };
  const material = new THREE.ShaderMaterial({
    uniforms: { ...env, uScale: { value: 1 }, uDpr: { value: 1 }, uFadeStart, uExcludeBox, uExcludeOn },
    vertexShader: /* glsl */ `
      ${ENV_GLSL}
      ${LIGHT_SPRITE_VERTEX}
      attribute vec3 aTint;
      uniform float uFadeStart;
      uniform vec4 uExcludeBox;
      uniform float uExcludeOn;
      varying vec3 vColor;
      varying vec3 vCoreColor;
      void main(){
        vec3 wp = (modelMatrix * vec4(aLightPosition, 1.)).xyz;
        if (uExcludeOn > .5 && aLightPosition.x >= uExcludeBox.x && aLightPosition.z >= uExcludeBox.y && aLightPosition.x < uExcludeBox.z && aLightPosition.z < uExcludeBox.w) {
          vColor = vec3(0.);
          vCoreColor = vec3(0.);
          vLightUv = vec2(2.);
          gl_Position = vec4(2., 2., 2., 1.);
          return;
        }
        float fadeIn = uFadeStart < -1. ? 1. : smoothstep(0., .45, uTime - uFadeStart);
        float lampNight = smoothstep(.18, .66, uCity);
        vec4 mv = viewMatrix * vec4(wp, 1.);
        float dist = max(-mv.z,.01);
        float s = uScale / uDpr * 2.4 / dist;
        float core = clamp(s, 1.1, 3.6);
        float px = max(3.6, core * 1.8) + smoothstep(2000., 8000., dist) * 0.7;
        float tr = hazeTransmittance(wp);
        float near = 1. - smoothstep(2.5, 4., s) * .6;
        float fade = clamp(s / 1.2, .04, 1.);
        float far = min(1., pow(fade, 1.85) * 3.4 * smoothstep(.06, .34, s) + s * s * .85);
        float ruralBoost = 1. + 1.05 * (1. - smoothstep(-13500., -10500., aLightPosition.x));
        vColor = aTint * lampNight * fadeIn * mix(tr, 1., .36) * cityLightShimmer(wp) * (2.25 * ruralBoost) * near * far * (core*core/(px*px));
        float lampHash = fract(sin(dot(floor(aLightPosition.xz * 0.25), vec2(127.1, 311.7))) * 43758.5453);
        float corePick = step(0.84, lampHash);
        float coreDist = smoothstep(24., 70., dist) * mix(1. - smoothstep(1400., 3400., dist), 1. - smoothstep(2400., 7000., dist), smoothstep(1.05, 1.9, ruralBoost));
        float coreStrength = mix(1.55, 2.25, fract(lampHash * 37.0));
        vCoreColor = aTint * lampNight * fadeIn * mix(tr, 1., .25) * corePick * coreDist * coreStrength;
        gl_Position = lightSprite(mv,px);
      }
    `,
    fragmentShader: LAMP_SPRITE_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const points = new THREE.Mesh(geo, material);
  points.frustumCulled = false;
  return {
    points,
    uniforms: material.uniforms as typeof material.uniforms & {
      uScale: { value: number };
      uDpr: { value: number };
      uFadeStart: { value: number };
      uExcludeBox: { value: THREE.Vector4 };
      uExcludeOn: { value: number };
    },
    count: buffers.pos.length / 3,
    setFadeStart(t: number) { uFadeStart.value = t; },
    setExcludeBox(box: Box | null) {
      if (box) {
        uExcludeBox.value.set(box[0], box[1], box[2], box[3]);
        uExcludeOn.value = 1;
      } else {
        uExcludeOn.value = 0;
      }
    },
  };
}

export function buildLamps(...args: Parameters<typeof buildLampsSteps>){
  return finishSteps(buildLampsSteps(...args));
}
