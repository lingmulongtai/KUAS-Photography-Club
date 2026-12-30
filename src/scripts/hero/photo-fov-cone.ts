import * as THREE from 'three';
import { toLocal } from './geo.ts';

/** Full-frame 35 mm sensor dimensions (36 mm × 24 mm). */
const SENSOR_WIDTH_MM = 36;
const SENSOR_HEIGHT_MM = 24;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MIN_FOCAL_MM = 12;
const MAX_FOCAL_MM = 600;
const SECTOR_SEGMENTS = 28;
const RADIAL_RINGS = 4;

export interface PhotoFovConeInput {
  /** World X (local projection metres). If omitted, derived from `lat`/`lon`. */
  readonly x?: number;
  /** World Z (local projection metres). If omitted, derived from `lat`/`lon`. */
  readonly z?: number;
  readonly lat?: number;
  readonly lon?: number;
  /** Eye height above local ground in metres. */
  readonly aglM: number;
  /** Compass bearing clockwise from North (0 = N, 90 = E, 180 = S, 270 = W). */
  readonly bearingDeg: number;
  /** Pitch in degrees (negative = looking down, positive = looking up). */
  readonly pitchDeg: number;
  /** Full-frame 35 mm equivalent focal length in mm. */
  readonly focalMm: number;
  /** Ground wedge reach in metres. */
  readonly rangeM: number;
}

export interface NormalizedFovCone {
  readonly wx: number;
  readonly wz: number;
  readonly aglM: number;
  readonly bearingDeg: number;
  readonly pitchDeg: number;
  readonly focalMm: number;
  readonly hFovDeg: number;
  readonly vFovDeg: number;
  readonly rangeM: number;
}

/** Full-frame 35mm horizontal field of view in degrees: `2 * atan(36 / (2 * f))`. */
export function focalMmToHorizontalFovDeg(focalMm: number): number {
  const f = Number.isFinite(focalMm) ? Math.max(MIN_FOCAL_MM, Math.min(MAX_FOCAL_MM, focalMm)) : 35;
  return 2 * Math.atan(SENSOR_WIDTH_MM / (2 * f)) * RAD_TO_DEG;
}

/** Full-frame 35mm vertical field of view in degrees: `2 * atan(24 / (2 * f))`. */
export function focalMmToVerticalFovDeg(focalMm: number): number {
  const f = Number.isFinite(focalMm) ? Math.max(MIN_FOCAL_MM, Math.min(MAX_FOCAL_MM, focalMm)) : 35;
  return 2 * Math.atan(SENSOR_HEIGHT_MM / (2 * f)) * RAD_TO_DEG;
}

/** Normalize raw cone inputs (converting lat/lon when needed and clamping optics safely). */
export function normalizeFovConeInput(input: PhotoFovConeInput): NormalizedFovCone | null {
  let wx = input.x;
  let wz = input.z;
  if ((!Number.isFinite(wx) || !Number.isFinite(wz)) && Number.isFinite(input.lat) && Number.isFinite(input.lon)) {
    const p = toLocal(input.lat!, input.lon!);
    wx = p.x;
    wz = p.z;
  }
  if (!Number.isFinite(wx) || !Number.isFinite(wz)) return null;
  const focalMm = Number.isFinite(input.focalMm)
    ? Math.max(MIN_FOCAL_MM, Math.min(MAX_FOCAL_MM, input.focalMm))
    : 35;
  const bearingDeg = Number.isFinite(input.bearingDeg) ? ((input.bearingDeg % 360) + 360) % 360 : 0;
  const pitchDeg = Number.isFinite(input.pitchDeg) ? Math.max(-75, Math.min(60, input.pitchDeg)) : -6;
  const aglM = Number.isFinite(input.aglM) ? Math.max(2, Math.min(800, input.aglM)) : 18;
  const rangeM = Number.isFinite(input.rangeM) ? Math.max(60, Math.min(2400, input.rangeM)) : 340;
  return {
    wx: wx!,
    wz: wz!,
    aglM,
    bearingDeg,
    pitchDeg,
    focalMm,
    hFovDeg: focalMmToHorizontalFovDeg(focalMm),
    vFovDeg: focalMmToVerticalFovDeg(focalMm),
    rangeM,
  };
}

/**
 * Compute camera basis vectors matching `spacemouse-camera.ts` (`viewForward`):
 * yaw 0° = North `(0, 0, -1)`, yaw 90° = East `(+1, 0, 0)`.
 */
export function computeFovBasis(bearingDeg: number, pitchDeg: number): {
  fwd: { x: number; y: number; z: number };
  right: { x: number; y: number; z: number };
  up: { x: number; y: number; z: number };
} {
  const yaw = bearingDeg * DEG_TO_RAD;
  const pitch = pitchDeg * DEG_TO_RAD;
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  const sp = Math.sin(pitch);
  const cp = Math.cos(pitch);
  const fwd = { x: sy * cp, y: sp, z: -cy * cp };
  // Right vector perpendicular to forward & world up (0, 1, 0): East when facing North.
  const right = { x: cy, y: 0, z: sy };
  // Camera up = right × fwd (ensures right-handed orthonormal basis with up.y >= 0).
  const up = {
    x: right.y * fwd.z - right.z * fwd.y,
    y: right.z * fwd.x - right.x * fwd.z,
    z: right.x * fwd.y - right.y * fwd.x,
  };
  return { fwd, right, up };
}

export interface PhotoFovConeController {
  readonly group: THREE.Group;
  readonly active: boolean;
  /** True only while opacity is fading or a lock pulse is animating (safe for idle pacing). */
  readonly animating: boolean;
  readonly locked: boolean;
  readonly opacity: number;
  show(input: PhotoFovConeInput, opts?: { lock?: boolean; pulse?: boolean }): boolean;
  hide(forceUnlock?: boolean): void;
  pulse(): void;
  setReflectionPass(active: boolean): void;
  update(
    dt: number,
    worldToRender?: (wx: number, wz: number) => { x: number; z: number },
    groundAt?: (wx: number, wz: number) => number,
    cameraRenderPos?: { readonly x: number; readonly y: number; readonly z: number },
    brightnessScale?: number,
  ): boolean;
  dispose(): void;
}

/**
 * Lightweight 3D optical shooting FOV cone (2 draw calls when visible, 0 when hidden):
 * - 1 translucent ground-hugging teal sector wedge with analytic range rings & border lines
 * - 1 crisp 3D camera frustum pyramid (`LineSegments`) showing exact horizontal/vertical lens framing
 *
 * Bloom-safe linear color (< 0.96), no shadow casting, no depth writes, and floating-origin safe.
 */
export function createPhotoFovCone(
  initialGroundAt: (wx: number, wz: number) => number,
): PhotoFovConeController {
  const group = new THREE.Group();
  group.name = 'photo-fov-cone';
  group.visible = false;
  group.renderOrder = 6;

  // --- 1. Ground-draped polar-grid sector wedge (drapes over hillsides, 1 draw call) ---
  const ringCols = SECTOR_SEGMENTS + 1;
  const ringRows = RADIAL_RINGS + 1;
  const wedgeVerts = new Float32Array(ringRows * ringCols * 3);
  const wedgeUvs = new Float32Array(ringRows * ringCols * 2);
  const wedgeIndices = new Uint16Array(RADIAL_RINGS * SECTOR_SEGMENTS * 6);
  for (let row = 0; row < ringRows; row++) {
    const r = row / RADIAL_RINGS;
    for (let col = 0; col < ringCols; col++) {
      const vi = row * ringCols + col;
      wedgeUvs[vi * 2] = r;
      wedgeUvs[vi * 2 + 1] = (col / SECTOR_SEGMENTS) * 2 - 1;
    }
  }
  let wi = 0;
  for (let row = 0; row < RADIAL_RINGS; row++) {
    for (let col = 0; col < SECTOR_SEGMENTS; col++) {
      const a = row * ringCols + col;
      const b = a + 1;
      const c = (row + 1) * ringCols + col;
      const d = c + 1;
      wedgeIndices[wi++] = a;
      wedgeIndices[wi++] = c;
      wedgeIndices[wi++] = d;
      wedgeIndices[wi++] = a;
      wedgeIndices[wi++] = d;
      wedgeIndices[wi++] = b;
    }
  }
  const wedgeGeo = new THREE.BufferGeometry();
  const wedgePosAttr = new THREE.BufferAttribute(wedgeVerts, 3);
  wedgePosAttr.setUsage(THREE.DynamicDrawUsage);
  wedgeGeo.setAttribute('position', wedgePosAttr);
  wedgeGeo.setAttribute('uv', new THREE.BufferAttribute(wedgeUvs, 2));
  wedgeGeo.setIndex(new THREE.BufferAttribute(wedgeIndices, 1));

  const wedgeUniforms = {
    uOpacity: { value: 0 },
    uPulse: { value: 0 },
    uBrightness: { value: 0.90 },
    uColor: { value: new THREE.Color(0x52b8c2) },
    uEdgeColor: { value: new THREE.Color(0x88dde5) },
  };
  const wedgeMat = new THREE.ShaderMaterial({
    uniforms: wedgeUniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    vertexShader: /* glsl */ `
      varying vec2 vPolar;
      void main() {
        vPolar = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      uniform float uPulse;
      uniform float uBrightness;
      uniform vec3 uColor;
      uniform vec3 uEdgeColor;
      varying vec2 vPolar;

      void main() {
        float r = clamp(vPolar.x, 0.0, 1.0);
        float a = abs(vPolar.y);

        // Smooth radial falloff from vantage origin to outer edge.
        float bodyFade = (1.0 - smoothstep(0.18, 1.0, r)) * 0.42 + 0.08 * (1.0 - r);
        float innerFade = smoothstep(0.0, 0.04, r);

        // Crisp side frustum edges & subtle optical range rings at 35%, 70%, 98%.
        float sideEdge = smoothstep(0.92, 0.995, a) * smoothstep(0.02, 0.08, r) * (1.0 - smoothstep(0.92, 1.0, r));
        float ring1 = 1.0 - smoothstep(0.0, 0.018, abs(r - 0.35));
        float ring2 = 1.0 - smoothstep(0.0, 0.018, abs(r - 0.70));
        float outerArc = 1.0 - smoothstep(0.0, 0.022, abs(r - 0.985));
        float centerAxis = (1.0 - smoothstep(0.0, 0.026, a)) * smoothstep(0.04, 0.12, r) * 0.32 * (1.0 - smoothstep(0.75, 1.0, r));
        float originDot = (1.0 - smoothstep(0.015, 0.055, r)) * 0.72;

        // Pulse ring sweeping outward when user clicks "Match 3D View".
        float pulseWave = uPulse > 0.001
          ? (1.0 - smoothstep(0.0, 0.08, abs(r - (1.0 - uPulse)))) * uPulse * 0.75
          : 0.0;

        float lineMask = clamp(
          sideEdge * 0.85 + ring1 * 0.35 + ring2 * 0.32 + outerArc * 0.65 + centerAxis + pulseWave,
          0.0,
          1.0
        );
        float alpha = clamp((bodyFade * innerFade + lineMask * 0.52 + originDot) * uOpacity, 0.0, 0.88);
        // Scale linear luminance dynamically below active day/night bloom threshold.
        vec3 col = mix(uColor, uEdgeColor, clamp(lineMask + originDot, 0.0, 1.0)) * uBrightness;
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  const wedgeMesh = new THREE.Mesh(wedgeGeo, wedgeMat);
  wedgeMesh.name = 'photo-fov-wedge';

  // --- 2. 3D optical frustum wireframe (4 rays + 4 far-frame edges + 16 origin-ring segments = 24 segments) ---
  const RING_SEGS = 16;
  const FRUSTUM_SEGS = 8 + RING_SEGS;
  const linePositions = new Float32Array(FRUSTUM_SEGS * 2 * 3);
  const lineGeo = new THREE.BufferGeometry();
  const linePosAttr = new THREE.BufferAttribute(linePositions, 3);
  linePosAttr.setUsage(THREE.DynamicDrawUsage);
  lineGeo.setAttribute('position', linePosAttr);
  const baseLineColor = new THREE.Color(0x7fdbe4);
  const lineMat = new THREE.LineBasicMaterial({
    color: baseLineColor.clone(),
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const lineSegments = new THREE.LineSegments(lineGeo, lineMat);
  lineSegments.name = 'photo-fov-frustum';

  group.add(wedgeMesh, lineSegments);

  let currentSpec: NormalizedFovCone | null = null;
  let targetOpacity = 0;
  let opacity = 0;
  let pulseRemaining = 0;
  let locked = false;
  let geometryDirty = true;
  let disposed = false;
  let lastOriginX = NaN;
  let lastOriginY = NaN;
  let lastOriginZ = NaN;
  let lastGroundY = NaN;
  const identityPt = { x: 0, z: 0 };
  const identityWorldToRender = (wx: number, wz: number) => {
    identityPt.x = wx;
    identityPt.z = wz;
    return identityPt;
  };

  function rebuildGeometry(
    spec: NormalizedFovCone,
    worldToRender: (wx: number, wz: number) => { x: number; z: number },
    groundAt: (wx: number, wz: number) => number,
  ): void {
    const baseGnd = groundAt(spec.wx, spec.wz);
    const groundY = Number.isFinite(baseGnd) ? baseGnd : 0;
    const eyeY = groundY + spec.aglM;

    const originRender = worldToRender(spec.wx, spec.wz);
    const ox = originRender.x;
    const oz = originRender.z;
    // Estimate local metric-to-render scaling for floating-origin nationwide views (copy values before reusing scratch).
    const probeX = worldToRender(spec.wx + 100, spec.wz);
    const sx = Math.abs(probeX.x - ox) > 1e-6 ? (probeX.x - ox) / 100 : 1;
    const probeZ = worldToRender(spec.wx, spec.wz + 100);
    const sz = Math.abs(probeZ.z - oz) > 1e-6 ? (probeZ.z - oz) / 100 : 1;

    const halfH = (spec.hFovDeg * 0.5) * DEG_TO_RAD;
    const halfV = (spec.vFovDeg * 0.5) * DEG_TO_RAD;
    const centerYaw = spec.bearingDeg * DEG_TO_RAD;

    // Polar grid drapes smoothly over Kyoto slopes from apex (row 0) to outer rim (row RADIAL_RINGS).
    const wedgeBaseY = groundY + 1.8;
    for (let row = 0; row < ringRows; row++) {
      const rFrac = row / RADIAL_RINGS;
      const distM = spec.rangeM * rFrac;
      const liftM = 1.8 + rFrac * 1.2;
      for (let col = 0; col < ringCols; col++) {
        const idx = (row * ringCols + col) * 3;
        if (row === 0) {
          wedgeVerts[idx] = ox;
          wedgeVerts[idx + 1] = wedgeBaseY;
          wedgeVerts[idx + 2] = oz;
          continue;
        }
        const u = (col / SECTOR_SEGMENTS) * 2 - 1;
        const yaw = centerYaw + u * halfH;
        const dxM = Math.sin(yaw) * distM;
        const dzM = -Math.cos(yaw) * distM;
        const wx = spec.wx + dxM / (sx || 1);
        const wz = spec.wz + dzM / (sz || 1);
        const rp = worldToRender(wx, wz);
        const sampleGnd = groundAt(wx, wz);
        wedgeVerts[idx] = rp.x;
        wedgeVerts[idx + 1] = (Number.isFinite(sampleGnd) ? sampleGnd : groundY) + liftM;
        wedgeVerts[idx + 2] = rp.z;
      }
    }
    wedgePosAttr.needsUpdate = true;
    wedgeGeo.computeBoundingSphere();

    // 3D Frustum pyramid (extended 45% of ground wedge reach so it reads crisply without cluttering horizon).
    const frustumDist = Math.min(spec.rangeM * 0.45, 190);
    const halfW = Math.tan(halfH) * frustumDist;
    const halfHeight = Math.tan(halfV) * frustumDist;
    const basis = computeFovBasis(spec.bearingDeg, spec.pitchDeg);

    const cornerSigns: readonly [number, number][] = [
      [-1, 1],  // top-left
      [1, 1],   // top-right
      [1, -1],  // bottom-right
      [-1, -1], // bottom-left
    ];
    const corners: [number, number, number][] = cornerSigns.map(([sxSign, sySign]) => {
      const mx = basis.fwd.x * frustumDist + basis.right.x * (halfW * sxSign) + basis.up.x * (halfHeight * sySign);
      const my = basis.fwd.y * frustumDist + basis.right.y * (halfW * sxSign) + basis.up.y * (halfHeight * sySign);
      const mz = basis.fwd.z * frustumDist + basis.right.z * (halfW * sxSign) + basis.up.z * (halfHeight * sySign);
      const rx = ox + mx;
      const rz = oz + mz;
      const cornerWx = spec.wx + mx / (sx || 1);
      const cornerWz = spec.wz + mz / (sz || 1);
      const cornerGnd = groundAt(cornerWx, cornerWz);
      const floorY = (Number.isFinite(cornerGnd) ? cornerGnd : groundY) + 1.2;
      const ry = Math.max(floorY, eyeY + my);
      return [rx, ry, rz];
    });

    let ptr = 0;
    const pushSeg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
      linePositions[ptr++] = ax;
      linePositions[ptr++] = ay;
      linePositions[ptr++] = az;
      linePositions[ptr++] = bx;
      linePositions[ptr++] = by;
      linePositions[ptr++] = bz;
    };
    // 4 rays from camera eye to frustum corners.
    for (let c = 0; c < 4; c++) {
      const [cx, cy, cz] = corners[c];
      pushSeg(ox, eyeY, oz, cx, cy, cz);
    }
    // 4 far-plane frame rectangle edges.
    for (let c = 0; c < 4; c++) {
      const a = corners[c];
      const b = corners[(c + 1) % 4];
      pushSeg(a[0], a[1], a[2], b[0], b[1], b[2]);
    }
    // Ground tripod origin ring (radius ~9 m).
    const ringR = Math.max(6, Math.min(16, spec.rangeM * 0.032));
    for (let s = 0; s < RING_SEGS; s++) {
      const a0 = (s / RING_SEGS) * Math.PI * 2;
      const a1 = ((s + 1) / RING_SEGS) * Math.PI * 2;
      pushSeg(
        ox + Math.cos(a0) * ringR,
        wedgeBaseY + 0.3,
        oz + Math.sin(a0) * ringR,
        ox + Math.cos(a1) * ringR,
        wedgeBaseY + 0.3,
        oz + Math.sin(a1) * ringR,
      );
    }
    linePosAttr.needsUpdate = true;
    lineGeo.computeBoundingSphere();

    lastOriginX = ox;
    lastOriginY = eyeY;
    lastOriginZ = oz;
    lastGroundY = groundY;
    geometryDirty = false;
  }

  return {
    group,
    get active() {
      return targetOpacity > 0 || opacity > 0.004;
    },
    get animating() {
      return Math.abs(targetOpacity - opacity) > 0.003 || pulseRemaining > 0;
    },
    get locked() {
      return locked;
    },
    get opacity() {
      return opacity;
    },
    show(input, opts) {
      if (disposed) return false;
      const norm = normalizeFovConeInput(input);
      if (!norm) return false;
      if (opts?.lock) locked = true;
      else if (opts?.lock === false) locked = false;
      currentSpec = norm;
      targetOpacity = 1;
      geometryDirty = true;
      if (opts?.pulse) pulseRemaining = 1;
      return true;
    },
    hide(forceUnlock = false) {
      if (disposed) return;
      if (locked && !forceUnlock) return;
      locked = false;
      targetOpacity = 0;
    },
    pulse() {
      if (disposed || !currentSpec) return;
      pulseRemaining = 1;
    },
    setReflectionPass(active) {
      if (disposed) return;
      wedgeMesh.visible = !active;
      lineSegments.visible = !active;
    },
    update(dt, worldToRender, groundAt, cameraRenderPos, brightnessScale = 0.90) {
      if (disposed) return false;
      const clampedDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.1, dt) : 0;
      const tau = targetOpacity > opacity ? 0.14 : 0.18;
      const alpha = clampedDt > 0 ? 1 - Math.exp(-clampedDt / tau) : 1;
      opacity += (targetOpacity - opacity) * alpha;
      if (Math.abs(targetOpacity - opacity) < 0.003) opacity = targetOpacity;

      if (pulseRemaining > 0) {
        pulseRemaining = Math.max(0, pulseRemaining - clampedDt * 1.35);
      }

      if (opacity <= 0.004 || currentSpec === null) {
        group.visible = false;
        wedgeUniforms.uOpacity.value = 0;
        wedgeUniforms.uPulse.value = 0;
        lineMat.opacity = 0;
        return false;
      }

      const w2r = worldToRender ?? identityWorldToRender;
      const gAt = groundAt ?? initialGroundAt;
      const checkOrigin = w2r(currentSpec.wx, currentSpec.wz);
      const liveGnd = gAt(currentSpec.wx, currentSpec.wz);
      const groundShifted =
        Number.isFinite(liveGnd) &&
        (!Number.isFinite(lastGroundY) || Math.abs(liveGnd - lastGroundY) > 0.5);
      if (
        geometryDirty ||
        groundShifted ||
        !Number.isFinite(lastOriginX) ||
        Math.abs(checkOrigin.x - lastOriginX) > 0.05 ||
        Math.abs(checkOrigin.z - lastOriginZ) > 0.05
      ) {
        rebuildGeometry(currentSpec, w2r, gAt);
      }

      // Smoothly fade the 3D FOV cone out when the camera flies right into the vantage apex
      // so "Match 3D Lens View" gives a crystal-clear unobstructed viewfinder.
      let nearFade = 1;
      if (cameraRenderPos && Number.isFinite(lastOriginY)) {
        const camDist = Math.hypot(
          cameraRenderPos.x - lastOriginX,
          cameraRenderPos.y - lastOriginY,
          cameraRenderPos.z - lastOriginZ,
        );
        const tNear = Math.max(0, Math.min(1, (camDist - 22) / 50));
        nearFade = tNear * tNear * (3 - 2 * tNear);
      }

      const clampedBright = Number.isFinite(brightnessScale)
        ? Math.max(0.08, Math.min(0.95, brightnessScale))
        : 0.90;
      const effectiveOpacity = opacity * nearFade;
      group.visible = effectiveOpacity > 0.004;
      wedgeUniforms.uOpacity.value = effectiveOpacity;
      wedgeUniforms.uPulse.value = pulseRemaining;
      wedgeUniforms.uBrightness.value = clampedBright;
      lineMat.color.copy(baseLineColor).multiplyScalar(clampedBright / 0.90);
      lineMat.opacity = effectiveOpacity * 0.72;
      if (group.visible) group.updateMatrixWorld(true);
      return Math.abs(targetOpacity - opacity) > 0.003 || pulseRemaining > 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      currentSpec = null;
      targetOpacity = 0;
      opacity = 0;
      pulseRemaining = 0;
      locked = false;
      group.visible = false;
      wedgeGeo.dispose();
      wedgeMat.dispose();
      lineGeo.dispose();
      lineMat.dispose();
      group.removeFromParent();
    },
  };
}
