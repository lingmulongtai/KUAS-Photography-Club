import * as THREE from 'three';

/** Resolution of the v2 low-frequency Perlin-Worley + Worley FBM shape volume. */
export const SHAPE_SIZE = 128;
/** Resolution of the v2 high-frequency Worley FBM detail erosion volume. */
export const DETAIL_SIZE = 32;

/** Slices baked per frame so even an iGPU stays comfortably under ~8 ms per frame. */
const SHAPE_SLICES_PER_FRAME = 8;
const DETAIL_SLICES_PER_FRAME = 16;

export type CloudNoisePath = 'v2-gpu' | 'legacy-48-tier' | 'legacy-48-fallback' | 'legacy-48-pending';

export interface CloudNoiseDecisionInput {
  tier: number;
  bakeFailed: boolean;
  bakeReady: boolean;
}

/**
 * Pure decision helper selecting which noise volume path v2 clouds should bind.
 * - Bake failures always fall back to the 48^3 CPU texture.
 * - Tiers 0-1 at startup skip GPU baking and stay on the 48^3 CPU texture.
 * - Once GPU 3D volumes are already baked on tier >= 2, a later adaptive drop to tier 1
 *   retains the resident GPU textures instead of stalling the main thread to generate CPU 48^3 too.
 */
export function selectCloudNoisePath(input: CloudNoiseDecisionInput): CloudNoisePath {
  if (input.bakeFailed) return 'legacy-48-fallback';
  if (input.bakeReady) return 'v2-gpu';
  if (input.tier <= 1) return 'legacy-48-tier';
  return 'legacy-48-pending';
}

/**
 * Shared tileable 3D Perlin & Worley GLSL noise primitives (SIGGRAPH 2015 HZD style).
 * Uses integer periodic wrapping and uint32 PCG hashing so all three axes tile seamlessly
 * without floating-point seam drift.
 */
const NOISE_3D_GLSL = /* glsl */ `
  uvec3 pcg3d(uvec3 v) {
    v = v * 1664525u + 1013904223u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    return v;
  }

  vec3 hash33(ivec3 cell, int period, uint seed) {
    ivec3 w = ((cell % period) + period) % period;
    uvec3 h = pcg3d(uvec3(w) + uvec3(seed, seed * 3u + 17u, seed * 7u + 31u));
    return vec3(h >> 8u) * (1.0 / 16777216.0);
  }

  vec3 grad33(ivec3 cell, int period, uint seed) {
    vec3 r = hash33(cell, period, seed) * 2.0 - 1.0;
    return normalize(r + vec3(1e-5));
  }

  /** Tileable 3D gradient Perlin noise in [0, 1]. */
  float perlin3D(vec3 uvw, int period, uint seed) {
    vec3 p = uvw * float(period);
    ivec3 i = ivec3(floor(p));
    vec3 f = fract(p);
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

    float n000 = dot(grad33(i + ivec3(0, 0, 0), period, seed), f - vec3(0.0, 0.0, 0.0));
    float n100 = dot(grad33(i + ivec3(1, 0, 0), period, seed), f - vec3(1.0, 0.0, 0.0));
    float n010 = dot(grad33(i + ivec3(0, 1, 0), period, seed), f - vec3(0.0, 1.0, 0.0));
    float n110 = dot(grad33(i + ivec3(1, 1, 0), period, seed), f - vec3(1.0, 1.0, 0.0));
    float n001 = dot(grad33(i + ivec3(0, 0, 1), period, seed), f - vec3(0.0, 0.0, 1.0));
    float n101 = dot(grad33(i + ivec3(1, 0, 1), period, seed), f - vec3(1.0, 0.0, 1.0));
    float n011 = dot(grad33(i + ivec3(0, 1, 1), period, seed), f - vec3(0.0, 1.0, 1.0));
    float n111 = dot(grad33(i + ivec3(1, 1, 1), period, seed), f - vec3(1.0, 1.0, 1.0));

    float nx00 = mix(n000, n100, u.x);
    float nx10 = mix(n010, n110, u.x);
    float nx01 = mix(n001, n101, u.x);
    float nx11 = mix(n011, n111, u.x);
    float nxy0 = mix(nx00, nx10, u.y);
    float nxy1 = mix(nx01, nx11, u.y);
    return clamp(mix(nxy0, nxy1, u.z) * 0.72 + 0.5, 0.0, 1.0);
  }

  /**
   * Tileable 3D Euclidean Worley distance F1 in [0, 1]:
   * 0 at rounded billow centers, 1 along crisp cellular crevices.
   */
  float worley3D(vec3 uvw, int period, uint seed) {
    vec3 p = uvw * float(period);
    ivec3 cell = ivec3(floor(p));
    vec3 f = fract(p);
    float minD2 = 1.0;
    for (int dz = -1; dz <= 1; ++dz) {
      for (int dy = -1; dy <= 1; ++dy) {
        for (int dx = -1; dx <= 1; ++dx) {
          ivec3 offset = ivec3(dx, dy, dz);
          vec3 jitter = 0.1 + 0.8 * hash33(cell + offset, period, seed);
          vec3 diff = vec3(offset) + jitter - f;
          minD2 = min(minD2, dot(diff, diff));
        }
      }
    }
    return clamp(sqrt(minD2), 0.0, 1.0);
  }

  float remap(float v, float lo0, float hi0, float lo1, float hi1) {
    return lo1 + (v - lo0) * (hi1 - lo1) / max(hi0 - lo0, 1e-5);
  }
`;

const BAKE_VS = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/**
 * 128^3 RGBA8 shape noise (HZD layout):
 *   R: Perlin-Worley base shape
 *   G: Worley FBM low frequency (periods 4, 8, 16) — F1 distance (0 puff center, 1 crease)
 *   B: Worley FBM mid frequency (periods 8, 16, 32)
 *   A: Worley FBM high frequency (periods 16, 32)
 */
const SHAPE_BAKE_FS = /* glsl */ `
  precision highp float;
  uniform float uSlice;
  varying vec2 vUv;
  ${NOISE_3D_GLSL}

  void main() {
    vec3 uvw = vec3(vUv, uSlice);

    // 4-octave tileable Perlin FBM
    float p = perlin3D(uvw, 4, 11u) * 0.5333
            + perlin3D(uvw, 8, 23u) * 0.2667
            + perlin3D(uvw, 16, 37u) * 0.1333
            + perlin3D(uvw, 32, 53u) * 0.0667;

    float w4 = worley3D(uvw, 4, 71u);
    float w8 = worley3D(uvw, 8, 97u);
    float w16 = worley3D(uvw, 16, 127u);
    float w32 = worley3D(uvw, 32, 157u);

    float wFbm0 = smoothstep(0.06, 0.92, w4 * 0.625 + w8 * 0.25 + w16 * 0.125);
    float wFbm1 = smoothstep(0.06, 0.92, w8 * 0.625 + w16 * 0.25 + w32 * 0.125);
    float wFbm2 = smoothstep(0.06, 0.92, w16 * 0.55 + w32 * 0.45);

    // High-contrast Perlin-Worley: Perlin macro mass carved sharply by cellular Worley crevices.
    float pBoost = clamp(p * 1.18 - 0.06, 0.0, 1.0);
    float perlinWorley = clamp(remap(pBoost, wFbm0 * 0.76, 1.0, 0.0, 1.0), 0.0, 1.0);

    gl_FragColor = vec4(perlinWorley, wFbm0, wFbm1, wFbm2);
  }
`;

/**
 * 32^3 detail erosion noise (stored in RGBA8 for universal WebGL2 FBO renderability; RGB sampled):
 *   R/G/B: inverted Worley FBM (1 puff center, 0 crease) at increasing high frequencies.
 */
const DETAIL_BAKE_FS = /* glsl */ `
  precision highp float;
  uniform float uSlice;
  varying vec2 vUv;
  ${NOISE_3D_GLSL}

  void main() {
    vec3 uvw = vec3(vUv, uSlice);

    float w4 = 1.0 - worley3D(uvw, 4, 191u);
    float w8 = 1.0 - worley3D(uvw, 8, 223u);
    float w12 = 1.0 - worley3D(uvw, 12, 257u);
    float w16 = 1.0 - worley3D(uvw, 16, 283u);

    float r = smoothstep(0.08, 0.92, w4 * 0.625 + w8 * 0.25 + w12 * 0.125);
    float g = smoothstep(0.08, 0.92, w8 * 0.625 + w12 * 0.25 + w16 * 0.125);
    float b = smoothstep(0.08, 0.92, w12 * 0.55 + w16 * 0.45);

    gl_FragColor = vec4(r, g, b, 1.0);
  }
`;

function createPlaceholder3D(): THREE.Data3DTexture {
  const data = new Uint8Array(2 * 2 * 2 * 4);
  data.fill(128);
  const tex = new THREE.Data3DTexture(data, 2, 2, 2);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.wrapR = THREE.RepeatWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createVolumeTarget(size: number): THREE.WebGL3DRenderTarget {
  const target = new THREE.WebGL3DRenderTarget(size, size, size, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  target.texture.wrapS = THREE.RepeatWrapping;
  target.texture.wrapT = THREE.RepeatWrapping;
  target.texture.wrapR = THREE.RepeatWrapping;
  return target;
}

export interface CloudNoiseV2Stats {
  path: CloudNoisePath;
  bakeWallMs: number | null;
  bakeCpuMs: number;
  bakeFrames: number;
}

/**
 * Progressive GPU baker for v2 volumetric cloud 3D noise textures (128^3 shape + 32^3 detail).
 * Spreads Z-slice renders across multiple frames to avoid frame-time spikes on iGPUs,
 * handles WebGL context restoration, and reports failure cleanly for 48^3 CPU fallback.
 */
export function createCloudNoiseV2() {
  const placeholder = createPlaceholder3D();
  let shapeTarget: THREE.WebGL3DRenderTarget | null = null;
  let detailTarget: THREE.WebGL3DRenderTarget | null = null;

  const sliceUniform = { value: 0 };
  const shapeMaterial = new THREE.ShaderMaterial({
    uniforms: { uSlice: sliceUniform },
    vertexShader: BAKE_VS,
    fragmentShader: SHAPE_BAKE_FS,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  const detailMaterial = new THREE.ShaderMaterial({
    uniforms: { uSlice: sliceUniform },
    vertexShader: BAKE_VS,
    fragmentShader: DETAIL_BAKE_FS,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });

  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), shapeMaterial);
  quad.frustumCulled = false;
  const bakeScene = new THREE.Scene();
  const bakeCamera = new THREE.Camera();
  bakeScene.add(quad);

  let shapeSlice = 0;
  let detailSlice = 0;
  let shapeChecked = false;
  let detailChecked = false;
  let bakeReady = false;
  let bakeFailed = false;
  let warnLogged = false;
  let lastLoggedPath: CloudNoisePath | null = null;
  let bakeStartWallMs: number | null = null;
  let bakeWallMs: number | null = null;
  let bakeCpuMs = 0;
  let bakeFrames = 0;

  function fail(error: unknown) {
    bakeFailed = true;
    bakeReady = false;
    shapeTarget?.dispose();
    detailTarget?.dispose();
    shapeTarget = null;
    detailTarget = null;
    if (!warnLogged) {
      warnLogged = true;
      console.warn('[clouds-v2] GPU 3D noise bake failed; falling back to 48^3 CPU noise', error);
    }
  }

  function logPath(path: CloudNoisePath, tier: number) {
    if (path === 'legacy-48-pending' || path === lastLoggedPath) return;
    lastLoggedPath = path;
    if (path === 'v2-gpu') {
      console.info(
        `[clouds-v2] noise path=v2-gpu (tier=${tier}) baked ${SHAPE_SIZE}^3 shape + ${DETAIL_SIZE}^3 detail in ` +
        `${(bakeWallMs ?? 0).toFixed(1)} ms wall (${bakeCpuMs.toFixed(1)} ms cpu, ${bakeFrames} frames)`,
      );
    } else if (path === 'legacy-48-tier') {
      console.info(`[clouds-v2] noise path=legacy-48-tier (tier=${tier}, keeping 48^3 CPU noise)`);
    } else if (path === 'legacy-48-fallback') {
      console.info(`[clouds-v2] noise path=legacy-48-fallback (tier=${tier})`);
    }
  }

  function bakeBatch(
    renderer: THREE.WebGLRenderer,
    target: THREE.WebGL3DRenderTarget,
    material: THREE.ShaderMaterial,
    size: number,
    startSlice: number,
    maxSlices: number,
    checked: boolean,
  ): { nextSlice: number; checked: boolean; ok: boolean } {
    const endSlice = Math.min(size, startSlice + maxSlices);
    quad.material = material;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.framebufferTextureLayer !== 'function') {
      fail(new Error('WebGL2 framebufferTextureLayer unavailable'));
      return { nextSlice: startSlice, checked, ok: false };
    }
    for (let z = startSlice; z < endSlice; z++) {
      sliceUniform.value = (z + 0.5) / size;
      renderer.setRenderTarget(target, z);
      if (!checked) {
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          fail(new Error(`Incomplete 3D noise framebuffer (${size}^3)`));
          return { nextSlice: z, checked: false, ok: false };
        }
        checked = true;
      }
      renderer.render(bakeScene, bakeCamera);
      if (bakeFailed) return { nextSlice: z, checked, ok: false };
    }
    return { nextSlice: endSlice, checked, ok: true };
  }

  return {
    placeholder,
    get shapeTexture(): THREE.Texture {
      return bakeReady && shapeTarget ? shapeTarget.texture : placeholder;
    },
    get detailTexture(): THREE.Texture {
      return bakeReady && detailTarget ? detailTarget.texture : placeholder;
    },
    get ready() { return bakeReady; },
    get failed() { return bakeFailed; },
    getStats(tier: number): CloudNoiseV2Stats {
      return {
        path: selectCloudNoisePath({ tier, bakeFailed, bakeReady }),
        bakeWallMs,
        bakeCpuMs,
        bakeFrames,
      };
    },
    /** Emit a single deduplicated path log when tier changes before the next step(). */
    noteTier(tier: number): CloudNoisePath {
      const path = selectCloudNoisePath({ tier, bakeFailed, bakeReady });
      logPath(path, tier);
      return path;
    },
    restored() {
      shapeTarget?.dispose();
      detailTarget?.dispose();
      shapeTarget = null;
      detailTarget = null;
      shapeSlice = 0;
      detailSlice = 0;
      shapeChecked = false;
      detailChecked = false;
      bakeReady = false;
      bakeFailed = false;
      warnLogged = false;
      lastLoggedPath = null;
      bakeStartWallMs = null;
      bakeWallMs = null;
      bakeCpuMs = 0;
      bakeFrames = 0;
    },
    /**
     * Advance progressive GPU baking by one frame budget when tier >= 2.
     * Returns the resolved noise path and whether the bound textures changed on this call.
     */
    step(renderer: THREE.WebGLRenderer, tier: number): { path: CloudNoisePath; changed: boolean } {
      const prevPath = selectCloudNoisePath({ tier, bakeFailed, bakeReady });
      if (bakeFailed || bakeReady) {
        logPath(prevPath, tier);
        return { path: prevPath, changed: false };
      }
      if (tier <= 1) {
        logPath('legacy-48-tier', tier);
        return { path: 'legacy-48-tier', changed: false };
      }

      const previousTarget = renderer.getRenderTarget();
      const previousActiveCubeFace = renderer.getActiveCubeFace?.();
      const previousActiveMipmapLevel = renderer.getActiveMipmapLevel?.();
      const previousOnError = renderer.debug.onShaderError;
      const previousCheckErrors = renderer.debug.checkShaderErrors;
      const t0 = performance.now();
      if (bakeStartWallMs === null) bakeStartWallMs = t0;

      try {
        if (!shapeTarget) shapeTarget = createVolumeTarget(SHAPE_SIZE);
        if (!detailTarget) detailTarget = createVolumeTarget(DETAIL_SIZE);

        if (!shapeChecked && previousCheckErrors !== false) {
          renderer.debug.checkShaderErrors = true;
        }
        renderer.debug.onShaderError = (...args) => {
          fail(new Error('3D cloud noise bake shader error'));
          previousOnError?.(...args);
        };

        if (shapeSlice < SHAPE_SIZE) {
          const res = bakeBatch(renderer, shapeTarget, shapeMaterial, SHAPE_SIZE, shapeSlice, SHAPE_SLICES_PER_FRAME, shapeChecked);
          shapeSlice = res.nextSlice;
          shapeChecked = res.checked;
        } else if (detailSlice < DETAIL_SIZE) {
          const res = bakeBatch(renderer, detailTarget, detailMaterial, DETAIL_SIZE, detailSlice, DETAIL_SLICES_PER_FRAME, detailChecked);
          detailSlice = res.nextSlice;
          detailChecked = res.checked;
        }

        bakeFrames++;
        bakeCpuMs += performance.now() - t0;

        if (!bakeFailed && shapeSlice >= SHAPE_SIZE && detailSlice >= DETAIL_SIZE) {
          bakeReady = true;
          bakeWallMs = performance.now() - bakeStartWallMs;
        }
      } catch (error) {
        fail(error);
      } finally {
        renderer.debug.onShaderError = previousOnError;
        renderer.debug.checkShaderErrors = previousCheckErrors;
        renderer.setRenderTarget(previousTarget, previousActiveCubeFace, previousActiveMipmapLevel);
      }

      const nextPath = selectCloudNoisePath({ tier, bakeFailed, bakeReady });
      logPath(nextPath, tier);
      return { path: nextPath, changed: nextPath !== prevPath };
    },
    dispose() {
      shapeTarget?.dispose();
      detailTarget?.dispose();
      placeholder.dispose();
      shapeMaterial.dispose();
      detailMaterial.dispose();
      quad.geometry.dispose();
    },
  };
}
