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
  setQualityTier(tier: QualityTier | number): void;
  setUserVisible(visible: boolean): void;
  dispose(): void;
}

/**
 * Curated Kyoto tree-illumination avenues (local metres, Shijo-Karasuma origin):
 *   mode 0 = Downtown champagne-gold tree LEDs (Rohm Gojo-dori / Shijo-Kawaramachi / Kyoto Station)
 *   mode 1 = Seasonal sakura/momiji waterside promenade (Kamo River / Kiyamachi / Philosopher's Path / Maruyama)
 */
interface TreeAvenueSpec {
  pts: readonly [number, number][];
  spacing: number;
  sideOffset: number;
  mode: 0 | 1;
}

const TREE_AVENUES: readonly TreeAvenueSpec[] = [
  // Gojo-dori Rohm Illumination avenue (right beside KUAS Uzumasa / Nishioji-Gojo)
  { pts: [[-2760, 675], [-2150, 675]], spacing: 18, sideOffset: 8.5, mode: 0 },
  // Shijo-dori downtown illumination (Karasuma -> Kawaramachi)
  { pts: [[0, 0], [980, 0]], spacing: 22, sideOffset: 9.0, mode: 0 },
  // Kawaramachi-dori (Shijo -> Sanjo)
  { pts: [[870, 80], [870, -640]], spacing: 22, sideOffset: 8.5, mode: 0 },
  // Kyoto Station Karasuma plaza trees
  { pts: [[-110, 1890], [190, 1890]], spacing: 20, sideOffset: 6.5, mode: 0 },
  // Kamo River west promenade cherry trees (Gojo -> Marutamachi)
  { pts: [[1025, 620], [1030, 0], [1038, -680], [1048, -1480]], spacing: 16, sideOffset: 4.5, mode: 1 },
  // Kamo River east promenade cherry trees (Shijo -> Sanjo -> Demachiyanagi approach)
  { pts: [[1145, 420], [1148, -120], [1155, -820], [1162, -1480]], spacing: 18, sideOffset: 4.5, mode: 1 },
  // Kiyamachi canal cherry & seasonal stroll
  { pts: [[972, 220], [976, -560]], spacing: 16, sideOffset: 3.0, mode: 1 },
  // Gion Shirakawa cherry waterside walk
  { pts: [[1240, -145], [1470, -195]], spacing: 14, sideOffset: 3.2, mode: 1 },
  // Philosopher's Path southern cherry canal
  { pts: [[3201, -1689], [3288, -1567], [3339, -1527], [3308, -1315]], spacing: 17, sideOffset: 4.5, mode: 1 },
];

/** Overhead shopping-street festoon / lantern arches (Hanamikoji, Kiyamachi, Pontocho, Shinkyogoku). */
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

const LED_POINTS_VS = /* glsl */ `
  attribute float aMode;   // 0 = downtown LED, 1 = waterside seasonal LED, 2 = overhead festoon bulb
  attribute float aPhase;  // twinkle & subtle color variation seed

  uniform float uIllumTime;
  uniform float uIllumMaxDist;
  uniform float uDpr;

  varying float vMode;
  varying float vPhase;
  varying float vFade;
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
      return;
    }
    vMode = aMode;
    vPhase = aPhase;
    vFade = 1.0 - smoothstep(uIllumMaxDist * 0.55, uIllumMaxDist, d);
    vec4 mv = viewMatrix * wp;
    gl_Position = projectionMatrix * mv;
    float basePx = aMode > 1.5 ? 210.0 : 125.0;
    float sz = (basePx / max(-mv.z, 3.0)) * max(uDpr, 1.0);
    gl_PointSize = clamp(sz, 1.6, aMode > 1.5 ? 11.0 : 7.5);
  }
`;

const LED_POINTS_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  uniform float uIllumTime;

  varying float vMode;
  varying float vPhase;
  varying float vFade;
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

    // Subtle sparkle modulation (frozen cleanly when uIllumTime pauses under World Freeze)
    float twinkle = 0.84 + 0.16 * sin(uIllumTime * (1.8 + fract(vPhase * 7.1) * 2.2) + vPhase * 6.28318);

    vec3 col;
    float modeVis = 1.0;
    if (vMode < 0.5) {
      // Downtown tree trunk/branch fairy LEDs (champagne gold year-round, brighter in winter illumination season)
      vec3 champ = mix(vec3(1.00, 0.84, 0.52), vec3(1.00, 0.92, 0.76), fract(vPhase * 13.3));
      col = champ;
      modeVis = mix(0.68, 1.0, winterW);
    } else if (vMode < 1.5) {
      // Waterside seasonal tree LEDs: blush sakura-pink in spring, amber momiji in autumn, warm gold in winter/summer
      vec3 baseWarm = vec3(0.98, 0.80, 0.50);
      vec3 sakuraLed = mix(vec3(1.00, 0.62, 0.74), vec3(1.00, 0.86, 0.90), fract(vPhase * 9.7));
      vec3 momijiLed = mix(vec3(1.00, 0.54, 0.22), vec3(1.00, 0.74, 0.34), fract(vPhase * 11.3));
      col = mix(baseWarm, sakuraLed, springW);
      col = mix(col, momijiLed, autumnW * (1.0 - springW));
      modeVis = mix(0.45, 1.0, max(springW, max(autumnW, winterW * 0.85)));
    } else {
      // Overhead Kyoto shopping-street festoons & Gion lanterns (warm incandescent lantern glow)
      col = mix(vec3(1.00, 0.68, 0.34), vec3(1.00, 0.52, 0.24), fract(vPhase * 5.9));
      modeVis = 0.95;
    }

    // Crisp pearl core + soft warm halo, capped below harsh bloom blowout
    float core = exp(-r2 * 26.0);
    float halo = exp(-r2 * 8.5) * 0.35;
    float alpha = clamp((core + halo) * nightVis * modeVis * twinkle, 0.0, 0.95);
    vec3 outCol = col * (0.72 + 0.24 * core) * hazeTransmittance(vWorld) * valleyMistTransmittance(vWorld);
    gl_FragColor = vec4(outCol, alpha);
  }
`;

const UPLIGHT_BOX_VS = /* glsl */ `
  attribute vec3 aBoxPos;
  attribute float aBoxSeed;

  uniform float uIllumMaxDist;

  varying float vSeed;
  varying float vTop;
  varying float vFade;
  varying vec3 vWorld;

  void main() {
    float d = length(aBoxPos - cameraPosition);
    if (d > uIllumMaxDist * 0.55) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vSeed = aBoxSeed;
      vTop = 0.0;
      vFade = 0.0;
      vWorld = aBoxPos;
      return;
    }
    vec3 wp = aBoxPos + position;
    vWorld = wp;
    vSeed = aBoxSeed;
    vTop = smoothstep(0.10, 0.85, normal.y);
    vFade = 1.0 - smoothstep(uIllumMaxDist * 0.30, uIllumMaxDist * 0.55, d);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

const UPLIGHT_BOX_FS = /* glsl */ `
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
    vec3 emitCol = mix(vec3(0.95, 0.76, 0.48), vec3(1.00, 0.48, 0.64), springW);
    emitCol = mix(emitCol, vec3(1.00, 0.56, 0.24), autumnW * (1.0 - springW));
    vec3 housing = vec3(0.09, 0.09, 0.10);
    // Illuminated frosted top lens + soft warm side spill (restrained below bloom whiteout)
    vec3 lit = mix(housing + emitCol * 0.18 * nightVis, emitCol * (0.68 + 0.20 * fract(vSeed * 11.7)) * nightVis, vTop);
    lit = applyHaze(lit, vWorld);
    lit = applyValleyMist(lit, vWorld);
    gl_FragColor = vec4(lit, 1.0);
  }
`;

/**
 * Build Kyoto's seasonal night tree LED illuminations, sakura/momiji ground uplight boxes,
 * and overhead Gion/Kiyamachi festoon lantern strands (0 draw calls during daytime).
 */
export function buildSeasonalIllumination(
  env: Env,
  hf: { height(x: number, z: number): number },
  options?: { tier?: QualityTier | number },
): SeasonalIlluminationResult {
  const initialTier = options?.tier ?? 2;
  const group = new THREE.Group();
  group.name = 'kyoto-seasonal-illumination';

  const random = rng(20260406);
  const ledPos: number[] = [];
  const ledMode: number[] = [];
  const ledPhase: number[] = [];
  const boxPos: number[] = [];
  const boxSeed: number[] = [];
  let festoonCount = 0;

  // 1. Overhead catenary festoon light arches FIRST so even Tier 1 draw-range budgets preserve Gion/Pontocho lanterns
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

  // 2. Collect candidate trees across all avenues, then interleave them deterministically so Tier 1/2 keep balanced coverage
  interface CandidateTree {
    tx: number;
    ty: number;
    tz: number;
    nx: number;
    nz: number;
    side: number;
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

      for (let t = 0; t < trees; t++) {
        const u = (t + 0.5) / trees;
        for (const side of [-1, 1]) {
          // Single-sided along narrow waterside walks (Kiyamachi / Gion Shirakawa)
          if (ave.mode === 1 && side < 0 && ave.sideOffset < 4.0) continue;
          const tx = ax + dx * u + nx * ave.sideOffset * side + (random() - 0.5) * 1.2;
          const tz = az + dz * u + nz * ave.sideOffset * side + (random() - 0.5) * 1.2;
          const ty = hf.height(tx, tz);
          if (!Number.isFinite(ty)) continue;
          treeCandidates.push({ tx, ty, tz, nx, nz, side, mode: ave.mode, sortKey: random() });
        }
      }
    }
  }
  treeCandidates.sort((a, b) => a.sortKey - b.sortKey);

  // 3. Spiralling trunk & branch fairy LEDs + ground uplight floodlight boxes
  for (const tree of treeCandidates) {
    const { tx, ty, tz, nx, nz, side, mode } = tree;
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

    // Ground uplight box at base of seasonal cherry/momiji trees (DayCity Walk 00:12)
    if (mode === 1) {
      boxPos.push(tx - nx * side * 0.62, ty + 0.07, tz - nz * side * 0.62);
      boxSeed.push(random());
    }
  }

  const totalLedCount = ledMode.length;
  const uplightCount = boxSeed.length;

  const uIllumTime = { value: 0 };
  const uIllumMaxDist = { value: seasonalIlluminationBudgetForTier(initialTier).ledMaxDist };

  const ledGeo = new THREE.BufferGeometry();
  ledGeo.setAttribute('position', new THREE.Float32BufferAttribute(ledPos, 3));
  ledGeo.setAttribute('aMode', new THREE.Float32BufferAttribute(ledMode, 1));
  ledGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(ledPhase, 1));

  const ledMat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uIllumTime,
      uIllumMaxDist,
    },
    vertexShader: LED_POINTS_VS,
    fragmentShader: LED_POINTS_FS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  ledMat.customProgramCacheKey = () => 'kyoto-seasonal-illumination-leds-v1';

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
  boxMat.customProgramCacheKey = () => 'kyoto-seasonal-illumination-boxes-v1';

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
    const drawLedCount = Math.floor(totalLedCount * budget.ledFraction);
    ledGeo.setDrawRange(0, drawLedCount);
    ledPoints.visible = userVisible && isNight && drawLedCount > 0;
    boxMesh.visible = userVisible && isNight && budget.uplightBoxes && uplightCount > 0;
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
      uIllumTime.value = (uIllumTime.value + safeDt) % 10000;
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
