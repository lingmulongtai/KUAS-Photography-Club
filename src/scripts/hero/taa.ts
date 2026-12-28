import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Temporal Anti-Aliasing (TAA) & Temporal Super-Resolution Lite (TSR-lite) for the fused HDR pipeline.
 *
 * - Reuses `sceneTarget.depthTexture` (zero extra geometry passes, zero MRT motion buffers).
 * - Halton(2, 3) 8-sample sub-pixel projection jitter applied ONLY while rendering `sceneTarget`
 *   and restored immediately afterward (zero interference with clouds, birds, sun-rays, or 2D labels).
 * - 5-tap closest-depth dilation prevents foreground building/pole edge halos during camera orbit.
 * - 5-tap Jimenez Catmull-Rom bicubic history sampling eliminates classic bilinear TAA blur.
 * - Karis-compressed linear HDR + 3×3 YCoCg ray-AABB variance clipping (Salvi 2016) prevents
 *   night streetlamp firefly pulsing and crushes moving-vehicle/aircraft ghosting.
 * - Jitter-aware Blackman-Harris 3×3 spatial filter reconstructs crisp 1.0× output detail even
 *   when `sceneTarget` renders at 0.78–0.85× internal scale (TSR-lite).
 * - Auto-invalidates cleanly on resize, teleport (> 2000 m), FOV shift, rebase, or context loss.
 */

export type TaaMode = 'auto' | 'taa' | 'tsr' | 'off';

export const TAA_MODES: readonly TaaMode[] = ['auto', 'taa', 'tsr', 'off'] as const;

export function parseTaaMode(value: unknown): TaaMode {
  if (typeof value !== 'string') return 'auto';
  const norm = value.trim().toLowerCase();
  if (norm === 'off' || norm === '0' || norm === 'false' || norm === 'none') return 'off';
  if (norm === 'taa' || norm === '1' || norm === 'native') return 'taa';
  if (norm === 'tsr' || norm === 'upscale' || norm === 'lite') return 'tsr';
  return 'auto';
}

/**
 * Centered Halton(2, 3) 8-sample sub-pixel offsets in [-0.5, +0.5) internal pixels.
 * Index 0 is the first jittered frame; frame 0 after a reset uses (0, 0) for exact alignment.
 */
export const HALTON_2_3_8: readonly (readonly [number, number])[] = [
  [0.5 - 0.5, 1 / 3 - 0.5],
  [0.25 - 0.5, 2 / 3 - 0.5],
  [0.75 - 0.5, 1 / 9 - 0.5],
  [0.125 - 0.5, 4 / 9 - 0.5],
  [0.625 - 0.5, 7 / 9 - 0.5],
  [0.375 - 0.5, 2 / 9 - 0.5],
  [0.875 - 0.5, 5 / 9 - 0.5],
  [0.0625 - 0.5, 8 / 9 - 0.5],
] as const;

export interface TaaQualityConfig {
  enabled: boolean;
  /** Internal `sceneTarget` resolution multiplier relative to display backing buffer (0.75..1.0). */
  renderScale: number;
  /** Recommended CAS sharpening strength in `FusedFinalPass` when TAA/TSR-lite is active. */
  sharpness: number;
}

/**
 * Pure policy mapping `(mode, tier, coarse, reducedMotion)` to concrete TAA/TSR-lite parameters.
 * - `reducedMotion`: strictly off (zero sub-pixel motion on static frames).
 * - `auto`: Desktop Tier 2–4 uses native 1.0× TAA (replaces 0×/4× MSAA with full shader+edge AA);
 *   Mobile Tier 1–3 & Desktop Tier 1 use 0.80× TSR-lite (~36% fewer shaded pixels, upscaled to 1.0×);
 *   Tier 0 (emergency low-VRAM fallback) stays off so zero history targets are allocated.
 */
export function resolveTaaConfig(
  mode: TaaMode,
  tier: number,
  coarse: boolean,
  reducedMotion: boolean,
): TaaQualityConfig {
  if (reducedMotion || mode === 'off') {
    return { enabled: false, renderScale: 1.0, sharpness: 0.18 };
  }
  if (mode === 'taa') {
    return { enabled: true, renderScale: 1.0, sharpness: 0.26 };
  }
  if (mode === 'tsr') {
    return { enabled: true, renderScale: coarse ? 0.78 : 0.80, sharpness: 0.30 };
  }
  // mode === 'auto'
  if (tier <= 0) {
    return { enabled: false, renderScale: 1.0, sharpness: 0.18 };
  }
  if (coarse) {
    // Phones & tablets benefit strongly from 0.80× internal shading -> 1.0× temporal reconstruction
    return { enabled: true, renderScale: tier >= 4 ? 0.85 : 0.80, sharpness: 0.30 };
  }
  if (tier <= 1) {
    return { enabled: true, renderScale: 0.82, sharpness: 0.29 };
  }
  return { enabled: true, renderScale: 1.0, sharpness: 0.26 };
}

/**
 * Apply sub-pixel jitter `(jitterPxX, jitterPxY)` to a Three.js perspective projection matrix.
 * In OpenGL column-major projection (`e[11] = -1`), subtracting `2 * jitterPx / dim` from
 * `e[8]`/`e[9]` shifts rasterized clip NDC by `+2 * jitterPx / dim` (texture UV by `+jitterPx / dim`).
 * Returns the original `(e[8], e[9])` tuple so the caller can restore bit-identically in `finally`.
 */
export function applyProjectionJitter(
  proj: THREE.Matrix4,
  jitterPxX: number,
  jitterPxY: number,
  inWidth: number,
  inHeight: number,
): [number, number] {
  const e = proj.elements;
  const savedM20 = e[8];
  const savedM21 = e[9];
  const safeW = Math.max(1, inWidth);
  const safeH = Math.max(1, inHeight);
  e[8] = savedM20 - (2 * jitterPxX) / safeW;
  e[9] = savedM21 - (2 * jitterPxY) / safeH;
  return [savedM20, savedM21];
}

export function restoreProjectionJitter(proj: THREE.Matrix4, savedM20: number, savedM21: number): void {
  const e = proj.elements;
  e[8] = savedM20;
  e[9] = savedM21;
}

const TaaResolveShader = {
  uniforms: {
    tCurr: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    tHistory: { value: null as THREE.Texture | null },
    /** Camera-relative clip-to-prev-clip reprojection matrix: (P_prev * V_prev_rel) * (P_curr * V_curr_rel)^-1 */
    uReprojMatrix: { value: new THREE.Matrix4() },
    uInRes: { value: new THREE.Vector2(1, 1) },
    uOutRes: { value: new THREE.Vector2(1, 1) },
    /** Current frame sub-pixel jitter in internal input-texture pixels. */
    uCurrJitterPx: { value: new THREE.Vector2(0, 0) },
    /** 1.0 when renderScale < 0.995 (TSR-lite upscaling), 0.0 when 1.0× native TAA. */
    uUpscale: { value: 0 },
    /** 1.0 on frame 0 / teleport / resize / rebase to seed history cleanly with zero blend. */
    uReset: { value: 1 },
    /** 0.0 during calm orbit/idle, up to 1.0 during fast flight/drag (tightens clamp & speeds response). */
    uMotionBoost: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tCurr;
    uniform sampler2D tDepth;
    uniform sampler2D tHistory;
    uniform mat4 uReprojMatrix;
    uniform vec2 uInRes;
    uniform vec2 uOutRes;
    uniform vec2 uCurrJitterPx;
    uniform float uUpscale;
    uniform float uReset;
    uniform float uMotionBoost;
    varying vec2 vUv;

    vec3 sanitizeHDR(vec3 c) {
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) return vec3(0.0);
      return clamp(c, 0.0, 2000.0);
    }

    float max3(vec3 c) {
      return max(c.r, max(c.g, c.b));
    }

    // Max-channel Reinhard compression strictly maps every non-negative HDR RGB into [0, 1)
    // so saturated neon/blue/red emissives can never exceed 1.0 or explode karisExpand().
    vec3 karisCompress(vec3 c) {
      vec3 safe = max(c, vec3(0.0));
      return safe / (1.0 + max3(safe));
    }

    vec3 karisExpand(vec3 c) {
      vec3 safe = max(c, vec3(0.0));
      return safe / max(1.0 - min(max3(safe), 0.9995), 5e-4);
    }

    vec3 rgbToYCoCg(vec3 c) {
      float y  =  0.25 * c.r + 0.50 * c.g + 0.25 * c.b;
      float co =  0.50 * c.r - 0.50 * c.b;
      float cg = -0.25 * c.r + 0.50 * c.g - 0.25 * c.b;
      return vec3(y, co, cg);
    }

    vec3 yCoCgToRgb(vec3 c) {
      float tmp = c.x - c.z;
      return max(vec3(tmp + c.y, c.x + c.z, tmp - c.y), vec3(0.0));
    }

    // Clip history point toward neighborhood center along the ray to the AABB (Salvi 2016)
    vec3 clipAabb(vec3 aabbMin, vec3 aabbMax, vec3 hist, vec3 center) {
      vec3 pClip = 0.5 * (aabbMax + aabbMin);
      vec3 eClip = max(0.5 * (aabbMax - aabbMin), vec3(1e-5));
      vec3 vClip = hist - pClip;
      vec3 vUnit = vClip / eClip;
      vec3 aUnit = abs(vUnit);
      float maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
      if (maUnit > 1.0) {
        return pClip + vClip / maUnit;
      }
      return hist;
    }

    // Jimenez 5-tap Catmull-Rom bicubic history lookup in Karis-compressed space with 5-tap
    // envelope clamping so negative bicubic lobes never create dark/cyan ringing around bright night lamps.
    vec3 sampleHistoryCatmullRomComp(vec2 uv) {
      vec2 samplePos = uv * uOutRes;
      vec2 texPos1 = floor(samplePos - 0.5) + 0.5;
      vec2 f = samplePos - texPos1;

      vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
      vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
      vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
      vec2 w3 = f * f * (-0.5 + 0.5 * f);

      vec2 w12 = w1 + w2;
      vec2 offset12 = w2 / max(w12, vec2(1e-4));

      vec2 invRes = 1.0 / max(uOutRes, vec2(1.0));
      vec2 tc0  = clamp((texPos1 - 1.0) * invRes, vec2(0.5) * invRes, 1.0 - vec2(0.5) * invRes);
      vec2 tc3  = clamp((texPos1 + 2.0) * invRes, vec2(0.5) * invRes, 1.0 - vec2(0.5) * invRes);
      vec2 tc12 = clamp((texPos1 + offset12) * invRes, vec2(0.5) * invRes, 1.0 - vec2(0.5) * invRes);

      vec3 s0 = karisCompress(sanitizeHDR(textureLod(tHistory, vec2(tc12.x, tc0.y),  0.0).rgb));
      vec3 s1 = karisCompress(sanitizeHDR(textureLod(tHistory, vec2(tc0.x,  tc12.y), 0.0).rgb));
      vec3 s2 = karisCompress(sanitizeHDR(textureLod(tHistory, vec2(tc12.x, tc12.y), 0.0).rgb));
      vec3 s3 = karisCompress(sanitizeHDR(textureLod(tHistory, vec2(tc3.x,  tc12.y), 0.0).rgb));
      vec3 s4 = karisCompress(sanitizeHDR(textureLod(tHistory, vec2(tc12.x, tc3.y),  0.0).rgb));

      vec3 res =
        s0 * (w12.x * w0.y) +
        s1 * (w0.x  * w12.y) +
        s2 * (w12.x * w12.y) +
        s3 * (w3.x  * w12.y) +
        s4 * (w12.x * w3.y);

      float weightSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
      vec3 envMin = min(s2, min(min(s0, s1), min(s3, s4)));
      vec3 envMax = max(s2, max(max(s0, s1), max(s3, s4)));
      return clamp(res / max(weightSum, 1e-4), envMin, envMax);
    }

    void main() {
      ivec2 maxInTc = max(ivec2(uInRes) - 1, ivec2(0));
      vec2 inCoord = vUv * uInRes;
      // For TSR-lite (< 1.0x), shift sample center by +uCurrJitterPx so edges align onto the 1.0x grid
      // while jittered input texels deposit sub-pixel detail across 8 frames. For 1.0x TAA, sample exact texel center.
      vec2 sampleCoord = uUpscale > 0.5 ? (inCoord + uCurrJitterPx) : inCoord;
      ivec2 centerTc = clamp(ivec2(floor(sampleCoord)), ivec2(0), maxInTc);

      // Single 3x3 pass over tCurr computes BOTH:
      // 1) Karis-compressed YCoCg mean, std-dev & min/max envelope for bounded Salvi variance clipping
      // 2) Jitter-aware Blackman-Harris spatial sample for TSR-lite upscaling (0 extra texture taps)
      vec3 m1 = vec3(0.0);
      vec3 m2 = vec3(0.0);
      vec3 ycocgMin = vec3(1e9);
      vec3 ycocgMax = vec3(-1e9);
      float maxCompPeak = 0.0;
      vec3 currWeighted = vec3(0.0);
      float currWeightSum = 0.0;
      vec3 currCenter = vec3(0.0);
      float minSubpxD2 = 10.0;

      for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
          ivec2 tc = clamp(centerTc + ivec2(i, j), ivec2(0), maxInTc);
          vec3 raw = sanitizeHDR(texelFetch(tCurr, tc, 0).rgb);
          if (i == 0 && j == 0) currCenter = raw;

          vec3 comp = karisCompress(raw);
          maxCompPeak = max(maxCompPeak, max3(comp));
          vec3 ycocg = rgbToYCoCg(comp);
          m1 += ycocg;
          m2 += ycocg * ycocg;
          ycocgMin = min(ycocgMin, ycocg);
          ycocgMax = max(ycocgMax, ycocg);

          if (uUpscale > 0.5) {
            vec2 d = (vec2(tc) + 0.5) - sampleCoord;
            float d2 = dot(d, d);
            minSubpxD2 = min(minSubpxD2, d2);
            // Sharp Blackman-Harris-like kernel (~exp(-2.29 * d^2)) preserves crisp voxel edges
            float w = exp(-2.29 * d2);
            currWeighted += comp * w;
            currWeightSum += w;
          }
        }
      }

      if (uReset > 0.5 && uUpscale <= 0.5) {
        gl_FragColor = vec4(clamp(currCenter, 0.0, 2000.0), 1.0);
        return;
      }

      vec3 currComp = uUpscale > 0.5
        ? (currWeighted / max(currWeightSum, 1e-4))
        : karisCompress(currCenter);
      vec3 currRgb = uUpscale > 0.5 ? karisExpand(currComp) : currCenter;

      if (uReset > 0.5) {
        gl_FragColor = vec4(clamp(currRgb, 0.0, 2000.0), 1.0);
        return;
      }

      // 5-tap closest-depth dilation (center + 4 diagonal corners) prevents background-bleed halos on silhouettes
      float minDepth = texelFetch(tDepth, centerTc, 0).r;
      ivec2 bestTc = centerTc;
      ivec2 dOff[4];
      dOff[0] = ivec2(-1, -1);
      dOff[1] = ivec2( 1, -1);
      dOff[2] = ivec2(-1,  1);
      dOff[3] = ivec2( 1,  1);
      for (int k = 0; k < 4; k++) {
        ivec2 tc = clamp(centerTc + dOff[k], ivec2(0), maxInTc);
        float d = texelFetch(tDepth, tc, 0).r;
        if (d < minDepth) {
          minDepth = d;
          bestTc = tc;
        }
      }

      // Un-jitter the selected depth texel UV back onto the unjittered screen grid before reprojection,
      // then transform directly via camera-relative uReprojMatrix (single mat4 mul, zero 1/far cancellation).
      vec2 unjitteredDepthUv = (vec2(bestTc) + 0.5 - uCurrJitterPx) / max(uInRes, vec2(1.0));
      vec4 clipPos = vec4(unjitteredDepthUv * 2.0 - 1.0, minDepth * 2.0 - 1.0, 1.0);
      vec4 prevClip = uReprojMatrix * clipPos;
      if (prevClip.w <= 1e-6) {
        gl_FragColor = vec4(clamp(currRgb, 0.0, 2000.0), 1.0);
        return;
      }
      vec2 prevNdc = prevClip.xy / prevClip.w;
      vec2 prevUv = prevNdc * 0.5 + 0.5;
      // Apply the tiny delta from bestTc back to exact output pixel vUv (exact vUv when stationary)
      prevUv += (vUv - unjitteredDepthUv);

      if (any(lessThan(prevUv, vec2(0.0))) || any(greaterThan(prevUv, vec2(1.0)))) {
        gl_FragColor = vec4(clamp(currRgb, 0.0, 2000.0), 1.0);
        return;
      }

      // Sample history in Karis-compressed space with anti-ringing 5-tap Catmull-Rom, then clip in YCoCg space
      vec3 histComp = sampleHistoryCatmullRomComp(prevUv);
      vec3 histYCoCg = rgbToYCoCg(histComp);

      vec3 mu = m1 * (1.0 / 9.0);
      vec3 sigma = sqrt(max(m2 * (1.0 / 9.0) - mu * mu, vec3(0.0)));
      float screenVelPx = length((vUv - prevUv) * uOutRes);
      float velNorm = smoothstep(0.4, 12.0, screenVelPx);
      float motion = max(uMotionBoost, velNorm);

      // Tight variance box during fast flight/motion crushes ghosting; intersected with real [ycocgMin, ycocgMax]
      // so the clip box can never invent unphysical HDR energy. Calm sky preserves isolated 1-px stars cleanly.
      float gamma = mix(1.42, 0.92, motion);
      vec3 varMin = max(ycocgMin, mu - sigma * gamma);
      vec3 varMax = min(ycocgMax, mu + sigma * gamma);
      bool isSky = minDepth >= 0.99999;
      vec3 aabbMin = isSky ? mix(ycocgMin, varMin, motion) : varMin;
      vec3 aabbMax = isSky ? mix(ycocgMax, varMax, motion) : varMax;
      vec3 clippedYCoCg = clipAabb(aabbMin, aabbMax, histYCoCg, mu);
      vec3 clippedComp = yCoCgToRgb(clippedYCoCg);

      // Enforce strict max-channel bound from the 3x3 neighborhood so YCoCg corners can never exceed 0.9995
      float peakCap = min(maxCompPeak, 0.9995);
      float clippedPeak = max3(clippedComp);
      if (clippedPeak > peakCap && clippedPeak > 1e-6) {
        clippedComp *= peakCap / clippedPeak;
      }

      // Adaptive blend factor: calm 1.0x retains ~89% history (~8x SSAA); fast motion drops to ~74%.
      // Under TSR-lite, samples landing directly on an output pixel center deposit slightly stronger weight.
      float baseAlpha = mix(0.11, 0.26, motion);
      if (uUpscale > 0.5) {
        float hitWeight = mix(0.75, 1.32, exp(-2.8 * minSubpxD2));
        baseAlpha = clamp(baseAlpha * hitWeight, 0.08, 0.42);
      }

      vec3 resolvedComp = mix(clippedComp, currComp, baseAlpha);
      vec3 resolvedRgb = sanitizeHDR(karisExpand(resolvedComp));
      gl_FragColor = vec4(clamp(resolvedRgb, 0.0, 2000.0), 1.0);
    }
  `,
};

export interface TaaPassHandle {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly outputTexture: THREE.Texture | null;
  readonly enabled: boolean;
  readonly renderScale: number;
  readonly sharpness: number;
  /** Live UV offset `(+jx / inW, +jy / inH)` for unjittered passes sampling jittered `sceneTarget.depthTexture`. */
  readonly depthJitterUv: THREE.Vector2;
  /** Configure TAA/TSR-lite enablement & internal scale; disposes history buffers immediately when disabled. */
  setConfig(config: TaaQualityConfig): void;
  /** Resize output history targets to match full display backing resolution (outW × outH). */
  setSize(outW: number, outH: number): void;
  /** Mark temporal history invalid (call on teleport, rebase, view jump, resize, or context loss). */
  invalidate(): void;
  /**
   * Prepare the current frame's unjittered matrices and apply Halton(2, 3) sub-pixel jitter
   * to `camera.projectionMatrix` right before rendering `sceneTarget`.
   * Returns a restore handle — MUST call `endSceneJitter()` in `finally` immediately after `scenePass.render()`.
   */
  beginSceneJitter(camera: THREE.Camera, inW: number, inH: number): { m20: number; m21: number; applied: boolean };
  /** Restore `camera.projectionMatrix` bit-identically after `sceneTarget` render completes. */
  endSceneJitter(camera: THREE.Camera, saved: { m20: number; m21: number; applied: boolean }): void;
  /** Resolve jittered `sceneTarget` + `depthTexture` into the 1.0× HDR ping-pong history buffer. */
  resolve(
    renderer: THREE.WebGLRenderer,
    sceneTarget: THREE.WebGLRenderTarget,
    motionBoost?: number,
  ): THREE.Texture;
  getRenderTargetBytes(): number;
  getRenderTargetTextures(): THREE.Texture[];
  releaseTargets(): void;
  dispose(): void;
}

export function createTaaPass(dummyZeroTex: THREE.Texture, dummyDepthTex: THREE.Texture): TaaPassHandle {
  const uniforms = THREE.UniformsUtils.clone(TaaResolveShader.uniforms);
  uniforms.tCurr.value = dummyZeroTex;
  uniforms.tDepth.value = dummyDepthTex;
  uniforms.tHistory.value = dummyZeroTex;

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: TaaResolveShader.vertexShader,
    fragmentShader: TaaResolveShader.fragmentShader,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  material.customProgramCacheKey = () => 'post-taa-resolve-v1';
  const fsQuad = new FullScreenQuad(material);

  let enabled = false;
  let renderScale = 1.0;
  let sharpness = 0.18;
  let outW = 1;
  let outH = 1;
  let historyValid = false;
  let frameIndex = 0;
  let readIdx = 0;

  let targets: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] | null = null;

  // Scratch matrices & camera tracking (zero per-frame allocations)
  const currProj = new THREE.Matrix4();
  const prevProj = new THREE.Matrix4();
  const currViewRot = new THREE.Matrix4();
  const prevViewRot = new THREE.Matrix4();
  const prevViewRel = new THREE.Matrix4();
  const currRelVP = new THREE.Matrix4();
  const currRelInvVP = new THREE.Matrix4();
  const prevRelVP = new THREE.Matrix4();
  const reprojMatrix = new THREE.Matrix4();
  const currCamPos = new THREE.Vector3();
  const prevCamPos = new THREE.Vector3(NaN, NaN, NaN);
  const camDelta = new THREE.Vector3();
  let currFov = 45;
  let prevFov = NaN;
  let currJitterPxX = 0;
  let currJitterPxY = 0;
  let frameNeedsReset = true;
  const depthJitterUv = new THREE.Vector2(0, 0);

  const createHistoryTarget = (w: number, h: number, label: string) => {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    rt.texture.name = label;
    rt.texture.generateMipmaps = false;
    return rt;
  };

  const ensureTargets = () => {
    const w = Math.max(1, outW);
    const h = Math.max(1, outH);
    if (!targets) {
      targets = [
        createHistoryTarget(w, h, 'TAA.history0'),
        createHistoryTarget(w, h, 'TAA.history1'),
      ];
      historyValid = false;
    } else if (targets[0].width !== w || targets[0].height !== h) {
      targets[0].setSize(w, h);
      targets[1].setSize(w, h);
      historyValid = false;
    }
    return targets;
  };

  const releaseTargets = () => {
    if (targets) {
      targets[0].dispose();
      targets[1].dispose();
      targets = null;
    }
    historyValid = false;
    frameIndex = 0;
    prevCamPos.set(NaN, NaN, NaN);
    prevFov = NaN;
    depthJitterUv.set(0, 0);
    uniforms.tCurr.value = dummyZeroTex;
    uniforms.tDepth.value = dummyDepthTex;
    uniforms.tHistory.value = dummyZeroTex;
  };

  const invalidate = () => {
    historyValid = false;
    frameIndex = 0;
    prevCamPos.set(NaN, NaN, NaN);
    prevFov = NaN;
    depthJitterUv.set(0, 0);
  };

  const setConfig = (config: TaaQualityConfig) => {
    const nextEnabled = Boolean(config.enabled);
    const nextScale = nextEnabled ? Math.max(0.65, Math.min(1.0, config.renderScale)) : 1.0;
    sharpness = config.sharpness;
    if (!nextEnabled) {
      enabled = false;
      renderScale = 1.0;
      releaseTargets();
      return;
    }
    if (!enabled || Math.abs(renderScale - nextScale) > 0.005) {
      enabled = true;
      renderScale = nextScale;
      invalidate();
    }
  };

  const setSize = (w: number, h: number) => {
    const nw = Math.max(1, Math.floor(w));
    const nh = Math.max(1, Math.floor(h));
    if (nw === outW && nh === outH) return;
    outW = nw;
    outH = nh;
    if (targets) {
      targets[0].setSize(outW, outH);
      targets[1].setSize(outW, outH);
    }
    invalidate();
  };

  const beginSceneJitter = (
    camera: THREE.Camera,
    inW: number,
    inH: number,
  ): { m20: number; m21: number; applied: boolean } => {
    if (!enabled) {
      currJitterPxX = 0;
      currJitterPxY = 0;
      depthJitterUv.set(0, 0);
      frameNeedsReset = true;
      return { m20: 0, m21: 0, applied: false };
    }

    // Fallback detector for large camera teleports (> 2000 m in one frame) or FOV jumps (> 0.5 deg);
    // explicit camera cuts and floating-origin rebases also call invalidate() directly.
    camera.getWorldPosition(currCamPos);
    currFov = (camera as THREE.PerspectiveCamera).fov ?? 45;
    const jumped =
      !historyValid ||
      !Number.isFinite(prevCamPos.x) ||
      currCamPos.distanceToSquared(prevCamPos) > 2000 * 2000 ||
      !Number.isFinite(prevFov) ||
      Math.abs(currFov - prevFov) > 0.5;

    frameNeedsReset = jumped;
    if (jumped) {
      frameIndex = 0;
    }

    // Snapshot exact UNJITTERED projection & rotation-only camera view matrix (camera-relative origin -> full FP32 precision)
    currProj.copy(camera.projectionMatrix);
    currViewRot.copy(camera.matrixWorldInverse);
    currViewRot.elements[12] = 0;
    currViewRot.elements[13] = 0;
    currViewRot.elements[14] = 0;

    if (frameNeedsReset) {
      reprojMatrix.identity();
      currJitterPxX = 0;
      currJitterPxY = 0;
      depthJitterUv.set(0, 0);
      return { m20: 0, m21: 0, applied: false };
    }

    // Build camera-relative reprojection matrix:
    // p_world = p_rel + currCamPos  =>  V_prev * p_world = R_prev * p_rel + R_prev * (currCamPos - prevCamPos)
    camDelta.subVectors(currCamPos, prevCamPos);
    const pe = prevViewRot.elements;
    prevViewRel.copy(prevViewRot);
    prevViewRel.elements[12] = pe[0] * camDelta.x + pe[4] * camDelta.y + pe[8] * camDelta.z;
    prevViewRel.elements[13] = pe[1] * camDelta.x + pe[5] * camDelta.y + pe[9] * camDelta.z;
    prevViewRel.elements[14] = pe[2] * camDelta.x + pe[6] * camDelta.y + pe[10] * camDelta.z;

    currRelVP.multiplyMatrices(currProj, currViewRot);
    currRelInvVP.copy(currRelVP).invert();
    prevRelVP.multiplyMatrices(prevProj, prevViewRel);
    reprojMatrix.multiplyMatrices(prevRelVP, currRelInvVP);

    const [jx, jy] = HALTON_2_3_8[(frameIndex - 1) % HALTON_2_3_8.length];
    currJitterPxX = jx;
    currJitterPxY = jy;
    depthJitterUv.set(jx / Math.max(1, inW), jy / Math.max(1, inH));
    const [m20, m21] = applyProjectionJitter(camera.projectionMatrix, jx, jy, inW, inH);
    return { m20, m21, applied: true };
  };

  const endSceneJitter = (
    camera: THREE.Camera,
    saved: { m20: number; m21: number; applied: boolean },
  ): void => {
    if (saved.applied) {
      restoreProjectionJitter(camera.projectionMatrix, saved.m20, saved.m21);
    }
  };

  const resolve = (
    renderer: THREE.WebGLRenderer,
    sceneTarget: THREE.WebGLRenderTarget,
    motionBoost = 0,
  ): THREE.Texture => {
    if (!enabled) return sceneTarget.texture;
    const pair = ensureTargets();
    const writeIdx = 1 - readIdx;
    const readTarget = pair[readIdx];
    const writeTarget = pair[writeIdx];

    uniforms.tCurr.value = sceneTarget.texture;
    uniforms.tDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
    uniforms.tHistory.value = frameNeedsReset ? dummyZeroTex : readTarget.texture;
    (uniforms.uReprojMatrix.value as THREE.Matrix4).copy(reprojMatrix);
    (uniforms.uInRes.value as THREE.Vector2).set(Math.max(1, sceneTarget.width), Math.max(1, sceneTarget.height));
    (uniforms.uOutRes.value as THREE.Vector2).set(Math.max(1, writeTarget.width), Math.max(1, writeTarget.height));
    (uniforms.uCurrJitterPx.value as THREE.Vector2).set(currJitterPxX, currJitterPxY);
    uniforms.uUpscale.value =
      sceneTarget.width !== writeTarget.width || sceneTarget.height !== writeTarget.height ? 1.0 : 0.0;
    uniforms.uReset.value = frameNeedsReset ? 1.0 : 0.0;
    uniforms.uMotionBoost.value = Math.max(0, Math.min(1, motionBoost));

    const prevRt = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      renderer.setRenderTarget(writeTarget);
      fsQuad.render(renderer);
    } finally {
      renderer.setRenderTarget(prevRt);
      renderer.autoClear = prevAutoClear;
    }

    // Advance temporal state strictly after a successful resolve (full 8-sample Halton cycle 0..7)
    prevProj.copy(currProj);
    prevViewRot.copy(currViewRot);
    prevCamPos.copy(currCamPos);
    prevFov = currFov;
    readIdx = writeIdx;
    historyValid = true;
    frameIndex = (frameIndex % HALTON_2_3_8.length) + 1;
    return writeTarget.texture;
  };

  return {
    get mesh() {
      return (fsQuad as unknown as { _mesh: THREE.Mesh })._mesh;
    },
    material,
    get outputTexture() {
      return enabled && targets ? targets[readIdx].texture : null;
    },
    get enabled() {
      return enabled;
    },
    get renderScale() {
      return renderScale;
    },
    get sharpness() {
      return sharpness;
    },
    depthJitterUv,
    setConfig,
    setSize,
    invalidate,
    beginSceneJitter,
    endSceneJitter,
    resolve,
    getRenderTargetBytes(): number {
      if (!targets) return 0;
      return targets[0].width * targets[0].height * 8 * 2;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      if (!targets) return [];
      return [targets[0].texture, targets[1].texture];
    },
    releaseTargets,
    dispose() {
      releaseTargets();
      fsQuad.dispose();
      material.dispose();
    },
  };
}
