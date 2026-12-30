import * as THREE from 'three';
import { ENV_GLSL, type Env } from './env.ts';
import { VALLEY_MIST_GLSL } from './valley-mist-glsl.ts';
import { LINE, type LineFeature } from './lines-data.ts';
import type { QualityTier } from './adaptive-quality.ts';
import { rng } from './util.ts';
import { yieldFrameWork } from './task-yield.ts';

export interface PedestrianBudget {
  maxCount: number;
  maxDist: number;
}

const TIER_BUDGETS: readonly PedestrianBudget[] = [
  { maxCount: 0, maxDist: 0 },
  { maxCount: 140, maxDist: 180 },
  { maxCount: 280, maxDist: 230 },
  { maxCount: 440, maxDist: 280 },
  { maxCount: 560, maxDist: 320 },
];

export function pedestrianBudgetForTier(tier: QualityTier | number): PedestrianBudget {
  const idx = Math.max(0, Math.min(TIER_BUDGETS.length - 1, Math.round(Number.isFinite(tier) ? tier : 0)));
  return { ...TIER_BUDGETS[idx] };
}

export interface StreetPedestriansResult {
  group: THREE.Group;
  count: number;
  update(camPos: THREE.Vector3, dt: number, umbrellaTarget: number): void;
  setQualityTier(tier: QualityTier | number): void;
  setUserVisible(visible: boolean): void;
  dispose(): void;
}

interface PedPartBox {
  size: [number, number, number];
  offset: [number, number, number];
  partId: number;
}

/**
 * Compact stylized low-poly pedestrian template (~168 triangles total, 1 instanced draw call).
 * Part IDs drive GPU vertex animation:
 *   0 = coat/torso, 1 = head/hair, 2 = left leg, 3 = right leg,
 *   4 = left arm, 5 = right arm (lifts for umbrella), 6 = daypack, 7 = umbrella canopy & shaft.
 */
const PED_BOXES: readonly PedPartBox[] = [
  // Torso / jacket
  { size: [0.36, 0.56, 0.21], offset: [0, 1.08, 0], partId: 0 },
  // Head + hair cap
  { size: [0.21, 0.22, 0.21], offset: [0, 1.50, 0], partId: 1 },
  // Left & right legs (pivot around hip y = 0.80)
  { size: [0.13, 0.80, 0.14], offset: [-0.095, 0.40, 0], partId: 2 },
  { size: [0.13, 0.80, 0.14], offset: [0.095, 0.40, 0], partId: 3 },
  // Left & right arms (pivot around shoulder y = 1.32)
  { size: [0.10, 0.52, 0.11], offset: [-0.23, 1.06, 0], partId: 4 },
  { size: [0.10, 0.52, 0.11], offset: [0.23, 1.06, 0], partId: 5 },
  // Compact daypack / tote on back (collapses on ~45% of walkers in VS)
  { size: [0.24, 0.34, 0.12], offset: [0, 1.12, -0.15], partId: 6 },
  // Umbrella shaft (partId 7, collapses smoothly to 0 when dry)
  { size: [0.028, 0.72, 0.028], offset: [0.22, 1.52, 0.08], partId: 7 },
];

function buildPedestrianTemplateGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const partIds: number[] = [];
  const indices: number[] = [];
  let vertOffset = 0;

  const appendGeo = (src: THREE.BufferGeometry, partId: number) => {
    const pos = src.getAttribute('position');
    const norm = src.getAttribute('normal');
    const idx = src.getIndex();
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      normals.push(norm.getX(i), norm.getY(i), norm.getZ(i));
      partIds.push(partId);
    }
    if (idx) {
      for (let i = 0; i < idx.count; i++) indices.push(vertOffset + idx.getX(i));
    } else {
      for (let i = 0; i < pos.count; i++) indices.push(vertOffset + i);
    }
    vertOffset += pos.count;
    src.dispose();
  };

  for (const box of PED_BOXES) {
    const g = new THREE.BoxGeometry(box.size[0], box.size[1], box.size[2]);
    g.translate(box.offset[0], box.offset[1], box.offset[2]);
    appendGeo(g, box.partId);
  }

  // Sculpted 8-sided umbrella dome canopy (partId 8 so shader colors canopy distinct from shaft)
  const canopy = new THREE.ConeGeometry(0.56, 0.24, 8, 1, true);
  canopy.translate(0.22, 1.94, 0.08);
  appendGeo(canopy, 8);

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute('aPart', new THREE.Float32BufferAttribute(partIds, 1));
  merged.setIndex(indices);
  return merged;
}

const PEDESTRIAN_VS = /* glsl */ `
  attribute float aPart;
  attribute vec3 aStart;
  attribute vec3 aEnd;
  attribute vec4 aMeta; // x = speed (cycles/s), y = phase, z = heightScale, w = styleSeed

  uniform float uPedTime;
  uniform float uUmbrella;
  uniform float uPedMaxDist;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying float vPart;
  varying float vStyle;
  varying float vLocalY;

  void main() {
    float cycle = fract(uPedTime * aMeta.x + aMeta.y);
    float forward = step(cycle, 0.5);
    float rawU = forward > 0.5 ? (cycle * 2.0) : (2.0 - cycle * 2.0);
    // Gentle ease near segment ends so turnarounds look natural rather than snapping
    float u = rawU * rawU * (3.0 - 2.0 * rawU);

    vec3 basePos = mix(aStart, aEnd, u);
    vec2 seg = aEnd.xz - aStart.xz;
    float segLen = max(length(seg), 1e-4);
    vec2 dir2 = (forward > 0.5 ? 1.0 : -1.0) * (seg / segLen);

    // Distance cull cleanly outside walking visibility radius (0 fragment cost beyond uPedMaxDist)
    float camDist = length(basePos - cameraPosition);
    if (camDist > uPedMaxDist) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vWorld = basePos;
      vNormalW = vec3(0.0, 1.0, 0.0);
      vPart = aPart;
      vStyle = aMeta.w;
      vLocalY = 0.0;
      return;
    }

    vec3 p = position;
    vec3 n = normal;

    // Collapse optional backpack on ~45% of walkers
    if (abs(aPart - 6.0) < 0.5 && fract(aMeta.w * 7.31) < 0.45) {
      p = vec3(0.0);
    }

    // Smooth umbrella unfold during rain/snow (collapses cleanly to 0 when dry)
    float umbOpen = clamp(uUmbrella, 0.0, 1.0);
    if (aPart > 6.5) {
      if (umbOpen <= 0.01) {
        p = vec3(0.0);
      } else {
        vec3 pivot = vec3(0.22, 1.24, 0.08);
        p = pivot + (p - pivot) * umbOpen;
      }
    }

    // Stride limb animation (phase locked to physical travel distance along segment)
    float distWalked = (forward > 0.5 ? u : (1.0 - u)) * segLen;
    float stridePhase = distWalked * 3.8 + aMeta.y * 6.28318;
    float swing = sin(stridePhase) * 0.48;
    float bob = abs(sin(stridePhase)) * 0.032;

    if (abs(aPart - 2.0) < 0.5 || abs(aPart - 3.0) < 0.5) {
      float ang = abs(aPart - 2.0) < 0.5 ? swing : -swing;
      float c = cos(ang), s = sin(ang);
      vec3 rel = p - vec3(0.0, 0.80, 0.0);
      p = vec3(rel.x, rel.y * c - rel.z * s, rel.y * s + rel.z * c) + vec3(0.0, 0.80, 0.0);
      n = vec3(n.x, n.y * c - n.z * s, n.y * s + n.z * c);
    } else if (abs(aPart - 4.0) < 0.5 || abs(aPart - 5.0) < 0.5) {
      // Right arm lifts smoothly to hold umbrella handle when raining/snowing
      float ang = abs(aPart - 4.0) < 0.5 ? (-swing * 0.75) : mix(swing * 0.75, -0.82, umbOpen);
      float c = cos(ang), s = sin(ang);
      vec3 rel = p - vec3(0.0, 1.32, 0.0);
      p = vec3(rel.x, rel.y * c - rel.z * s, rel.y * s + rel.z * c) + vec3(0.0, 1.32, 0.0);
      n = vec3(n.x, n.y * c - n.z * s, n.y * s + n.z * c);
    }

    p *= aMeta.z;
    p.y += bob * aMeta.z;

    // Orient local +Z along travel direction dir2 = (dx, dz)
    vec3 rightW = vec3(-dir2.y, 0.0, dir2.x);
    vec3 fwdW = vec3(dir2.x, 0.0, dir2.y);
    vec3 worldOffset = rightW * p.x + vec3(0.0, p.y, 0.0) + fwdW * p.z;
    vec3 worldPos = basePos + worldOffset;
    vec3 worldNorm = normalize(rightW * n.x + vec3(0.0, n.y, 0.0) + fwdW * n.z);

    vWorld = worldPos;
    vNormalW = worldNorm;
    vPart = aPart;
    vStyle = aMeta.w;
    vLocalY = clamp(p.y / max(1.85 * aMeta.z, 0.1), 0.0, 1.0);
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const PEDESTRIAN_FS = /* glsl */ `
  ${ENV_GLSL}
  ${VALLEY_MIST_GLSL}

  uniform float uPedMaxDist;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying float vPart;
  varying float vStyle;
  varying float vLocalY;

  vec3 pickCoat(float r) {
    if (r < 0.20) return vec3(0.11, 0.13, 0.18); // dark navy coat
    if (r < 0.38) return vec3(0.16, 0.16, 0.17); // charcoal wool
    if (r < 0.54) return vec3(0.46, 0.39, 0.30); // beige trench
    if (r < 0.68) return vec3(0.24, 0.29, 0.22); // olive jacket
    if (r < 0.80) return vec3(0.42, 0.16, 0.18); // burgundy / autumn knit
    if (r < 0.90) return vec3(0.56, 0.53, 0.48); // cream coat
    return vec3(0.20, 0.28, 0.38);               // slate denim
  }

  vec3 pickUmbrella(float r) {
    if (r < 0.48) return vec3(0.68, 0.73, 0.78); // classic Japanese clear vinyl umbrella
    if (r < 0.66) return vec3(0.14, 0.19, 0.28); // navy umbrella
    if (r < 0.80) return vec3(0.46, 0.14, 0.17); // burgundy umbrella
    if (r < 0.91) return vec3(0.54, 0.44, 0.18); // warm ochre umbrella
    return vec3(0.18, 0.29, 0.22);               // forest green umbrella
  }

  void main() {
    vec3 n = normalize(vNormalW);
    float r1 = fract(vStyle * 13.71);
    float r2 = fract(vStyle * 37.19);
    float r3 = fract(vStyle * 71.53);

    vec3 alb;
    if (vPart < 0.5) {
      alb = pickCoat(r1);
    } else if (vPart < 1.5) {
      // Head: dark hair top/back, warm skin face
      alb = n.y > 0.35 ? vec3(0.08, 0.07, 0.07) : vec3(0.62, 0.47, 0.39);
    } else if (vPart < 3.5) {
      alb = r2 < 0.55 ? vec3(0.09, 0.10, 0.13) : vec3(0.22, 0.20, 0.18); // dark trousers / slacks
    } else if (vPart < 5.5) {
      alb = pickCoat(r1) * 0.92;
    } else if (vPart < 6.5) {
      alb = r3 < 0.5 ? vec3(0.10, 0.10, 0.11) : vec3(0.32, 0.20, 0.14); // daypack / leather tote
    } else if (vPart < 7.5) {
      alb = vec3(0.14, 0.14, 0.15); // umbrella shaft
    } else {
      alb = pickUmbrella(r2);
    }

    float ndl = max(dot(n, uSunDir), 0.0);
    float hemi = 0.5 + 0.5 * n.y;
    float ao = mix(0.62, 1.0, vLocalY);
    vec3 direct = uSunLight * ndl * (0.85 + 0.15 * ao);
    vec3 ambient = mix(uGroundCol, uSkyCol, hemi) * (0.68 * ao);
    // Warm streetlamp bounce at night so sidewalk walkers remain softly readable without glowing
    vec3 nightBounce = vec3(0.28, 0.20, 0.12) * uCity * (0.45 + 0.55 * hemi);

    vec3 col = alb * (direct + ambient + nightBounce);
    // Subtle translucent sky sheen on vinyl umbrellas in rain/snow
    if (vPart > 7.5) {
      col += mix(uSkyCol, vec3(0.32, 0.26, 0.18), uCity) * 0.14 * (0.5 + 0.5 * max(n.y, 0.0));
    }

    col = applyHaze(col, vWorld);
    col = applyValleyMist(col, vWorld);
    gl_FragColor = vec4(col, 1.0);
  }
`;

interface SidewalkSpan {
  sx: number;
  sy: number;
  sz: number;
  ex: number;
  ey: number;
  ez: number;
  priority: number;
}

/** Priority weight favouring central Kyoto commercial/cultural pedestrian corridors. */
function kyotoPedestrianDistrictPriority(mx: number, mz: number): number {
  // Shijo-Kawaramachi / Kiyamachi / Gion / Hanamikoji core
  if (mx >= -450 && mx <= 1750 && mz >= -750 && mz <= 550) return 3.0;
  // Karasuma-Oike / Sanjo / Kyoto Station front / Kamo promenade
  if (mx >= -900 && mx <= 2000 && mz >= -1900 && mz <= 2150) return 2.0;
  // Philosopher's Path / Okazaki / Nanzenji / Arashiyama / Uzumasa KUAS
  if (
    (mx >= 2500 && mx <= 3550 && mz >= -2100 && mz <= -750) ||
    (mx >= -3300 && mx <= -2200 && mz >= -600 && mz <= 900)
  ) {
    return 1.6;
  }
  return 0.0;
}

function roadHalfWidthForAttr(attr: number): number {
  if (attr >= 4) return 6.2;
  if (attr === 3) return 5.0;
  if (attr === 2) return 3.8;
  return 2.6;
}

/**
 * Build the 1-draw-call GPU-animated Kyoto sidewalk pedestrian layer with automatic rain/snow umbrellas.
 * Never mutates `group.visible` (owned by reflection pass); user layer toggles control `mesh.visible`.
 */
export async function buildStreetPedestriansAsync(
  env: Env,
  hf: { height(x: number, z: number): number },
  lines: readonly LineFeature[],
  roadHeight?: (x: number, z: number, dx: number, dz: number) => number,
  options?: { tier?: QualityTier | number },
): Promise<StreetPedestriansResult> {
  const initialTier = options?.tier ?? 2;
  const group = new THREE.Group();
  group.name = 'kyoto-street-pedestrians';

  const maxTierBudget = TIER_BUDGETS[TIER_BUDGETS.length - 1];
  const random = rng(20261230);
  const spans: SidewalkSpan[] = [];
  const waterSegs: { ax: number; az: number; bx: number; bz: number }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.kind === LINE.water) {
      const pts = f.pts;
      for (let j = 0; j + 3 < pts.length; j += 2) {
        waterSegs.push({ ax: pts[j], az: pts[j + 1], bx: pts[j + 2], bz: pts[j + 3] });
      }
    }
  }

  const nearWater = (x: number, z: number): boolean => {
    for (let i = 0; i < waterSegs.length; i++) {
      const s = waterSegs[i];
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-4 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / l2)) : 0;
      const px = s.ax + dx * t;
      const pz = s.az + dz * t;
      if ((x - px) * (x - px) + (z - pz) * (z - pz) < 36) return true;
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    if ((i & 255) === 255) await yieldFrameWork();
    const f = lines[i];
    if (f.kind !== LINE.road) continue;
    const pts = f.pts;
    if (pts.length < 4) continue;
    const halfW = roadHalfWidthForAttr(f.attr);
    const sidewalkOff = halfW + 0.95;

    for (let j = 0; j + 3 < pts.length; j += 2) {
      const ax = pts[j], az = pts[j + 1];
      const bx = pts[j + 2], bz = pts[j + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 16 || len > 180) continue;

      const mx = (ax + bx) * 0.5;
      const mz = (az + bz) * 0.5;
      const priority = kyotoPedestrianDistrictPriority(mx, mz);
      if (priority <= 0) continue;

      // Subdivide long spans into ~36 m segments so terrain elevation stays flush
      const pieces = Math.max(1, Math.min(4, Math.floor(len / 36)));
      const nx = -dz / len;
      const nz = dx / len;
      const inset = Math.min(3.5, len * 0.12);

      for (let p = 0; p < pieces; p++) {
        const u0 = (p / pieces) + (p === 0 ? inset / len : 0.02);
        const u1 = ((p + 1) / pieces) - (p === pieces - 1 ? inset / len : 0.02);
        if (u1 - u0 < 0.12) continue;

        for (const side of [-1, 1]) {
          const sx = ax + dx * u0 + nx * sidewalkOff * side;
          const sz = az + dz * u0 + nz * sidewalkOff * side;
          const ex = ax + dx * u1 + nx * sidewalkOff * side;
          const ez = az + dz * u1 + nz * sidewalkOff * side;
          const smx = (sx + ex) * 0.5;
          const smz = (sz + ez) * 0.5;
          if (nearWater(smx, smz)) continue;

          const sy = hf.height(sx, sz);
          const ey = hf.height(ex, ez);
          const my = hf.height(smx, smz);
          if (!Number.isFinite(sy) || !Number.isFinite(ey) || !Number.isFinite(my)) continue;
          // Skip elevated bridges / viaducts where road deck departs strongly from terrain
          if (roadHeight) {
            const rmy = roadHeight(smx, smz, dx / len, dz / len);
            if (Number.isFinite(rmy) && Math.abs(rmy - my) > 1.8) continue;
          }
          // Skip steep cliffside steps
          if (Math.abs(ey - sy) > 4.2) continue;

          spans.push({ sx, sy, sz, ex, ey, ez, priority: priority * (0.75 + 0.5 * random()) });
        }
      }
    }
  }

  // Sort by district priority + deterministic shuffle jitter so Tier 1..4 progressively densify downtown first
  spans.sort((a, b) => b.priority - a.priority);

  const count = Math.min(maxTierBudget.maxCount, spans.length);
  if (count === 0) {
    return {
      group,
      count: 0,
      update() {},
      setQualityTier() {},
      setUserVisible() {},
      dispose() {},
    };
  }

  const baseGeo = buildPedestrianTemplateGeometry();
  const instGeo = new THREE.InstancedBufferGeometry();
  instGeo.index = baseGeo.index;
  instGeo.setAttribute('position', baseGeo.getAttribute('position'));
  instGeo.setAttribute('normal', baseGeo.getAttribute('normal'));
  instGeo.setAttribute('aPart', baseGeo.getAttribute('aPart'));

  const starts = new Float32Array(count * 3);
  const ends = new Float32Array(count * 3);
  const metas = new Float32Array(count * 4);

  for (let i = 0; i < count; i++) {
    const sp = spans[i % spans.length];
    const jitter = (random() - 0.5) * 0.45;
    starts[i * 3 + 0] = sp.sx + jitter;
    starts[i * 3 + 1] = sp.sy;
    starts[i * 3 + 2] = sp.sz - jitter;
    ends[i * 3 + 0] = sp.ex + jitter;
    ends[i * 3 + 1] = sp.ey;
    ends[i * 3 + 2] = sp.ez - jitter;

    const spanLen = Math.max(8, Math.hypot(sp.ex - sp.sx, sp.ez - sp.sz));
    const walkMps = 1.05 + random() * 0.55; // realistic 1.05..1.60 m/s strolling pace
    metas[i * 4 + 0] = walkMps / (2 * spanLen); // full out-and-back cycle speed
    metas[i * 4 + 1] = random(); // phase
    metas[i * 4 + 2] = 0.88 + random() * 0.16; // human height variation (~1.55..1.84 m)
    metas[i * 4 + 3] = random(); // wardrobe & umbrella seed
  }

  instGeo.setAttribute('aStart', new THREE.InstancedBufferAttribute(starts, 3));
  instGeo.setAttribute('aEnd', new THREE.InstancedBufferAttribute(ends, 3));
  instGeo.setAttribute('aMeta', new THREE.InstancedBufferAttribute(metas, 4));

  const uPedTime = { value: 0 };
  const uUmbrella = { value: 0 };
  const uPedMaxDist = { value: pedestrianBudgetForTier(initialTier).maxDist };

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...env,
      uPedTime,
      uUmbrella,
      uPedMaxDist,
    },
    vertexShader: PEDESTRIAN_VS,
    fragmentShader: PEDESTRIAN_FS,
    side: THREE.DoubleSide,
  });
  mat.customProgramCacheKey = () => 'kyoto-street-pedestrians-v1';

  const mesh = new THREE.Mesh(instGeo, mat);
  mesh.name = 'kyoto-street-pedestrians-mesh';
  mesh.frustumCulled = false;
  group.add(mesh);

  let activeTier = initialTier;
  let userVisible = true;

  const syncVisibility = () => {
    const budget = pedestrianBudgetForTier(activeTier);
    const activeCount = Math.min(count, budget.maxCount);
    instGeo.instanceCount = activeCount;
    uPedMaxDist.value = budget.maxDist;
    mesh.visible = userVisible && activeCount > 0;
  };
  syncVisibility();

  return {
    group,
    count,
    update(_camPos: THREE.Vector3, dt: number, umbrellaTarget: number) {
      if (!mesh.visible) return;
      const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.25, dt) : 0;
      uPedTime.value = (uPedTime.value + safeDt) % 10000;
      const target = Number.isFinite(umbrellaTarget) ? Math.max(0, Math.min(1, umbrellaTarget)) : 0;
      if (safeDt > 0) {
        const k = 1 - Math.exp(-safeDt * 3.5);
        uUmbrella.value += (target - uUmbrella.value) * k;
        if (Math.abs(target - uUmbrella.value) < 0.004) uUmbrella.value = target;
      } else if (Math.abs(uUmbrella.value - target) > 0.5 && uPedTime.value === 0) {
        uUmbrella.value = target;
      }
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
      baseGeo.dispose();
      instGeo.dispose();
      mat.dispose();
    },
  };
}
