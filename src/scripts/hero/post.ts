import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { HASH } from '../gl/shaders';
import { isLiveScene } from './task-yield';
import {
  compileWithTimeout,
  createSlicedShaderWarmup,
  LIVE_COMPILE_SAFETY_MS,
  type SlicedWarmupTarget,
  type WarmupPriority,
} from './shader-compile.ts';

/** Alpha-blends depth-aware clouds onto composer.readBuffer after sceneTarget resolves its depth texture. */
class CloudOverlayPass extends Pass {
  private readonly cloudScene: THREE.Scene;
  private readonly camera: THREE.Camera;
  constructor(cloudMesh: THREE.Mesh, camera: THREE.Camera) {
    super();
    this.needsSwap = false;
    this.cloudScene = new THREE.Scene();
    // Match main scene light counts so Three's program cache reuses the precompiled cloud programs.
    this.cloudScene.add(cloudMesh, new THREE.DirectionalLight(0), new THREE.HemisphereLight(0, 0));
    this.camera = camera;
  }
  override render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    const prevAuto = renderer.autoClear;
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    renderer.autoClear = false;
    try {
      renderer.render(this.cloudScene, this.camera);
    } finally {
      renderer.autoClear = prevAuto;
    }
  }
}

/**
 * Renders the flying eagle + ambient flock into a private lazily-allocated MSAA HDR target AFTER
 * CloudOverlayPass, then composites with exact premultiplied alpha over unbroken clouds.
 * Because birds never write into sceneTarget.depthTexture, clouds never get cut out or ringed around them.
 */
class BirdOverlayPass extends Pass {
  private readonly birdScene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly getSamples: () => number;
  private readonly compositeMat: THREE.ShaderMaterial;
  private readonly compositeQuad: FullScreenQuad;
  private readonly clearCol = new THREE.Color();
  private group: THREE.Object3D | null = null;
  private target: THREE.WebGLRenderTarget | null = null;
  private targetSamples = -1;

  constructor(camera: THREE.Camera, getSamples: () => number) {
    super();
    this.needsSwap = false;
    this.birdScene = new THREE.Scene();
    this.camera = camera;
    this.getSamples = getSamples;
    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tBird: { value: null as THREE.Texture | null },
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
  }

  hasVisibleGroup(): boolean {
    return Boolean(this.group && this.group.visible);
  }

  releaseTarget() {
    this.target?.dispose();
    this.target = null;
    this.targetSamples = -1;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ) {
    if (!this.group || !this.group.visible) return;
    const w = Math.max(1, readBuffer.width);
    const h = Math.max(1, readBuffer.height);
    const samples = this.getSamples();
    if (!this.target || this.targetSamples !== samples) {
      this.target?.dispose();
      this.targetSamples = samples;
      this.target = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        samples,
        depthBuffer: true,
        stencilBuffer: false,
      });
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
      renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
      this.compositeQuad.render(renderer);
    } finally {
      renderer.autoClear = prevAuto;
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(this.clearCol, prevAlpha);
    }
  }

  override dispose() {
    this.releaseTarget();
    this.compositeQuad.dispose();
    this.compositeMat.dispose();
  }
}

/** Finish applied after tone mapping: very fine grain and a gentle vignette. */
const FinishShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uRes: { value: new THREE.Vector2(1, 1) },
    uGrain: { value: 0.018 },
    /** 0..1: how much of the daylight print look to apply (none at night) */
    uGrade: { value: 0 },
    /** unsharp mask: crisper block edges and window grids, the clean look of a voxel game */
    uSharp: { value: 0.3 },
    /** 0..1 screen-edge wind streaks during fast bird flight (0 at tier 0 / reduced motion) */
    uWindStreaks: { value: 0 },
    /** 0..1 soft white veil when flying through volumetric clouds */
    uCloudVeil: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }
  `,
  fragmentShader: /* glsl */ `
    ${HASH}
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform vec2 uRes;
    uniform float uGrain;
    uniform float uGrade;
    uniform float uSharp;
    uniform float uWindStreaks;
    uniform float uCloudVeil;
    varying vec2 vUv;
    void main(){
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) c = vec3(0.);
      vec2 px = 1. / uRes;
      vec3 n = texture2D(tDiffuse, vUv + vec2(0., px.y)).rgb;
      vec3 s = texture2D(tDiffuse, vUv - vec2(0., px.y)).rgb;
      vec3 e = texture2D(tDiffuse, vUv + vec2(px.x, 0.)).rgb;
      vec3 w = texture2D(tDiffuse, vUv - vec2(px.x, 0.)).rgb;
      vec3 around = n + s + e + w;
      bool aroundOk = around.r < 1e20 && around.g < 1e20 && around.b < 1e20 && around.r > -1e20 && around.g > -1e20 && around.b > -1e20;
      if (!aroundOk || any(isnan(around))) { n = s = e = w = c; around = c * 4.; }
      // CAS-style local min/max neighborhood clamp sharpens roofs, trusses, and windows without haloing.
      vec3 minNeighbor = min(c, min(min(n, s), min(e, w)));
      vec3 maxNeighbor = max(c, max(max(n, s), max(e, w)));
      vec3 sharpened = c + (c - around * .25) * (uSharp * 4.);
      c = clamp(clamp(sharpened, minNeighbor - .02, maxNeighbor + .02), 0., 1.);
      float l = dot(c, vec3(.299, .587, .114));
      // daylight print look: a touch more contrast and colour, cool shade, warm highlights,
      // so the grey city under a flat sky reads like a photograph rather than a model
      vec3 graded = mix(vec3(l), c, 1.12);
      graded = mix(graded, graded * graded * (3. - 2. * graded), .28);
      graded += vec3(-.012, .002, .016) * (1. - l) * (1. - l) + vec3(.02, .008, -.016) * l * l;
      c = mix(c, clamp(graded, 0., 1.), uGrade);
      l = dot(c, vec3(.299, .587, .114));
      float v = 1. - smoothstep(.4, 1.25, length((vUv - .5) * vec2(1.1, 1.)));
      c *= mix(.78, 1., v);
      if (uCloudVeil > .002) {
        vec2 pVeil = (vUv - .5) * vec2(uRes.x / max(uRes.y, 1.), 1.);
        float edgeVeil = smoothstep(.18, .92, length(pVeil));
        float veilAmt = clamp(uCloudVeil * (.62 + .38 * edgeVeil), 0., .46);
        vec3 veilCol = mix(vec3(.84, .89, .95), vec3(.96, .97, .99), edgeVeil * .5 + .3);
        c = mix(c, veilCol, veilAmt);
      }
      if (uWindStreaks > .002) {
        float aspect = uRes.x / max(uRes.y, 1.);
        vec2 p = (vUv - .5) * vec2(aspect, 1.);
        float r = length(p);
        float edgeMask = smoothstep(.32, .74, r);
        if (edgeMask > .001) {
          float ang = atan(p.y, p.x);
          float sectors = 54.;
          float aScaled = (ang + 3.14159265) * (sectors / 6.2831853);
          float cell = floor(aScaled);
          float fracA = fract(aScaled) - .5;
          float hA = hash12(vec2(cell, 17.3));
          float hB = hash12(vec2(cell, 41.9));
          float radial = fract(r * (1.8 + hA * 1.4) - uTime * (2.6 + hB * 2.2) + hA * 7.1);
          float dash = smoothstep(.12, .45, radial) * (1. - smoothstep(.70, .96, radial));
          float thin = exp(-fracA * fracA * (42. + 32. * hB));
          float streak = dash * thin * edgeMask * step(.28, hA) * uWindStreaks;
          c = mix(c, vec3(.95, .97, 1.), clamp(streak * .46, 0., .55));
        }
      }
      // Static fine grain: temporal screen noise must not look like unstable city lights.
      float g = hash12(vUv * uRes) - .5;
      c += g * uGrain * (1. - l * .7);
      gl_FragColor = vec4(c, 1.);
    }
  `,
};

/**
 * Replaces NaN and infinite pixels before bloom. A single bad pixel would otherwise be smeared
 * across the whole frame by the bloom blur and flash the screen black.
 */
const SanitizeShader = {
  uniforms: { sceneHDR: { value: null as THREE.Texture | null } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D sceneHDR;
    varying vec2 vUv;
    void main(){
      vec3 c = texture2D(sceneHDR, vUv).rgb;
      // comparisons with NaN are always false, which survives compilers that drop isnan()
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) c = vec3(0.);
      gl_FragColor = vec4(clamp(c, 0., 2000.), 1.);
    }
  `,
};

/**
 * Bright-pass for the bloom. Each bloom texel averages the whole patch of screen pixels it covers
 * (four bilinear taps, up to 4×4 pixels), so a light one pixel across is never skipped between
 * taps and does not blink as it moves. A soft knee replaces the hard cut-off: a light just above
 * the threshold glows a little instead of popping on and off, and the glow grows with its energy.
 */
const BrightPassShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uDepth: { value: null as THREE.DepthTexture | null },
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
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D uDepth;
    uniform mat4 uViewFromClip;
    uniform float luminosityThreshold;
    uniform vec2 uTexel;
    uniform float uSpan;
    uniform float uWhole;
    varying vec2 vUv;
    vec3 bright(vec2 uv){
      vec3 c = textureLod(tDiffuse, uv, 0.).rgb;
      // CloudOverlayPass runs after SanitizeShader; guard bloom input so no cloud NaN/Inf can flash the screen black.
      bool ok = c.r < 1e20 && c.g < 1e20 && c.b < 1e20 && c.r > -1e20 && c.g > -1e20 && c.b > -1e20;
      if (!ok || any(isnan(c))) return vec3(0.);
      c = clamp(c, 0., 2000.);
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
        float depth = textureLod(uDepth, uv, 0.).r;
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
 * HDR pipeline: the scene renders into a multisampled half-float target (4× MSAA, so building
 * edges and power lines of light stay clean), then bloom, ACES tone mapping and the finish.
 */
export function createPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  samples = 4,
  cloudOverlay?: THREE.Mesh,
  sunRaysPass?: Pass,
  starburst?: { extractPass: Pass; compositePass: Pass },
) {
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const maxSamples = Math.max(0, renderer.capabilities?.maxSamples ?? 4);
  let currentSamples = Math.max(0, Math.min(maxSamples, Math.round(samples)));
  let sceneTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, samples: currentSamples, resolveDepthBuffer: true, storeMultisampledDepthBuffer: false,
    depthTexture: new THREE.DepthTexture(1, 1),
  });
  const scenePass = new RenderPass(scene, camera);
  // Only the scene needs per-sample visibility. All subsequent passes cover every pixel.
  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, depthBuffer: false,
  }));
  const sanitize = new ShaderPass(SanitizeShader);
  sanitize.uniforms.sceneHDR.value = sceneTarget.texture;
  composer.addPass(sanitize);
  if (cloudOverlay) composer.addPass(new CloudOverlayPass(cloudOverlay, camera));
  const birdOverlayPass = new BirdOverlayPass(camera, () => currentSamples);
  composer.addPass(birdOverlayPass);
  // Extract sharp pinpoint HDR peaks & live sun occlusion BEFORE UnrealBloomPass blurs them.
  if (starburst) composer.addPass(starburst.extractPass);
  const bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.7, 0.5, 0.85);
  const bright = new THREE.ShaderMaterial(BrightPassShader);
  bright.uniforms.uDepth.value = sceneTarget.depthTexture;
  bright.uniforms.uViewFromClip.value = camera.projectionMatrixInverse;
  bloom.materialHighPassFilter.dispose();
  bloom.materialHighPassFilter = bright;
  bloom.highPassUniforms = bright.uniforms;
  // The glow is sized in CSS pixels, not device pixels: on a phone or a Retina screen the blur
  // would otherwise cover half or a third of the area and the lights barely glow, and it would
  // shrink again whenever the frame rate guard lowers the resolution.
  let cssWidth = 1;
  let cssHeight = 1;
  let lastDpr = 0;
  let bloomMaxWidth = 1280;
  const sizeBloom = bloom.setSize.bind(bloom);
  bloom.setSize = (w: number, h: number) => {
    const bw = Math.min(cssWidth, bloomMaxWidth);
    const bh = Math.min(cssHeight, Math.max(1, Math.round(bloomMaxWidth * cssHeight / Math.max(1, cssWidth))));
    sizeBloom(bw, bh);
    bright.uniforms.uTexel.value.set(1 / w, 1 / h);
    bright.uniforms.uSpan.value = w / Math.max(1, Math.round(bw / 2));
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
  composer.addPass(bloom);
  // Composite crisp photographic starbursts (night city lamps & optical f/16 sunstar) in linear HDR
  // after bloom and before ACES tone mapping so diffraction spikes stay sharp without bloom smear.
  if (starburst) composer.addPass(starburst.compositePass);
  // Composite volumetric sun rays in linear HDR after bloom and before ACES tone mapping so
  // crepuscular shafts stay crisp instead of inflating into an opaque white bloom wall toward the sun.
  if (sunRaysPass) composer.addPass(sunRaysPass);
  const outputPass = new OutputPass();
  composer.addPass(outputPass);
  const finish = new ShaderPass(FinishShader);
  // The full-screen finish replaces both the color and depth of the previous canvas frame.
  finish.material.depthFunc = THREE.AlwaysDepth;
  composer.addPass(finish);

  const renderScene = () => {
    // Always resolve depth when depth-aware clouds, birds, starburst sun probe, sun rays, or nocturnal bright-pass read sceneTarget.depthTexture.
    const needsDepth =
      Boolean(cloudOverlay) ||
      Boolean(sunRaysPass) ||
      Boolean(starburst) ||
      birdOverlayPass.hasVisibleGroup() ||
      bright.uniforms.uWhole.value < 1;
    sceneTarget.resolveDepthBuffer = needsDepth;
    sceneTarget.storeMultisampledDepthBuffer = false;
    const previous = renderer.getRenderTarget();
    try { scenePass.render(renderer, sceneTarget, sceneTarget, 0, false); }
    finally { renderer.setRenderTarget(previous); }
  };
  const compose = (time: number) => {
    finish.uniforms.uTime.value = time;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { composer.render(); }
    finally { renderer.autoClear = autoClear; }
  };

  const slicedWarmup = createSlicedShaderWarmup(renderer);
  let sceneWarmupTarget: THREE.WebGLRenderTarget | null = null;
  let sceneWarmupSamples = -1;
  let postWarmupTarget: THREE.WebGLRenderTarget | null = null;

  const getSceneWarmupTarget = (): THREE.WebGLRenderTarget => {
    if (!sceneWarmupTarget || sceneWarmupSamples !== currentSamples) {
      sceneWarmupTarget?.dispose();
      sceneWarmupSamples = currentSamples;
      sceneWarmupTarget = new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        samples: currentSamples,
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
    tag: 'hdr-scene',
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

  renderer.domElement?.addEventListener?.('webglcontextlost', () => {
    sceneWarmupTarget?.dispose();
    sceneWarmupTarget = null;
    sceneWarmupSamples = -1;
    postWarmupTarget?.dispose();
    postWarmupTarget = null;
    birdOverlayPass.releaseTarget();
  });

  const compileScreenMesh = (
    mesh: THREE.Object3D,
    target: THREE.WebGLRenderTarget | null,
    orthoCam: THREE.Camera,
    emptyScene: THREE.Scene,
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
    });
  };

  return {
    composer,
    bloom,
    get depthTexture() { return sceneTarget.depthTexture; },
    get width() { return sceneTarget.width; },
    get height() { return sceneTarget.height; },
    get samples() { return currentSamples; },
    setQuality(options: {
      samples?: number;
      bloomMaxWidth?: number;
      onDepthTextureChange?: (depth: THREE.DepthTexture | null) => void;
    }) {
      if (typeof options.samples === 'number' && Number.isFinite(options.samples)) {
        const nextSamples = Math.max(0, Math.min(maxSamples, Math.round(options.samples)));
        if (nextSamples !== currentSamples) {
          currentSamples = nextSamples;
          const prev = sceneTarget;
          const next = new THREE.WebGLRenderTarget(prev.width, prev.height, {
            type: THREE.HalfFloatType,
            samples: currentSamples,
            resolveDepthBuffer: true,
            storeMultisampledDepthBuffer: false,
            depthTexture: new THREE.DepthTexture(prev.width, prev.height),
          });
          sceneTarget = next;
          sanitize.uniforms.sceneHDR.value = next.texture;
          bright.uniforms.uDepth.value = next.depthTexture;
          options.onDepthTextureChange?.(next.depthTexture);
          prev.depthTexture?.dispose();
          prev.dispose();
        }
      }
      if (typeof options.bloomMaxWidth === 'number' && Number.isFinite(options.bloomMaxWidth)) {
        const nextBloom = Math.max(320, Math.min(1600, Math.round(options.bloomMaxWidth)));
        if (nextBloom !== bloomMaxWidth) {
          bloomMaxWidth = nextBloom;
          if (cssWidth > 1 && cssHeight > 1) bloom.setSize(sceneTarget.width, sceneTarget.height);
        }
      }
    },
    preparePasses(extraOffscreenMeshes: THREE.Object3D[] = []) {
      const emptyScene = new THREE.Scene();
      const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      const quadMeshOf = (pass: unknown): THREE.Mesh | null => {
        const p = pass as { _fsQuad?: { _mesh?: THREE.Mesh }; fsQuad?: { _mesh?: THREE.Mesh } };
        return p._fsQuad?._mesh ?? p.fsQuad?._mesh ?? null;
      };
      const fsQuadSample = new FullScreenQuad(bright);
      const fsGeo = (fsQuadSample as unknown as { _mesh: THREE.Mesh })._mesh.geometry;
      const jobs: Promise<unknown>[] = [];
      const hdrTarget = composer.writeBuffer;
      const offscreenMeshes: THREE.Object3D[] = [];
      const sanitizeMesh = quadMeshOf(sanitize);
      if (sanitizeMesh) offscreenMeshes.push(sanitizeMesh);
      offscreenMeshes.push(birdOverlayPass.compositeMesh);
      const bloomMats: THREE.Material[] = [
        bloom.materialHighPassFilter,
        ...(bloom.separableBlurMaterials.length ? [bloom.separableBlurMaterials[0]] : []),
        bloom.compositeMaterial,
      ];
      const bloomExtra = bloom as unknown as {
        blendMaterial?: THREE.Material;
        materialCopy?: THREE.Material;
      };
      const blendMat = bloomExtra.blendMaterial ?? bloomExtra.materialCopy;
      if (blendMat) bloomMats.push(blendMat);
      for (const mat of bloomMats) {
        offscreenMeshes.push(new THREE.Mesh(fsGeo, mat));
      }
      // OutputPass populates SRGB_TRANSFER / ACES_FILMIC_TONE_MAPPING lazily inside its first render().
      // Sync those defines ahead of precompile so the exact live variant links during preparePasses().
      const outputInternals = outputPass as unknown as {
        material: THREE.RawShaderMaterial;
        _outputColorSpace: string | null;
        _toneMapping: THREE.ToneMapping | null;
      };
      if (outputInternals.material) {
        const defs: Record<string, string> = {};
        if (THREE.ColorManagement.getTransfer(renderer.outputColorSpace as THREE.ColorSpace) === THREE.SRGBTransfer) {
          defs.SRGB_TRANSFER = '';
        }
        if (renderer.toneMapping === THREE.ACESFilmicToneMapping) {
          defs.ACES_FILMIC_TONE_MAPPING = '';
        }
        outputInternals.material.defines = defs;
        outputInternals.material.needsUpdate = true;
        outputInternals._outputColorSpace = renderer.outputColorSpace;
        outputInternals._toneMapping = renderer.toneMapping;
      }
      const outputMesh = quadMeshOf(outputPass);
      if (outputMesh) offscreenMeshes.push(outputMesh);
      for (const extra of extraOffscreenMeshes) offscreenMeshes.push(extra);
      for (const m of offscreenMeshes) {
        jobs.push(compileScreenMesh(m, hdrTarget, orthoCam, emptyScene));
      }
      const finishMesh = quadMeshOf(finish);
      if (finishMesh) {
        jobs.push(compileScreenMesh(finishMesh, null, orthoCam, emptyScene));
      }
      return Promise.all(jobs).finally(() => fsQuadSample.dispose());
    },
    async prepare(object: THREE.Object3D, priority: WarmupPriority = 'normal') {
      if (renderer.extensions.has('KHR_parallel_shader_compile')) {
        // RenderPass uses a linear HDR target. Compiling against the canvas would cache a
        // different tone-mapping and output-colour variant from the one the hero draws.
        const previous = renderer.getRenderTarget();
        let compiled: Promise<unknown>;
        try {
          renderer.setRenderTarget(sceneTarget);
          compiled = renderer.compileAsync(object, camera, scene);
        } finally {
          renderer.setRenderTarget(previous);
        }
        // Once live, wait until KHR_parallel_shader_compile finishes (bounded only by context loss)
        // so callers never add an object while its program is still linking on D3D11.
        return compileWithTimeout(() => compiled, renderer.getContext(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000);
      }
      // Without KHR_parallel_shader_compile (almost all Android GPUs, Firefox, Safari),
      // force-link each unique program in time-sliced chunks via a matching 1x1 HDR target
      // so queued links never explode synchronously on the first live draw.
      return slicedWarmup.enqueue(object, {
        camera,
        targetScene: scene,
        target: sceneWarmupDomain,
        priority,
      });
    },
    /** how much of a bright pixel's light the bloom takes (see BrightPassShader) */
    bloomWhole: bright.uniforms.uWhole,
    grade: finish.uniforms.uGrade,
    windStreaks: finish.uniforms.uWindStreaks,
    cloudVeil: finish.uniforms.uCloudVeil,
    setSize(w: number, h: number, dpr: number) {
      const targetW = Math.max(1, Math.floor(w * dpr));
      const targetH = Math.max(1, Math.floor(h * dpr));
      const sameCss = cssWidth === w && cssHeight === h;
      const sameDpr = Math.abs(lastDpr - dpr) < 1e-4;
      if (sameCss && sameDpr && sceneTarget.width === targetW && sceneTarget.height === targetH) return;
      cssWidth = w;
      cssHeight = h;
      if (sceneTarget.width !== targetW || sceneTarget.height !== targetH) {
        sceneTarget.setSize(targetW, targetH);
      }
      // EffectComposer.setPixelRatio() already calls setSize(_width, _height), so avoid resizing all
      // composer and bloom render targets twice when only one of CSS dimensions or DPR changed.
      if (sameCss && !sameDpr) {
        composer.setPixelRatio(dpr);
      } else if (!sameCss && sameDpr) {
        composer.setSize(w, h);
      } else {
        composer.setPixelRatio(dpr);
        composer.setSize(w, h);
      }
      lastDpr = dpr;
      finish.uniforms.uRes.value.set(w * dpr, h * dpr);
    },
    setBirdOverlay(group: THREE.Object3D | null) {
      birdOverlayPass.setGroup(group);
    },
    renderScene,
    compose,
    render(time: number) {
      renderScene();
      compose(time);
    },
  };
}
