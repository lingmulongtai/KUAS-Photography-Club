import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, type Env } from './env';
import { computeWingtipTrailIntensity, type BirdFlightState } from './bird-flight';

const RAD = Math.PI / 180;

type RGB = readonly [number, number, number];

const SLATE_DARK: RGB = [0.16, 0.18, 0.22];
const SLATE_MID: RGB = [0.27, 0.30, 0.35];
const SLATE_LIGHT: RGB = [0.46, 0.49, 0.54];
const IVORY: RGB = [0.87, 0.85, 0.80];
const CREAM_BELLY: RGB = [0.78, 0.76, 0.71];
const BEAK_GOLD: RGB = [0.86, 0.62, 0.22];
const EYE_DARK: RGB = [0.05, 0.05, 0.06];

function paintGeo(geo: THREE.BufferGeometry, rgb: RGB): THREE.BufferGeometry {
  const nonIndexed = geo.index ? geo.toNonIndexed() : geo;
  if (nonIndexed !== geo) geo.dispose();
  if (nonIndexed.getAttribute('uv')) nonIndexed.deleteAttribute('uv');
  const count = nonIndexed.getAttribute('position').count;
  const cols = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    cols[i * 3] = rgb[0];
    cols[i * 3 + 1] = rgb[1];
    cols[i * 3 + 2] = rgb[2];
  }
  nonIndexed.setAttribute('aColor', new THREE.BufferAttribute(cols, 3));
  return nonIndexed;
}

/**
 * Loft a streamlined bird torso along Z (-Z forward, +Z tail), shading dorsal
 * surfaces in slate-charcoal and ventral surfaces in warm ivory for crisp
 * readability in both daylight sky and night city bounce.
 */
function buildBodyGeometry(): THREE.BufferGeometry {
  // [z, halfWidth, halfHeight, yCenter]
  const stations: [number, number, number, number][] = [
    [-0.50, 0.065, 0.055, 0.045],
    [-0.38, 0.125, 0.115, 0.025],
    [-0.20, 0.155, 0.135, 0.005],
    [0.02, 0.145, 0.122, 0.000],
    [0.24, 0.105, 0.088, 0.012],
    [0.44, 0.058, 0.045, 0.024],
    [0.54, 0.025, 0.020, 0.028],
  ];
  const segs = 12;
  const pos: number[] = [];
  const col: number[] = [];

  const rings = stations.map(([z, rx, ry, yc]) => {
    const pts: [number, number, number, number][] = [];
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pts.push([ca * rx, yc + sa * ry, z, sa]);
    }
    return pts;
  });

  const colorFor = (sinY: number, z: number): RGB => {
    if (sinY > 0.25) return z < -0.25 ? SLATE_LIGHT : SLATE_MID;
    if (sinY > -0.15) return SLATE_LIGHT;
    return z < 0.05 ? IVORY : CREAM_BELLY;
  };

  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    const zMid = 0.5 * (stations[i][0] + stations[i + 1][0]);
    for (let k = 0; k < segs; k++) {
      const kn = (k + 1) % segs;
      const a0 = r0[k];
      const a1 = r0[kn];
      const b0 = r1[k];
      const b1 = r1[kn];
      const sinAvg = 0.25 * (a0[3] + a1[3] + b0[3] + b1[3]);
      const rgb = colorFor(sinAvg, zMid);
      for (const v of [a0, a1, b1, a0, b1, b0]) {
        pos.push(v[0], v[1], v[2]);
        col.push(rgb[0], rgb[1], rgb[2]);
      }
    }
  }

  const body = new THREE.BufferGeometry();
  body.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  body.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  body.computeVertexNormals();

  // Sculpted gently-forked tail fan (z = +0.38 .. +0.92)
  const tailParts: THREE.BufferGeometry[] = [body];
  const tailGeo = buildTailFanGeometry();
  tailParts.push(tailGeo);

  const merged = mergeGeometries(tailParts);
  for (const p of tailParts) p.dispose();
  return merged;
}

function buildTailFanGeometry(): THREE.BufferGeometry {
  // 5 span stations across the tail from left outer tip to right outer tip, with kite-like gentle fork
  const xs = [-0.24, -0.12, 0, 0.12, 0.24];
  const zLeads = [0.46, 0.42, 0.40, 0.42, 0.46];
  const zTrails = [0.92, 0.87, 0.81, 0.87, 0.92];
  const yOffsets = [0.032, 0.028, 0.025, 0.028, 0.032];
  const thick = 0.014;

  const pos: number[] = [];
  const col: number[] = [];

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number], rgb: RGB) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    col.push(rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2]);
  };

  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = xs[i];
    const x1 = xs[i + 1];
    const outer = i === 0 || i === xs.length - 2;
    const topCol = outer ? SLATE_LIGHT : SLATE_DARK;
    const botCol = CREAM_BELLY;

    const fl0: [number, number, number] = [x0, yOffsets[i] + thick * 0.5, zLeads[i]];
    const fl1: [number, number, number] = [x1, yOffsets[i + 1] + thick * 0.5, zLeads[i + 1]];
    const bl0: [number, number, number] = [x0, yOffsets[i], zTrails[i]];
    const bl1: [number, number, number] = [x1, yOffsets[i + 1], zTrails[i + 1]];

    const fl0b: [number, number, number] = [x0, yOffsets[i] - thick * 0.5, zLeads[i]];
    const fl1b: [number, number, number] = [x1, yOffsets[i + 1] - thick * 0.5, zLeads[i + 1]];

    // Top surface (+Y normal)
    pushTri(fl0, bl0, bl1, topCol);
    pushTri(fl0, bl1, fl1, topCol);
    // Bottom surface (-Y normal)
    pushTri(fl0b, bl1, bl0, botCol);
    pushTri(fl0b, fl1b, bl1, botCol);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  return geo;
}

/** Build head, pale nape, crown cap, dark eyes, and golden curved beak (mounted at neck pivot). */
function buildHeadGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const skull = new THREE.SphereGeometry(0.088, 12, 8);
  skull.scale(0.88, 0.85, 1.28);
  skull.translate(0, 0.025, -0.09);
  parts.push(paintGeo(skull, IVORY));

  const crown = new THREE.SphereGeometry(0.078, 10, 6);
  crown.scale(0.82, 0.52, 1.20);
  crown.translate(0, 0.056, -0.085);
  parts.push(paintGeo(crown, SLATE_MID));

  // Tapered beak pointing along -Z with gentle downward hook
  const upperBeak = new THREE.ConeGeometry(0.036, 0.16, 7);
  upperBeak.rotateX(-Math.PI / 2 - 0.14);
  upperBeak.scale(0.82, 0.78, 1);
  upperBeak.translate(0, 0.012, -0.245);
  parts.push(paintGeo(upperBeak, BEAK_GOLD));

  for (const side of [-1, 1]) {
    const eye = new THREE.SphereGeometry(0.017, 6, 6);
    eye.translate(side * 0.066, 0.038, -0.145);
    parts.push(paintGeo(eye, EYE_DARK));
  }

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

interface WingSection {
  x: number;
  y: number;
  zLead: number;
  zTrail: number;
  thick: number;
  topCol: RGB;
  botCol: RGB;
}

/** Loft a cambered avian wing segment across spanwise stations. */
function buildWingSegment(sections: WingSection[]): THREE.BufferGeometry {
  // Cambered avian airfoil profile [chordFrac 0..1, thicknessFrac, isTop]
  const profile: [number, number, boolean][] = [
    [0.0, 0.0, true],
    [0.16, 0.58, true],
    [0.44, 0.62, true],
    [0.76, 0.30, true],
    [1.0, 0.0, false],
    [0.72, -0.10, false],
    [0.36, -0.18, false],
    [0.12, -0.20, false],
  ];
  const m = profile.length;
  const pos: number[] = [];
  const col: number[] = [];

  const rings = sections.map((s) => {
    const chord = s.zTrail - s.zLead; // > 0 since zTrail > zLead (-Z is forward)
    return profile.map(([u, v, isTop]) => ({
      p: [s.x, s.y + v * s.thick, s.zLead + u * chord] as [number, number, number],
      rgb: isTop ? s.topCol : s.botCol,
    }));
  });

  const pushTri = (
    a: { p: [number, number, number]; rgb: RGB },
    b: { p: [number, number, number]; rgb: RGB },
    c: { p: [number, number, number]; rgb: RGB },
  ) => {
    pos.push(a.p[0], a.p[1], a.p[2], b.p[0], b.p[1], b.p[2], c.p[0], c.p[1], c.p[2]);
    col.push(
      a.rgb[0], a.rgb[1], a.rgb[2],
      b.rgb[0], b.rgb[1], b.rgb[2],
      c.rgb[0], c.rgb[1], c.rgb[2],
    );
  };

  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i];
    const r1 = rings[i + 1];
    const flip = sections[i + 1].x < sections[i].x;
    for (let k = 0; k < m; k++) {
      const kn = (k + 1) % m;
      if (flip) {
        pushTri(r0[k], r1[k], r1[kn]);
        pushTri(r0[k], r1[kn], r0[kn]);
      } else {
        pushTri(r0[k], r1[kn], r1[k]);
        pushTri(r0[k], r0[kn], r1[kn]);
      }
    }
  }

  // Cap outer wingtip cleanly
  const tip = rings[rings.length - 1];
  const flipTip = sections[sections.length - 1].x < sections[0].x;
  for (let k = 1; k < m - 1; k++) {
    if (flipTip) pushTri(tip[0], tip[k], tip[k + 1]);
    else pushTri(tip[0], tip[k + 1], tip[k]);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  return geo;
}

function buildInnerWingGeometry(side: -1 | 1): THREE.BufferGeometry {
  return buildWingSegment([
    { x: 0, y: 0.0, zLead: -0.22, zTrail: 0.24, thick: 0.068, topCol: SLATE_MID, botCol: IVORY },
    { x: side * 0.24, y: 0.025, zLead: -0.25, zTrail: 0.23, thick: 0.056, topCol: SLATE_LIGHT, botCol: IVORY },
    { x: side * 0.54, y: 0.04, zLead: -0.21, zTrail: 0.20, thick: 0.044, topCol: SLATE_MID, botCol: CREAM_BELLY },
  ]);
}

function buildOuterWingGeometry(side: -1 | 1): THREE.BufferGeometry {
  return buildWingSegment([
    { x: 0, y: 0.04, zLead: -0.21, zTrail: 0.20, thick: 0.044, topCol: SLATE_MID, botCol: CREAM_BELLY },
    { x: side * 0.26, y: 0.022, zLead: -0.10, zTrail: 0.22, thick: 0.032, topCol: SLATE_DARK, botCol: SLATE_LIGHT },
    { x: side * 0.48, y: 0.002, zLead: 0.03, zTrail: 0.24, thick: 0.020, topCol: SLATE_DARK, botCol: SLATE_LIGHT },
    { x: side * 0.64, y: -0.008, zLead: 0.16, zTrail: 0.25, thick: 0.010, topCol: SLATE_DARK, botCol: SLATE_MID },
  ]);
}

/** Compact single-mesh bird silhouette for the instanced ambient flock (~56 triangles). */
function buildAmbientBirdGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const body = new THREE.ConeGeometry(0.10, 0.95, 6);
  body.rotateX(-Math.PI / 2);
  parts.push(paintGeo(body, IVORY));

  for (const side of [-1, 1] as const) {
    parts.push(
      buildWingSegment([
        { x: 0, y: 0.02, zLead: -0.18, zTrail: 0.16, thick: 0.04, topCol: SLATE_MID, botCol: IVORY },
        { x: side * 0.52, y: 0.05, zLead: -0.14, zTrail: 0.15, thick: 0.026, topCol: SLATE_MID, botCol: IVORY },
        { x: side * 1.05, y: 0.01, zLead: 0.12, zTrail: 0.22, thick: 0.012, topCol: SLATE_DARK, botCol: SLATE_LIGHT },
      ]),
    );
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * Emissive-free avian material lit purely by the scene's sun, moon, sky dome,
 * and ground/city bounce via ENV_GLSL shade().
 */
function createBirdMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      void main() {
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 lit = shade(vColor, n, vWorld, 1.0);
        gl_FragColor = vec4(applyHaze(lit, vec3(0.0), vWorld), 1.0);
      }
    `,
  });
}

function createAmbientFlockMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float iOpacity;
      attribute float iPhase;
      attribute float iFlap;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vOpacity;
      void main() {
        vec3 p = position;
        float span = abs(p.x);
        float bend = sin(iPhase) * iFlap * span * 0.42;
        p.y += bend;
        vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix * instanceMatrix) * normal);
        vColor = aColor;
        vOpacity = iOpacity;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vOpacity;
      void main() {
        if (vOpacity < 0.02) discard;
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 lit = shade(vColor, n, vWorld, 1.0);
        gl_FragColor = vec4(applyHaze(lit, vec3(0.0), vWorld), vOpacity);
      }
    `,
  });
}

interface FlockMember {
  orbitAngle: number;
  orbitSpeed: number;
  orbitRadius: number;
  aheadOffset: number;
  heightOffset: number;
  scale: number;
  cyclePhase: number;
  cyclePeriod: number;
  flapRate: number;
  flapPhase: number;
}

export interface BirdRig {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  update(
    state: BirdFlightState,
    dtSec: number,
    surfaceHeight: (x: number, z: number) => number,
    reducedMotion: boolean,
    cameraPos?: THREE.Vector3,
    trailScale?: number,
  ): void;
  dispose(): void;
}

const AMBIENT_BIRD_COUNT = 5;
const TRAIL_SAMPLES = 18;
const TRAIL_MAX_AGE = 0.28;

function createWingtipTrailMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      attribute float aAcross;
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        vAlpha = aAlpha;
        vAcross = aAcross;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying float vAlpha;
      varying float vAcross;
      varying vec3 vWorld;
      void main() {
        if (vAlpha < 0.005) discard;
        float across = sin(clamp(vAcross, 0.0, 1.0) * 3.14159265);
        float a = across * across * vAlpha * 0.30;
        if (a < 0.005) discard;
        float dayMix = smoothstep(-0.05, 0.12, uSunDir.y);
        vec3 dayCol = mix(uHorizon, vec3(0.97, 0.98, 1.0), 0.72) * (0.95 + 0.35 * length(uSunLight));
        vec3 nightCol = skyLight(vec3(0.0, 1.0, 0.0)) * 1.6 + vec3(0.95, 0.80, 0.60) * (0.22 * uCity);
        vec3 col = clamp(mix(nightCol, dayCol, dayMix), 0.0, 3.0);
        gl_FragColor = vec4(col, clamp(a, 0.0, 0.36));
      }
    `,
  });
}

/**
 * Create the procedural third-person bird rig and its lightweight instanced
 * ambient flock (5 gliding birds, 1 draw call). Emissive-free, lit by ENV_GLSL.
 */
export function buildBirdRig(env: Env): BirdRig {
  const root = new THREE.Group();
  root.name = 'bird-flight-rig';
  root.visible = false;

  const birdMat = createBirdMaterial(env);
  const geometries: THREE.BufferGeometry[] = [];

  const birdRoot = new THREE.Group();
  birdRoot.name = 'player-bird';
  birdRoot.rotation.order = 'YXZ';
  root.add(birdRoot);

  // Inner bobbing body group for subtle aerodynamic lift heave during wingbeats
  const bodyGroup = new THREE.Group();
  birdRoot.add(bodyGroup);

  const bodyGeo = buildBodyGeometry();
  geometries.push(bodyGeo);
  const bodyMesh = new THREE.Mesh(bodyGeo, birdMat);
  bodyMesh.frustumCulled = false;
  bodyGroup.add(bodyMesh);

  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.045, -0.48);
  bodyGroup.add(headGroup);
  const headGeo = buildHeadGeometry();
  geometries.push(headGeo);
  const headMesh = new THREE.Mesh(headGeo, birdMat);
  headMesh.frustumCulled = false;
  headGroup.add(headMesh);

  // Articulated 2-segment wings (shoulder -> inner wing -> wrist -> outer primaries)
  const leftShoulder = new THREE.Group();
  leftShoulder.position.set(-0.12, 0.048, -0.06);
  bodyGroup.add(leftShoulder);
  const leftInnerGeo = buildInnerWingGeometry(-1);
  geometries.push(leftInnerGeo);
  const leftInnerMesh = new THREE.Mesh(leftInnerGeo, birdMat);
  leftInnerMesh.frustumCulled = false;
  leftShoulder.add(leftInnerMesh);

  const leftWrist = new THREE.Group();
  leftWrist.position.set(-0.54, 0, 0);
  leftShoulder.add(leftWrist);
  const leftOuterGeo = buildOuterWingGeometry(-1);
  geometries.push(leftOuterGeo);
  const leftOuterMesh = new THREE.Mesh(leftOuterGeo, birdMat);
  leftOuterMesh.frustumCulled = false;
  leftWrist.add(leftOuterMesh);

  const rightShoulder = new THREE.Group();
  rightShoulder.position.set(0.12, 0.048, -0.06);
  bodyGroup.add(rightShoulder);
  const rightInnerGeo = buildInnerWingGeometry(1);
  geometries.push(rightInnerGeo);
  const rightInnerMesh = new THREE.Mesh(rightInnerGeo, birdMat);
  rightInnerMesh.frustumCulled = false;
  rightShoulder.add(rightInnerMesh);

  const rightWrist = new THREE.Group();
  rightWrist.position.set(0.54, 0, 0);
  rightShoulder.add(rightWrist);
  const rightOuterGeo = buildOuterWingGeometry(1);
  geometries.push(rightOuterGeo);
  const rightOuterMesh = new THREE.Mesh(rightOuterGeo, birdMat);
  rightOuterMesh.frustumCulled = false;
  rightWrist.add(rightOuterMesh);

  // Lightweight instanced ambient birds (5 gliding companions, 1 draw call)
  const flockGeo = buildAmbientBirdGeometry();
  geometries.push(flockGeo);
  const flockOpacity = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockPhase = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  const flockFlap = new THREE.InstancedBufferAttribute(new Float32Array(AMBIENT_BIRD_COUNT), 1);
  flockGeo.setAttribute('iOpacity', flockOpacity);
  flockGeo.setAttribute('iPhase', flockPhase);
  flockGeo.setAttribute('iFlap', flockFlap);
  const flockMat = createAmbientFlockMaterial(env);
  const flockMesh = new THREE.InstancedMesh(flockGeo, flockMat, AMBIENT_BIRD_COUNT);
  flockMesh.name = 'ambient-birds';
  flockMesh.frustumCulled = false;
  root.add(flockMesh);

  const members: FlockMember[] = [
    { orbitAngle: 0.4, orbitSpeed: 0.24, orbitRadius: 42, aheadOffset: 48, heightOffset: 9, scale: 0.68, cyclePhase: 0.0, cyclePeriod: 24, flapRate: 6.2, flapPhase: 0.3 },
    { orbitAngle: 1.9, orbitSpeed: -0.19, orbitRadius: 58, aheadOffset: 62, heightOffset: 16, scale: 0.62, cyclePhase: 5.0, cyclePeriod: 28, flapRate: 5.5, flapPhase: 1.8 },
    { orbitAngle: 3.3, orbitSpeed: 0.21, orbitRadius: 36, aheadOffset: 38, heightOffset: 6, scale: 0.58, cyclePhase: 11.5, cyclePeriod: 22, flapRate: 6.8, flapPhase: 3.1 },
    { orbitAngle: 4.7, orbitSpeed: -0.16, orbitRadius: 72, aheadOffset: 76, heightOffset: 22, scale: 0.72, cyclePhase: 17.0, cyclePeriod: 31, flapRate: 5.0, flapPhase: 4.2 },
    { orbitAngle: 5.6, orbitSpeed: 0.27, orbitRadius: 48, aheadOffset: 54, heightOffset: 13, scale: 0.60, cyclePhase: 21.0, cyclePeriod: 26, flapRate: 6.0, flapPhase: 5.4 },
  ];

  const dummy = new THREE.Object3D();
  dummy.rotation.order = 'YXZ';
  let elapsed = 0;

  // Wingtip vapour ribbons (left + right merged into 1 single draw call, zero per-frame allocations).
  const vertsPerRibbon = TRAIL_SAMPLES * 2;
  const trisPerRibbon = (TRAIL_SAMPLES - 1) * 2;
  const trailPositions = new Float32Array(vertsPerRibbon * 2 * 3);
  const trailAlphas = new Float32Array(vertsPerRibbon * 2);
  const trailAcross = new Float32Array(vertsPerRibbon * 2);
  const trailIndices = new Uint16Array(trisPerRibbon * 2 * 3);
  for (let side = 0; side < 2; side++) {
    const vBase = side * vertsPerRibbon;
    const iBase = side * trisPerRibbon * 3;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      trailAcross[vBase + s * 2] = 0;
      trailAcross[vBase + s * 2 + 1] = 1;
    }
    for (let s = 0; s < TRAIL_SAMPLES - 1; s++) {
      const a = vBase + s * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      const idx = iBase + s * 6;
      trailIndices[idx] = a;
      trailIndices[idx + 1] = b;
      trailIndices[idx + 2] = c;
      trailIndices[idx + 3] = b;
      trailIndices[idx + 4] = d;
      trailIndices[idx + 5] = c;
    }
  }
  const trailGeo = new THREE.BufferGeometry();
  const trailPosAttr = new THREE.BufferAttribute(trailPositions, 3);
  trailPosAttr.setUsage(THREE.DynamicDrawUsage);
  const trailAlphaAttr = new THREE.BufferAttribute(trailAlphas, 1);
  trailAlphaAttr.setUsage(THREE.DynamicDrawUsage);
  trailGeo.setAttribute('position', trailPosAttr);
  trailGeo.setAttribute('aAlpha', trailAlphaAttr);
  trailGeo.setAttribute('aAcross', new THREE.BufferAttribute(trailAcross, 1));
  trailGeo.setIndex(new THREE.BufferAttribute(trailIndices, 1));
  geometries.push(trailGeo);
  const trailMat = createWingtipTrailMaterial(env);
  const trailMesh = new THREE.Mesh(trailGeo, trailMat);
  trailMesh.name = 'bird-wingtip-trails';
  trailMesh.frustumCulled = false;
  trailMesh.renderOrder = 3;
  trailMesh.visible = false;
  root.add(trailMesh);

  interface RibbonBuf {
    x: Float32Array;
    y: Float32Array;
    z: Float32Array;
    age: Float32Array;
    strength: Float32Array;
    count: number;
  }
  const makeRibbon = (): RibbonBuf => ({
    x: new Float32Array(TRAIL_SAMPLES),
    y: new Float32Array(TRAIL_SAMPLES),
    z: new Float32Array(TRAIL_SAMPLES),
    age: new Float32Array(TRAIL_SAMPLES),
    strength: new Float32Array(TRAIL_SAMPLES),
    count: 0,
  });
  const ribbons: [RibbonBuf, RibbonBuf] = [makeRibbon(), makeRibbon()];
  const resetTrails = () => {
    ribbons[0].count = 0;
    ribbons[1].count = 0;
    trailAlphas.fill(0);
    trailAlphaAttr.needsUpdate = true;
    trailMesh.visible = false;
  };
  const tipLocalL = new THREE.Vector3(-0.64, -0.008, 0.21);
  const tipLocalR = new THREE.Vector3(0.64, -0.008, 0.21);
  const tipWorld = new THREE.Vector3();
  const fallbackCam = new THREE.Vector3();
  const segDir = new THREE.Vector3();
  const toCam = new THREE.Vector3();
  const sideVec = new THREE.Vector3();

  const updateRibbon = (
    rib: RibbonBuf,
    sideIndex: number,
    tip: THREE.Vector3,
    intensity: number,
    dt: number,
    cam: THREE.Vector3,
  ): boolean => {
    // Age existing points and drop expired tail samples.
    for (let i = 0; i < rib.count; i++) rib.age[i] += dt;
    while (rib.count > 0 && rib.age[rib.count - 1] >= TRAIL_MAX_AGE) {
      rib.count--;
    }

    // Push a fresh sample at index 0 when the tip moved noticeably or we have none yet.
    const movedSq =
      rib.count > 0
        ? (tip.x - rib.x[0]) ** 2 + (tip.y - rib.y[0]) ** 2 + (tip.z - rib.z[0]) ** 2
        : Infinity;
    if (intensity > 0.02 || rib.count > 0) {
      if (rib.count === 0) {
        if (intensity > 0.02) {
          rib.x[0] = tip.x;
          rib.y[0] = tip.y;
          rib.z[0] = tip.z;
          rib.age[0] = 0;
          rib.strength[0] = intensity;
          rib.count = 1;
        }
      } else if (movedSq > 0.16) {
        const nextCount = Math.min(TRAIL_SAMPLES, rib.count + 1);
        for (let i = nextCount - 1; i >= 1; i--) {
          rib.x[i] = rib.x[i - 1];
          rib.y[i] = rib.y[i - 1];
          rib.z[i] = rib.z[i - 1];
          rib.age[i] = rib.age[i - 1];
          rib.strength[i] = rib.strength[i - 1];
        }
        rib.x[0] = tip.x;
        rib.y[0] = tip.y;
        rib.z[0] = tip.z;
        rib.age[0] = 0;
        rib.strength[0] = intensity;
        rib.count = nextCount;
      } else {
        // Keep the newest anchor attached smoothly to the live wingtip.
        rib.x[0] = tip.x;
        rib.y[0] = tip.y;
        rib.z[0] = tip.z;
        rib.age[0] = 0;
        rib.strength[0] = intensity;
      }
    }

    const vBase = sideIndex * vertsPerRibbon;
    if (rib.count < 2) {
      for (let s = 0; s < TRAIL_SAMPLES; s++) {
        trailAlphas[vBase + s * 2] = 0;
        trailAlphas[vBase + s * 2 + 1] = 0;
      }
      return false;
    }

    let anyVisible = false;
    for (let s = 0; s < TRAIL_SAMPLES; s++) {
      const idx = Math.min(s, rib.count - 1);
      const px = rib.x[idx];
      const py = rib.y[idx];
      const pz = rib.z[idx];
      const prevIdx = Math.max(0, idx - 1);
      const nextIdx = Math.min(rib.count - 1, idx + 1);
      segDir.set(
        rib.x[prevIdx] - rib.x[nextIdx],
        rib.y[prevIdx] - rib.y[nextIdx],
        rib.z[prevIdx] - rib.z[nextIdx],
      );
      if (segDir.lengthSq() < 1e-6) segDir.set(0, 0, -1);
      else segDir.normalize();

      toCam.set(cam.x - px, cam.y - py, cam.z - pz);
      if (toCam.lengthSq() < 1e-6) toCam.set(0, 1, 0);
      else toCam.normalize();

      sideVec.crossVectors(segDir, toCam);
      if (sideVec.lengthSq() < 1e-6) sideVec.set(1, 0, 0);
      else sideVec.normalize();

      const life = Math.max(0, 1 - rib.age[idx] / TRAIL_MAX_AGE);
      const tailFade = s < rib.count ? life * life * life : 0;
      // Soft taper right at the wingtip so the ribbon detaches cleanly instead of a hard square edge.
      const headFade = idx === 0 ? 0.25 : 1.0;
      const alpha = rib.strength[idx] * tailFade * headFade;
      if (alpha > 0.008) anyVisible = true;
      const halfW = 0.024 + (1 - life) * 0.068;

      const p0 = (vBase + s * 2) * 3;
      trailPositions[p0] = px - sideVec.x * halfW;
      trailPositions[p0 + 1] = py - sideVec.y * halfW;
      trailPositions[p0 + 2] = pz - sideVec.z * halfW;
      trailPositions[p0 + 3] = px + sideVec.x * halfW;
      trailPositions[p0 + 4] = py + sideVec.y * halfW;
      trailPositions[p0 + 5] = pz + sideVec.z * halfW;

      trailAlphas[vBase + s * 2] = alpha;
      trailAlphas[vBase + s * 2 + 1] = alpha;
    }
    return anyVisible;
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) resetTrails();
    },
    update(state, dtSec, surfaceHeight, reducedMotion, cameraPos, trailScale = 1) {
      const dt = Math.max(0, Math.min(0.1, dtSec));
      elapsed += dt;

      // Orient player bird: -Z forward, +Y up, +X right.
      birdRoot.position.set(state.x, state.y, state.z);
      birdRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -state.bankDeg * RAD);

      const diveTuck = Math.max(0, Math.min(1, (-state.pitchDeg - 4) / 24));
      const amp = state.flapAmp;
      const phase = state.flapPhase;
      const sinP = Math.sin(phase);
      const cosP = Math.cos(phase);
      const sinLag = Math.sin(phase - 0.78);

      // Gentle soar dihedral when gliding, dynamic S-curve flap when climbing/boosting.
      const shoulderZ = 0.08 + sinP * 0.52 * amp - diveTuck * 0.09;
      const wristZ = -0.13 + sinLag * 0.44 * amp - diveTuck * 0.08;
      const sweepY = diveTuck * 0.24 + (1 - Math.max(0, sinP)) * 0.06 * amp;
      const pitchTwistX = cosP * 0.14 * amp;

      rightShoulder.rotation.set(pitchTwistX, -sweepY, shoulderZ);
      leftShoulder.rotation.set(pitchTwistX, sweepY, -shoulderZ);
      rightWrist.rotation.set(0, -diveTuck * 0.10, wristZ);
      leftWrist.rotation.set(0, diveTuck * 0.10, -wristZ);

      // Subtle body buoyancy heave and sympathetic head look into turns
      bodyGroup.position.y = reducedMotion ? 0 : -sinP * 0.055 * amp;
      headGroup.rotation.set(-state.pitchDeg * RAD * 0.18, -state.bankDeg * RAD * 0.26, 0);

      // Update wingtip vapour trails (off under reduced motion or tier 0).
      if (reducedMotion || trailScale <= 0) {
        if (trailMesh.visible || ribbons[0].count > 0 || ribbons[1].count > 0) resetTrails();
      } else {
        birdRoot.updateMatrixWorld(true);
        const cam = cameraPos ?? fallbackCam.set(state.x, state.y + 4, state.z + 12);
        const rawTrail = computeWingtipTrailIntensity({
          bankDeg: state.bankDeg,
          boostBlend: state.boostBlend,
          speed: state.speed,
        }) * trailScale;
        tipWorld.copy(tipLocalL).applyMatrix4(leftOuterMesh.matrixWorld);
        const visL = updateRibbon(ribbons[0], 0, tipWorld, rawTrail, dt, cam);
        tipWorld.copy(tipLocalR).applyMatrix4(rightOuterMesh.matrixWorld);
        const visR = updateRibbon(ribbons[1], 1, tipWorld, rawTrail, dt, cam);
        const anyVis = visL || visR;
        trailMesh.visible = anyVis;
        if (anyVis) {
          trailPosAttr.needsUpdate = true;
          trailAlphaAttr.needsUpdate = true;
        }
      }

      // Update lightweight instanced ambient companions soaring nearby
      const yawRad = state.yawDeg * RAD;
      const sinY = Math.sin(yawRad);
      const cosY = Math.cos(yawRad);
      const rightX = cosY;
      const rightZ = sinY;

      for (let i = 0; i < AMBIENT_BIRD_COUNT; i++) {
        const m = members[i];
        m.orbitAngle += m.orbitSpeed * dt;
        m.flapPhase += m.flapRate * dt;

        // Smooth presence envelope: 2-4 companions are typically visible gliding nearby.
        const cycle = 0.5 + 0.5 * Math.sin(((elapsed + m.cyclePhase) / m.cyclePeriod) * Math.PI * 2);
        const opacity = reducedMotion ? 0.55 : Math.max(0, Math.min(1, (cycle - 0.22) / 0.35));

        const ca = Math.cos(m.orbitAngle);
        const sa = Math.sin(m.orbitAngle);
        const localRight = ca * m.orbitRadius;
        const localAhead = m.aheadOffset + sa * m.orbitRadius * 0.65;

        const wx = state.x + sinY * localAhead + rightX * localRight;
        const wz = state.z - cosY * localAhead + rightZ * localRight;
        const floor = surfaceHeight(wx, wz);
        const wy = Math.max(floor + 18, state.y + m.heightOffset + Math.sin(m.orbitAngle * 1.5) * 3.5);

        // Compute tangent heading along the companion's thermal ellipse in world space
        const dLocalRight = -sa * m.orbitRadius * m.orbitSpeed;
        const dLocalAhead = ca * m.orbitRadius * 0.65 * m.orbitSpeed;
        const vx = state.vx * 0.72 + sinY * dLocalAhead + rightX * dLocalRight;
        const vz = state.vz * 0.72 - cosY * dLocalAhead + rightZ * dLocalRight;
        const heading = Math.atan2(vx, -vz);
        const bank = Math.max(-0.45, Math.min(0.45, m.orbitSpeed * 1.25));

        dummy.position.set(wx, wy, wz);
        dummy.rotation.set(0, -heading, -bank);
        dummy.scale.setScalar(m.scale);
        dummy.updateMatrix();
        flockMesh.setMatrixAt(i, dummy.matrix);
        flockOpacity.setX(i, opacity);
        flockPhase.setX(i, m.flapPhase);
        // Ambient birds mostly glide with occasional soft wingbeats
        const burst = Math.max(0, Math.sin(elapsed * 0.55 + m.cyclePhase) - 0.35) / 0.65;
        flockFlap.setX(i, reducedMotion ? 0 : 0.15 + burst * 0.75);
      }

      flockMesh.instanceMatrix.needsUpdate = true;
      flockOpacity.needsUpdate = true;
      flockPhase.needsUpdate = true;
      flockFlap.needsUpdate = true;
    },
    dispose() {
      for (const g of geometries) g.dispose();
      birdMat.dispose();
      flockMat.dispose();
      trailMat.dispose();
    },
  };
}
