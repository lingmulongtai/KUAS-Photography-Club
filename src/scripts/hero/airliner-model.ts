import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ENV_GLSL, type Env } from './env';
import { M_PER_DEG_LAT, M_PER_DEG_LON, fromLocal } from './geo';
import { KANSAI_BLEND_BAND_M, KANSAI_CORE_BOX, distOutsideBox, tileMetresPerDegree } from './render-origin';
import type { AirlinerFlightState } from './airliner-flight';

const RAD = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function resolveAirlinerRenderScale(
  wx: number,
  wz: number,
  scaleX?: number,
  scaleZ?: number,
): { sx: number; sy: number } {
  if (Number.isFinite(scaleX) && Number.isFinite(scaleZ) && (scaleX as number) > 0 && (scaleZ as number) > 0) {
    return { sx: scaleX as number, sy: scaleZ as number };
  }
  const dist = distOutsideBox(wx, wz, KANSAI_CORE_BOX);
  if (dist === 0) return { sx: 1, sy: 1 };
  const t = clamp(dist / KANSAI_BLEND_BAND_M, 0, 1);
  const blend = t * t * (3 - 2 * t);
  const { lat } = fromLocal(wx, wz);
  const [mx, my] = tileMetresPerDegree(lat);
  return {
    sx: 1 + (mx / M_PER_DEG_LON - 1) * blend,
    sy: 1 + (my / M_PER_DEG_LAT - 1) * blend,
  };
}

type RGB = readonly [number, number, number];

// Crisp Japanese Dreamliner palette calibrated to ENV_GLSL linear HDR lighting (avoids sunlit bloom blowout)
const FUSE_WHITE: RGB = [0.46, 0.49, 0.53];
const FUSE_BELLY: RGB = [0.23, 0.26, 0.31];
const WING_SILVER: RGB = [0.36, 0.39, 0.44];
const LIVERY_NAVY: RGB = [0.025, 0.085, 0.30];
const LIVERY_CYAN: RGB = [0.035, 0.28, 0.40];
const COCKPIT_GLASS: RGB = [0.025, 0.04, 0.07];
const WINDOW_BAND: RGB = [0.055, 0.075, 0.105];
const RADOME_TIP: RGB = [0.40, 0.43, 0.47];
const INTAKE_METAL: RGB = [0.35, 0.38, 0.43];
const FAN_BLADE: RGB = [0.06, 0.07, 0.09];
const EXHAUST_DARK: RGB = [0.10, 0.11, 0.14];
const GEAR_STRUT: RGB = [0.25, 0.28, 0.32];
const TIRE_RUBBER: RGB = [0.032, 0.035, 0.040];
const SPOILER_DARK: RGB = [0.15, 0.17, 0.20];

// Surface shader classes stored in aSurf
const MAT_PAINT = 0;
const MAT_METAL = 1;
const MAT_GLASS = 2;
const MAT_CABIN = 3;
const MAT_RUBBER = 4;

function tagGeo(raw: THREE.BufferGeometry, rgb: RGB, surf = MAT_PAINT): THREE.BufferGeometry {
  const geo = raw.index ? raw.toNonIndexed() : raw;
  if (geo !== raw) raw.dispose();
  if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
  const count = geo.getAttribute('position').count;
  const col = new Float32Array(count * 3);
  const sf = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    col[i * 3] = rgb[0];
    col[i * 3 + 1] = rgb[1];
    col[i * 3 + 2] = rgb[2];
    sf[i] = surf;
  }
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aSurf', new THREE.BufferAttribute(sf, 1));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Loft a streamlined supercritical airfoil across spanwise stations.
 * Local space: -Z forward (nose), +Z aft (tail), +Y up, +X right.
 * Note: zLead < zTrail because -Z is forward!
 */
function buildAirfoil(
  sections: { x: number; y: number; zLead: number; zTrail: number; thick: number }[],
  rgb: RGB,
  surf = MAT_PAINT,
): THREE.BufferGeometry {
  const profile: [number, number][] = [
    [0.0, 0.0],
    [0.12, 0.48],
    [0.36, 0.58],
    [0.70, 0.34],
    [1.0, 0.0],
    [0.72, -0.22],
    [0.34, -0.34],
    [0.10, -0.24],
  ];
  const m = profile.length;
  const pos: number[] = [];
  const rings = sections.map((s) => {
    const chord = s.zTrail - s.zLead; // > 0 since zTrail > zLead (-Z forward)
    return profile.map(([u, v]) => [s.x, s.y + v * s.thick, s.zLead + u * chord] as [number, number, number]);
  });
  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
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
  const tip = rings[rings.length - 1];
  const flipTip = sections[sections.length - 1].x < sections[0].x;
  for (let k = 1; k < m - 1; k++) {
    if (flipTip) pushTri(tip[0], tip[k], tip[k + 1]);
    else pushTri(tip[0], tip[k + 1], tip[k]);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  return tagGeo(geo, rgb, surf);
}

/** Build swept vertical stabilizer lofted along Y (-Z forward, +Z aft). */
function buildVerticalFin(
  sections: { y: number; zLead: number; zTrail: number; halfThick: number }[],
  rgb: RGB,
): THREE.BufferGeometry {
  const profile: [number, number][] = [
    [0.0, 0.0],
    [0.20, 0.95],
    [0.52, 1.0],
    [0.82, 0.55],
    [1.0, 0.0],
    [0.82, -0.55],
    [0.52, -1.0],
    [0.20, -0.95],
  ];
  const m = profile.length;
  const pos: number[] = [];
  const rings = sections.map((s) => {
    const chord = s.zTrail - s.zLead;
    return profile.map(([u, v]) => [v * s.halfThick, s.y, s.zLead + u * chord] as [number, number, number]);
  });
  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };
  for (let i = 0; i < rings.length - 1; i++) {
    const r0 = rings[i], r1 = rings[i + 1];
    for (let k = 0; k < m; k++) {
      const kn = (k + 1) % m;
      pushTri(r0[k], r1[k], r1[kn]);
      pushTri(r0[k], r1[kn], r0[kn]);
    }
  }
  const tip = rings[rings.length - 1];
  for (let k = 1; k < m - 1; k++) pushTri(tip[0], tip[k + 1], tip[k]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  return tagGeo(geo, rgb, MAT_PAINT);
}

/**
 * Hero-grade Boeing 787-8 Dreamliner static airframe (-Z nose .. +Z tail, 56.7 m × 60.1 m span).
 * Smooth 28-segment oval fuselage, 4-pane cockpit glazing, passenger window belt, belly fairing,
 * swept supercritical wings with raked wingtips, twin GEnx nacelles with chevron nozzles, and tailfin.
 */
function buildStaticAirframe(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 1. High-resolution double-bubble Dreamliner fuselage (z = -28.4 nose .. +28.4 APU tailcone)
  const stations: [number, number, number][] = [
    [-28.35, 0.05, -0.62],
    [-27.8, 0.68, -0.58],
    [-26.5, 1.46, -0.45],
    [-24.6, 2.12, -0.26],
    [-22.2, 2.62, -0.08],
    [-18.8, 2.88, 0.0],
    [-12.0, 2.90, 0.0],
    [0.0, 2.90, 0.0],
    [9.5, 2.86, 0.02],
    [15.0, 2.62, 0.22],
    [20.8, 1.98, 0.60],
    [25.4, 1.08, 1.00],
    [28.4, 0.30, 1.28],
  ];
  const radSegs = 26;
  const fPos: number[] = [];
  const fCol: number[] = [];
  const fSurf: number[] = [];
  const ringVerts = stations.map(([z, r, yc]) => {
    const pts: [number, number, number, number, number][] = [];
    for (let k = 0; k < radSegs; k++) {
      const a = (k / radSegs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      pts.push([ca * r, yc + sa * r * 1.05, z, sa, ca]);
    }
    return pts;
  });

  for (let i = 0; i < ringVerts.length - 1; i++) {
    const zMid = 0.5 * (stations[i][0] + stations[i + 1][0]);
    const r0 = ringVerts[i], r1 = ringVerts[i + 1];
    for (let k = 0; k < radSegs; k++) {
      const kn = (k + 1) % radSegs;
      const a0 = r0[k], a1 = r0[kn], b0 = r1[k], b1 = r1[kn];
      const sinAvg = 0.25 * (a0[3] + a1[3] + b0[3] + b1[3]);
      let rgb: RGB = FUSE_WHITE;
      let surf = MAT_PAINT;
      if (zMid < -26.8) {
        rgb = RADOME_TIP;
      } else if (zMid > -25.4 && zMid < -21.8 && sinAvg > 0.16 && sinAvg < 0.68) {
        rgb = COCKPIT_GLASS;
        surf = MAT_GLASS;
      } else if (zMid > -20.5 && zMid < 15.8 && sinAvg > 0.09 && sinAvg < 0.32) {
        rgb = WINDOW_BAND;
        surf = MAT_CABIN;
      } else if (zMid > -21.2 && zMid < 17.5 && sinAvg > -0.06 && sinAvg <= 0.09) {
        rgb = LIVERY_NAVY;
      } else if (zMid > -20.0 && zMid < 18.2 && sinAvg > -0.14 && sinAvg <= -0.06) {
        rgb = LIVERY_CYAN;
      } else if (sinAvg < -0.34) {
        rgb = FUSE_BELLY;
      }
      for (const v of [a0, a1, b1, a0, b1, b0]) {
        fPos.push(v[0], v[1], v[2]);
        fCol.push(rgb[0], rgb[1], rgb[2]);
        fSurf.push(surf);
      }
    }
  }
  const fuseGeo = new THREE.BufferGeometry();
  fuseGeo.setAttribute('position', new THREE.Float32BufferAttribute(fPos, 3));
  fuseGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(fCol, 3));
  fuseGeo.setAttribute('aSurf', new THREE.Float32BufferAttribute(fSurf, 1));
  fuseGeo.computeVertexNormals();
  parts.push(fuseGeo);

  // Aerodynamic wing-to-body belly fairing
  const fairing = new THREE.SphereGeometry(3.25, 16, 10);
  fairing.scale(1.06, 0.56, 3.65);
  fairing.translate(0, -1.85, -0.4);
  parts.push(tagGeo(fairing, FUSE_BELLY));

  // Dorsal & ventral VHF / Satcom antennas
  const satcom = new THREE.SphereGeometry(0.95, 10, 6);
  satcom.scale(0.65, 0.42, 2.6);
  satcom.translate(0, 3.05, 5.5);
  parts.push(tagGeo(satcom, FUSE_WHITE));

  const ant1 = new THREE.BoxGeometry(0.10, 0.72, 0.9);
  ant1.translate(0, 3.25, -10.5);
  parts.push(tagGeo(ant1, FUSE_WHITE));

  // 2. Signature Boeing 787-8 swept supercritical wings with curved upward flex & raked wingtips
  for (const side of [-1, 1] as const) {
    parts.push(
      buildAirfoil(
        [
          { x: side * 2.2, y: -1.45, zLead: -7.5, zTrail: 4.1, thick: 1.48 },
          { x: side * 8.0, y: -0.92, zLead: -4.9, zTrail: 4.3, thick: 1.06 },
          { x: side * 15.4, y: 0.02, zLead: -1.1, zTrail: 5.4, thick: 0.72 },
          { x: side * 23.0, y: 1.32, zLead: 3.2, zTrail: 7.5, thick: 0.44 },
          { x: side * 27.6, y: 2.42, zLead: 6.2, zTrail: 9.1, thick: 0.28 },
          { x: side * 30.1, y: 3.28, zLead: 9.3, zTrail: 10.4, thick: 0.14 },
        ],
        WING_SILVER,
        MAT_PAINT,
      ),
    );

    // Flap track fairing canoes under each wing (signature jetliner detail!)
    for (const [fx, fy, fz, flen] of [
      [6.4, -1.48, 4.4, 3.9],
      [12.2, -0.78, 5.1, 3.4],
      [18.4, 0.25, 6.2, 2.8],
    ] as const) {
      const canoe = new THREE.SphereGeometry(0.32, 8, 6);
      canoe.scale(0.85, 0.9, flen / 0.64);
      canoe.translate(side * fx, fy, fz);
      parts.push(tagGeo(canoe, WING_SILVER));
    }

    // 3. Twin GEnx High-Bypass Turbofan Engines on sculpted pylons (-Z intake, +Z chevron exhaust)
    const ex = side * 9.8, ey = -2.28, ez = -4.6;
    const pylon = new THREE.BoxGeometry(0.68, 2.08, 5.4);
    pylon.translate(ex, ey + 1.15, ez + 1.7);
    parts.push(tagGeo(pylon, WING_SILVER));

    // Front streamlined fan cowling (open throat + glossy intake lip)
    const cowl = new THREE.CylinderGeometry(1.56, 1.66, 3.2, 20, 1, true);
    cowl.rotateX(Math.PI / 2);
    cowl.translate(ex, ey, ez - 0.55);
    parts.push(tagGeo(cowl, FUSE_WHITE));

    // Metallic silver intake lip ring
    const lip = new THREE.TorusGeometry(1.54, 0.16, 8, 20);
    lip.translate(ex, ey, ez - 2.15);
    parts.push(tagGeo(lip, INTAKE_METAL, MAT_METAL));

    // Inner dark intake barrel backing
    const throat = new THREE.CylinderGeometry(1.44, 1.44, 1.4, 16);
    throat.rotateX(Math.PI / 2);
    throat.translate(ex, ey, ez - 1.25);
    parts.push(tagGeo(throat, EXHAUST_DARK, MAT_METAL));

    // Dark core exhaust nozzle & center plug
    const nozzle = new THREE.CylinderGeometry(0.72, 1.15, 2.4, 16);
    nozzle.rotateX(Math.PI / 2);
    nozzle.translate(ex, ey, ez + 3.05);
    parts.push(tagGeo(nozzle, EXHAUST_DARK, MAT_METAL));

    const plug = new THREE.ConeGeometry(0.46, 1.6, 12);
    plug.rotateX(Math.PI / 2);
    plug.translate(ex, ey, ez + 4.4);
    parts.push(tagGeo(plug, INTAKE_METAL, MAT_METAL));

    // 4. Swept tapered horizontal stabilizers (20.2 m span)
    parts.push(
      buildAirfoil(
        [
          { x: side * 0.9, y: 1.08, zLead: 19.8, zTrail: 25.0, thick: 0.56 },
          { x: side * 5.6, y: 1.58, zLead: 22.6, zTrail: 26.2, thick: 0.34 },
          { x: side * 10.1, y: 2.12, zLead: 25.8, zTrail: 27.6, thick: 0.16 },
        ],
        WING_SILVER,
      ),
    );
  }

  // 5. Sculpted swept vertical stabilizer (tailfin, 16.9 m height, deep navy + cyan livery accent!)
  parts.push(
    buildVerticalFin(
      [
        { y: 1.4, zLead: 16.8, zTrail: 24.8, halfThick: 0.54 },
        { y: 3.4, zLead: 19.2, zTrail: 25.4, halfThick: 0.44 },
        { y: 7.8, zLead: 22.4, zTrail: 26.8, halfThick: 0.32 },
        { y: 12.6, zLead: 25.8, zTrail: 28.2, halfThick: 0.20 },
        { y: 14.0, zLead: 26.8, zTrail: 28.5, halfThick: 0.12 },
      ],
      LIVERY_NAVY,
    ),
  );
  // Crisp cyan diagonal fin stripe
  parts.push(
    buildVerticalFin(
      [
        { y: 2.2, zLead: 18.0, zTrail: 20.6, halfThick: 0.52 },
        { y: 7.5, zLead: 22.0, zTrail: 24.4, halfThick: 0.36 },
        { y: 12.2, zLead: 25.4, zTrail: 27.2, halfThick: 0.23 },
      ],
      LIVERY_CYAN,
    ),
  );

  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build a spinning turbofan rotor disc (14 angled composite fan blades + spiral nose cone). */
function buildTurbofanRotor(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const cone = new THREE.ConeGeometry(0.42, 0.92, 12);
  cone.rotateX(-Math.PI / 2);
  cone.translate(0, 0, -0.35);
  parts.push(tagGeo(cone, FAN_BLADE, MAT_METAL));

  const tipCap = new THREE.ConeGeometry(0.16, 0.32, 8);
  tipCap.rotateX(-Math.PI / 2);
  tipCap.translate(0, 0, -0.72);
  parts.push(tagGeo(tipCap, FUSE_WHITE));

  const blades = 12;
  for (let i = 0; i < blades; i++) {
    const a = (i / blades) * Math.PI * 2;
    const blade = new THREE.BoxGeometry(0.22, 1.08, 0.06);
    blade.rotateY(0.38);
    blade.translate(0, 0.78, 0);
    blade.rotateZ(a);
    parts.push(tagGeo(blade, FAN_BLADE, MAT_METAL));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build a translating thrust-reverser aft cowling sleeve with dark interior cascade ring. */
function buildReverserSleeve(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const sleeve = new THREE.CylinderGeometry(1.48, 1.56, 1.85, 18, 1, true);
  sleeve.rotateX(Math.PI / 2);
  parts.push(tagGeo(sleeve, FUSE_WHITE));
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build tricycle nose gear strut + twin tires. Pivot at belly gear-well hinge (0, -2.1, -21.2). */
function buildNoseGearGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const strut = new THREE.CylinderGeometry(0.16, 0.14, 1.85, 8);
  strut.translate(0, -0.92, 0);
  parts.push(tagGeo(strut, GEAR_STRUT, MAT_METAL));

  const brace = new THREE.CylinderGeometry(0.08, 0.08, 1.45, 6);
  brace.rotateX(0.45);
  brace.translate(0, -0.65, -0.35);
  parts.push(tagGeo(brace, GEAR_STRUT, MAT_METAL));

  const axle = new THREE.CylinderGeometry(0.09, 0.09, 0.95, 6);
  axle.rotateZ(Math.PI / 2);
  axle.translate(0, -1.78, 0);
  parts.push(tagGeo(axle, GEAR_STRUT, MAT_METAL));

  for (const side of [-1, 1]) {
    const tire = new THREE.CylinderGeometry(0.42, 0.42, 0.26, 12);
    tire.rotateZ(Math.PI / 2);
    tire.translate(side * 0.38, -1.78, 0);
    parts.push(tagGeo(tire, TIRE_RUBBER, MAT_RUBBER));
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/** Build main landing gear heavy oleo strut + 4-wheel bogie truck. Pivot at wing-root bay (±4.9, -1.75, 1.6). */
function buildMainGearGeometry(side: -1 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const strut = new THREE.CylinderGeometry(0.22, 0.19, 2.05, 8);
  strut.translate(0, -1.02, 0);
  parts.push(tagGeo(strut, GEAR_STRUT, MAT_METAL));

  const brace = new THREE.CylinderGeometry(0.10, 0.10, 2.1, 6);
  brace.rotateZ(side * -0.58);
  brace.translate(side * -0.65, -0.82, 0);
  parts.push(tagGeo(brace, GEAR_STRUT, MAT_METAL));

  const beam = new THREE.BoxGeometry(0.28, 0.24, 1.95);
  beam.translate(0, -1.96, 0);
  parts.push(tagGeo(beam, GEAR_STRUT, MAT_METAL));

  for (const axZ of [-0.72, 0.72]) {
    const axle = new THREE.CylinderGeometry(0.11, 0.11, 1.35, 6);
    axle.rotateZ(Math.PI / 2);
    axle.translate(0, -1.96, axZ);
    parts.push(tagGeo(axle, GEAR_STRUT, MAT_METAL));
    for (const wSide of [-1, 1]) {
      const tire = new THREE.CylinderGeometry(0.54, 0.54, 0.34, 12);
      tire.rotateZ(Math.PI / 2);
      tire.translate(wSide * 0.56, -1.96, axZ);
      parts.push(tagGeo(tire, TIRE_RUBBER, MAT_RUBBER));
    }
  }
  const merged = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

function createAirlinerMaterial(env: Env): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: env,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSurf;
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      void main() {
        vLocal = position;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        vColor = aColor;
        vSurf = aSurf;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying vec3 vWorld;
      varying vec3 vNormal;
      varying vec3 vColor;
      varying float vSurf;
      varying vec3 vLocal;
      void main() {
        vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 col = vColor;
        float sf = floor(vSurf + 0.5);
        vec3 emit = vec3(0.0);

        if (sf == 3.0) {
          // Crisp Boeing 787 passenger cabin window oval array along fuselage sides (glows warmly at dusk/night!)
          float win = smoothstep(0.24, 0.36, fract(vLocal.z * 0.92)) * (1.0 - smoothstep(0.68, 0.80, fract(vLocal.z * 0.92)));
          col = mix(vec3(0.46, 0.49, 0.53), col, win);
          emit = vec3(1.0, 0.86, 0.62) * win * (0.22 + 0.78 * uCity) * 0.38;
        } else if (sf == 0.0) {
          // Subtle aircraft skin panel seams & wing-rib tonal separation so 3D form reads cleanly in sunlit chase view
          float panelZ = smoothstep(0.0, 0.06, fract(vLocal.z * 0.24));
          float panelX = smoothstep(0.0, 0.06, fract(abs(vLocal.x) * 0.32));
          float ao = 0.86 + 0.14 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          col *= mix(0.95, 1.0, panelZ * panelX) * ao;
        }

        vec3 lit = shade(col, n, vWorld, 1.0);
        vec3 viewDir = normalize(cameraPosition - vWorld);
        vec3 halfV = normalize(uSunDir + viewDir);
        float ndh = max(dot(n, halfV), 0.0);
        float fres = pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 3.6);

        if (sf == 2.0) {
          // Glossy curved cockpit windshield glass reflection
          vec3 refl = reflect(-viewDir, n);
          lit += skyColor(normalize(vec3(refl.x, max(refl.y, 0.05), refl.z))) * (0.14 + 0.42 * fres);
          lit += uSunLight * pow(ndh, 96.0) * 0.72;
        } else if (sf == 1.0) {
          // Brushed metallic intake lip & landing gear oleo
          lit += uSunLight * pow(ndh, 48.0) * 0.34 + skyLight(n) * fres * 0.14;
        } else if (sf == 0.0) {
          // Sleek clearcoat aircraft paint sheen (restrained below HDR bloom threshold so fuselage stays crisp)
          lit += uSunLight * pow(ndh, 72.0) * 0.14 + skyLight(n) * fres * 0.06;
          lit = min(lit, vec3(0.96));
          // Subtle tailfin logo floodlight at night
          if (vLocal.y > 2.0 && vLocal.z > 16.0) {
            emit += col * 0.42 * uCity;
          }
        }

        gl_FragColor = vec4(applyHaze(lit, emit, vWorld), 1.0);
      }
    `,
  });
}

const SMOKE_COUNT = 16;

export interface PlayerAirlinerRig {
  group: THREE.Group;
  setVisible(visible: boolean): void;
  update(
    state: AirlinerFlightState,
    dtSec: number,
    reducedMotion: boolean,
    scaleX?: number,
    scaleZ?: number,
  ): void;
  dispose(): void;
}

/**
 * Build the lazy-loaded player Boeing 787-8 Dreamliner rig (~7k tris, animated Fowler flaps,
 * spoilers, ailerons, elevators, rudder, spinning turbofans, thrust-reverser cowls, retractable
 * tricycle landing gear, exterior aviation lights, and touchdown tire smoke puffs).
 */
export function buildPlayerAirlinerRig(env: Env): PlayerAirlinerRig {
  const root = new THREE.Group();
  root.name = 'player-airliner-rig';
  root.visible = false;

  const geometries: THREE.BufferGeometry[] = [];
  const mat = createAirlinerMaterial(env);

  const planeRoot = new THREE.Group();
  planeRoot.name = 'player-airliner';
  planeRoot.rotation.order = 'YXZ';
  root.add(planeRoot);

  // Main fuselage + wings + tail + nacelles
  const airframeGeo = buildStaticAirframe();
  geometries.push(airframeGeo);
  const airframeMesh = new THREE.Mesh(airframeGeo, mat);
  airframeMesh.name = 'airliner-airframe';
  airframeMesh.frustumCulled = false;
  planeRoot.add(airframeMesh);

  // Spinning turbofan rotors & sliding thrust-reverser sleeves
  const fanGeo = buildTurbofanRotor();
  const revGeo = buildReverserSleeve();
  geometries.push(fanGeo, revGeo);
  const fans: THREE.Mesh[] = [];
  const reversers: THREE.Mesh[] = [];
  for (const side of [-1, 1] as const) {
    const ex = side * 9.8, ey = -2.28, ez = -4.6;
    const fan = new THREE.Mesh(fanGeo, mat);
    fan.position.set(ex, ey, ez - 1.45);
    fan.frustumCulled = false;
    planeRoot.add(fan);
    fans.push(fan);

    const rev = new THREE.Mesh(revGeo, mat);
    rev.position.set(ex, ey, ez + 1.15);
    rev.frustumCulled = false;
    planeRoot.add(rev);
    reversers.push(rev);
  }

  // Animated Fowler flaps, spoilers, and ailerons (left & right wings)
  const flapPivots: { obj: THREE.Group; baseY: number; baseZ: number }[] = [];
  const spoilerPivots: THREE.Group[] = [];
  const aileronPivots: { obj: THREE.Group; side: -1 | 1 }[] = [];

  for (const side of [-1, 1] as const) {
    // Inner + outer Fowler flap panel
    const flapGeo = tagGeo(new THREE.BoxGeometry(11.4, 0.24, 1.95), WING_SILVER);
    flapGeo.translate(0, 0, 0.95);
    geometries.push(flapGeo);
    const flapPivot = new THREE.Group();
    const baseY = -0.68, baseZ = 4.55;
    flapPivot.position.set(side * 10.6, baseY, baseZ);
    flapPivot.rotation.set(0, side * -0.18, side * 0.11);
    const flapMesh = new THREE.Mesh(flapGeo, mat);
    flapMesh.frustumCulled = false;
    flapPivot.add(flapMesh);
    planeRoot.add(flapPivot);
    flapPivots.push({ obj: flapPivot, baseY, baseZ });

    // Wing spoilers / speedbrakes popping up on top of the wing during braking & rollout
    const spGeo = tagGeo(new THREE.BoxGeometry(9.2, 0.12, 1.35), SPOILER_DARK);
    spGeo.translate(0, 0.06, 0.68);
    geometries.push(spGeo);
    const spPivot = new THREE.Group();
    spPivot.position.set(side * 11.4, -0.05, 3.05);
    spPivot.rotation.set(0, side * -0.22, side * 0.11);
    const spMesh = new THREE.Mesh(spGeo, mat);
    spMesh.frustumCulled = false;
    spPivot.add(spMesh);
    planeRoot.add(spPivot);
    spoilerPivots.push(spPivot);

    // Outboard ailerons
    const ailGeo = tagGeo(new THREE.BoxGeometry(6.8, 0.16, 1.15), WING_SILVER);
    ailGeo.translate(0, 0, 0.55);
    geometries.push(ailGeo);
    const ailPivot = new THREE.Group();
    ailPivot.position.set(side * 22.8, 1.25, 7.15);
    ailPivot.rotation.set(0, side * -0.34, side * 0.14);
    const ailMesh = new THREE.Mesh(ailGeo, mat);
    ailMesh.frustumCulled = false;
    ailPivot.add(ailMesh);
    planeRoot.add(ailPivot);
    aileronPivots.push({ obj: ailPivot, side });
  }

  // Animated elevators & rudder
  const elevGeo = tagGeo(new THREE.BoxGeometry(8.2, 0.18, 1.2), WING_SILVER);
  elevGeo.translate(0, 0, 0.6);
  geometries.push(elevGeo);
  const elevPivots: THREE.Group[] = [];
  for (const side of [-1, 1] as const) {
    const ep = new THREE.Group();
    ep.position.set(side * 5.2, 1.56, 25.8);
    ep.rotation.set(0, side * -0.28, side * 0.10);
    const em = new THREE.Mesh(elevGeo, mat);
    em.frustumCulled = false;
    ep.add(em);
    planeRoot.add(ep);
    elevPivots.push(ep);
  }

  const rudGeo = tagGeo(new THREE.BoxGeometry(0.24, 10.6, 1.6), LIVERY_NAVY);
  rudGeo.translate(0, 5.3, 0.8);
  geometries.push(rudGeo);
  const rudderPivot = new THREE.Group();
  rudderPivot.position.set(0, 2.6, 25.6);
  rudderPivot.rotation.x = 0.26;
  const rudMesh = new THREE.Mesh(rudGeo, mat);
  rudMesh.frustumCulled = false;
  rudderPivot.add(rudMesh);
  planeRoot.add(rudderPivot);

  // Retractable tricycle landing gear
  const noseGearPivot = new THREE.Group();
  noseGearPivot.position.set(0, -2.02, -21.2);
  const noseGearGeo = buildNoseGearGeometry();
  geometries.push(noseGearGeo);
  const noseGearMesh = new THREE.Mesh(noseGearGeo, mat);
  noseGearMesh.frustumCulled = false;
  noseGearPivot.add(noseGearMesh);
  planeRoot.add(noseGearPivot);

  const mainGearPivots: { obj: THREE.Group; side: -1 | 1 }[] = [];
  for (const side of [-1, 1] as const) {
    const mp = new THREE.Group();
    mp.position.set(side * 4.85, -1.72, 1.6);
    const mgGeo = buildMainGearGeometry(side);
    geometries.push(mgGeo);
    const mgMesh = new THREE.Mesh(mgGeo, mat);
    mgMesh.frustumCulled = false;
    mp.add(mgMesh);
    planeRoot.add(mp);
    mainGearPivots.push({ obj: mp, side });
  }

  // Exterior aviation lights (port red, starboard green, 2 white strobes, top/belly red beacons, 2 nose/wing landing lights)
  const LIGHT_COUNT = 8;
  const lPos = new Float32Array(LIGHT_COUNT * 3);
  const lCol = new Float32Array(LIGHT_COUNT * 3);
  const lSize = new Float32Array(LIGHT_COUNT);
  const lAlpha = new Float32Array(LIGHT_COUNT);
  const lPosAttr = new THREE.BufferAttribute(lPos, 3).setUsage(THREE.DynamicDrawUsage);
  const lSizeAttr = new THREE.BufferAttribute(lSize, 1).setUsage(THREE.DynamicDrawUsage);
  const lAlphaAttr = new THREE.BufferAttribute(lAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  lCol.set([1.0, 0.14, 0.12], 0 * 3); // Port red nav
  lCol.set([0.14, 1.0, 0.34], 1 * 3); // Starboard green nav
  lCol.set([0.96, 0.98, 1.0], 2 * 3); // Port strobe
  lCol.set([0.96, 0.98, 1.0], 3 * 3); // Starboard strobe
  lCol.set([1.0, 0.16, 0.12], 4 * 3); // Top red beacon
  lCol.set([1.0, 0.16, 0.12], 5 * 3); // Belly red beacon
  lCol.set([1.0, 0.97, 0.88], 6 * 3); // Nose landing light
  lCol.set([1.0, 0.96, 0.86], 7 * 3); // Tail white nav/strobe

  const lightGeo = new THREE.BufferGeometry();
  lightGeo.setAttribute('position', lPosAttr);
  lightGeo.setAttribute('aColor', new THREE.BufferAttribute(lCol, 3));
  lightGeo.setAttribute('aSize', lSizeAttr);
  lightGeo.setAttribute('aAlpha', lAlphaAttr);
  geometries.push(lightGeo);

  const lightMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aAlpha;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(8.0, -mv.z);
        vColor = aColor;
        vAlpha = aAlpha;
        gl_PointSize = clamp(aSize * 420.0 / dist, 2.5, 22.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float glow = exp(-r2 * 20.0) + 0.35 * exp(-r2 * 5.5);
        gl_FragColor = vec4(vColor * glow * 1.4, vAlpha);
      }
    `,
  });
  const lightPoints = new THREE.Points(lightGeo, lightMat);
  lightPoints.name = 'player-airliner-lights';
  lightPoints.frustumCulled = false;
  root.add(lightPoints);

  // Touchdown tire rubber smoke puffs (16 preallocated particles, 1 draw call, zero per-frame allocations)
  const sPos = new Float32Array(SMOKE_COUNT * 3);
  const sSize = new Float32Array(SMOKE_COUNT);
  const sAlpha = new Float32Array(SMOKE_COUNT);
  const sPosAttr = new THREE.BufferAttribute(sPos, 3).setUsage(THREE.DynamicDrawUsage);
  const sSizeAttr = new THREE.BufferAttribute(sSize, 1).setUsage(THREE.DynamicDrawUsage);
  const sAlphaAttr = new THREE.BufferAttribute(sAlpha, 1).setUsage(THREE.DynamicDrawUsage);
  const smokeGeo = new THREE.BufferGeometry();
  smokeGeo.setAttribute('position', sPosAttr);
  smokeGeo.setAttribute('aSize', sSizeAttr);
  smokeGeo.setAttribute('aAlpha', sAlphaAttr);
  geometries.push(smokeGeo);
  const smokeMat = new THREE.ShaderMaterial({
    uniforms: env,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      attribute float aSize;
      attribute float aAlpha;
      varying float vAlpha;
      void main() {
        vec4 mv = viewMatrix * modelMatrix * vec4(position, 1.0);
        float dist = max(10.0, -mv.z);
        vAlpha = aAlpha;
        gl_PointSize = clamp(aSize * 750.0 / dist, 2.0, 88.0);
        gl_Position = vAlpha > 0.01 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${ENV_GLSL}
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        float r2 = dot(d, d);
        if (r2 > 0.25) discard;
        float soft = exp(-r2 * 10.5) * (1.0 - smoothstep(0.14, 0.25, r2));
        vec3 smokeCol = mix(uHorizon * 0.85, vec3(0.92, 0.93, 0.95), 0.68) * (0.45 + 0.55 * smoothstep(-0.08, 0.18, uSunDir.y));
        gl_FragColor = vec4(smokeCol, soft * vAlpha * 0.55);
      }
    `,
  });
  const smokePoints = new THREE.Points(smokeGeo, smokeMat);
  smokePoints.name = 'player-airliner-smoke';
  smokePoints.frustumCulled = false;
  smokePoints.visible = false;
  root.add(smokePoints);

  interface SmokePuff {
    x: number; y: number; z: number;
    vx: number; vy: number; vz: number;
    age: number; maxAge: number;
  }
  const puffs: SmokePuff[] = Array.from({ length: SMOKE_COUNT }, () => ({
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 99, maxAge: 1.6,
  }));
  let nextPuff = 0;

  const localVec = new THREE.Vector3();
  const lightLocalCoords: readonly [number, number, number][] = [
    [-30.0, 3.25, 9.7],   // Port red wingtip
    [30.0, 3.25, 9.7],    // Starboard green wingtip
    [-30.1, 3.30, 10.2],  // Port strobe
    [30.1, 3.30, 10.2],   // Starboard strobe
    [0, 3.25, -2.0],      // Top red beacon
    [0, -3.15, 2.5],      // Belly red beacon
    [0, -2.6, -21.8],     // Nose gear landing light
    [0, 1.35, 28.4],      // Tail white strobe/nav
  ];
  let elapsed = 0;

  const spawnTireSmoke = (state: AirlinerFlightState, sx: number, sy: number) => {
    planeRoot.updateMatrix();
    for (let burst = 0; burst < 6; burst++) {
      const side = burst % 2 === 0 ? -1 : 1;
      localVec.set(side * 4.85, -3.9, 1.6 + (burst - 2.5) * 0.45).applyMatrix4(planeRoot.matrix);
      const p = puffs[nextPuff++ % SMOKE_COUNT];
      // Store smoke puff in Float64 canonical Kyoto-local coordinates so floating-origin latitude
      // scaling never stretches or drifts puffs along the runway at Okinawa (26N) or Sapporo (43N).
      p.x = state.x + localVec.x / sx;
      p.y = state.y + localVec.y;
      p.z = state.z + localVec.z / sy;
      p.vx = state.vx * 0.18 + (side * (1.5 + burst * 0.35)) / sx;
      p.vy = 1.8 + (burst % 3) * 0.65;
      p.vz = state.vz * 0.18;
      p.age = 0;
      p.maxAge = 1.45 + (burst % 3) * 0.25;
    }
  };

  return {
    group: root,
    setVisible(visible: boolean) {
      root.visible = visible;
      if (!visible) {
        for (const p of puffs) p.age = 99;
        smokePoints.visible = false;
      }
    },
    update(state, dtSec, reducedMotion, scaleX, scaleZ) {
      const dt = clamp(dtSec, 0, 0.1);
      elapsed += dt;
      const { sx, sy } = resolveAirlinerRenderScale(state.x, state.z, scaleX, scaleZ);

      // Keep planeRoot at local (0, 0, 0) so nav/strobe light sprites and smoke puffs sit near zero
      // with full Float32 precision everywhere in Japan; root holds the world/render anchor.
      root.position.set(state.x, state.y, state.z);
      planeRoot.position.set(0, 0, 0);
      planeRoot.rotation.set(state.pitchDeg * RAD, -state.yawDeg * RAD, -state.bankDeg * RAD);

      // Turbofan rotation & thrust-reverser aft cowl translation
      for (let i = 0; i < fans.length; i++) {
        fans[i].rotation.z = reducedMotion ? 0 : state.fanPhase;
        reversers[i].position.z = -4.6 + 1.15 + state.reverser * 0.85;
      }

      // Fowler flaps slide aft & down and pitch down smoothly
      const f = clamp(state.flapsDeploy, 0, 1);
      for (const fp of flapPivots) {
        fp.obj.position.y = fp.baseY - f * 0.55;
        fp.obj.position.z = fp.baseZ + f * 1.15;
        fp.obj.rotation.x = -f * 0.56;
      }

      // Spoilers hinge up atop the wing on touchdown / airbrake
      const sp = clamp(state.spoilers, 0, 1);
      for (const s of spoilerPivots) {
        s.rotation.x = sp * 0.86;
      }

      // Ailerons, elevators, and rudder deflections
      for (const a of aileronPivots) {
        a.obj.rotation.x = a.side * state.aileron * 0.36;
      }
      for (const e of elevPivots) {
        e.rotation.x = state.elevator * 0.34;
      }
      rudderPivot.rotation.y = -state.rudder * 0.38;

      // Retractable landing gear + oleo compression squat on runway
      const g = clamp(state.gearDeploy, 0, 1);
      const gearVis = g > 0.02;
      noseGearPivot.visible = gearVis;
      if (gearVis) {
        noseGearPivot.rotation.x = (1 - g) * -1.55;
        noseGearPivot.rotation.y = state.phase === 'rollout' || state.phase === 'takeoff' ? -state.rudder * 0.42 : 0;
        noseGearPivot.position.y = -2.02 + state.gearSquat * 0.24;
      }
      for (const mp of mainGearPivots) {
        mp.obj.visible = gearVis;
        if (gearVis) {
          mp.obj.rotation.z = mp.side * (1 - g) * -1.48;
          mp.obj.position.y = -1.72 + state.gearSquat * 0.28;
        }
      }

      // Update root-local aviation lights (root.matrixWorld applies the floating-origin shift once in WebGL)
      planeRoot.updateMatrix();
      const nightBoost = 0.42 + 0.58 * clamp(env.uCity.value * 1.5, 0, 1);
      const strobeWave = (elapsed * 1.1) % 1;
      const strobe = (strobeWave < 0.08 || (strobeWave > 0.16 && strobeWave < 0.24)) ? 1.0 : 0.08;
      const beacon = Math.sin(elapsed * 3.8) > 0.62 ? 1.0 : 0.1;
      const landingOn = g > 0.5 && state.phase !== 'stopped' ? 1.0 : 0.0;

      const sizes = [3.6, 3.6, 4.6, 4.6, 4.2, 4.2, 6.8, 3.6];
      const alphas = [
        nightBoost,
        nightBoost,
        strobe * Math.max(0.55, nightBoost),
        strobe * Math.max(0.55, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        beacon * Math.max(0.45, nightBoost),
        landingOn,
        strobe * 0.8 * nightBoost,
      ];
      for (let i = 0; i < LIGHT_COUNT; i++) {
        const c = lightLocalCoords[i];
        localVec.set(c[0], c[1], c[2]).applyMatrix4(planeRoot.matrix);
        lPos[i * 3] = localVec.x;
        lPos[i * 3 + 1] = localVec.y;
        lPos[i * 3 + 2] = localVec.z;
        lSize[i] = sizes[i];
        lAlpha[i] = alphas[i];
      }
      lPosAttr.needsUpdate = true;
      lSizeAttr.needsUpdate = true;
      lAlphaAttr.needsUpdate = true;

      // Touchdown tire smoke puffs (project relative horizontal offsets by (sx, sy) around plane anchor)
      if (state.justTouchedDown && !reducedMotion) {
        spawnTireSmoke(state, sx, sy);
      }
      let anySmoke = false;
      for (let i = 0; i < SMOKE_COUNT; i++) {
        const p = puffs[i];
        if (p.age < p.maxAge) {
          p.age += dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.z += p.vz * dt;
          p.vx *= Math.exp(-1.5 * dt);
          p.vz *= Math.exp(-1.5 * dt);
          const life = clamp(1 - p.age / p.maxAge, 0, 1);
          sPos[i * 3] = (p.x - state.x) * sx;
          sPos[i * 3 + 1] = p.y - state.y;
          sPos[i * 3 + 2] = (p.z - state.z) * sy;
          sSize[i] = 2.4 + (1 - life) * 7.5;
          sAlpha[i] = life * life;
          if (sAlpha[i] > 0.01) anySmoke = true;
        } else {
          sAlpha[i] = 0;
        }
      }
      smokePoints.visible = anySmoke;
      if (anySmoke) {
        sPosAttr.needsUpdate = true;
        sSizeAttr.needsUpdate = true;
        sAlphaAttr.needsUpdate = true;
      }
    },
    dispose() {
      for (const g of geometries) g.dispose();
      mat.dispose();
      lightMat.dispose();
      smokeMat.dispose();
    },
  };
}
