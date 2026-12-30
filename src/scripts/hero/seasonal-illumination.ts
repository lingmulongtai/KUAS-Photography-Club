import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import type { QualityTier } from './adaptive-quality.ts';
import { rng } from './util.ts';

export interface SeasonalIlluminationBudget {
  ledMaxDist: number;
  ledFraction: number;
  uplightBoxes: boolean;
  festoons: boolean;
}

const TIER_BUDGETS: readonly SeasonalIlluminationBudget[] = [
  { ledMaxDist: 0, ledFraction: 0, uplightBoxes: false, festoons: false },
  { ledMaxDist: 380, ledFraction: 0.45, uplightBoxes: true, festoons: true },
  { ledMaxDist: 560, ledFraction: 0.72, uplightBoxes: true, festoons: true },
  { ledMaxDist: 760, ledFraction: 1.0, uplightBoxes: true, festoons: true },
  { ledMaxDist: 920, ledFraction: 1.0, uplightBoxes: true, festoons: true },
];

export const ILLUM_TIME_PERIOD = 10000;

export function seasonalIlluminationBudgetForTier(tier: QualityTier | number): SeasonalIlluminationBudget {
  const idx = Math.max(0, Math.min(TIER_BUDGETS.length - 1, Math.round(Number.isFinite(tier) ? tier : 0)));
  return { ...TIER_BUDGETS[idx] };
}

export interface SeasonalIlluminationResult {
  group: THREE.Group;
  ledCount: number;
  uplightCount: number;
  festoonCount: number;
  update(camPos: THREE.Vector3, dt: number): void;
  setPixelRatio(dpr: number): void;
  setQualityTier(tier: QualityTier | number): void;
  setUserVisible(visible: boolean): void;
  dispose(): void;
}

/**
 * Curated Kyoto downtown tree-illumination avenues (local metres, Shijo-Karasuma origin):
 *   mode 0 = Downtown champagne-gold tree LEDs (real Gojo-dori z=876 Rohm / Shijo / Kawaramachi / Kyoto Station)
 *   mode 1 = Seasonal sakura/momiji waterside walks (Kiyamachi / Gion Shirakawa, plus real `cherryTrees` when supplied)
 */
interface TreeAvenueSpec {
  pts: readonly [number, number][];
  spacing: number;
  sideOffset: number;
  sides: 'both' | 'east' | 'west';
  mode: 0 | 1;
}

const TREE_AVENUES: readonly TreeAvenueSpec[] = [
  // Gojo-dori Rohm Illumination avenue (real Gojo-dori z≈876, sideOffset 13.5 m outside 12 m road half-width)
  { pts: [[-2760, 876], [-2150, 876]], spacing: 20, sideOffset: 13.5, sides: 'both', mode: 0 },
  // Shijo-dori downtown illumination (Karasuma -> Kawaramachi, outside 8 m road half-width)
  { pts: [[0, 0], [960, 0]], spacing: 24, sideOffset: 9.2, sides: 'both', mode: 0 },
  // Kawaramachi-dori (Shijo -> Sanjo, outside 8 m road half-width)
  { pts: [[870, 80], [870, -640]], spacing: 24, sideOffset: 9.2, sides: 'both', mode: 0 },
  // Kyoto Station Karasuma plaza trees
  { pts: [[-110, 1890], [190, 1890]], spacing: 20, sideOffset: 7.5, sides: 'both', mode: 0 },
  // Kiyamachi canal cherry & seasonal stroll (single-sided along canal edge)
  { pts: [[972, 200], [976, -540]], spacing: 18, sideOffset: 3.0, sides: 'east', mode: 1 },
  // Gion Shirakawa cherry waterside walk (single-sided along north stone embankment)
  { pts: [[1240, -145], [1470, -195]], spacing: 16, sideOffset: 3.2, sides: 'west', mode: 1 },
];

/** Overhead shopping-street festoon / lantern arches (Hanamikoji, Pontocho, Teramachi). */
interface FestoonCorridor {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  spanWidth: number;
  interval: number;
  height: number;
}

const FESTOON_CORRIDORS: readonly FestoonCorridor[] = [
  // Hanamikoji Gion (warm lantern festoons)
  { ax: 1416, az: -12, bx: 1383, bz: 228, spanWidth: 8.8, interval: 18, height: 5.6 },
  // Pontocho alley (cozy narrow lantern glow)
  { ax: 1004, az: -20, bx: 1008, bz: -490, spanWidth: 4.6, interval: 22, height: 5.0 },
  // Teramachi / Shinkyogoku entrance arcade
  { ax: 695, az: -20, bx: 695, bz: -420, spanWidth: 7.4, interval: 24, height: 6.2 },
];

export const LED_POINTS_VS = /* glsl */ `
  attribute float aMode;   // 0 = downtown LED, 1 = waterside seasonal LED, 2 = overhead festoon bulb
  attribute float aPhase;  // twinkle & subtle color variation seed

  uniform float uIllumMaxDist;
  uniform float uDpr;

  varying float vMode;
  varying float vPhase;
  varying float vFade;
  varying float vDistAtten;
  varying vec3 vWorld;

  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    float d = length(wp.xyz - cameraPosition);
    if (d > uIllumMaxDist) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vMode = aMode;
      vPhase = aPhase;
      vFade = 0.0;
      vDistAtten = 0.0;
      return;
    }
    vMode = aMode;
    vPhase = aPhase;
    vFade = 1.0 - smoothstep(uIllumMaxDist * 0.55, uIllumMaxDist, d);
    // Energy conservation for AdditiveBlending: overlapping trunk diodes attenuate smoothly with distance
    // so distant tree rows stay crisp golden/sakura threads instead of stacking into HDR whiteout blobs.
    vDistAtten = mix(1.0, 0.22, smoothstep(32.0, 220.0, d));
    vec4 mv = viewMatrix * wp;
    gl_Position = projectionMatrix * mv;
    float dpr = max(uDpr, 1.0);
    float basePx = aMode > 1.5 ? 190.0 : 110.0;
    float sz = (basePx / max(-mv.z, 3.0)) * dpr;
    gl_PointSize = clamp(sz, 1.25 * dpr, (aMode > 1.5 ? 10.0 : 6.5) * dpr);
  }
`;

export const LED_POINTS_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  uniform float uIllumTime;

  varying float vMode;
  varying float vPhase;
  varying float vFade;
  varying float vDistAtten;
  varying vec3 vWorld;

  void main() {
    vec2 uv = gl_PointCoord - 0.5;
    float r2 = dot(uv, uv);
    if (r2 > 0.25) discard;

    float nightVis = smoothstep(0.06, 0.42, uCity) * vFade;
    if (nightVis <= 0.005) discard;

    float springW = smoothstep(0.08, 0.72, uSpring);
    float autumnW = smoothstep(0.08, 0.72, uAutumn);
    float winterW = clamp(1.0 - max(springW, max(uSummer, autumnW)) + uSnow * 0.6, 0.0, 1.0);

    // Quantized integer angular frequency over ILLUM_TIME_PERIOD = 10000 s (zero wrap discontinuity)
    float freq = 6.2831853 * floor(2800.0 + fract(vPhase * 7.1) * 3200.0) / 10000.0;
    float twinkle = 0.86 + 0.14 * sin(uIllumTime * freq + vPhase * 6.2831853);

    vec3 col;
    float modeVis = 1.0;
    if (vMode < 0.5) {
      // Downtown tree trunk/branch fairy LEDs (champagne gold year-round, brighter in winter illumination season)
      col = mix(vec3(1.00, 0.82, 0.48), vec3(1.00, 0.90, 0.72), fract(vPhase * 13.3));
      modeVis = mix(0.68, 1.0, winterW);
    } else if (vMode < 1.5) {
      // Waterside seasonal tree LEDs: blush sakura-pink in spring, amber momiji in autumn, warm gold in winter/summer
      vec3 baseWarm = vec3(0.96, 0.78, 0.48);
      vec3 sakuraLed = mix(vec3(1.00, 0.58, 0.72), vec3(1.00, 0.84, 0.88), fract(vPhase * 9.7));
      vec3 momijiLed = mix(vec3(1.00, 0.52, 0.20), vec3(1.00, 0.72, 0.32), fract(vPhase * 11.3));
      col = mix(baseWarm, sakuraLed, springW);
      col = mix(col, momijiLed, autumnW * (1.0 - springW));
      modeVis = mix(0.45, 1.0, max(springW, max(autumnW, winterW * 0.85)));
    } else {
      // Overhead Kyoto shopping-street festoons & Gion lanterns (warm incandescent lantern glow)
      col = mix(vec3(1.00, 0.66, 0.32), vec3(1.00, 0.50, 0.22), fract(vPhase * 5.9));
      modeVis = 0.95;
    }

    // Restrained single-diode additive radiance keeps night bloom crisp without whiteout blobs
    float core = exp(-r2 * 28.0);
    float halo = exp(-r2 * 9.0) * 0.28;
    float gain = aModeGain(vMode);
    float alpha = clamp((core + halo) * nightVis * modeVis * twinkle * vDistAtten * gain, 0.0, 0.55);
    vec3 outCol = col * (0.48 + 0.16 * core) * hazeTransmittance(vWorld) * valleyMistTransmittance(vWorld);
    gl_FragColor = vec4(outCol, alpha);
  }
`.replace(
  'float gain = aModeGain(vMode);',
  'float gain = vMode > 1.5 ? 0.56 : 0.36;',
);

export const UPLIGHT_BOX_VS = /* glsl */ `
  attribute vec3 aBoxPos;
  attribute float aBoxSeed;

  uniform float uIllumMaxDist;

  varying float vSeed;
  varying float vTop;
  varying float vFade;
  varying vec3 vWorld;

  void main() {
    vec3 boxWorld = (modelMatrix * vec4(aBoxPos, 1.0)).xyz;
    float d = length(boxWorld - cameraPosition);
    if (d > uIllumMaxDist * 0.55) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vSeed = aBoxSeed;
      vTop = 0.0;
      vFade = 0.0;
      vWorld = boxWorld;
      return;
    }
    vec4 wp = modelMatrix * vec4(aBoxPos + position, 1.0);
    vWorld = wp.xyz;
    vSeed = aBoxSeed;
    vTop = smoothstep(0.10, 0.85, normal.y);
    vFade = 1.0 - smoothstep(uIllumMaxDist * 0.30, uIllumMaxDist * 0.55, d);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const UPLIGHT_BOX_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  varying float vSeed;
  varying float vTop;
  varying float vFade;
  varying vec3 vWorld;

  void main() {
    float nightVis = smoothstep(0.08, 0.45, uCity) * vFade;
    float springW = smoothstep(0.08, 0.72, uSpring);
    float autumnW = smoothstep(0.08, 0.72, uAutumn);
    vec3 emitCol = mix(vec3(0.95, 0.74, 0.46), vec3(1.00, 0.46, 0.62), springW);
    emitCol = mix(emitCol, vec3(1.00, 0.54, 0.22), autumnW * (1.0 - springW));
    vec3 housingLit = vec3(0.08, 0.08, 0.09) * (0.4 + 0.6 * vTop);
    // Frosted top lens emission kept well calibrated against night bloom threshold
    vec3 emit = emitCol * mix(0.14, 0.58 + 0.16 * fract(vSeed * 11.7), vTop) * nightVis;
    vec3 col = applyHaze(housingLit, emit, vWorld);
    col = applyValleyMistEmit(col, emit, vWorld);
    gl_FragColor = vec4(col, 1.0);
  }
`;

const LEDS_PER_TREE = 24;

/**
 * Build Kyoto's seasonal night tree LED illuminations, sakura/momiji ground uplight boxes,
 * and overhead Gion/Kiyamachi festoon lantern strands (0 draw calls during daytime).
 */
export function buildSeasonalIllumination(
  env: Env,
  hf: { height(x: number, z: number): number },
  options?: {
    tier?: QualityTier | number;
    cherryTrees?: readonly { x: number; y: number; z: number }[];
    isBlocked?: (x: number, z: number) => boolean;
  },
): SeasonalIlluminationResult {
  const initialTier = options?.tier ?? 2;
  const cherryTrees = options?.cherryTrees;
  const isBlocked = options?.isBlocked;
  const group = new THREE.Group();
  group.name = 'kyoto-seasonal-illumination';

  const random = rng(20260406);
  const ledPos: number[] = [];
  const ledMode: number[] = [];
  const ledPhase: number[] = [];
  const boxPos: number[] = [];
  const boxSeed: number[] = [];
  // Prefix count of how many uplight boxes belong to trees 0..k so Tier 1/2 match lit trees 1:1
  const boxCountAtTree: number[] = [];
  let festoonCount = 0;

  // 1. Overhead catenary festoon light arches FIRST so drawRange start/count can toggle them cleanly
  for (const cor of FESTOON_CORRIDORS) {
    const dx = cor.bx - cor.ax;
    const dz = cor.bz - cor.az;
    const len = Math.hypot(dx, dz);
    if (len < 10) continue;
    const nx = -dz / len;
    const nz = dx / len;
    const strands = Math.max(1, Math.floor(len / cor.interval));
    const bulbsPerStrand = 9;

    for (let s = 0; s < strands; s++) {
      const u = (s + 0.5) / strands;
      const cx = cor.ax + dx * u;
      const cz = cor.az + dz * u;
      const gy = hf.height(cx, cz);
      if (!Number.isFinite(gy)) continue;
      for (let b = 0; b < bulbsPerStrand; b++) {
        const w = (b / (bulbsPerStrand - 1)) * 2 - 1; // -1..+1 across street
        const sag = 0.52 * (1 - w * w); // graceful catenary droop in middle
        ledPos.push(
          cx + nx * (w * cor.spanWidth * 0.5),
          gy + cor.height - sag,
          cz + nz * (w * cor.spanWidth * 0.5),
        );
        ledMode.push(2);
        ledPhase.push(random());
        festoonCount++;
      }
    }
  }

  // 2. Collect candidate illuminated trees: downtown avenues + real Kamo/Philosopher cherry trees (never in water!)
  interface CandidateTree {
    tx: number;
    ty: number;
    tz: number;
    boxOffX: number;
    boxOffZ: number;
    mode: 0 | 1;
    sortKey: number;
  }
  const treeCandidates: CandidateTree[] = [];

  for (const ave of TREE_AVENUES) {
    for (let i = 0; i + 1 < ave.pts.length; i++) {
      const [ax, az] = ave.pts[i];
      const [bx, bz] = ave.pts[i + 1];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 6) continue;
      const nx = -dz / len;
      const nz = dx / len;
      const trees = Math.max(1, Math.floor(len / ave.spacing));
      const sideList = ave.sides === 'both' ? [-1, 1] : ave.sides === 'east' ? [1] : [-1];

      for (let t = 0; t < trees; t++) {
        const u = (t + 0.5) / trees;
        for (const side of sideList) {
          const tx = ax + dx * u + nx * ave.sideOffset * side + (random() - 0.5) * 0.9;
          const tz = az + dz * u + nz * ave.sideOffset * side + (random() - 0.5) * 0.9;
          if (isBlocked?.(tx, tz)) continue;
          const ty = hf.height(tx, tz);
          if (!Number.isFinite(ty)) continue;
          treeCandidates.push({
            tx,
            ty,
            tz,
            boxOffX: -nx * side * 0.58,
            boxOffZ: -nz * side * 0.58,
            mode: ave.mode,
            sortKey: random(),
          });
        }
      }
    }
  }

  // Real surveyed Kamo River & Philosopher's Path cherry trees (guaranteed dry promenade placements!)
  if (cherryTrees && cherryTrees.length > 0) {
    // Subsample gracefully (max ~140 illuminated riverbank cherries) so GPU stays razor-fast
    const stride = Math.max(1, Math.ceil(cherryTrees.length / 140));
    for (let i = 0; i < cherryTrees.length; i += stride) {
      const ct = cherryTrees[i];
      if (!Number.isFinite(ct.x) || !Number.isFinite(ct.y) || !Number.isFinite(ct.z)) continue;
      treeCandidates.push({
        tx: ct.x,
        ty: ct.y,
        tz: ct.z,
        boxOffX: 0.55,
        boxOffZ: 0.0,
        mode: 1,
        sortKey: random(),
      });
    }
  }

  treeCandidates.sort((a, b) => a.sortKey - b.sortKey);

  // 3. Spiralling trunk & branch fairy LEDs + 1:1 ground uplight floodlight boxes
  for (const tree of treeCandidates) {
    const { tx, ty, tz, boxOffX, boxOffZ, mode } = tree;
    // Trunk spiral LEDs (14 diodes climbing 0.65..3.4 m) + forked canopy twigs (10 diodes at 3.45..5.3 m)
    const trunkLights = 14;
    for (let k = 0; k < trunkLights; k++) {
      const frac = k / (trunkLights - 1);
      const angle = frac * 11.5 + random() * 0.4;
      const r = 0.24 - frac * 0.05;
      ledPos.push(tx + Math.cos(angle) * r, ty + 0.65 + frac * 2.75, tz + Math.sin(angle) * r);
      ledMode.push(mode);
      ledPhase.push(random());
    }
    const branchLights = 10;
    for (let k = 0; k < branchLights; k++) {
      const branchAngle = (k % 4) * 1.57 + random() * 0.6;
      const out = 0.35 + (k / branchLights) * 1.45;
      const h = 3.45 + (k / branchLights) * 1.85 + (random() - 0.5) * 0.3;
      ledPos.push(tx + Math.cos(branchAngle) * out, ty + h, tz + Math.sin(branchAngle) * out);
      ledMode.push(mode);
      ledPhase.push(random());
    }

    if (mode === 1) {
      boxPos.push(tx + boxOffX, ty + 0.07, tz + boxOffZ);
      boxSeed.push(random());
    }
    boxCountAtTree.push(boxSeed.length);
  }

  const totalTreeCount = treeCandidates.length;
  const totalLedCount = ledMode.length;
  const uplightCount = boxSeed.length;

  const uIllumTime = { value: 0 };
  const uIllumMaxDist = { value: seasonalIlluminationBudgetForTier(initialTier).ledMaxDist };
  const uDpr = { value: 1 };

  const ledGeo = new THREE.BufferGeometry();
  ledGeo.setAttribute('position', new THREE.Float32BufferAttribute(ledPos, 3));
  ledGeo.setAttribute('aMode', new THREE.Float32BufferAttribute(ledMode, 1));
  ledGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(ledPhase, 1));

  const ledMat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uIllumTime,
      uIllumMaxDist,
      uDpr,
    },
    vertexShader: LED_POINTS_VS,
    fragmentShader: LED_POINTS_FS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  ledMat.customProgramCacheKey = () => 'kyoto-seasonal-illumination-leds-v2';

  const ledPoints = new THREE.Points(ledGeo, ledMat);
  ledPoints.name = 'kyoto-seasonal-illumination-leds';
  ledPoints.frustumCulled = false;
  ledPoints.renderOrder = 14;
  group.add(ledPoints);

  const unitBox = new THREE.BoxGeometry(0.42, 0.14, 0.42);
  const boxInstGeo = new THREE.InstancedBufferGeometry();
  boxInstGeo.index = unitBox.index;
  boxInstGeo.setAttribute('position', unitBox.getAttribute('position'));
  boxInstGeo.setAttribute('normal', unitBox.getAttribute('normal'));
  boxInstGeo.setAttribute('aBoxPos', new THREE.InstancedBufferAttribute(new Float32Array(boxPos), 3));
  boxInstGeo.setAttribute('aBoxSeed', new THREE.InstancedBufferAttribute(new Float32Array(boxSeed), 1));
  boxInstGeo.instanceCount = uplightCount;

  const boxMat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uIllumMaxDist,
    },
    vertexShader: UPLIGHT_BOX_VS,
    fragmentShader: UPLIGHT_BOX_FS,
  });
  boxMat.customProgramCacheKey = () => 'kyoto-seasonal-illumination-boxes-v2';

  const boxMesh = new THREE.Mesh(boxInstGeo, boxMat);
  boxMesh.name = 'kyoto-seasonal-illumination-uplights';
  boxMesh.frustumCulled = false;
  group.add(boxMesh);

  let activeTier = initialTier;
  let userVisible = true;

  const syncVisibility = () => {
    const budget = seasonalIlluminationBudgetForTier(activeTier);
    const isNight = env.uCity.value > 0.015;
    uIllumMaxDist.value = budget.ledMaxDist;

    const activeTrees = Math.floor(totalTreeCount * budget.ledFraction);
    const drawStart = budget.festoons ? 0 : festoonCount;
    const drawEnd = festoonCount + activeTrees * LEDS_PER_TREE;
    const drawCount = Math.max(0, drawEnd - drawStart);
    ledGeo.setDrawRange(drawStart, drawCount);
    ledPoints.visible = userVisible && isNight && drawCount > 0;

    const activeBoxes = activeTrees > 0 ? boxCountAtTree[activeTrees - 1] : 0;
    boxInstGeo.instanceCount = activeBoxes;
    boxMesh.visible = userVisible && isNight && budget.uplightBoxes && activeBoxes > 0;
  };
  syncVisibility();

  return {
    group,
    ledCount: totalLedCount,
    uplightCount,
    festoonCount,
    update(_camPos: THREE.Vector3, dt: number) {
      syncVisibility();
      if (!ledPoints.visible) return;
      const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.25, dt) : 0;
      uIllumTime.value = (uIllumTime.value + safeDt) % ILLUM_TIME_PERIOD;
    },
    setPixelRatio(dpr: number) {
      if (Number.isFinite(dpr) && dpr > 0) uDpr.value = dpr;
    },
    setQualityTier(tier: QualityTier | number) {
      activeTier = tier;
      syncVisibility();
    },
    setUserVisible(visible: boolean) {
      userVisible = Boolean(visible);
      syncVisibility();
    },
    dispose() {
      ledGeo.dispose();
      ledMat.dispose();
      unitBox.dispose();
      boxInstGeo.dispose();
      boxMat.dispose();
    },
  };
}
