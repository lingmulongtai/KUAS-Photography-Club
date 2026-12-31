import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { HASH } from '../gl/shaders';
import { RAINBOW_OPTICS_GLSL } from './sky-optics-glsl.ts';
import { isLiveScene } from './task-yield';
import {
  collectWarmupEntries,
  compileWithTimeout,
  createSlicedShaderWarmup,
  LIVE_COMPILE_SAFETY_MS,
  type SlicedShaderWarmup,
  type SlicedWarmupTarget,
  type WarmupPriority,
  type WarmupProgressListener,
} from './shader-compile.ts';
import { createTaaPass, type TaaQualityConfig } from './taa.ts';

export interface CreatePostOptions {
  /** Shared sliced shader warmup instance so post and shadow share one time-sliced queue on non-KHR devices. */
  shaderWarmup?: SlicedShaderWarmup;
}

export interface PreparePassesOptions {
  warmVolAtmoMist?: boolean;
  warmVolAtmoAurora?: boolean;
  /** Warm BirdOverlayPass composite shader upfront (default true; pass false to defer post-open / bird flight). */
  includeBirdOverlay?: boolean;
  /** Warm UnrealBloomPass shaders upfront (default true; pass false to defer when opening bloom is inactive). */
  includeBloom?: boolean;
  /** Progress callback invoked as each post pass / offscreen warmup mesh finishes compiling. */
  onProgress?: WarmupProgressListener;
}

export interface PostPrepareOptions {
  priority?: WarmupPriority;
  onProgress?: WarmupProgressListener;
}

/** Structural interface for optional volumetric atmosphere (valley mist / Hokkaido aurora). */
export interface VolumetricAtmoLike {
  readonly enabled: boolean;
  readonly mode: 0 | 1; // 0 = valley mist (premul RGBA), 1 = Hokkaido aurora (additive sky RGB)
  readonly outputTexture: THREE.Texture | null;
  readonly outputRes: THREE.Vector2;
  readonly active: boolean;
  readonly warmupMeshes: readonly THREE.Mesh[];
  readonly mistWarmupMeshes?: readonly THREE.Mesh[];
  readonly auroraWarmupMeshes?: readonly THREE.Mesh[];
  setSize(w: number, h: number): void;
  setSceneDepth(depthTex: THREE.DepthTexture | null): void;
  render(renderer: THREE.WebGLRenderer): void;
}

export interface StarburstFusedLike {
  readonly active: boolean;
  readonly cityTex: THREE.Texture;
  readonly cityGain: number;
  readonly cityScale: number;
  readonly streakWeight: number;
  readonly sunVisTex: THREE.Texture;
  readonly sunActive: number;
  readonly sunUv: THREE.Vector2;
  readonly sunRot?: number;
  readonly sunDirY?: number;
  readonly sunColor?: THREE.Color;
  readonly sunRadius?: number;
  readonly sunIntensity?: number;
  readonly aspect: number;
}

export interface StarburstPostLike {
  readonly extractPass: Pass;
  readonly compositePass: Pass;
  setDepthTexture?(depth: THREE.DepthTexture | null): void;
  setSceneSources?(
    sceneTex: THREE.Texture | null,
    overlayTex: THREE.Texture | null,
    volAtmoTex?: THREE.Texture | null,
    volAtmoMode?: number,
  ): void;
  setFusedComposite?(enabled: boolean): void;
  getFusedOutputs?(): StarburstFusedLike;
}

export interface SunRaysFusedLike {
  readonly rayTex: THREE.Texture;
  readonly rayRes: THREE.Vector2;
  readonly active: boolean;
  readonly near: number;
  readonly far: number;
}

export interface SunRaysPassLike extends Pass {
  setDepthTexture?(texture: THREE.Texture | null): void;
  setFusedComposite?(enabled: boolean): void;
  getFusedOutput?(): SunRaysFusedLike;
}

export interface SunRaysPostLike {
  readonly pass: SunRaysPassLike;
  setDepthTexture?(texture: THREE.Texture | null): void;
  setFusedComposite?(enabled: boolean): void;
  getFusedOutput?(): SunRaysFusedLike;
}

function createDummyTexture(r: number, g: number, b: number, a: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function estimateRenderTargetBytes(rt: THREE.WebGLRenderTarget | null | undefined): number {
  if (!rt || rt.width <= 0 || rt.height <= 0) return 0;
  const px = rt.width * rt.height;
  const type = rt.texture.type;
  const format = rt.texture.format;
  const compBytes =
    type === THREE.FloatType ? 4 :
    type === THREE.HalfFloatType || type === THREE.UnsignedShortType || type === THREE.ShortType ? 2 : 1;
  const channels =
    format === THREE.RedFormat || format === THREE.AlphaFormat ? 1 :
    format === THREE.RGFormat ? 2 :
    format === THREE.RGBFormat ? 3 : 4;
  const colorBpp = compBytes * channels;
  const mipMult = rt.texture.generateMipmaps && (rt.width > 1 || rt.height > 1) ? 4 / 3 : 1;
  const resolvedColor = Math.round(px * colorBpp * mipMult);
  const samples = Math.max(0, rt.samples || 0);
  const depthTexBpp = rt.depthTexture
    ? (rt.depthTexture.type === THREE.UnsignedShortType ? 2 : 4)
    : 0;
  if (samples > 0) {
    const msaaColor = px * colorBpp * samples;
    const msaaDepth = rt.depthBuffer ? px * 4 * samples : 0;
    const resolvedDepth = rt.depthTexture ? px * depthTexBpp : 0;
    return msaaColor + msaaDepth + resolvedColor + resolvedDepth;
  }
  const depthBytes = rt.depthTexture ? px * depthTexBpp : (rt.depthBuffer ? px * 4 : 0);
  return resolvedColor + depthBytes;
}

/**
 * Renders depth-aware clouds into a dedicated cleared RGBA16F overlayTarget (loadOp CLEAR ->
 * zero DRAM read on TBDR GPUs). Hardware NormalBlending over (0, 0, 0, 0) stores exact
 * premultiplied (cloud.rgb * cloud.a, cloud.a) for Porter-Duff composition in FusedFinalPass.
 */
class CloudOverlayPass extends Pass {
  private readonly cloudMesh: THREE.Mesh;
  private readonly cloudScene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly getOverlayTarget: () => THREE.WebGLRenderTarget;
  private readonly onFrameStart: () => void;
  private readonly onRendered: () => void;
  private readonly clearCol = new THREE.Color();

  constructor(
    cloudMesh: THREE.Mesh,
    camera: THREE.Camera,
    getOverlayTarget: () => THREE.WebGLRenderTarget,
    onFrameStart: () => void,
    onRendered: () => void,
  ) {
    super();
    this.needsSwap = false;
    this.cloudMesh = cloudMesh;
    this.cloudScene = new THREE.Scene();
    // Match main scene light counts so Three's program cache reuses the precompiled cloud programs.
    this.cloudScene.add(cloudMesh, new THREE.DirectionalLight(0), new THREE.HemisphereLight(0, 0));
    this.camera = camera;
    this.getOverlayTarget = getOverlayTarget;
    this.onFrameStart = onFrameStart;
    this.onRendered = onRendered;
  }

  override render(renderer: THREE.WebGLRenderer) {
    this.onFrameStart();
    if (!this.cloudMesh.visible) return;
    const overlayTarget = this.getOverlayTarget();
    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    renderer.getClearColor(this.clearCol);
    const prevAlpha = renderer.getClearAlpha();
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(overlayTarget);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
      renderer.render(this.cloudScene, this.camera);
      this.onRendered();
    } finally {
      renderer.autoClear = prevAuto;
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(this.clearCol, prevAlpha);
    }
  }
}

/**
 * Renders the flying eagle + ambient flock into a private lazily-allocated MSAA HDR target AFTER
 * CloudOverlayPass, then composites with exact premultiplied alpha onto overlayTarget
 * (Porter-Duff associativity: B OVER (C OVER S) === (B OVER C) OVER S).
 */
class BirdOverlayPass extends Pass {
  private readonly birdScene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly getSamples: () => number;
  private readonly getOverlayTarget: () => THREE.WebGLRenderTarget;
  private readonly hasOverlayContent: () => boolean;
  private readonly onFrameStart: (() => void) | null;
  private readonly onRendered: () => void;
  private readonly onAfterPass: () => void;
  private readonly compositeMat: THREE.ShaderMaterial;
  private readonly compositeQuad: FullScreenQuad;
  private readonly fallbackBirdTex: THREE.DataTexture;
  private readonly clearCol = new THREE.Color();
  private group: THREE.Object3D | null = null;
  private target: THREE.WebGLRenderTarget | null = null;
  private targetSamples = -1;
  private hiddenSinceMs = 0;

  constructor(
    camera: THREE.Camera,
    getSamples: () => number,
    getOverlayTarget: () => THREE.WebGLRenderTarget,
    hasOverlayContent: () => boolean,
    onFrameStart: (() => void) | null,
    onRendered: () => void,
    onAfterPass: () => void,
  ) {
    super();
    this.needsSwap = false;
    this.birdScene = new THREE.Scene();
    // Match main scene light counts so Three's program cache reuses the precompiled bird programs.
    this.birdScene.add(new THREE.DirectionalLight(0xffffff, 1));
    this.birdScene.add(new THREE.HemisphereLight(0xffffff, 0x000000, 1));
    this.camera = camera;
    this.getSamples = getSamples;
    this.getOverlayTarget = getOverlayTarget;
    this.hasOverlayContent = hasOverlayContent;
    this.onFrameStart = onFrameStart;
    this.onRendered = onRendered;
    this.onAfterPass = onAfterPass;
    this.fallbackBirdTex = createDummyTexture(0, 0, 0, 0);
    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tBird: { value: this.fallbackBirdTex as THREE.Texture | null },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tBird;
        varying vec2 vUv;
        void main() {
          vec4 c = textureLod(tBird, vUv, 0.0);
          bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.a < 1e20
            && c.r > -1e20 && c.g > -1e20 && c.b > -1e20 && c.a > -1e20
            && !any(isnan(c));
          if (!ok || c.a <= 1e-4) discard;
          gl_FragColor = vec4(clamp(c.rgb, 0.0, 2000.0), clamp(c.a, 0.0, 1.0));
        }
      `,
      transparent: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      premultipliedAlpha: true,
      depthTest: false,
      depthWrite: false,
    });
    this.compositeMat.customProgramCacheKey = () => 'bird-overlay-composite';
    this.compositeQuad = new FullScreenQuad(this.compositeMat);
  }

  get compositeMesh(): THREE.Mesh {
    return (this.compositeQuad as unknown as { _mesh: THREE.Mesh })._mesh;
  }

  setGroup(group: THREE.Object3D | null) {
    if (this.group && this.group.parent === this.birdScene) {
      this.birdScene.remove(this.group);
    }
    this.group = group;
    if (group) this.birdScene.add(group);
    if (!group || !group.visible) {
      this.releaseTarget();
    } else {
      this.hiddenSinceMs = 0;
    }
  }

  hasVisibleGroup(): boolean {
    return Boolean(this.group && this.group.visible);
  }

  releaseTarget() {
    this.target?.dispose();
    this.target = null;
    this.targetSamples = -1;
    this.hiddenSinceMs = 0;
    this.compositeMat.uniforms.tBird.value = this.fallbackBirdTex;
  }

  getRenderTargetBytes(): number {
    return estimateRenderTargetBytes(this.target);
  }

  override render(renderer: THREE.WebGLRenderer) {
    this.onFrameStart?.();
    if (!this.group || !this.group.visible) {
      if (this.target) {
        if (!this.group) {
          this.releaseTarget();
        } else {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (this.hiddenSinceMs === 0) this.hiddenSinceMs = now;
          else if (now - this.hiddenSinceMs >= 1000) this.releaseTarget();
        }
      }
      this.onAfterPass();
      return;
    }
    this.hiddenSinceMs = 0;
    const overlayTarget = this.getOverlayTarget();
    const w = Math.max(1, overlayTarget.width);
    const h = Math.max(1, overlayTarget.height);
    const samples = this.getSamples();
    if (!this.target || this.targetSamples !== samples) {
      this.target?.dispose();
      this.targetSamples = samples;
      this.target = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        samples,
        depthBuffer: true,
        stencilBuffer: false,
        generateMipmaps: false,
      });
      this.target.texture.generateMipmaps = false;
    } else if (this.target.width !== w || this.target.height !== h) {
      this.target.setSize(w, h);
    }

    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    renderer.getClearColor(this.clearCol);
    const prevAlpha = renderer.getClearAlpha();
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, false);
      renderer.render(this.birdScene, this.camera);

      this.compositeMat.uniforms.tBird.value = this.target.texture;
      renderer.setRenderTarget(overlayTarget);
      if (!this.hasOverlayContent()) {
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, false, false);
      }
      this.compositeQuad.render(renderer);
      this.onRendered();
    } finally {
      renderer.autoClear = prevAuto;
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(this.clearCol, prevAlpha);
    }
    this.onAfterPass();
  }

  override dispose() {
    this.releaseTarget();
    this.compositeQuad.dispose();
    this.compositeMat.dispose();
    this.fallbackBirdTex.dispose();
  }
}

/** Runs optional sub-resolution volumetric atmosphere (valley mist / aurora) before starburst & bloom. */
class VolumetricAtmoPass extends Pass {
  private readonly volAtmo: VolumetricAtmoLike;
  private readonly onAfterPass: (active: boolean) => void;

  constructor(volAtmo: VolumetricAtmoLike, onAfterPass: (active: boolean) => void) {
    super();
    this.needsSwap = false;
    this.volAtmo = volAtmo;
    this.onAfterPass = onAfterPass;
  }

  override setSize(width: number, height: number) {
    this.volAtmo.setSize(width, height);
  }

  override render(renderer: THREE.WebGLRenderer) {
    if (this.volAtmo.enabled) {
      this.volAtmo.render(renderer);
    }
    const active = Boolean(this.volAtmo.enabled && this.volAtmo.active && this.volAtmo.outputTexture);
    this.onAfterPass(active);
  }
}

/**
 * Single fused final pass rendered directly to screen (`null`, NoBlending):
 * 1. Scene HDR read + NaN/Inf sanitization + perceptual luma-ratio CAS sharpening
 * 2. Shared single scene depth linearization (only when sun rays or volumetric atmosphere is active)
 * 3. Volumetric atmosphere composite (aurora additive on sky / valley mist 4-tap bilateral upsample)
 * 4. Premultiplied cloud + bird overlay composite (Porter-Duff OVER)
 * 5. Half-res bloom additive composite
 * 6. Fused Kawase city starburst + full-res analytical f/16 Sunstar
 * 7. Fused 3×3 B-spline depth-aware bilateral sun-ray upsample
 * 8. Exact Three.js AgX tone mapping + sRGB OETF
 * 9. Calibrated AgX Punchy Look in sRGB + vignette + cloud veil + wind streaks + static fine grain
 */
const FinishShader = {
  uniforms: {
    // 8 sampler budget (all inactive slots bound to 1×1 dummy textures)
    tScene: { value: null as THREE.Texture | null },
    tOverlay: { value: null as THREE.Texture | null },
    tVolAtmo: { value: null as THREE.Texture | null },
    tBloom: { value: null as THREE.Texture | null },
    tStarburst: { value: null as THREE.Texture | null },
    tSunVis: { value: null as THREE.Texture | null },
    tSunRays: { value: null as THREE.Texture | null },
    uSceneDepth: { value: null as THREE.Texture | null },

    uViewFromClip: { value: new THREE.Matrix4() },
    uExposure: { value: 1.0 },
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uGrain: { value: 0.018 },
    /** 0..1: how much of the daylight print look to apply (none at night) */
    uGrade: { value: 0 },
    /** perceptual CAS sharpening for crisp roofs, trusses, and window grids */
    uSharp: { value: 0.3 },
    /** 0..1 optical peripheral shutter motion-blur intensity during fast flight/drive (0 at tier 0 / reduced motion) */
    uWindStreaks: { value: 0 },
    /** 0..1 soft white veil when flying through volumetric clouds */
    uCloudVeil: { value: 0 },
    /** Photography Club film look preset: 0 = Natural, 1 = Silver Monochrome, 2 = 35mm Warm Film, 3 = Cinema */
    uFilmLook: { value: 0 },

    uHasOverlay: { value: 0 },
    uHasVolAtmo: { value: 0 },
    uVolAtmoMode: { value: 0 },
    uVolAtmoRes: { value: new THREE.Vector2(1, 1) },
    uHasBloom: { value: 0 },

    uHasStarburst: { value: 0 },
    uCityGain: { value: 0 },
    uSunActive: { value: 0 },
    uSunUv: { value: new THREE.Vector2(-2, -2) },
    uSunRot: { value: 0.28 },
    uSunDirY: { value: 0 },
    uSunIntensity: { value: 1.0 },
    uStarburstAspect: { value: 1.6 },

    uHasSunRays: { value: 0 },
    uRayRes: { value: new THREE.Vector2(1, 1) },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },

    uRainbow: { value: 0 },
    uRainbowCloudGain: { value: 0.45 },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunLight: { value: new THREE.Color(1, 1, 1) },
    uCameraRot: { value: new THREE.Matrix3() },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    ${HASH}
    ${RAINBOW_OPTICS_GLSL}
    uniform sampler2D tScene;
    uniform sampler2D tOverlay;
    uniform sampler2D tVolAtmo;
    uniform sampler2D tBloom;
    uniform sampler2D tStarburst;
    uniform sampler2D tSunVis;
    uniform sampler2D tSunRays;
    uniform sampler2D uSceneDepth;

    uniform mat4 uViewFromClip;
    uniform float uExposure;
    uniform float uTime;
    uniform vec2 uRes;
    uniform float uGrain;
    uniform float uGrade;
    uniform float uSharp;
    uniform float uWindStreaks;
    uniform float uCloudVeil;
    uniform float uFilmLook;

    uniform float uHasOverlay;
    uniform float uHasVolAtmo;
    uniform float uVolAtmoMode;
    uniform vec2 uVolAtmoRes;
    uniform float uHasBloom;

    uniform float uHasStarburst;
    uniform float uCityGain;
    uniform float uSunActive;
    uniform vec2 uSunUv;
    uniform float uSunRot;
    uniform float uSunDirY;
    uniform float uSunIntensity;
    uniform float uStarburstAspect;

    uniform float uHasSunRays;
    uniform vec2 uRayRes;
    uniform vec2 uDepthJitterUv;

    uniform float uRainbow;
    uniform float uRainbowCloudGain;
    uniform vec3 uSunDir;
    uniform vec3 uSunLight;
    uniform mat3 uCameraRot;
    varying vec2 vUv;

    vec3 sanitizeHDR(vec3 v) {
      bool ok = v.r < 1e20 && v.g < 1e20 && v.b < 1e20 && v.r > -1e20 && v.g > -1e20 && v.b > -1e20 && !any(isnan(v));
      return ok ? clamp(v, 0.0, 2000.0) : vec3(0.0);
    }

    vec4 sanitizeHDR4(vec4 v) {
      bool ok = v.r < 1e20 && v.g < 1e20 && v.b < 1e20 && v.a < 1e20
             && v.r > -1e20 && v.g > -1e20 && v.b > -1e20 && v.a > -1e20
             && !any(isnan(v));
      return ok ? vec4(clamp(v.rgb, 0.0, 2000.0), clamp(v.a, 0.0, 1.0)) : vec4(0.0);
    }

    float hdrLuma(vec3 col) {
      return max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0);
    }

    float perceptualLuma(float l, float exposure) {
      float le = max(l * exposure, 0.0);
      return le / (1.0 + le);
    }

    float linearDistFromRaw(vec2 uv, float raw) {
      if (raw >= 0.99999) return 1e9;
      vec4 vp = uViewFromClip * vec4(uv * 2.0 - 1.0, raw * 2.0 - 1.0, 1.0);
      return length(vp.xyz) / max(abs(vp.w), 1e-6);
    }

    vec4 bilateralVolAtmoLookup(vec2 uv, float sceneDist, float rawCenter) {
      vec2 safeRes = max(uVolAtmoRes, vec2(1.0));
      vec2 tc = uv * safeRes - 0.5;
      ivec2 b0 = ivec2(floor(tc));
      vec2 f = clamp(tc - vec2(b0), 0.0, 1.0);
      ivec2 maxCoord = max(ivec2(safeRes) - 1, ivec2(0));
      ivec2 p00 = clamp(b0, ivec2(0), maxCoord);
      ivec2 p10 = clamp(b0 + ivec2(1, 0), ivec2(0), maxCoord);
      ivec2 p01 = clamp(b0 + ivec2(0, 1), ivec2(0), maxCoord);
      ivec2 p11 = clamp(b0 + ivec2(1, 1), ivec2(0), maxCoord);

      vec2 uv00 = (vec2(p00) + 0.5) / safeRes;
      vec2 uv10 = (vec2(p10) + 0.5) / safeRes;
      vec2 uv01 = (vec2(p01) + 0.5) / safeRes;
      vec2 uv11 = (vec2(p11) + 0.5) / safeRes;

      float r00 = textureLod(uSceneDepth, clamp(uv00 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r10 = textureLod(uSceneDepth, clamp(uv10 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r01 = textureLod(uSceneDepth, clamp(uv01 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r11 = textureLod(uSceneDepth, clamp(uv11 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;

      float minR = min(rawCenter, min(min(r00, r10), min(r01, r11)));
      float maxR = max(rawCenter, max(max(r00, r10), max(r01, r11)));
      if (minR >= 0.99999 || (maxR - minR) < 1.5e-4) {
        return sanitizeHDR4(textureLod(tVolAtmo, uv, 0.0));
      }

      const float ATMO_FAR = 44000.0;
      float zFull = min(sceneDist, ATMO_FAR);
      float z00 = min(linearDistFromRaw(uv00, r00), ATMO_FAR);
      float z10 = min(linearDistFromRaw(uv10, r10), ATMO_FAR);
      float z01 = min(linearDistFromRaw(uv01, r01), ATMO_FAR);
      float z11 = min(linearDistFromRaw(uv11, r11), ATMO_FAR);

      float d00 = abs(zFull - z00) / max(max(zFull, z00), 60.0);
      float d10 = abs(zFull - z10) / max(max(zFull, z10), 60.0);
      float d01 = abs(zFull - z01) / max(max(zFull, z01), 60.0);
      float d11 = abs(zFull - z11) / max(max(zFull, z11), 60.0);

      float w00 = (1.0 - f.x) * (1.0 - f.y) * exp(-d00 * d00 * 48.0);
      float w10 = f.x * (1.0 - f.y) * exp(-d10 * d10 * 48.0);
      float w01 = (1.0 - f.x) * f.y * exp(-d01 * d01 * 48.0);
      float w11 = f.x * f.y * exp(-d11 * d11 * 48.0);
      float wSum = w00 + w10 + w01 + w11;

      vec4 c00 = sanitizeHDR4(texelFetch(tVolAtmo, p00, 0));
      vec4 c10 = sanitizeHDR4(texelFetch(tVolAtmo, p10, 0));
      vec4 c01 = sanitizeHDR4(texelFetch(tVolAtmo, p01, 0));
      vec4 c11 = sanitizeHDR4(texelFetch(tVolAtmo, p11, 0));

      if (wSum > 1e-4) {
        return (c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11) / wSum;
      }
      return sanitizeHDR4(textureLod(tVolAtmo, uv, 0.0));
    }

    vec3 skyAuroraLookup(vec2 uv) {
      vec2 safeRes = max(uVolAtmoRes, vec2(1.0));
      vec2 maxCoord = safeRes - vec2(1.0);
      vec2 fc = uv * safeRes - 0.5;
      vec2 base = floor(fc);
      vec2 f = clamp(fc - base, 0.0, 1.0);
      ivec2 p00 = ivec2(clamp(base, vec2(0.0), maxCoord));
      ivec2 p10 = ivec2(clamp(base + vec2(1.0, 0.0), vec2(0.0), maxCoord));
      ivec2 p01 = ivec2(clamp(base + vec2(0.0, 1.0), vec2(0.0), maxCoord));
      ivec2 p11 = ivec2(clamp(base + vec2(1.0, 1.0), vec2(0.0), maxCoord));
      vec2 uv00 = (vec2(p00) + 0.5) / safeRes;
      vec2 uv10 = (vec2(p10) + 0.5) / safeRes;
      vec2 uv01 = (vec2(p01) + 0.5) / safeRes;
      vec2 uv11 = (vec2(p11) + 0.5) / safeRes;
      float r00 = textureLod(uSceneDepth, clamp(uv00 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r10 = textureLod(uSceneDepth, clamp(uv10 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r01 = textureLod(uSceneDepth, clamp(uv01 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float r11 = textureLod(uSceneDepth, clamp(uv11 + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
      float minR = min(min(r00, r10), min(r01, r11));
      if (minR >= 0.99999) {
        return sanitizeHDR(textureLod(tVolAtmo, uv, 0.0).rgb);
      }
      float s00 = step(0.99999, r00);
      float s10 = step(0.99999, r10);
      float s01 = step(0.99999, r01);
      float s11 = step(0.99999, r11);
      float w00 = (1.0 - f.x) * (1.0 - f.y) * s00;
      float w10 = f.x * (1.0 - f.y) * s10;
      float w01 = (1.0 - f.x) * f.y * s01;
      float w11 = f.x * f.y * s11;
      float wSum = w00 + w10 + w01 + w11;
      if (wSum > 1e-4) {
        vec3 a00 = sanitizeHDR(texelFetch(tVolAtmo, p00, 0).rgb);
        vec3 a10 = sanitizeHDR(texelFetch(tVolAtmo, p10, 0).rgb);
        vec3 a01 = sanitizeHDR(texelFetch(tVolAtmo, p01, 0).rgb);
        vec3 a11 = sanitizeHDR(texelFetch(tVolAtmo, p11, 0).rgb);
        return (a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) / wSum;
      }
      return sanitizeHDR(textureLod(tVolAtmo, uv, 0.0).rgb);
    }

    float bsplineWeight(float d) {
      float ad = abs(d);
      return ad < 0.5 ? 0.75 - ad * ad : ad < 1.5 ? 0.5 * (1.5 - ad) * (1.5 - ad) : 0.0;
    }

    // Exact Three.js AgX Tone Mapping (Filament / Blender Rec.2020 primaries)
    const mat3 LINEAR_REC2020_TO_LINEAR_SRGB = mat3(
      vec3( 1.6605, -0.1246, -0.0182 ),
      vec3( -0.5876, 1.1329, -0.1006 ),
      vec3( -0.0728, -0.0083, 1.1187 )
    );

    const mat3 LINEAR_SRGB_TO_LINEAR_REC2020 = mat3(
      vec3( 0.6274, 0.0691, 0.0164 ),
      vec3( 0.3293, 0.9195, 0.0880 ),
      vec3( 0.0433, 0.0113, 0.8956 )
    );

    vec3 agxDefaultContrastApprox(vec3 x) {
      vec3 x2 = x * x;
      vec3 x4 = x2 * x2;
      return + 15.5 * x4 * x2
        - 40.14 * x4 * x
        + 31.96 * x4
        - 6.868 * x2 * x
        + 0.4298 * x2
        + 0.1191 * x
        - 0.00232;
    }

    vec3 agxToneMap(vec3 color, float exposure) {
      const mat3 AgXInsetMatrix = mat3(
        vec3( 0.856627153315983, 0.137318972929847, 0.11189821299995 ),
        vec3( 0.0951212405381588, 0.761241990602591, 0.0767994186031903 ),
        vec3( 0.0482516061458583, 0.101439036467562, 0.811302368396859 )
      );
      const mat3 AgXOutsetMatrix = mat3(
        vec3( 1.1271005818144368, -0.1413297634984383, -0.14132976349843826 ),
        vec3( -0.11060664309660323, 1.157823702216272, -0.11060664309660294 ),
        vec3( -0.016493938717834573, -0.016493938717834257, 1.2519364065950405 )
      );
      const float AgxMinEv = -12.47393;
      const float AgxMaxEv = 4.026069;

      color = max(color, vec3(0.0)) * exposure;
      color = LINEAR_SRGB_TO_LINEAR_REC2020 * color;
      color = AgXInsetMatrix * color;
      color = max(color, vec3(1e-10));
      color = log2(color);
      color = (color - AgxMinEv) / (AgxMaxEv - AgxMinEv);
      color = clamp(color, 0.0, 1.0);
      color = agxDefaultContrastApprox(color);
      color = AgXOutsetMatrix * color;
      color = pow(max(vec3(0.0), color), vec3(2.2));
      color = LINEAR_REC2020_TO_LINEAR_SRGB * color;
      return clamp(color, 0.0, 1.0);
    }

    vec3 srgbTransferOETF(vec3 value) {
      vec3 v = clamp(value, 0.0, 1.0);
      return mix(
        pow(v, vec3(0.41666)) * 1.055 - vec3(0.055),
        v * 12.92,
        vec3(lessThanEqual(v, vec3(0.0031308)))
      );
    }

    void main() {
      // 1. Read + sanitize scene HDR + 4 cardinal neighbors, plus perceptual luma-ratio CAS sharpening
      vec3 c = textureLod(tScene, vUv, 0.0).rgb;
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) c = vec3(0.);
      c = clamp(c, 0., 2000.);

      vec2 px = 1. / max(uRes, vec2(1.));
      vec3 n = textureLod(tScene, vUv + vec2(0., px.y), 0.0).rgb;
      vec3 s = textureLod(tScene, vUv - vec2(0., px.y), 0.0).rgb;
      vec3 e = textureLod(tScene, vUv + vec2(px.x, 0.), 0.0).rgb;
      vec3 w = textureLod(tScene, vUv - vec2(px.x, 0.), 0.0).rgb;
      vec3 around = n + s + e + w;
      bool aroundOk = around.r < 1e20 && around.g < 1e20 && around.b < 1e20 && around.r > -1e20 && around.g > -1e20 && around.b > -1e20;
      if (!aroundOk || any(isnan(around))) { n = s = e = w = c; around = c * 4.; }
      n = clamp(n, 0., 2000.);
      s = clamp(s, 0., 2000.);
      e = clamp(e, 0., 2000.);
      w = clamp(w, 0., 2000.);

      // Sample premultiplied cloud+bird overlay once so CAS attenuates under clouds and step 4 reuses it
      vec4 ov = uHasOverlay > 0.5 ? sanitizeHDR4(textureLod(tOverlay, vUv, 0.0)) : vec4(0.0);

      // Peripheral optical shutter motion factor (0 inside r < 0.22 so center sightline & eagle stay tack-sharp)
      float aspectMot = uRes.x / max(uRes.y, 1.0);
      vec2 pMot = (vUv - 0.5) * vec2(aspectMot, 1.0);
      float motionEdge = smoothstep(0.22, 0.88, length(pMot));
      float motionAmt = clamp(uWindStreaks, 0.0, 1.0) * motionEdge;

      float lC = hdrLuma(c);
      float pC = perceptualLuma(lC, uExposure);
      float pN = perceptualLuma(hdrLuma(n), uExposure);
      float pS = perceptualLuma(hdrLuma(s), uExposure);
      float pE = perceptualLuma(hdrLuma(e), uExposure);
      float pW = perceptualLuma(hdrLuma(w), uExposure);
      float pAvg = 0.25 * (pN + pS + pE + pW);
      float pMin = min(pC, min(min(pN, pS), min(pE, pW)));
      float pMax = max(pC, max(max(pN, pS), max(pE, pW)));
      float emissiveAtten = 1.0 - smoothstep(1.2, 4.5, lC * uExposure);
      float sharpAmt = uSharp * 4.0 * emissiveAtten * (1.0 - ov.a) * (1.0 - clamp(motionAmt * 1.4, 0.0, 1.0));
      float pSharp = clamp(pC + (pC - pAvg) * sharpAmt, pMin, pMax);
      float casGain = pC > 1e-4
        ? clamp((pSharp / pC) * ((1.0 - pC) / max(1.0 - pSharp, 1e-4)), 0.55, 1.75)
        : 1.0;
      vec3 hdr = c * casGain;

      // 2. Linearize scene depth ONCE when volumetric atmosphere, sun rays, rainbow, or optical motion blur need it
      float rawDepth = 1.0;
      float centerDist = 1e9;
      float centerRayDepth = 1.0;
      if (uHasSunRays > 0.5 || uHasVolAtmo > 0.5 || uRainbow > 0.004 || motionAmt > 0.002) {
        rawDepth = textureLod(uSceneDepth, clamp(vUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
        if (rawDepth < 0.99999) {
          centerDist = linearDistFromRaw(vUv, rawDepth);
          centerRayDepth = clamp(centerDist / 40000.0, 0.0, 1.0);
        }
      }

      // 2b. Photorealistic depth-aware linear-HDR peripheral optical shutter motion blur
      //     (replaces cartoon screen-edge concentration lines; runs before overlay composite so eagle stays razor-sharp)
      if (motionAmt > 0.002 && rawDepth < 0.99999) {
        // Perspective optical flow scales inversely with distance: near roofs/trees streak cleanly, far ridges gently, sky 0
        float depthParallax = mix(1.0, 0.20, smoothstep(45.0, 2200.0, centerDist));
        vec2 flowSpan = (vUv - 0.5) * (0.095 * motionAmt * depthParallax);
        if (dot(flowSpan, flowSpan) > 1e-7) {
          float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          float caShift = 0.11 * motionAmt;
          vec3 acc = hdr * 1.15;
          vec3 wSum = vec3(1.15);
          for (int i = 0; i < 8; i++) {
            // Trailing inward shutter integration stays strictly inside [0, 1] viewport (zero border clamp artifacts)
            float t = (float(i) + ign) / 8.0;
            vec2 tapUv = clamp(vUv - flowSpan * t, vec2(0.0005), vec2(0.9995));
            float tapDepth = textureLod(uSceneDepth, clamp(tapUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.0).r;
            // Prevent bright sky from bleeding onto foreground rooftops/treetops along the shutter streak
            float depthGuard = tapDepth >= 0.99999 ? 0.10 : 1.0;
            vec3 tapCol = sanitizeHDR(textureLod(tScene, tapUv, 0.0).rgb);
            float tR = max(t - caShift, 0.0);
            float tB = t + caShift;
            vec3 wRgb = vec3(
              exp(-tR * tR * 2.2),
              exp(-t * t * 2.2),
              exp(-tB * tB * 2.2)
            ) * depthGuard;
            acc += tapCol * wRgb;
            wSum += wRgb;
          }
          vec3 motionHdr = acc / max(wSum, vec3(1e-4));
          hdr = mix(hdr, motionHdr, smoothstep(0.002, 0.055, motionAmt));
        }
      }

      // 3. Composite volumetric atmosphere (aurora sky-only upsample / valley mist depth-bilateral premul OVER)
      if (uHasVolAtmo > 0.5) {
        if (uVolAtmoMode > 0.5) {
          if (rawDepth >= 0.99999) hdr += skyAuroraLookup(vUv);
        } else {
          vec4 mist = bilateralVolAtmoLookup(vUv, centerDist, rawDepth);
          // At night / pre-dawn, bright streetlamps & campus lights softly shine through the mist core
          // at the center of their multi-mip diffused bloom halos (0 effect during daylight).
          float pinBleed = smoothstep(0.28, 1.45, lC) * 0.28 * mist.a * (1.0 - uGrade);
          hdr = mist.rgb + hdr * clamp(1.0 - mist.a + pinBleed, 0.0, 1.0);
        }
      }

      // 4. Composite premultiplied cloud + bird overlay
      if (uHasOverlay > 0.5) {
        hdr = ov.rgb + hdr * (1.0 - ov.a);
      }

      // 4b. Depth-aware foreground rain-curtain rainbow (descends softly in front of distant misty hills
      //     & dark rain clouds; 5-tap depth coverage prevents TAA/MSAA ridge silhouette flicker;
      //     continuous across opaque clouds & strictly 0.0 on eagle pixels during BirdOverlayPass)
      if (uRainbow > 0.004 && uSunDir.y > 0.015) {
        vec2 dUv = clamp(vUv + uDepthJitterUv, vec2(0.0001), vec2(0.9999));
        float dN = textureLod(uSceneDepth, clamp(dUv + vec2(0.0, px.y), vec2(0.0001), vec2(0.9999)), 0.0).r;
        float dS = textureLod(uSceneDepth, clamp(dUv - vec2(0.0, px.y), vec2(0.0001), vec2(0.9999)), 0.0).r;
        float dE = textureLod(uSceneDepth, clamp(dUv + vec2(px.x, 0.0), vec2(0.0001), vec2(0.9999)), 0.0).r;
        float dW = textureLod(uSceneDepth, clamp(dUv - vec2(px.x, 0.0), vec2(0.0001), vec2(0.9999)), 0.0).r;
        float terrainCov = 0.2 * (
          step(rawDepth, 0.99998) +
          step(dN, 0.99998) + step(dS, 0.99998) +
          step(dE, 0.99998) + step(dW, 0.99998)
        );
        float fgDistMask = 0.0;
        if (terrainCov > 0.01) {
          float effDist = centerDist;
          if (rawDepth >= 0.99999) {
            float minD = min(min(dN, dS), min(dE, dW));
            effDist = linearDistFromRaw(vUv, minD);
          }
          fgDistMask = smoothstep(1100.0, 5800.0, effDist) * terrainCov;
        }
        float fgMask = mix(fgDistMask, uRainbowCloudGain, ov.a);
        if (fgMask > 0.005) {
          // Near-plane (z = -1.0) unprojection stays O(1) with full FP32 precision (zero far-plane cancellation)
          vec4 vpR = uViewFromClip * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
          vec3 vRay = vpR.xyz / max(abs(vpR.w), 1e-6);
          vec3 wDir = uCameraRot * vRay;
          float wLen2 = dot(wDir, wDir);
          if (wLen2 > 1e-8) {
            wDir *= inversesqrt(wLen2);
            hdr = applyPhysicalRainbow(hdr, wDir, uSunDir, uSunLight, uRainbow, uTime, fgMask, 0.0);
          }
        }
      }

      // 5. Add half-res bloom directly (replaces full-res blendMaterial pass)
      //    + zero-extra-tap Analog 35mm / Cinema red-orange film halation around bright highlights
      if (uHasBloom > 0.5) {
        vec3 bloomRgb = sanitizeHDR(textureLod(tBloom, vUv, 0.0).rgb);
        hdr += bloomRgb;
        if (uFilmLook > 1.5) {
          float bLuma = hdrLuma(bloomRgb);
          float halMask = smoothstep(0.08, 0.55, bLuma);
          float halGain = uFilmLook < 2.5 ? 0.34 : 0.24;
          hdr += vec3(1.0, 0.24, 0.05) * (bLuma * halMask * halGain);
        }
      }

      // 6. Add fused Starburst (Kawase city streaks + full-res analytical f/16 Sunstar)
      if (uHasStarburst > 0.5) {
        vec3 sbRgb = vec3(0.0);
        if (uCityGain > 0.001) {
          vec3 cityStar = textureLod(tStarburst, vUv, 0.0).rgb;
          bool okCity = cityStar.r < 1e20 && cityStar.g < 1e20 && cityStar.b < 1e20 && !any(isnan(cityStar));
          vec3 rawCity = okCity ? clamp(cityStar, 0.0, 12.0) : vec3(0.0);
          float cityPeak = max(rawCity.r, max(rawCity.g, rawCity.b));
          float sharpGain = cityPeak > 1e-4 ? pow(cityPeak / (cityPeak + 0.10), 0.22) : 0.0;
          vec3 scaledCity = rawCity * sharpGain * uCityGain;
          sbRgb = scaledCity / (1.0 + scaledCity * 0.28);
        }
        if (uSunActive > 0.001 && uSunDirY > -0.02) {
          vec4 probe = textureLod(tSunVis, vec2(0.5), 0.0);
          float vis = clamp(probe.a, 0.0, 1.0);
          if (vis > 0.004) {
            vec2 d = (vUv - uSunUv) * vec2(uStarburstAspect, 1.0);
            float r = length(d);
            if (r < 0.92) {
              float ang = (r > 1e-5 ? atan(d.y, d.x) : 0.0) - uSunRot;
              float golden = 1.0 - smoothstep(0.06, 0.34, uSunDirY);
              float outerFade = 1.0 - smoothstep(0.68, 0.92, r);

              // Crisp golden solar orb + molten amber edge-wrap bloom + tightened lens veiling glare (0 extra samplers)
              float coreGlow = exp(-r * 28.0) * mix(0.42, 0.72, golden);
              float edgeHalo = exp(-r * 7.8) * mix(0.18, 0.42, golden);
              float veilGlare = exp(-r * 3.8) * mix(0.035, 0.11, golden) * outerFade;

              // Restrained 8-point aperture diffraction spikes: whisper-subtle at default open aperture,
              // expanding smoothly to crisp f/16 sunstars when stopped down in Pro Viewfinder
              float spikeGain = mix(0.08, 1.0, smoothstep(1.12, 2.25, uSunIntensity));
              float c4 = abs(cos(ang * 4.0));
              float c4Sub = abs(cos((ang + 0.39269908) * 4.0));
              float sharpMain = mix(42.0, 290.0, smoothstep(0.0, 0.20, r));
              float sharpSub = mix(52.0, 320.0, smoothstep(0.0, 0.15, r));
              float mainRay = c4 > 1e-4 ? pow(max(c4, 1e-4), sharpMain) : 0.0;
              float subRay = c4Sub > 1e-4 ? pow(max(c4Sub, 1e-4), sharpSub) : 0.0;

              float lenMain = mix(0.18, 0.52, spikeGain);
              float lenSub = mix(0.10, 0.28, spikeGain);
              float fallMain = (1.0 - smoothstep(0.0, lenMain, r)) / (1.0 + r * 16.0 + r * r * 54.0);
              float fallSub = (1.0 - smoothstep(0.0, lenSub, r)) / (1.0 + r * 20.0 + r * r * 72.0);

              float prismWave = sin(r * 46.0 - 1.2);
              vec3 prismTint = vec3(
                1.0 + 0.24 * prismWave * smoothstep(0.03, 0.16, r),
                1.0 + 0.06 * sin(r * 46.0 + 0.8) * smoothstep(0.03, 0.16, r),
                1.0 - 0.20 * prismWave * smoothstep(0.03, 0.16, r)
              );

              float rayEnergy = (mainRay * fallMain * 2.25 + subRay * fallSub * 0.75) * spikeGain;

              vec3 baseHue = mix(
                max(probe.rgb, vec3(0.85, 0.80, 0.72)),
                vec3(1.0, 0.78, 0.44),
                golden * 0.62
              );
              vec3 coreCol = mix(baseHue, vec3(1.0, 0.95, 0.84), 0.52);
              vec3 veilCol = mix(baseHue, vec3(1.0, 0.66, 0.28), golden * 0.65);
              float glareScale = clamp(0.78 + 0.22 * uSunIntensity, 0.85, 1.22);
              vec3 opticalGlare = (coreCol * coreGlow + veilCol * (edgeHalo + veilGlare))
                * (vis * mix(0.95, 1.24, golden) * glareScale);
              vec3 sunSpikes = baseHue * (rayEnergy * prismTint) * (vis * mix(1.02, 1.32, golden) * uSunIntensity);
              sbRgb += clamp(opticalGlare + sunSpikes, 0.0, 14.0);
            }
          }
        }
        hdr += clamp(sbRgb, 0.0, 16.0);
      }

      // 7. Add fused SunRays (3×3 B-spline depth-aware bilateral upsample)
      if (uHasSunRays > 0.5) {
        vec2 rayCoord = vUv * uRayRes;
        ivec2 kBase = ivec2(floor(rayCoord));
        vec2 rs = fract(rayCoord) - 0.5;
        ivec2 rayMaxIdx = max(ivec2(uRayRes) - 1, ivec2(0));

        vec3 sumRgb = vec3(0.0);
        float sumW = 0.0;
        for (int j = -1; j <= 1; j++) {
          float wy = bsplineWeight(float(j) - rs.y);
          for (int i = -1; i <= 1; i++) {
            float wx = bsplineWeight(float(i) - rs.x);
            ivec2 tc = clamp(kBase + ivec2(i, j), ivec2(0), rayMaxIdx);
            vec4 tap = texelFetch(tSunRays, tc, 0);
            float rw = wx * wy * exp(-abs(tap.a - centerRayDepth) * 80.0);
            sumRgb += tap.rgb * rw;
            sumW += rw;
          }
        }
        vec3 rayRgb = sumW > 1e-4 ? sumRgb / sumW : texelFetch(tSunRays, clamp(kBase, ivec2(0), rayMaxIdx), 0).rgb;
        bool rayOk = rayRgb.r < 1e20 && rayRgb.g < 1e20 && rayRgb.b < 1e20 && rayRgb.r > -1e20 && rayRgb.g > -1e20 && rayRgb.b > -1e20;
        if (!rayOk || any(isnan(rayRgb))) rayRgb = vec3(0.0);
        hdr += clamp(rayRgb, 0.0, 16.0);
      }

      // 8. Exact Three.js AgXToneMapping + sRGBTransferOETF
      c = srgbTransferOETF(agxToneMap(hdr, uExposure));

      // 9. Single calibrated AgX Punchy Look in sRGB + micro-vignette, veil, streaks, and static grain
      float pwr = mix(1.18, 1.22, uGrade);
      c = pow(max(c, vec3(0.)), vec3(pwr));
      c = mix(c, c * c * (3. - 2. * c), .14 * uGrade);
      float l = dot(c, vec3(.2126, .7152, .0722));
      c = clamp(mix(vec3(l), c, mix(1.16, 1.28, uGrade)), 0., 1.);
      l = dot(c, vec3(.2126, .7152, .0722));
      c = clamp(c + uGrade * (vec3(-.005, .001, .008) * (1. - l) * (1. - l) + vec3(.010, .004, -.007) * l * l), 0., 1.);

      float v = 1. - smoothstep(.4, 1.25, length((vUv - .5) * vec2(1.1, 1.)));
      c *= mix(.78, 1., v);

      // 9b. Photography Club Film Looks (+0 extra passes; zero cost when uFilmLook < 0.5)
      float filmGrainScale = 1.0;
      if (uFilmLook > 0.5) {
        if (uFilmLook < 1.5) {
          // 1. Silver Monochrome (Ilford HP5 / Tri-X inspired orange-yellow filter luma + silver S-curve + selenium tone)
          float mono = clamp(dot(c, vec3(0.36, 0.52, 0.12)), 0.0, 1.0);
          mono = mix(mono, mono * mono * (3.0 - 2.0 * mono), 0.42);
          mono = clamp((mono - 0.025) * 1.06, 0.0, 1.0);
          vec3 selenium = mix(vec3(0.95, 0.96, 0.99), vec3(1.02, 0.995, 0.955), mono);
          c = clamp(vec3(mono) * selenium, 0.0, 1.0);
          c *= mix(0.86, 1.0, v);
          filmGrainScale = 2.4;
        } else if (uFilmLook < 2.5) {
          // 2. 35mm Color Film (matte shadow lift + cool jade shadows + warm cream highlights)
          float fl = clamp(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
          c = mix(c, vec3(fl), -0.06);
          c = c * 0.955 + vec3(0.024, 0.022, 0.018);
          c += vec3(-0.014, 0.011, 0.019) * (1.0 - fl) * (1.0 - fl);
          c += vec3(0.024, 0.014, -0.012) * fl * fl;
          c = clamp(c, 0.0, 1.0);
          c = clamp(mix(c, c * c * (3.0 - 2.0 * c), 0.16), 0.0, 1.0);
          c *= mix(0.88, 1.0, v);
          filmGrainScale = 1.8;
        } else {
          // 3. Cinema (deep teal shadow separation + rich amber-gold highlights + theatrical contrast)
          c = clamp(c, 0.0, 1.0);
          c = mix(c, c * c * (3.0 - 2.0 * c), 0.30);
          float cl0 = clamp(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
          c += vec3(-0.020, 0.009, 0.026) * (1.0 - cl0) * (1.0 - cl0);
          c += vec3(0.028, 0.010, -0.018) * cl0 * cl0;
          float cl = clamp(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
          c = clamp(mix(vec3(cl), c, 1.08), 0.0, 1.0);
          c *= mix(0.84, 1.0, v);
          filmGrainScale = 1.45;
        }
        l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      }
      if (uCloudVeil > .002) {
        vec2 pVeil = (vUv - .5) * vec2(uRes.x / max(uRes.y, 1.), 1.);
        float edgeVeil = smoothstep(.16, .92, length(pVeil));
        float veilAmt = clamp(uCloudVeil * (.66 + .34 * edgeVeil), 0., .54);
        // Subtle sunlit warm cream core fading to soft misty sky-blue periphery during cloud breakthrough
        float coreSun = (1. - edgeVeil) * smoothstep(.25, .85, uCloudVeil) * smoothstep(-.04, .14, uSunDirY);
        vec3 veilCol = mix(vec3(.86, .91, .97), vec3(.98, .98, 1.0), edgeVeil * .42 + .35);
        veilCol = min(veilCol + vec3(.08, .05, .01) * coreSun, vec3(1.0));
        c = mix(c, veilCol, veilAmt);
      }
      if (motionAmt > 0.002) {
        // Subtle physical wide-angle lens cos^4 peripheral falloff as FOV widens at high speed
        c *= 1.0 - 0.10 * motionAmt;
      }
      // Static fine grain: temporal screen noise must not look like unstable city lights.
      float g = hash12(vUv * uRes) - .5;
      c += g * (uGrain * filmGrainScale) * (1. - l * .7);
      gl_FragColor = vec4(c, 1.);
    }
  `,
};

class FusedFinalPass extends Pass {
  readonly material: THREE.ShaderMaterial;
  readonly uniforms: Record<string, THREE.IUniform>;
  private readonly _fsQuad: FullScreenQuad;
  private readonly syncUniforms: (renderer: THREE.WebGLRenderer, uniforms: Record<string, THREE.IUniform>) => void;

  constructor(syncUniforms: (renderer: THREE.WebGLRenderer, uniforms: Record<string, THREE.IUniform>) => void) {
    super();
    this.needsSwap = false;
    this.syncUniforms = syncUniforms;
    this.uniforms = THREE.UniformsUtils.clone(FinishShader.uniforms);
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: FinishShader.vertexShader,
      fragmentShader: FinishShader.fragmentShader,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.material.customProgramCacheKey = () => 'post-fused-final';
    this._fsQuad = new FullScreenQuad(this.material);
  }

  get mesh(): THREE.Mesh {
    return (this._fsQuad as unknown as { _mesh: THREE.Mesh })._mesh;
  }

  override render(renderer: THREE.WebGLRenderer) {
    this.syncUniforms(renderer, this.uniforms);
    renderer.setRenderTarget(null);
    this._fsQuad.render(renderer);
  }

  override dispose() {
    this._fsQuad.dispose();
    this.material.dispose();
  }
}

/**
 * Bright-pass for the bloom. Samples sceneTarget directly (plus optional overlayTarget and
 * volAtmo), sanitizing NaNs inline without a full-res sanitize blit. Each bloom texel
 * averages 4 bilinear taps across the pixels it covers so 1-px lights never blink as they move.
 */
const BrightPassShader = {
  uniforms: {
    tScene: { value: null as THREE.Texture | null },
    tDiffuse: { value: null as THREE.Texture | null },
    tOverlay: { value: null as THREE.Texture | null },
    tVolAtmo: { value: null as THREE.Texture | null },
    uDepth: { value: null as THREE.Texture | null },
    uViewFromClip: { value: new THREE.Matrix4() },
    luminosityThreshold: { value: 1 },
    /** one screen pixel, in uv */
    uTexel: { value: new THREE.Vector2(1, 1) },
    /** screen pixels across one bloom texel */
    uSpan: { value: 2 },
    /**
     * 1: a pixel over the threshold glows with all its light (the big soft glow of the sun and the
     * sky round it by day and at sunset); 0: only with the light above the threshold (at night,
     * when the threshold is low enough for every lamp and window to glow by its own brightness).
     */
    uWhole: { value: 1 },
    uHasOverlay: { value: 0 },
    uHasVolAtmo: { value: 0 },
    uVolAtmoMode: { value: 0 },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tScene;
    uniform sampler2D tOverlay;
    uniform sampler2D tVolAtmo;
    uniform sampler2D uDepth;
    uniform mat4 uViewFromClip;
    uniform float luminosityThreshold;
    uniform vec2 uTexel;
    uniform float uSpan;
    uniform float uWhole;
    uniform float uHasOverlay;
    uniform float uHasVolAtmo;
    uniform float uVolAtmoMode;
    uniform vec2 uDepthJitterUv;
    varying vec2 vUv;
    vec3 bright(vec2 uv){
      vec3 c = textureLod(tScene, uv, 0.).rgb;
      // Sanitize scene HDR inline so no NaN/Inf pixel can smear across bloom mips and black out the frame.
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) return vec3(0.);
      c = clamp(c, 0., 2000.);
      float depth = -1.;
      if (uHasVolAtmo > .5) {
        vec4 va = textureLod(tVolAtmo, uv, 0.);
        bool vaOk = va.r < 1e20 && va.g < 1e20 && va.b < 1e20 && va.a < 1e20
                 && va.r > -1e20 && va.g > -1e20 && va.b > -1e20 && va.a > -1e20
                 && !any(isnan(va));
        if (vaOk) {
          vec3 vaRgb = clamp(va.rgb, 0., 2000.);
          if (uVolAtmoMode > .5) {
            depth = textureLod(uDepth, clamp(uv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.).r;
            if (depth >= .99999) c = clamp(c + vaRgb, 0., 2000.);
          } else {
            float vaA = clamp(va.a, 0., 1.);
            // Forward Mie scattering in valley mist at night / pre-dawn: suppress flat mist self-bloom
            // (so unlit clouds never wash milky and sunrise mist never explodes into an opaque orange veil)
            // while diffusing EVERY real streetlamp, campus lamp, road & distant town behind the fog warmly.
            float nightMist = (1. - uWhole) * vaA;
            float rawL = dot(c, vec3(.2126, .7152, .0722));
            float mistScatter = smoothstep(luminosityThreshold * .65, luminosityThreshold * 2.2 + .22, rawL) * nightMist;
            vec3 scattered = min(c * vec3(1.16, .76, .34) * (mistScatter * 0.90), vec3(1.30));
            vec3 mistBloom = vaRgb * mix(.32, .55, uWhole);
            c = clamp(mistBloom + c * (1. - vaA) + scattered, 0., 2000.);
          }
        }
      }
      if (uHasOverlay > .5) {
        vec4 ov = textureLod(tOverlay, uv, 0.);
        bool ovOk = ov.r < 1e20 && ov.g < 1e20 && ov.b < 1e20 && ov.a < 1e20
                 && ov.r > -1e20 && ov.g > -1e20 && ov.b > -1e20 && ov.a > -1e20
                 && !any(isnan(ov));
        if (ovOk) {
          float ovA = clamp(ov.a, 0., 1.);
          c = clamp(clamp(ov.rgb, 0., 2000.) + c * (1. - ovA), 0., 2000.);
        }
      }
      float l = dot(c, vec3(.2126, .7152, .0722));
      float t = luminosityThreshold, k = t * .6 + 1e-4;
      float soft = clamp(l - t + k, 0., 2. * k);
      soft = soft * soft / (4. * k);
      float part = max(soft, l - t) / max(l, 1e-4);
      // Soft knee on the daylight/twilight bloom ramp avoids a 0.01 luminance cliff
      // that otherwise strobes across dawn clouds, horizon glow, and city lights (06:00-07:00).
      float whole = smoothstep(max(0., t - .18), t + .32, l);
      float halo = mix(part, whole, uWhole);
      if (uWhole < 1. && halo > 0.) {
        if (depth < 0.) depth = textureLod(uDepth, clamp(uv + uDepthJitterUv, vec2(0.0001), vec2(0.9999)), 0.).r;
        vec4 view = uViewFromClip * vec4(uv*2.-1., depth*2.-1., 1.);
        float distanceM = length(view.xyz) / max(abs(view.w), 1e-6);
        float nightGain = mix(.22, 1., smoothstep(150., 1050., distanceM));
        halo *= mix(nightGain, 1., uWhole);
      }
      return c * halo;
    }
    void main(){
      vec2 o = uTexel * uSpan * .25;
      vec3 c = bright(vUv + vec2(-o.x, -o.y)) + bright(vUv + vec2(o.x, -o.y))
             + bright(vUv + vec2(-o.x, o.y)) + bright(vUv + vec2(o.x, o.y));
      gl_FragColor = vec4(c * .25, 1.);
    }
  `,
};

/**
 * Fused HDR pipeline: the scene renders into a multisampled half-float target (4× MSAA),
 * clouds/birds render into a single cleared overlayTarget, sub-res atmosphere/starburst/bloom/sun-rays
 * run directly from those sources, and FusedFinalPass composites everything + AgX tone mapping +
 * sRGB OETF + finish directly to the default framebuffer in a single full-resolution pass.
 */
export function createPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  samples = 4,
  cloudOverlay?: THREE.Mesh,
  sunRays?: SunRaysPassLike | SunRaysPostLike,
  starburst?: StarburstPostLike,
  volAtmo?: VolumetricAtmoLike,
  sharedWarmupOrOptions?: SlicedShaderWarmup | CreatePostOptions,
) {
  renderer.toneMapping = THREE.AgXToneMapping;
  const maxSamples = Math.max(0, renderer.capabilities?.maxSamples ?? 4);
  let currentSamples = Math.max(0, Math.min(maxSamples, Math.round(samples)));
  let sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    samples: currentSamples,
    resolveDepthBuffer: true,
    storeMultisampledDepthBuffer: false,
    depthTexture: new THREE.DepthTexture(1, 1),
    generateMipmaps: false,
  });
  sceneTarget.texture.generateMipmaps = false;
  // Lazily allocated only while CloudOverlayPass or BirdOverlayPass actually renders into it.
  let overlayTarget: THREE.WebGLRenderTarget | null = null;
  let overlayIdleSinceMs = 0;
  const dummyZeroTex = createDummyTexture(0, 0, 0, 0);
  const dummyDepthTex = createDummyTexture(255, 255, 255, 255);
  const taa = createTaaPass(dummyZeroTex, dummyDepthTex);
  let displayW = 1;
  let displayH = 1;

  const effectiveSceneSamples = () => (taa.enabled ? 0 : currentSamples);
  const activeSceneTexture = () => (taa.enabled && taa.outputTexture ? taa.outputTexture : sceneTarget.texture);

  const rebuildSceneTargetIfNeeded = (
    onDepthTextureChange?: (depth: THREE.DepthTexture | null) => void,
  ) => {
    const wantW = Math.max(1, Math.round(displayW * (taa.enabled ? taa.renderScale : 1)));
    const wantH = Math.max(1, Math.round(displayH * (taa.enabled ? taa.renderScale : 1)));
    const wantSamples = effectiveSceneSamples();
    if (sceneTarget.samples !== wantSamples) {
      const prev = sceneTarget;
      const next = new THREE.WebGLRenderTarget(wantW, wantH, {
        type: THREE.HalfFloatType,
        samples: wantSamples,
        resolveDepthBuffer: true,
        storeMultisampledDepthBuffer: false,
        depthTexture: new THREE.DepthTexture(wantW, wantH),
        generateMipmaps: false,
      });
      next.texture.generateMipmaps = false;
      sceneTarget = next;
      rebindSceneTextures();
      onDepthTextureChange?.(next.depthTexture);
      prev.depthTexture?.dispose();
      prev.dispose();
    } else if (sceneTarget.width !== wantW || sceneTarget.height !== wantH) {
      sceneTarget.setSize(wantW, wantH);
    }
  };

  const sunRaysPass: SunRaysPassLike | undefined =
    sunRays && 'pass' in sunRays ? sunRays.pass : sunRays;
  const sunRaysFused =
    sunRays && typeof sunRays.setFusedComposite === 'function'
      ? sunRays
      : sunRaysPass && typeof sunRaysPass.setFusedComposite === 'function'
        ? sunRaysPass
        : undefined;

  const scenePass = new RenderPass(scene, camera);

  // Keep EffectComposer's redundant ping-pong render targets pinned at 1×1 (~50 MB VRAM saved).
  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
  }));
  composer.setSize = (w: number, h: number) => {
    const internal = composer as unknown as { _width: number; _height: number; _pixelRatio: number };
    internal._width = w;
    internal._height = h;
    const effectiveW = Math.max(1, Math.round(w * internal._pixelRatio));
    const effectiveH = Math.max(1, Math.round(h * internal._pixelRatio));
    for (const pass of composer.passes) {
      pass.setSize(effectiveW, effectiveH);
    }
  };

  let hasOverlay = false;
  let volAtmoActive = false;
  let bloomActive = false;
  let activeBloomMips = 5;

  const ensureOverlayTarget = () => {
    const w = Math.max(1, displayW);
    const h = Math.max(1, displayH);
    if (!overlayTarget) {
      overlayTarget = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false,
      });
      overlayTarget.texture.generateMipmaps = false;
    } else if (overlayTarget.width !== w || overlayTarget.height !== h) {
      overlayTarget.setSize(w, h);
    }
    overlayIdleSinceMs = 0;
    return overlayTarget;
  };

  const resetFrameFlags = () => {
    hasOverlay = false;
    volAtmoActive = false;
    bloomActive = false;
  };

  const syncPreExtractSources = () => {
    starburst?.setSceneSources?.(
      activeSceneTexture(),
      hasOverlay && overlayTarget ? overlayTarget.texture : null,
      volAtmoActive && volAtmo?.outputTexture ? volAtmo.outputTexture : null,
      volAtmo?.mode ?? 0,
    );
  };

  // Wire fused composite mode on starburst & sunRays so full-res intermediate composites are skipped.
  starburst?.setFusedComposite?.(true);
  starburst?.setSceneSources?.(sceneTarget.texture, null, null, 0);
  sunRaysFused?.setFusedComposite?.(true);
  volAtmo?.setSceneDepth(sceneTarget.depthTexture);

  // 1. Cloud overlay into cleared overlayTarget (zero DRAM read on TBDR)
  if (cloudOverlay) {
    composer.addPass(
      new CloudOverlayPass(
        cloudOverlay,
        camera,
        ensureOverlayTarget,
        resetFrameFlags,
        () => { hasOverlay = true; },
      ),
    );
  }

  // 2. Bird overlay composited onto overlayTarget with exact premultiplied alpha
  const birdOverlayPass = new BirdOverlayPass(
    camera,
    () => currentSamples,
    ensureOverlayTarget,
    () => hasOverlay,
    cloudOverlay ? null : resetFrameFlags,
    () => { hasOverlay = true; },
    () => { if (!volAtmo) syncPreExtractSources(); },
  );
  composer.addPass(birdOverlayPass);

  // 3. Optional volumetric atmosphere (valley mist / aurora) before starburst & bloom
  if (volAtmo) {
    composer.addPass(
      new VolumetricAtmoPass(volAtmo, (active) => {
        volAtmoActive = active;
        syncPreExtractSources();
      }),
    );
  }

  // 4. Extract sharp pinpoint HDR peaks & live sun occlusion BEFORE UnrealBloomPass blurs them.
  if (starburst) composer.addPass(starburst.extractPass);

  // 5. Diet UnrealBloomPass: zero-draw skip at strength<=0.001, tier mip scaling (3|4|5), no full-res blend pass.
  const bloom = new UnrealBloomPass(new THREE.Vector2(2, 2), 0.7, 0.5, 0.85);
  const bright = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.clone(BrightPassShader.uniforms),
    vertexShader: BrightPassShader.vertexShader,
    fragmentShader: BrightPassShader.fragmentShader,
    depthTest: false,
    depthWrite: false,
  });
  bright.customProgramCacheKey = () => 'bloom-bright-pass';
  bright.uniforms.tScene.value = sceneTarget.texture;
  bright.uniforms.tDiffuse.value = sceneTarget.texture;
  bright.uniforms.tOverlay.value = dummyZeroTex;
  bright.uniforms.tVolAtmo.value = dummyZeroTex;
  bright.uniforms.uDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
  bright.uniforms.uDepthJitterUv.value = taa.depthJitterUv;
  bright.uniforms.uViewFromClip.value = camera.projectionMatrixInverse;
  bloom.materialHighPassFilter.dispose();
  bloom.materialHighPassFilter = bright;
  bloom.highPassUniforms = bright.uniforms;

  // Track active mip-level allocations so unused higher-index mip pairs (e.g. mips 3-4 on Tier 0-2)
  // are never allocated or are disposed immediately when bloomMips shrinks.
  const bloomMipAllocated = new Array<boolean>(bloom.nMips).fill(false);
  let bloomBrightAllocated = false;
  bloom.renderTargetBright.dispose();
  for (let i = 0; i < bloom.nMips; i++) {
    bloom.renderTargetsHorizontal[i].dispose();
    bloom.renderTargetsVertical[i].dispose();
    bloom.compositeMaterial.uniforms[`blurTexture${i + 1}`].value = dummyZeroTex;
  }

  const createBloomMipTarget = (w: number, h: number, name: string) => {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    rt.texture.name = name;
    rt.texture.generateMipmaps = false;
    return rt;
  };

  const releaseAllBloomTargets = () => {
    if (bloomBrightAllocated) {
      bloom.renderTargetBright.dispose();
      bloomBrightAllocated = false;
    }
    for (let i = 0; i < bloom.nMips; i++) {
      bloom.compositeMaterial.uniforms[`blurTexture${i + 1}`].value = dummyZeroTex;
      if (bloomMipAllocated[i]) {
        bloom.renderTargetsHorizontal[i].dispose();
        bloom.renderTargetsVertical[i].dispose();
        bloomMipAllocated[i] = false;
      }
    }
  };

  const disposeUnusedBloomMips = (mips: number) => {
    for (let i = mips; i < bloom.nMips; i++) {
      bloom.compositeMaterial.uniforms[`blurTexture${i + 1}`].value = dummyZeroTex;
      if (bloomMipAllocated[i]) {
        bloom.renderTargetsHorizontal[i].dispose();
        bloom.renderTargetsVertical[i].dispose();
        bloomMipAllocated[i] = false;
      }
    }
  };

  // The glow is sized in CSS pixels, not device pixels: on a phone or a Retina screen the blur
  // would otherwise cover half or a third of the area and the lights barely glow, and it would
  // shrink again whenever the frame rate guard lowers the resolution.
  let cssWidth = 1;
  let cssHeight = 1;
  let lastDpr = 0;
  let bloomMaxWidth = 1280;
  const syncBloomTargets = (w: number, h: number) => {
    const safeW = Math.max(1, w);
    const safeH = Math.max(1, h);
    const bw = Math.max(2, Math.min(cssWidth, bloomMaxWidth));
    const bh = Math.max(
      2,
      Math.min(cssHeight, Math.max(1, Math.round(bloomMaxWidth * cssHeight / Math.max(1, cssWidth)))),
    );
    const mips = Math.max(3, Math.min(bloom.nMips, activeBloomMips));
    let resx = Math.max(1, Math.round(bw / 2));
    let resy = Math.max(1, Math.round(bh / 2));

    if (!bloomBrightAllocated) {
      bloom.renderTargetBright = createBloomMipTarget(resx, resy, 'UnrealBloomPass.bright');
      bloomBrightAllocated = true;
    } else if (bloom.renderTargetBright.width !== resx || bloom.renderTargetBright.height !== resy) {
      bloom.renderTargetBright.setSize(resx, resy);
    }

    for (let i = 0; i < bloom.nMips; i++) {
      const uniformKey = `blurTexture${i + 1}`;
      if (i < mips) {
        if (!bloomMipAllocated[i]) {
          bloom.renderTargetsHorizontal[i] = createBloomMipTarget(resx, resy, `UnrealBloomPass.h${i}`);
          bloom.renderTargetsVertical[i] = createBloomMipTarget(resx, resy, `UnrealBloomPass.v${i}`);
          bloom.compositeMaterial.uniforms[uniformKey].value = bloom.renderTargetsVertical[i].texture;
          bloomMipAllocated[i] = true;
        } else if (
          bloom.renderTargetsHorizontal[i].width !== resx ||
          bloom.renderTargetsHorizontal[i].height !== resy
        ) {
          bloom.renderTargetsHorizontal[i].setSize(resx, resy);
          bloom.renderTargetsVertical[i].setSize(resx, resy);
        }
        bloom.separableBlurMaterials[i].uniforms['invSize'].value.set(1 / resx, 1 / resy);
      } else {
        bloom.compositeMaterial.uniforms[uniformKey].value = dummyZeroTex;
        if (bloomMipAllocated[i]) {
          bloom.renderTargetsHorizontal[i].dispose();
          bloom.renderTargetsVertical[i].dispose();
          bloomMipAllocated[i] = false;
        }
      }
      resx = Math.max(1, Math.round(resx / 2));
      resy = Math.max(1, Math.round(resy / 2));
    }

    bright.uniforms.uTexel.value.set(1 / safeW, 1 / safeH);
    bright.uniforms.uSpan.value = safeW / Math.max(1, Math.round(bw / 2));
  };
  bloom.setSize = (w: number, h: number) => {
    syncBloomTargets(w, h);
  };

  // Bloom targets have no mipmaps. Explicit level-zero sampling keeps ANGLE from
  // estimating undefined gradients inside the separable blur's filter loop.
  // Also unify all 5 mip-level blur shaders into a single WebGLProgram driven by uKernelPairs
  // so devices without KHR_parallel_shader_compile link 1 blur program instead of 5.
  const maxBloomPairs = bloom.separableBlurMaterials.reduce((max, mat) => {
    const n = Number(mat.defines?.KERNEL_PAIRS ?? mat.uniforms.gaussianOffsets?.value?.length ?? 1);
    return Math.max(max, Number.isFinite(n) && n > 0 ? Math.round(n) : 1);
  }, 1);
  for (const material of bloom.separableBlurMaterials) {
    const offsets = Array.isArray(material.uniforms.gaussianOffsets?.value)
      ? (material.uniforms.gaussianOffsets.value as number[]).slice()
      : [];
    const weights = Array.isArray(material.uniforms.gaussianWeights?.value)
      ? (material.uniforms.gaussianWeights.value as number[]).slice()
      : [];
    const ownPairs = Number(material.defines?.KERNEL_PAIRS ?? offsets.length) || 1;
    while (offsets.length < maxBloomPairs) offsets.push(0);
    while (weights.length < maxBloomPairs) weights.push(0);
    material.uniforms.gaussianOffsets.value = offsets;
    material.uniforms.gaussianWeights.value = weights;
    material.uniforms.uKernelPairs = { value: ownPairs };
    if (material.uniforms.colorTexture) {
      material.uniforms.colorTexture.value = dummyZeroTex;
    }
    material.defines = { ...material.defines, KERNEL_PAIRS: maxBloomPairs };
    material.fragmentShader = material.fragmentShader
      .replace(
        /uniform float gaussianWeights\[KERNEL_PAIRS\];/,
        'uniform float gaussianWeights[KERNEL_PAIRS];\n\t\t\t\tuniform int uKernelPairs;',
      )
      .replace(
        /for\s*\(\s*int i = 0;\s*i < KERNEL_PAIRS;\s*i\s*\+\+\s*\)\s*\{/,
        'for ( int i = 0; i < KERNEL_PAIRS; i ++ ) {\n\t\t\t\t\tif ( i >= uKernelPairs ) break;',
      )
      .replace(
        /texture2D\( colorTexture, (vUv(?: [+-] uvOffset)?) \)/g,
        'textureLod( colorTexture, $1, 0.0 )',
      );
    material.customProgramCacheKey = () => 'bloom-separable-blur';
    material.needsUpdate = true;
  }

  // Patch compositeMaterial once for tier mip scaling (uActiveMips = 3..5) and weight renormalization.
  bloom.compositeMaterial.uniforms.uActiveMips = { value: activeBloomMips };
  bloom.compositeMaterial.uniforms.uMipRenorm = { value: 1.0 };
  bloom.compositeMaterial.fragmentShader = /* glsl */ `
    varying vec2 vUv;

    uniform sampler2D blurTexture1;
    uniform sampler2D blurTexture2;
    uniform sampler2D blurTexture3;
    uniform sampler2D blurTexture4;
    uniform sampler2D blurTexture5;
    uniform float bloomStrength;
    uniform float bloomRadius;
    uniform float bloomFactors[NUM_MIPS];
    uniform vec3 bloomTintColors[NUM_MIPS];
    uniform int uActiveMips;
    uniform float uMipRenorm;

    float lerpBloomFactor( const in float factor ) {
      float mirrorFactor = 1.2 - factor;
      return mix( factor, mirrorFactor, bloomRadius );
    }

    void main() {
      vec3 acc =
        lerpBloomFactor( bloomFactors[ 0 ] ) * bloomTintColors[ 0 ] * textureLod( blurTexture1, vUv, 0.0 ).rgb +
        lerpBloomFactor( bloomFactors[ 1 ] ) * bloomTintColors[ 1 ] * textureLod( blurTexture2, vUv, 0.0 ).rgb +
        lerpBloomFactor( bloomFactors[ 2 ] ) * bloomTintColors[ 2 ] * textureLod( blurTexture3, vUv, 0.0 ).rgb;
      if ( uActiveMips > 3 ) {
        acc += lerpBloomFactor( bloomFactors[ 3 ] ) * bloomTintColors[ 3 ] * textureLod( blurTexture4, vUv, 0.0 ).rgb;
      }
      if ( uActiveMips > 4 ) {
        acc += lerpBloomFactor( bloomFactors[ 4 ] ) * bloomTintColors[ 4 ] * textureLod( blurTexture5, vUv, 0.0 ).rgb;
      }
      // 3.0 for backwards compatibility with previous alpha-based intensity
      vec3 bloom = 3.0 * bloomStrength * uMipRenorm * acc;
      float bloomAlpha = max( bloom.r, max( bloom.g, bloom.b ) );
      gl_FragColor = vec4( bloom, bloomAlpha );
    }
  `;
  bloom.compositeMaterial.customProgramCacheKey = () => 'bloom-composite';
  bloom.compositeMaterial.needsUpdate = true;

  const bloomDirX = new THREE.Vector2(1, 0);
  const bloomDirY = new THREE.Vector2(0, 1);
  const bloomInternals = bloom as unknown as {
    _oldClearColor: THREE.Color;
    _oldClearAlpha: number;
    _fsQuad: FullScreenQuad;
  };
  bloom.render = (
    r: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    _readBuffer: THREE.WebGLRenderTarget,
    _deltaTime?: number,
    maskActive?: boolean,
  ) => {
    if (bloom.strength <= 0.001) {
      bloomActive = false;
      return;
    }
    const mips = Math.max(3, Math.min(bloom.nMips, activeBloomMips));
    if (!bloomBrightAllocated || !bloomMipAllocated[mips - 1]) {
      syncBloomTargets(displayW, displayH);
    }
    bloomActive = true;
    r.getClearColor(bloomInternals._oldClearColor);
    bloomInternals._oldClearAlpha = r.getClearAlpha();
    const oldAutoClear = r.autoClear;
    r.autoClear = false;
    r.setClearColor(bloom.clearColor, 0);
    if (maskActive) r.state.buffers.stencil.setTest(false);
    try {
      // 1. Extract bright areas directly from activeSceneTexture (TAA-resolved HDR when enabled) + overlay + volAtmo
      const resolvedTex = activeSceneTexture();
      bright.uniforms.tScene.value = resolvedTex;
      bright.uniforms.tDiffuse.value = resolvedTex;
      bright.uniforms.tOverlay.value = hasOverlay && overlayTarget ? overlayTarget.texture : dummyZeroTex;
      bright.uniforms.uHasOverlay.value = hasOverlay && overlayTarget ? 1.0 : 0.0;
      bright.uniforms.tVolAtmo.value = volAtmoActive && volAtmo?.outputTexture ? volAtmo.outputTexture : dummyZeroTex;
      bright.uniforms.uHasVolAtmo.value = volAtmoActive ? 1.0 : 0.0;
      bright.uniforms.uVolAtmoMode.value = volAtmo?.mode ?? 0;
      bright.uniforms.uDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
      bright.uniforms.luminosityThreshold.value = bloom.threshold;
      bloomInternals._fsQuad.material = bloom.materialHighPassFilter;
      r.setRenderTarget(bloom.renderTargetBright);
      r.clear(true, false, false);
      bloomInternals._fsQuad.render(r);

      // 2. Separable blur over active mip levels only (3 | 4 | 5)
      let inputRenderTarget = bloom.renderTargetBright;
      for (let i = 0; i < mips; i++) {
        const blurMat = bloom.separableBlurMaterials[i];
        bloomInternals._fsQuad.material = blurMat;

        blurMat.uniforms['colorTexture'].value = inputRenderTarget.texture;
        blurMat.uniforms['direction'].value = bloomDirX;
        r.setRenderTarget(bloom.renderTargetsHorizontal[i]);
        r.clear(true, false, false);
        bloomInternals._fsQuad.render(r);

        blurMat.uniforms['colorTexture'].value = bloom.renderTargetsHorizontal[i].texture;
        blurMat.uniforms['direction'].value = bloomDirY;
        r.setRenderTarget(bloom.renderTargetsVertical[i]);
        r.clear(true, false, false);
        bloomInternals._fsQuad.render(r);

        inputRenderTarget = bloom.renderTargetsVertical[i];
      }

      // 3. Composite active mips into half-res renderTargetsHorizontal[0]; FusedFinalPass adds it to HDR directly.
      const factors = bloom.compositeMaterial.uniforms['bloomFactors'].value as number[];
      const rad = bloom.radius;
      let sumAll = 0;
      let sumAct = 0;
      for (let i = 0; i < bloom.nMips; i++) {
        const f = factors[i];
        const w = f + (1.2 - 2 * f) * rad;
        sumAll += w;
        if (i < mips) sumAct += w;
      }
      bloom.compositeMaterial.uniforms['bloomStrength'].value = bloom.strength;
      bloom.compositeMaterial.uniforms['bloomRadius'].value = rad;
      bloom.compositeMaterial.uniforms['bloomTintColors'].value = bloom.bloomTintColors;
      bloom.compositeMaterial.uniforms['uActiveMips'].value = mips;
      // Attenuate mip renormalization at night (uWhole -> 0) so pinpoint streetlamps/beacons on
      // Tier 0-1 (3 mips) do not double in core intensity, while keeping wide sunset/daylight bloom balanced.
      const rawRenorm = mips >= bloom.nMips ? 1.0 : sumAll / Math.max(sumAct, 1e-4);
      const wideShare = Math.max(0, Math.min(1, bright.uniforms.uWhole.value));
      bloom.compositeMaterial.uniforms['uMipRenorm'].value = 1.0 + (rawRenorm - 1.0) * (0.25 + 0.75 * wideShare);

      bloomInternals._fsQuad.material = bloom.compositeMaterial;
      r.setRenderTarget(bloom.renderTargetsHorizontal[0]);
      r.clear(true, false, false);
      bloomInternals._fsQuad.render(r);
    } finally {
      if (maskActive) r.state.buffers.stencil.setTest(true);
      r.setClearColor(bloomInternals._oldClearColor, bloomInternals._oldClearAlpha);
      r.autoClear = oldAutoClear;
    }
  };
  composer.addPass(bloom);

  // 6. Sub-res volumetric sun rays (fused composite skips its full-res draw)
  if (sunRaysPass) composer.addPass(sunRaysPass);

  // 7. Single fused final pass: CAS + volAtmo + overlay + bloom + starburst + sunRays + AgX + sRGB + finish
  const fusedFinalPass = new FusedFinalPass((r, u) => {
    u.tScene.value = activeSceneTexture();
    u.uSceneDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
    (u.uViewFromClip.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
    (u.uCameraRot.value as THREE.Matrix3).setFromMatrix4(camera.matrixWorld);
    u.uRainbowCloudGain.value = birdOverlayPass.hasVisibleGroup() ? 0.0 : 0.45;
    u.uExposure.value = Number.isFinite(r.toneMappingExposure) ? r.toneMappingExposure : 1.0;

    u.tOverlay.value = hasOverlay && overlayTarget ? overlayTarget.texture : dummyZeroTex;
    u.uHasOverlay.value = hasOverlay && overlayTarget ? 1.0 : 0.0;

    const vaReady = volAtmoActive && Boolean(volAtmo?.outputTexture);
    u.tVolAtmo.value = vaReady ? volAtmo!.outputTexture! : dummyZeroTex;
    u.uHasVolAtmo.value = vaReady ? 1.0 : 0.0;
    u.uVolAtmoMode.value = volAtmo?.mode ?? 0;
    if (vaReady && volAtmo) (u.uVolAtmoRes.value as THREE.Vector2).copy(volAtmo.outputRes);
    else (u.uVolAtmoRes.value as THREE.Vector2).set(1, 1);

    u.tBloom.value = bloomActive && bloomMipAllocated[0] ? bloom.renderTargetsHorizontal[0].texture : dummyZeroTex;
    u.uHasBloom.value = bloomActive && bloomMipAllocated[0] ? 1.0 : 0.0;

    const sbOut = starburst?.getFusedOutputs?.();
    if (sbOut && sbOut.active) {
      u.uHasStarburst.value = 1.0;
      u.tStarburst.value = sbOut.cityTex;
      u.uCityGain.value = sbOut.cityGain;
      u.tSunVis.value = sbOut.sunVisTex;
      u.uSunActive.value = sbOut.sunActive;
      (u.uSunUv.value as THREE.Vector2).copy(sbOut.sunUv);
      u.uSunRot.value = sbOut.sunRot ?? 0.28;
      u.uSunDirY.value = sbOut.sunDirY ?? 0;
      u.uSunIntensity.value = sbOut.sunIntensity ?? 1.0;
      u.uStarburstAspect.value = sbOut.aspect;
    } else {
      u.uHasStarburst.value = 0.0;
      u.tStarburst.value = dummyZeroTex;
      u.uCityGain.value = 0.0;
      u.tSunVis.value = dummyZeroTex;
      u.uSunActive.value = 0.0;
    }

    const rayOut = sunRaysFused?.getFusedOutput?.();
    if (rayOut && rayOut.active) {
      u.uHasSunRays.value = 1.0;
      u.tSunRays.value = rayOut.rayTex;
      (u.uRayRes.value as THREE.Vector2).copy(rayOut.rayRes);
    } else {
      u.uHasSunRays.value = 0.0;
      u.tSunRays.value = dummyZeroTex;
      (u.uRayRes.value as THREE.Vector2).set(1, 1);
    }
  });
  // Bind valid dummy textures to all 8 sampler slots upfront so warmup never sees unbound samplers.
  fusedFinalPass.uniforms.tScene.value = sceneTarget.texture;
  fusedFinalPass.uniforms.tOverlay.value = dummyZeroTex;
  fusedFinalPass.uniforms.tVolAtmo.value = dummyZeroTex;
  fusedFinalPass.uniforms.tBloom.value = dummyZeroTex;
  fusedFinalPass.uniforms.tStarburst.value = dummyZeroTex;
  fusedFinalPass.uniforms.tSunVis.value = dummyZeroTex;
  fusedFinalPass.uniforms.tSunRays.value = dummyZeroTex;
  fusedFinalPass.uniforms.uSceneDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
  fusedFinalPass.uniforms.uDepthJitterUv.value = taa.depthJitterUv;
  composer.addPass(fusedFinalPass);

  const renderScene = (motionBoost = 0) => {
    // Always resolve depth when TAA, depth-aware clouds, birds, volumetric atmosphere, starburst sun probe, sun rays, or nocturnal bright-pass read sceneTarget.depthTexture.
    const needsDepth =
      taa.enabled ||
      Boolean(cloudOverlay) ||
      Boolean(sunRaysPass) ||
      Boolean(starburst) ||
      Boolean(volAtmo && volAtmo.enabled) ||
      birdOverlayPass.hasVisibleGroup() ||
      fusedFinalPass.uniforms.uRainbow.value > 0.004 ||
      bright.uniforms.uWhole.value < 1;
    sceneTarget.resolveDepthBuffer = needsDepth;
    sceneTarget.storeMultisampledDepthBuffer = false;
    const previous = renderer.getRenderTarget();
    const savedJitter = taa.beginSceneJitter(camera, sceneTarget.width, sceneTarget.height);
    try {
      scenePass.render(renderer, sceneTarget, sceneTarget, 0, false);
    } finally {
      taa.endSceneJitter(camera, savedJitter);
      renderer.setRenderTarget(previous);
    }
    if (taa.enabled) {
      taa.resolve(renderer, sceneTarget, motionBoost);
    }
  };

  const releaseOverlayTarget = () => {
    if (!overlayTarget) return;
    overlayTarget.dispose();
    overlayTarget = null;
    overlayIdleSinceMs = 0;
    bright.uniforms.tOverlay.value = dummyZeroTex;
    fusedFinalPass.uniforms.tOverlay.value = dummyZeroTex;
  };

  const compose = (time: number) => {
    fusedFinalPass.uniforms.uTime.value = time;
    resetFrameFlags();
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { composer.render(); }
    finally { renderer.autoClear = autoClear; }
    if (hasOverlay) {
      overlayIdleSinceMs = 0;
    } else if (overlayTarget) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (overlayIdleSinceMs === 0) overlayIdleSinceMs = now;
      else if (now - overlayIdleSinceMs >= 1000) releaseOverlayTarget();
    }
  };

  const providedWarmup =
    sharedWarmupOrOptions && 'enqueue' in sharedWarmupOrOptions
      ? sharedWarmupOrOptions
      : sharedWarmupOrOptions?.shaderWarmup;
  const ownsWarmup = !providedWarmup;
  const slicedWarmup = providedWarmup ?? createSlicedShaderWarmup(renderer);
  let sceneWarmupTarget: THREE.WebGLRenderTarget | null = null;
  let sceneWarmupSamples = -1;
  let postWarmupTarget: THREE.WebGLRenderTarget | null = null;
  let birdOverlayPrepared: Promise<void> | null = null;

  const getSceneWarmupTarget = (): THREE.WebGLRenderTarget => {
    const samplesNow = effectiveSceneSamples();
    if (!sceneWarmupTarget || sceneWarmupSamples !== samplesNow) {
      sceneWarmupTarget?.dispose();
      sceneWarmupSamples = samplesNow;
      sceneWarmupTarget = new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        samples: samplesNow,
        depthBuffer: true,
        stencilBuffer: false,
      });
    }
    return sceneWarmupTarget;
  };
  const getPostWarmupTarget = (): THREE.WebGLRenderTarget => {
    if (!postWarmupTarget) {
      postWarmupTarget = new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        stencilBuffer: false,
      });
    }
    return postWarmupTarget;
  };
  const sceneWarmupDomain: SlicedWarmupTarget = {
    get tag() {
      return `hdr-scene-s${effectiveSceneSamples()}`;
    },
    getRenderTarget: getSceneWarmupTarget,
  };
  const postWarmupDomain: SlicedWarmupTarget = {
    tag: 'hdr-post',
    getRenderTarget: getPostWarmupTarget,
  };
  const screenWarmupDomain: SlicedWarmupTarget = {
    tag: 'screen-post',
    getRenderTarget: () => null,
  };

  const handleContextLost = () => {
    sceneWarmupTarget?.dispose();
    sceneWarmupTarget = null;
    sceneWarmupSamples = -1;
    postWarmupTarget?.dispose();
    postWarmupTarget = null;
    birdOverlayPrepared = null;
    birdOverlayPass.releaseTarget();
    taa.releaseTargets();
    releaseOverlayTarget();
    releaseAllBloomTargets();
    resetFrameFlags();
  };
  renderer.domElement?.addEventListener?.('webglcontextlost', handleContextLost);

  const rebindSceneTextures = () => {
    const resolvedTex = activeSceneTexture();
    bright.uniforms.tScene.value = resolvedTex;
    bright.uniforms.tDiffuse.value = resolvedTex;
    bright.uniforms.uDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
    fusedFinalPass.uniforms.tScene.value = resolvedTex;
    fusedFinalPass.uniforms.uSceneDepth.value = sceneTarget.depthTexture ?? dummyDepthTex;
    volAtmo?.setSceneDepth(sceneTarget.depthTexture);
    if (sunRays && 'setDepthTexture' in sunRays) {
      sunRays.setDepthTexture?.(sceneTarget.depthTexture);
    } else {
      sunRaysPass?.setDepthTexture?.(sceneTarget.depthTexture);
    }
    starburst?.setDepthTexture?.(sceneTarget.depthTexture);
    starburst?.setSceneSources?.(
      resolvedTex,
      hasOverlay && overlayTarget ? overlayTarget.texture : null,
      volAtmoActive && volAtmo?.outputTexture ? volAtmo.outputTexture : null,
      volAtmo?.mode ?? 0,
    );
  };

  const compileScreenMesh = (
    mesh: THREE.Object3D,
    target: THREE.WebGLRenderTarget | null,
    orthoCam: THREE.Camera,
    emptyScene: THREE.Scene,
    onItemProgress?: WarmupProgressListener,
  ): Promise<unknown> => {
    if (renderer.extensions.has('KHR_parallel_shader_compile')) {
      const previous = renderer.getRenderTarget();
      let compiled: Promise<unknown>;
      try {
        renderer.setRenderTarget(target);
        compiled = renderer.compileAsync(mesh, orthoCam, emptyScene);
      } finally {
        renderer.setRenderTarget(previous);
      }
      return compileWithTimeout(() => compiled, renderer.getContext(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000);
    }
    return slicedWarmup.enqueue(mesh, {
      camera: orthoCam,
      targetScene: emptyScene,
      target: target === null ? screenWarmupDomain : postWarmupDomain,
      priority: 'high',
      onProgress: onItemProgress,
    });
  };

  const compileScreenBatch = (
    items: readonly { mesh: THREE.Object3D; target: THREE.WebGLRenderTarget | null }[],
    onProgress?: WarmupProgressListener,
  ): Promise<void> => {
    if (!items.length) return Promise.resolve();
    const emptyScene = new THREE.Scene();
    const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const weights = onProgress
      ? items.map(({ mesh }) => Math.max(1, collectWarmupEntries(mesh).length))
      : null;
    const total = weights ? weights.reduce((acc, w) => acc + w, 0) : 0;
    let done = 0;

    const jobs = items.map(({ mesh, target }, idx) => {
      if (!onProgress || !weights) {
        return compileScreenMesh(mesh, target, orthoCam, emptyScene);
      }
      const weight = weights[idx];
      let itemDone = 0;
      return compileScreenMesh(mesh, target, orthoCam, emptyScene, (jobDone) => {
        const clamped = Math.min(weight, jobDone);
        const delta = clamped - itemDone;
        if (delta > 0) {
          itemDone = clamped;
          done = Math.min(total, done + delta);
          onProgress(done, total);
        }
      }).then(() => {
        const remaining = weight - itemDone;
        if (remaining > 0) {
          itemDone = weight;
          done = Math.min(total, done + remaining);
          onProgress(done, total);
        }
      });
    });

    return Promise.all(jobs).then(() => undefined);
  };

  const createBloomWarmupBatch = () => {
    const fsQuadSample = new FullScreenQuad(bright);
    const fsGeo = (fsQuadSample as unknown as { _mesh: THREE.Mesh })._mesh.geometry;
    const bloomMats: THREE.Material[] = [
      bloom.materialHighPassFilter,
      ...(bloom.separableBlurMaterials.length ? [bloom.separableBlurMaterials[0]] : []),
      bloom.compositeMaterial,
    ];
    const meshes = bloomMats.map((mat) => new THREE.Mesh(fsGeo, mat));
    return { meshes, dispose: () => fsQuadSample.dispose() };
  };

  return {
    composer,
    bloom,
    /** Underlying sliced shader warmup scheduler (shared when provided to `createPost`). */
    shaderWarmup: slicedWarmup,
    get depthTexture() { return sceneTarget.depthTexture; },
    get width() { return displayW; },
    get height() { return displayH; },
    get sceneWidth() { return sceneTarget.width; },
    get sceneHeight() { return sceneTarget.height; },
    get samples() { return effectiveSceneSamples(); },
    get taaEnabled() { return taa.enabled; },
    get taaScale() { return taa.renderScale; },
    get depthJitterUv() { return taa.depthJitterUv; },
    get bloomMips() { return activeBloomMips; },
    get bloomActive() { return bloomActive; },
    getRenderTargetBytes(): number {
      let bytes = estimateRenderTargetBytes(sceneTarget);
      bytes += taa.getRenderTargetBytes();
      bytes += estimateRenderTargetBytes(overlayTarget);
      bytes += birdOverlayPass.getRenderTargetBytes();
      if (bloomBrightAllocated) bytes += estimateRenderTargetBytes(bloom.renderTargetBright);
      for (let i = 0; i < bloom.nMips; i++) {
        if (bloomMipAllocated[i]) {
          bytes += estimateRenderTargetBytes(bloom.renderTargetsHorizontal[i]);
          bytes += estimateRenderTargetBytes(bloom.renderTargetsVertical[i]);
        }
      }
      bytes += estimateRenderTargetBytes(composer.renderTarget1);
      bytes += estimateRenderTargetBytes(composer.renderTarget2);
      bytes += estimateRenderTargetBytes(sceneWarmupTarget);
      bytes += estimateRenderTargetBytes(postWarmupTarget);
      return bytes;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      const out: THREE.Texture[] = [sceneTarget.texture, ...taa.getRenderTargetTextures()];
      if (sceneTarget.depthTexture) out.push(sceneTarget.depthTexture);
      if (overlayTarget) out.push(overlayTarget.texture);
      return out;
    },
    setTaa(
      config: TaaQualityConfig,
      onDepthTextureChange?: (depth: THREE.DepthTexture | null) => void,
    ) {
      taa.setConfig(config);
      fusedFinalPass.uniforms.uSharp.value = taa.sharpness;
      if (displayW > 1 && displayH > 1) {
        taa.setSize(displayW, displayH);
      }
      rebuildSceneTargetIfNeeded(onDepthTextureChange);
      rebindSceneTextures();
    },
    invalidateTaa() {
      taa.invalidate();
    },
    setQuality(options: {
      samples?: number;
      bloomMaxWidth?: number;
      bloomMips?: number;
      taa?: TaaQualityConfig;
      onDepthTextureChange?: (depth: THREE.DepthTexture | null) => void;
    }) {
      let needSceneRebuild = false;
      if (typeof options.samples === 'number' && Number.isFinite(options.samples)) {
        const nextSamples = Math.max(0, Math.min(maxSamples, Math.round(options.samples)));
        if (nextSamples !== currentSamples) {
          currentSamples = nextSamples;
          needSceneRebuild = true;
        }
      }
      if (options.taa) {
        taa.setConfig(options.taa);
        fusedFinalPass.uniforms.uSharp.value = taa.sharpness;
        if (displayW > 1 && displayH > 1) {
          taa.setSize(displayW, displayH);
        }
        needSceneRebuild = true;
      }
      if (needSceneRebuild) {
        rebuildSceneTargetIfNeeded(options.onDepthTextureChange);
        rebindSceneTextures();
      }
      if (typeof options.bloomMaxWidth === 'number' && Number.isFinite(options.bloomMaxWidth)) {
        const nextBloom = Math.max(320, Math.min(1600, Math.round(options.bloomMaxWidth)));
        if (nextBloom !== bloomMaxWidth) {
          bloomMaxWidth = nextBloom;
          if (cssWidth > 1 && cssHeight > 1) bloom.setSize(displayW, displayH);
        }
      }
      if (typeof options.bloomMips === 'number' && Number.isFinite(options.bloomMips)) {
        const nextMips = Math.max(3, Math.min(bloom.nMips, Math.round(options.bloomMips)));
        if (nextMips !== activeBloomMips) {
          activeBloomMips = nextMips;
          bloom.compositeMaterial.uniforms.uActiveMips.value = activeBloomMips;
          if (cssWidth > 1 && cssHeight > 1) {
            syncBloomTargets(displayW, displayH);
          } else {
            disposeUnusedBloomMips(activeBloomMips);
          }
        }
      }
    },
    getBirdOverlayWarmupMesh(): THREE.Mesh {
      return birdOverlayPass.compositeMesh;
    },
    prepareBirdOverlay(onProgress?: WarmupProgressListener): Promise<void> {
      if (birdOverlayPrepared && !onProgress) return birdOverlayPrepared;
      const job = compileScreenBatch(
        [{ mesh: birdOverlayPass.compositeMesh, target: composer.writeBuffer }],
        onProgress,
      );
      if (!birdOverlayPrepared) {
        const tracked = job.catch((err) => {
          if (birdOverlayPrepared === tracked) birdOverlayPrepared = null;
          throw err;
        });
        birdOverlayPrepared = tracked;
        return tracked;
      }
      return job;
    },
    prepareBloomPasses(onProgress?: WarmupProgressListener): Promise<void> {
      const bloomBatch = createBloomWarmupBatch();
      const hdrTarget = composer.writeBuffer;
      return compileScreenBatch(
        bloomBatch.meshes.map((mesh) => ({ mesh, target: hdrTarget })),
        onProgress,
      ).finally(() => bloomBatch.dispose());
    },
    preparePasses(
      extraOffscreenMeshes: THREE.Object3D[] = [],
      options?: PreparePassesOptions,
    ): Promise<void> {
      const includeBirdOverlay = options?.includeBirdOverlay ?? true;
      const includeBloom = options?.includeBloom ?? true;
      const bloomBatch = includeBloom ? createBloomWarmupBatch() : null;
      const hdrTarget = composer.writeBuffer;
      const offscreenMeshes: THREE.Object3D[] = [];
      const seen = new Set<THREE.Object3D>();
      const pushOffscreen = (m: THREE.Object3D) => {
        if (!seen.has(m)) {
          seen.add(m);
          offscreenMeshes.push(m);
        }
      };

      pushOffscreen(taa.mesh);
      if (includeBirdOverlay) pushOffscreen(birdOverlayPass.compositeMesh);
      if (bloomBatch) {
        for (const m of bloomBatch.meshes) pushOffscreen(m);
      }
      for (const extra of extraOffscreenMeshes) pushOffscreen(extra);
      if (volAtmo) {
        const warmMist = options?.warmVolAtmoMist ?? true;
        const warmAurora = options?.warmVolAtmoAurora ?? true;
        if (volAtmo.mistWarmupMeshes && volAtmo.auroraWarmupMeshes) {
          if (warmMist) for (const m of volAtmo.mistWarmupMeshes) pushOffscreen(m);
          if (warmAurora) for (const m of volAtmo.auroraWarmupMeshes) pushOffscreen(m);
        } else if (warmMist || warmAurora) {
          for (const m of volAtmo.warmupMeshes) pushOffscreen(m);
        }
      }
      const batchItems: { mesh: THREE.Object3D; target: THREE.WebGLRenderTarget | null }[] = offscreenMeshes.map(
        (mesh) => ({ mesh, target: hdrTarget }),
      );
      // Warm up FusedFinalPass directly against null (default framebuffer) for zero lazy recompile.
      batchItems.push({ mesh: fusedFinalPass.mesh, target: null });
      const batchPromise = compileScreenBatch(batchItems, options?.onProgress).finally(() => bloomBatch?.dispose());
      if (includeBirdOverlay && !birdOverlayPrepared) {
        const tracked = batchPromise.catch((err) => {
          if (birdOverlayPrepared === tracked) birdOverlayPrepared = null;
          throw err;
        });
        birdOverlayPrepared = tracked;
        return tracked;
      }
      return batchPromise;
    },
    prepareOffscreenMeshes(meshes: readonly THREE.Object3D[], onProgress?: WarmupProgressListener): Promise<void> {
      if (!meshes.length) return Promise.resolve();
      const hdrTarget = composer.writeBuffer;
      return compileScreenBatch(
        meshes.map((mesh) => ({ mesh, target: hdrTarget })),
        onProgress,
      );
    },
    async prepare(
      object: THREE.Object3D,
      priorityOrOptions?: WarmupPriority | WarmupProgressListener | PostPrepareOptions,
      onProgressArg?: WarmupProgressListener,
    ): Promise<void> {
      let priority: WarmupPriority = 'normal';
      let onProgress: WarmupProgressListener | undefined = onProgressArg;
      if (typeof priorityOrOptions === 'string') {
        priority = priorityOrOptions;
      } else if (typeof priorityOrOptions === 'function') {
        onProgress = priorityOrOptions;
      } else if (priorityOrOptions) {
        priority = priorityOrOptions.priority ?? 'normal';
        onProgress = priorityOrOptions.onProgress ?? onProgressArg;
      }
      if (renderer.extensions.has('KHR_parallel_shader_compile')) {
        // RenderPass uses a linear HDR target. Compiling against the canvas would cache a
        // different tone-mapping and output-colour variant from the one the hero draws.
        const total = onProgress ? Math.max(1, collectWarmupEntries(object).length) : 0;
        const previous = renderer.getRenderTarget();
        // Temporarily reveal hidden descendants too (e.g. warmup proxies, deferred street-prop tiles,
        // and terrace rings) so Three.js compileAsync() never skips their shaders and stalls mid-flight.
        const hiddenNodes: THREE.Object3D[] = [];
        object.traverse((node) => {
          if (!node.visible) {
            hiddenNodes.push(node);
            node.visible = true;
          }
        });
        let compiled: Promise<unknown>;
        try {
          renderer.setRenderTarget(sceneTarget);
          compiled = renderer.compileAsync(object, camera, scene);
        } finally {
          for (let i = 0; i < hiddenNodes.length; i++) hiddenNodes[i].visible = false;
          renderer.setRenderTarget(previous);
        }
        // Once live, wait until KHR_parallel_shader_compile finishes (bounded only by context loss)
        // so callers never add an object while its program is still linking on D3D11.
        await compileWithTimeout(() => compiled, renderer.getContext(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000);
        if (onProgress) onProgress(total, total);
        return;
      }
      // Without KHR_parallel_shader_compile (almost all Android GPUs, Firefox, Safari),
      // force-link each unique program in time-sliced chunks via a matching 1x1 HDR target
      // so queued links never explode synchronously on the first live draw.
      return slicedWarmup.enqueue(object, {
        camera,
        targetScene: scene,
        target: sceneWarmupDomain,
        priority,
        onProgress,
      });
    },
    /** how much of a bright pixel's light the bloom takes (see BrightPassShader) */
    bloomWhole: bright.uniforms.uWhole,
    grade: fusedFinalPass.uniforms.uGrade,
    windStreaks: fusedFinalPass.uniforms.uWindStreaks,
    cloudVeil: fusedFinalPass.uniforms.uCloudVeil,
    filmLook: fusedFinalPass.uniforms.uFilmLook,
    rainbow: fusedFinalPass.uniforms.uRainbow,
    sunDir: fusedFinalPass.uniforms.uSunDir,
    sunLight: fusedFinalPass.uniforms.uSunLight,
    setSize(w: number, h: number, dpr: number) {
      const targetW = Math.max(1, Math.floor(w * dpr));
      const targetH = Math.max(1, Math.floor(h * dpr));
      const sceneW = Math.max(1, Math.round(targetW * (taa.enabled ? taa.renderScale : 1)));
      const sceneH = Math.max(1, Math.round(targetH * (taa.enabled ? taa.renderScale : 1)));
      const sameCss = cssWidth === w && cssHeight === h;
      const sameDpr = Math.abs(lastDpr - dpr) < 1e-4;
      if (
        sameCss &&
        sameDpr &&
        displayW === targetW &&
        displayH === targetH &&
        sceneTarget.width === sceneW &&
        sceneTarget.height === sceneH
      ) return;
      cssWidth = w;
      cssHeight = h;
      displayW = targetW;
      displayH = targetH;
      if (sceneTarget.width !== sceneW || sceneTarget.height !== sceneH) {
        sceneTarget.setSize(sceneW, sceneH);
      }
      taa.setSize(targetW, targetH);
      if (overlayTarget) {
        if (Boolean(cloudOverlay?.visible) || birdOverlayPass.hasVisibleGroup()) {
          if (overlayTarget.width !== targetW || overlayTarget.height !== targetH) {
            overlayTarget.setSize(targetW, targetH);
          }
        } else {
          releaseOverlayTarget();
        }
      }
      // Update every pass's pixel size without expanding EffectComposer's unused 1×1 ping-pong targets.
      for (const pass of composer.passes) {
        pass.setSize(targetW, targetH);
      }
      lastDpr = dpr;
      fusedFinalPass.uniforms.uRes.value.set(targetW, targetH);
    },
    setBirdOverlay(group: THREE.Object3D | null) {
      birdOverlayPass.setGroup(group);
    },
    restored() {
      resetFrameFlags();
      birdOverlayPrepared = null;
      birdOverlayPass.releaseTarget();
      taa.releaseTargets();
      releaseOverlayTarget();
      releaseAllBloomTargets();
      rebindSceneTextures();
      fusedFinalPass.uniforms.tOverlay.value = dummyZeroTex;
      fusedFinalPass.uniforms.tVolAtmo.value = dummyZeroTex;
      fusedFinalPass.uniforms.tBloom.value = dummyZeroTex;
      fusedFinalPass.uniforms.tStarburst.value = dummyZeroTex;
      fusedFinalPass.uniforms.tSunVis.value = dummyZeroTex;
      fusedFinalPass.uniforms.tSunRays.value = dummyZeroTex;
    },
    dispose() {
      renderer.domElement?.removeEventListener?.('webglcontextlost', handleContextLost);
      if (ownsWarmup) slicedWarmup.dispose();
      sceneWarmupTarget?.dispose();
      sceneWarmupTarget = null;
      postWarmupTarget?.dispose();
      postWarmupTarget = null;
      sceneTarget.depthTexture?.dispose();
      sceneTarget.dispose();
      taa.dispose();
      releaseOverlayTarget();
      birdOverlayPass.dispose();
      releaseAllBloomTargets();
      bloom.dispose();
      fusedFinalPass.dispose();
      composer.dispose();
      dummyZeroTex.dispose();
      dummyDepthTex.dispose();
    },
    renderScene,
    compose,
    render(time: number, motionBoost = 0) {
      renderScene(motionBoost);
      compose(time);
    },
  };
}
