import * as THREE from 'three';
import {
  abs,
  clamp,
  cameraPosition,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  length,
  log2,
  max,
  min,
  mix,
  normalize,
  pow,
  select,
  sin,
  smoothstep,
  sqrt,
  step,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { Env } from '../env.ts';
import { KYOTO } from '../astro.ts';
import { rng } from '../util.ts';
import type { StarCatalogBuffers } from '../stars-data.ts';

// TSL node type alias compatible with @types/three@0.186.0
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TslNode = any;

export function createPlaceholderDataTex(rgba: [number, number, number, number] = [0, 0, 0, 255]): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array(rgba), 1, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function createTslEnv(initialShadowDepth: THREE.DepthTexture) {
  const fallbackBuilt = createPlaceholderDataTex([0, 0, 0, 255]);

  const u = {
    uTime: uniform(0),
    uSpring: uniform(0),
    uSummer: uniform(0),
    uAutumn: uniform(0),
    uSnow: uniform(0),
    uSunDir: uniform(new THREE.Vector3(0, 1, 0)),
    uMoonDir: uniform(new THREE.Vector3(0, -1, 0)),
    uZenith: uniform(new THREE.Vector3()),
    uMid: uniform(new THREE.Vector3()),
    uHorizon: uniform(new THREE.Vector3()),
    uGlow: uniform(new THREE.Vector3()),
    uSunLight: uniform(new THREE.Vector3()),
    uMoonLight: uniform(new THREE.Vector3()),
    uCloudLight: uniform(new THREE.Vector3()),
    uStars: uniform(0),
    uCity: uniform(0),
    uLit: uniform(0.3),
    uClock: uniform(21),
    uVenus: uniform(0),
    uFogDensity: uniform(4.5e-5),
    uFogFalloff: uniform(1 / 420),
    uFogBase: uniform(40),
    uHighlight: uniform(0),
    uCampus: uniform(new THREE.Vector2()),
    uCampusDetail: uniform(0),
    uSunbreak: uniform(0),
    // Sun shadow uniforms
    uShadowMatrix: uniform(new THREE.Matrix4()),
    uShadowOn: uniform(0),
    uShadowTexel: uniform(new THREE.Vector2(1 / 2048, 1 / 2048)),
    uShadowWorld: uniform(4),
    uShadowBias: uniform(0.0002),
    uShadowClipZeroToOne: uniform(1),
    // Building occlusion uniforms
    uBuiltBox: uniform(new THREE.Vector4(0, 0, 1, 1)),
    uBuiltOn: uniform(0),
    uBuiltTexel: uniform(8),
    uRegionBuiltBox: uniform(new THREE.Vector4(0, 0, 0, 0)),
    uRegionBuiltTexel: uniform(0),
  };

  let shadowDepthTexture: THREE.DepthTexture = initialShadowDepth;
  let builtTexture: THREE.Texture = fallbackBuilt;

  const shadowTexNode = texture(shadowDepthTexture);
  const builtTexNode = texture(builtTexture);

  function syncFromEnv(env: Env, webgpuClipZeroToOne: boolean) {
    u.uTime.value = env.uTime.value;
    u.uSpring.value = env.uSpring.value;
    u.uSummer.value = env.uSummer.value;
    u.uAutumn.value = env.uAutumn.value;
    u.uSnow.value = env.uSnow.value;
    u.uSunDir.value.copy(env.uSunDir.value);
    u.uMoonDir.value.copy(env.uMoonDir.value);
    u.uZenith.value.set(env.uZenith.value.r, env.uZenith.value.g, env.uZenith.value.b);
    u.uMid.value.set(env.uMid.value.r, env.uMid.value.g, env.uMid.value.b);
    u.uHorizon.value.set(env.uHorizon.value.r, env.uHorizon.value.g, env.uHorizon.value.b);
    u.uGlow.value.set(env.uGlow.value.r, env.uGlow.value.g, env.uGlow.value.b);
    u.uSunLight.value.set(env.uSunLight.value.r, env.uSunLight.value.g, env.uSunLight.value.b);
    u.uMoonLight.value.set(env.uMoonLight.value.r, env.uMoonLight.value.g, env.uMoonLight.value.b);
    u.uCloudLight.value.set(env.uCloudLight.value.r, env.uCloudLight.value.g, env.uCloudLight.value.b);
    u.uStars.value = env.uStars.value;
    u.uCity.value = env.uCity.value;
    u.uLit.value = env.uLit.value;
    u.uClock.value = env.uClock.value;
    u.uVenus.value = env.uVenus.value;
    u.uFogDensity.value = env.uFogDensity.value;
    u.uFogFalloff.value = env.uFogFalloff.value;
    u.uFogBase.value = env.uFogBase.value;
    u.uHighlight.value = env.uHighlight.value;
    u.uCampus.value.copy(env.uCampus.value);
    u.uCampusDetail.value = env.uCampusDetail.value;
    u.uSunbreak.value = env.uSunbreak.value;

    u.uShadowMatrix.value.copy(env.uShadowMatrix.value);
    u.uShadowOn.value = env.uShadowOn.value;
    u.uShadowTexel.value.copy(env.uShadowTexel.value);
    u.uShadowWorld.value = env.uShadowWorld.value;
    u.uShadowBias.value = env.uShadowBias.value;
    u.uShadowClipZeroToOne.value = webgpuClipZeroToOne ? 1 : 0;

    if (env.uBuilt.value && env.uBuilt.value !== builtTexture) {
      builtTexture = env.uBuilt.value;
      builtTexNode.value = builtTexture;
    }
    u.uBuiltBox.value.copy(env.uBuiltBox.value);
    u.uBuiltOn.value = env.uBuiltOn.value;
    u.uBuiltTexel.value = env.uBuiltTexel.value;
    u.uRegionBuiltBox.value.copy(env.uRegionBuiltBox.value);
    u.uRegionBuiltTexel.value = env.uRegionBuiltTexel.value;
  }

  function setShadowDepthTexture(next: THREE.DepthTexture) {
    shadowDepthTexture = next;
    shadowTexNode.value = next;
  }

  return {
    u,
    shadowTexNode,
    builtTexNode,
    syncFromEnv,
    setShadowDepthTexture,
    dispose() {
      fallbackBuilt.dispose();
    },
  };
}

export type TslEnv = ReturnType<typeof createTslEnv>;

/* ---------- NOISE_GLSL 1:1 port ---------- */

export function tslHash12(pIn: TslNode): TslNode {
  const p = vec2(pIn).toVar();
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, vec3(p3.y, p3.z, p3.x).add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
}

export function tslVnoise(pIn: TslNode): TslNode {
  const p = vec2(pIn).toVar();
  const i = floor(p).toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0))).toVar();
  return mix(
    mix(tslHash12(i), tslHash12(i.add(vec2(1.0, 0.0))), u.x),
    mix(tslHash12(i.add(vec2(0.0, 1.0))), tslHash12(i.add(vec2(1.0, 1.0))), u.x),
    u.y,
  );
}

export function tslFbm(pIn: TslNode): TslNode {
  const p = vec2(pIn).toVar();
  const s = float(0.0).toVar();
  let amp = 0.5;
  for (let k = 0; k < 5; k++) {
    s.addAssign(tslVnoise(p).mul(amp));
    // mat2(.8, -.6, .6, .8) * p in column-major GLSL: col0=(.8, -.6), col1=(.6, .8)
    // => x' = 0.8*p.x + 0.6*p.y, y' = -0.6*p.x + 0.8*p.y
    const nx = p.x.mul(0.8).add(p.y.mul(0.6)).mul(2.03).add(11.7);
    const ny = p.x.mul(-0.6).add(p.y.mul(0.8)).mul(2.03).add(11.7);
    p.assign(vec2(nx, ny));
    amp *= 0.5;
  }
  return s;
}

/* ---------- ENV_GLSL 1:1 port ---------- */

export function tslMiePhase(cosA: TslNode, gVal: number): TslNode {
  const g2 = gVal * gVal;
  const d = max(float(1.0 + g2).sub(cosA.mul(2.0 * gVal)), 1e-3).toVar();
  return float(1.0 - g2).div(d.mul(sqrt(d)).mul(4.0 * 3.14159265));
}

export function tslSkyColor(tenv: TslEnv, dirIn: TslNode): TslNode {
  const { u } = tenv;
  const dir = vec3(dirIn).toVar();
  const h = max(dir.y, 0.0).toVar();
  const tLow0 = smoothstep(0.0, 0.12, h).toVar();
  const tLow = tLow0.mul(tLow0).mul(float(3.0).sub(tLow0.mul(2.0)));
  const tMid = smoothstep(0.07, 0.34, h);
  const tTop = smoothstep(0.24, 0.78, h);

  const c = mix(u.uHorizon, mix(u.uHorizon, u.uMid, 0.52), tLow).toVar();
  c.assign(mix(c, u.uMid, tMid));
  c.assign(mix(c, u.uZenith, tTop));

  const twi = smoothstep(-0.16, -0.01, u.uSunDir.y)
    .mul(float(1.0).sub(smoothstep(0.05, 0.24, u.uSunDir.y)))
    .toVar();
  const ozoneExt = exp(
    vec3(-0.3, -0.4, -0.04).mul(twi.mul(float(0.55).add(smoothstep(0.04, 0.45, h).mul(0.45)))),
  );
  c.mulAssign(mix(vec3(1.0), ozoneExt, twi.mul(0.52)));

  const viewAir = float(1.0).div(h.add(exp(h.mul(-6.5)).mul(0.055)));
  const sunH = max(u.uSunDir.y, 0.0).toVar();
  const sunAir = float(1.0).div(sunH.add(exp(sunH.mul(-5.8)).mul(0.065)));
  const sunExt = exp(vec3(-0.16, -0.38, -0.82).mul(min(sunAir.mul(0.13), 2.2)));
  const cosA = clamp(dot(dir, u.uSunDir), -1.0, 1.0).toVar();
  const dayVis = smoothstep(-0.12, 0.05, u.uSunDir.y).toVar();

  const sh = normalize(u.uSunDir.xz.add(vec2(1e-5, 1e-5)));
  const dh = normalize(dir.xz.add(vec2(1e-5, 1e-5)));
  const toward = clamp(dot(dh, sh).mul(0.5).add(0.5), 0.0, 1.0).toVar();
  const band = exp(h.mul(-11.0));
  const rayPhase = float(0.88).add(float(0.12 * 0.75).mul(float(1.0).add(cosA.mul(cosA))));
  c.mulAssign(float(0.78).add(toward.mul(0.22)).mul(mix(float(1.0), rayPhase, dayVis)));
  const toward2 = toward.mul(toward);
  c.addAssign(u.uGlow.mul(band).mul(toward2.mul(toward2)).mul(0.42));

  const oneMinusToward = float(1.0).sub(toward);
  const anti = oneMinusToward.mul(oneMinusToward).toVar();
  const belt = h.sub(0.13).div(0.07).toVar();
  c.addAssign(vec3(0.55, 0.22, 0.3).mul(u.uVenus).mul(anti).mul(exp(belt.mul(belt).negate())).mul(0.12));
  c.mulAssign(float(1.0).sub(float(0.3).mul(u.uVenus).mul(anti).mul(float(1.0).sub(smoothstep(0.0, 0.09, h)))));

  const mieWide = tslMiePhase(cosA, 0.46).mul(float(1.0).sub(exp(viewAir.mul(-0.22))));
  const mieTight = tslMiePhase(cosA, 0.84);
  c.addAssign(u.uGlow.mul(sunExt).mul(mieWide.mul(0.36).add(mieTight.mul(0.09))).mul(dayVis));
  const posCos = max(cosA, 0.0).toVar();
  c.addAssign(u.uGlow.mul(pow(posCos, 12.0).mul(0.12).add(pow(posCos, 300.0).mul(0.38))));

  c.addAssign(vec3(0.016, 0.009, 0.004).mul(u.uCity).mul(exp(h.mul(-14.0))));
  return c;
}

export function tslSkyBackground(tenv: TslEnv, dirIn: TslNode): TslNode {
  const dir = vec3(dirIn).toVar();
  return mix(tslSkyColor(tenv, dir), tenv.u.uHorizon.mul(0.35), smoothstep(0.0, 0.08, dir.y.negate()));
}

export function tslHazeColor(tenv: TslEnv, dirIn: TslNode): TslNode {
  const { u } = tenv;
  const dir = vec3(dirIn).toVar();
  const d = normalize(vec3(dir.x, max(dir.y, 0.0).mul(0.5).add(0.02), dir.z));
  const c = tslSkyColor(tenv, d).mul(mix(float(0.92), float(0.55), u.uCity)).toVar();
  const cosA = clamp(dot(normalize(dir), u.uSunDir), -1.0, 1.0).toVar();
  c.addAssign(u.uSunLight.mul(tslMiePhase(cosA, 0.62).mul(0.045).add(pow(max(cosA, 0.0), 8.0).mul(0.025))));
  return c;
}

export function tslHazeOpticalDepths(tenv: TslEnv, wpIn: TslNode): TslNode {
  const { u } = tenv;
  const wp = vec3(wpIn).toVar();
  const d = wp.sub(cameraPosition).toVar();
  const dist = length(d).toVar();
  const h0 = cameraPosition.y.sub(u.uFogBase);
  const kA = u.uFogFalloff.mul(d.y).toVar();
  const safeKA = select(abs(kA).greaterThan(1e-4), kA, float(1.0));
  const shapeA = select(abs(kA).greaterThan(1e-4), float(1.0).sub(exp(safeKA.negate())).div(safeKA), float(1.0));
  const tauA = u.uFogDensity.mul(exp(u.uFogFalloff.negate().mul(h0))).mul(dist).mul(shapeA);

  const rFalloff = 1.0 / 8000.0;
  const kR = d.y.mul(rFalloff).toVar();
  const safeKR = select(abs(kR).greaterThan(1e-4), kR, float(1.0));
  const shapeR = select(abs(kR).greaterThan(1e-4), float(1.0).sub(exp(safeKR.negate())).div(safeKR), float(1.0));
  const rayStart = smoothstep(1800.0, 9000.0, dist);
  const tauR = float(2.6e-5)
    .mul(exp(max(cameraPosition.y, 0.0).mul(-rFalloff)))
    .mul(dist)
    .mul(shapeR)
    .mul(rayStart)
    .mul(mix(float(1.0), float(0.2), u.uCity));
  return vec2(tauA, tauR);
}

export function tslCityLightShimmer(tenv: TslEnv, wpIn: TslNode): TslNode {
  const wp = vec3(wpIn).toVar();
  const distant = smoothstep(900.0, 6000.0, length(wp.sub(cameraPosition)));
  const wave = sin(tenv.u.uTime.mul(0.55).add(wp.x.mul(0.013)).add(wp.z.mul(0.009)))
    .mul(0.65)
    .add(sin(tenv.u.uTime.mul(0.91).sub(wp.x.mul(0.017)).add(wp.z.mul(0.011))).mul(0.35));
  return float(1.0).add(float(0.012).add(distant.mul(0.09)).mul(wave));
}

export const TSL_WARM_WINDOW = vec3(1.0, 0.58, 0.26);

export function tslCityWindowRadiance(tenv: TslEnv, coolMix: TslNode, woodenMask: TslNode): TslNode {
  const gain = mix(float(1.05), float(0.75), woodenMask);
  return mix(TSL_WARM_WINDOW, vec3(0.95, 0.85, 0.7), coolMix).mul(gain).mul(tenv.u.uCity);
}

export function tslApplyHaze(tenv: TslEnv, litIn: TslNode, emitIn: TslNode, wpIn: TslNode): TslNode {
  const { u } = tenv;
  const wp = vec3(wpIn).toVar();
  const d = wp.sub(cameraPosition).toVar();
  const dist = length(d).toVar();
  const dir = d.div(max(dist, 1e-4)).toVar();
  const taus = tslHazeOpticalDepths(tenv, wp).toVar();
  const trA = exp(taus.x.negate()).toVar();
  const col = mix(tslHazeColor(tenv, dir), vec3(litIn), trA).toVar();
  const trR = exp(taus.y.negate())
    .mul(float(1.0).sub(smoothstep(20000.0, 60000.0, dist).mul(0.18)))
    .toVar();
  const rayleighCol = mix(u.uMid, u.uHorizon, 0.38)
    .mul(mix(float(0.95), float(0.44), u.uCity))
    .toVar();
  const cosA = clamp(dot(dir, u.uSunDir), -1.0, 1.0);
  rayleighCol.addAssign(u.uSunLight.mul(float(0.02).mul(float(1.0).add(cosA.mul(cosA)))));
  col.assign(mix(rayleighCol, col, trR));
  return col.add(vec3(emitIn).mul(mix(trA.mul(trR), float(1.0), 0.38)));
}

export function tslSkyLight(tenv: TslEnv, nIn: TslNode): TslNode {
  const { u } = tenv;
  const n = vec3(nIn).toVar();
  const up = mix(u.uZenith, u.uMid, 0.45).mul(0.6).add(u.uHorizon.mul(0.12));
  const side = u.uHorizon.mul(0.35).add(u.uMid.mul(0.15));
  const c = mix(side, up, clamp(n.y, 0.0, 1.0));
  return c
    .mul(float(0.6).add(n.y.mul(0.4)))
    .mul(float(1.0).add(u.uCity.mul(0.18)))
    .add(vec3(0.012, 0.007, 0.004).mul(u.uCity).mul(float(1.0).sub(n.y)));
}

export function tslShade(tenv: TslEnv, albedoIn: TslNode, nIn: TslNode, wpIn: TslNode, shIn: TslNode): TslNode {
  const { u } = tenv;
  const albedo = vec3(albedoIn).toVar();
  const n = vec3(nIn).toVar();
  const wp = vec3(wpIn).toVar();
  const sh = float(shIn).toVar();

  const ndotl = max(dot(n, u.uSunDir), 0.0).toVar();
  const sun = ndotl.mul(sh).toVar();
  const moon = max(dot(n, u.uMoonDir), 0.0);
  const bounce = u.uSunLight
    .mul(max(u.uSunDir.y, 0.0).mul(0.06))
    .add(u.uHorizon.mul(0.04))
    .mul(float(0.5).sub(n.y.mul(0.5)));

  const sunPatch = smoothstep(0.62, 0.96, sh).mul(u.uSunbreak).toVar();
  const hasBreak = step(0.005, sunPatch);
  const sunIrrad = u.uSunLight
    .mul(mix(vec3(1.0), vec3(1.13, 1.04, 0.91), sunPatch))
    .mul(sun.mul(float(1.0).add(sunPatch.mul(0.36))));
  const poolBounce = u.uSunLight
    .mul(max(u.uSunDir.y, 0.0))
    .mul(sunPatch.mul(0.105))
    .mul(float(0.42).add(max(n.y, 0.0).mul(0.58)))
    .mul(hasBreak);
  const halfV = normalize(u.uSunDir.add(normalize(cameraPosition.sub(wp))));
  const sheen = pow(max(dot(n, halfV), 0.0), 12.0).mul(ndotl);
  const sunSheen = u.uSunLight
    .mul(vec3(1.08, 1.01, 0.9))
    .mul(sheen)
    .mul(sunPatch.mul(0.065))
    .mul(mix(float(0.4), float(1.0), clamp(dot(albedo, vec3(0.333)).mul(2.2), 0.0, 1.0)))
    .mul(hasBreak);

  return albedo.mul(sunIrrad.add(u.uMoonLight.mul(moon)).add(tslSkyLight(tenv, n)).add(bounce).add(poolBounce)).add(sunSheen);
}

export function tslSeasonalSurface(tenv: TslEnv, albedoIn: TslNode, nIn: TslNode, wpIn: TslNode): TslNode {
  const { u } = tenv;
  const albedo = vec3(albedoIn).toVar();
  const n = vec3(nIn).toVar();
  const wp = vec3(wpIn).toVar();
  const mottle = tslVnoise(wp.xz.mul(0.018)).mul(0.62).add(tslVnoise(wp.xz.mul(0.095).add(17.3)).mul(0.38));
  const slope = smoothstep(0.38, 0.86, n.y);
  const alt = float(0.28).add(smoothstep(90.0, 520.0, wp.y).mul(0.72));
  const raw = clamp(u.uSnow.mul(slope).mul(alt), 0.0, 1.0);
  const cover = smoothstep(0.18, 0.62, raw.add(mottle.sub(0.5).mul(0.42)))
    .mul(smoothstep(0.04, 0.18, raw))
    .mul(step(0.001, u.uSnow));
  const snowTone = vec3(0.78, 0.82, 0.86).mul(float(0.93).add(tslVnoise(wp.xz.mul(0.14).add(5.1)).mul(0.09)));
  return mix(albedo, snowTone, cover);
}

/* ---------- BUILT_GLSL 1:1 port ---------- */

export function tslBuiltAt(tenv: TslEnv, pIn: TslNode, metres: number): TslNode {
  const { u, builtTexNode } = tenv;
  const p = vec2(pIn).toVar();
  const inRegion = step(0.001, u.uRegionBuiltTexel)
    .mul(step(u.uRegionBuiltBox.x, p.x))
    .mul(step(u.uRegionBuiltBox.y, p.y))
    .mul(step(p.x, u.uRegionBuiltBox.z))
    .mul(step(p.y, u.uRegionBuiltBox.w))
    .toVar();
  const box = mix(u.uBuiltBox, u.uRegionBuiltBox, inRegion).toVar();
  const texel = mix(u.uBuiltTexel, u.uRegionBuiltTexel, inRegion);
  const uv = p.sub(box.xy).div(box.zw.sub(box.xy)).toVar();
  const edge = step(0.0, uv.x).mul(step(uv.x, 1.0)).mul(step(0.0, uv.y)).mul(step(uv.y, 1.0));
  const lod = max(log2(float(metres).div(max(texel, 1e-3))), 0.0);
  // coreBuilt is a single-channel RedFormat (r8unorm) DataTexture -> runtime TSL node type is float (f32)
  const covSample: TslNode = builtTexNode.sample(clamp(uv, 0.0, 1.0)).level(lod);
  const covR = float(covSample);
  return covR.mul(float(1.0).sub(inRegion)).mul(edge).mul(u.uBuiltOn);
}

/* ---------- SHADOW_GLSL 1:1 port (WGSL uniform-control-flow compliant!) ---------- */

/**
 * Nine-tap screen-derivative-adaptive PCF sun shadow.
 * Note: In three@0.186.0 WGSLNodeBuilder, `texture.compare(z)` emits `textureSampleCompare`
 * (ignoring `.level(0)`), which WGSL requires to remain in uniform control flow. All 9 taps
 * therefore execute unconditionally in uniform control flow and blend out outside the frustum.
 */
export function tslSunShadow(tenv: TslEnv, wpIn: TslNode, nIn: TslNode): TslNode {
  const { u, shadowTexNode } = tenv;
  const wp = vec3(wpIn).toVar();
  const n = vec3(nIn).toVar();
  const dx = dFdx(wp).toVar();
  const dy = dFdy(wp).toVar();

  const sc = u.uShadowMatrix.mul(vec4(wp.add(n.mul(u.uShadowWorld.mul(1.5))), 1.0)).toVar();
  const ndc = sc.xyz.div(sc.w).toVar();
  // WebGPURenderer unifies DepthTexture & RenderTarget UVs to WebGPU top-left [0,1] on both WebGPUBackend and WebGLBackend
  const uv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5))).toVar();
  const z01 = mix(ndc.z.mul(0.5).add(0.5), ndc.z, u.uShadowClipZeroToOne).toVar();
  const zRef = clamp(z01.sub(u.uShadowBias), 0.0, 1.0).toVar();

  // Derivative footprint in top-left shadow UV space
  const axRaw = u.uShadowMatrix.mul(vec4(dx, 0.0)).xy.mul(vec2(0.5, -0.5)).toVar();
  const ayRaw = u.uShadowMatrix.mul(vec4(dy, 0.0)).xy.mul(vec2(0.5, -0.5)).toVar();
  const t = u.uShadowTexel.x;
  const lx = length(axRaw).toVar();
  const ly = length(ayRaw).toVar();
  const ax = axRaw.mul(clamp(lx, t, t.mul(12.0)).div(max(lx, 1e-7)).mul(0.45)).toVar();
  const ay = ayRaw.mul(clamp(ly, t, t.mul(12.0)).div(max(ly, 1e-7)).mul(0.45)).toVar();

  const tap = (uvTap: TslNode) => shadowTexNode.sample(clamp(uvTap, 0.0005, 0.9995)).compare(zRef);

  const sum9 = tap(uv)
    .add(tap(uv.sub(ax).sub(ay)))
    .add(tap(uv.sub(ax).add(ay)))
    .add(tap(uv.add(ax).sub(ay)))
    .add(tap(uv.add(ax).add(ay)))
    .add(tap(uv.sub(ax)))
    .add(tap(uv.add(ax)))
    .add(tap(uv.sub(ay)))
    .add(tap(uv.add(ay)))
    .div(9.0);

  const inBounds = step(0.001, uv.x)
    .mul(step(uv.x, 0.999))
    .mul(step(0.001, uv.y))
    .mul(step(uv.y, 0.999))
    .mul(step(0.0, z01))
    .mul(step(z01, 0.9999))
    .mul(step(0.5, u.uShadowOn));

  return mix(float(1.0), sum9, inBounds);
}

export { KYOTO, rng };
export type { StarCatalogBuffers };
