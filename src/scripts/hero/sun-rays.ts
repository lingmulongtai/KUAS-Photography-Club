import * as THREE from 'three';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import { NOISE_GLSL, WEATHER_SCALE, type Env } from './env.ts';

const CLOUD_GRID = 1 / (96 * WEATHER_SCALE);

const SUN_RAYS_QUAD_VS = /* glsl */ `
  varying vec2 vUv;
  void main(){
    vUv = uv;
    gl_Position = vec4(position.xy, 0., 1.);
  }
`;

const createFallbackShadowDepth = () => {
  const depth = new THREE.DepthTexture(1, 1);
  depth.compareFunction = THREE.LessEqualCompare;
  depth.minFilter = THREE.LinearFilter;
  depth.magFilter = THREE.LinearFilter;
  const target = new THREE.WebGLRenderTarget(1, 1, {
    format: THREE.RedFormat,
    depthTexture: depth,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  });
  return { depth, target };
};

/**
 * 3D volumetric crepuscular sun-ray ("angel's ladder") pass rendered at bounded half-resolution
 * immediately after depth-aware clouds and before bloom. Integrates forward Mie and side-scattered
 * sunlight beneath cloud breaks using live scene depth, synced ground-shadow cloud columns, damped
 * time-scrub motion blur, and shadow-map occlusion around ridges and skyscrapers.
 */
export function createSunRays(env: Env, camera: THREE.Camera, quality = 1) {
  const steps = quality > 0.75 ? 18 : 12;
  const maxScale = quality > 0.75 ? 0.5 : 0.4;
  const rayTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  let fallbackShadow: ReturnType<typeof createFallbackShadowDepth> | null = null;
  let fallbackCleared = false;

  const rayUniforms = {
    uSceneDepth: { value: null as THREE.Texture | null },
    uCameraPos: { value: new THREE.Vector3() },
    uViewFromClip: { value: new THREE.Matrix4() },
    uWorldFromView: { value: new THREE.Matrix4() },
    uSunDir: env.uSunDir,
    uSunLight: env.uSunLight,
    uCloudLight: env.uCloudLight,
    uFogBase: env.uFogBase,
    uFogFalloff: env.uFogFalloff,
    uCloudShadowColumns: env.uCloudShadowColumns,
    uCloudShadowAnchor: env.uCloudShadowAnchor,
    uCloudShadowReady: env.uCloudShadowReady,
    uCloudShadowStyle: env.uCloudShadowStyle,
    uCloudShadowCover: env.uCloudShadowCover,
    uCloudShadowClear: env.uCloudShadowClear,
    uCloudShadowBase: env.uCloudShadowBase,
    uCloudShadowTop: env.uCloudShadowTop,
    uCloudShadowOffset: env.uCloudShadowOffset,
    uCloudShadowWind: env.uCloudShadowWind,
    uCloudShadowSun: env.uCloudShadowSun,
    uCloudShadowBlur: env.uCloudShadowBlur,
    uShadowMap: { value: env.uShadowMap.value as THREE.Texture | null },
    uShadowMatrix: env.uShadowMatrix,
    uShadowOn: env.uShadowOn,
    uShadowBias: env.uShadowBias,
  };

  const rayMaterial = new THREE.ShaderMaterial({
    uniforms: rayUniforms,
    defines: { RAY_STEPS: steps },
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    vertexShader: SUN_RAYS_QUAD_VS,
    fragmentShader: /* glsl */ `
      ${NOISE_GLSL}
      uniform sampler2D uSceneDepth;
      uniform sampler2D uCloudShadowColumns;
      uniform highp sampler2DShadow uShadowMap;
      uniform vec3 uCameraPos;
      uniform mat4 uViewFromClip;
      uniform mat4 uWorldFromView;
      uniform vec3 uSunDir;
      uniform vec3 uSunLight;
      uniform vec3 uCloudLight;
      uniform float uFogBase;
      uniform float uFogFalloff;
      uniform vec2 uCloudShadowAnchor;
      uniform float uCloudShadowReady;
      uniform float uCloudShadowStyle;
      uniform float uCloudShadowCover;
      uniform float uCloudShadowClear;
      uniform float uCloudShadowBase;
      uniform float uCloudShadowTop;
      uniform vec2 uCloudShadowOffset;
      uniform vec2 uCloudShadowWind;
      uniform vec3 uCloudShadowSun;
      uniform vec2 uCloudShadowBlur;
      uniform mat4 uShadowMatrix;
      uniform float uShadowOn;
      uniform float uShadowBias;
      varying vec2 vUv;

      float ign(vec2 p){
        return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
      }

      float hg(float mu, float g){
        float d = max(1. + g * g - 2. * g * mu, 1e-5);
        return (1. - g * g) / (d * sqrt(d));
      }

      float cloudColFallbackOcc(vec2 p){
        float n = vnoise(p * 3.8 + 5.5) * .65 + vnoise(p * 9.5 - 2.2) * .35;
        float th = 1. - uCloudShadowCover * .95 + uCloudShadowClear * .25;
        float c = clamp((n - th) / max(1. - th, .05), 0., 1.);
        return c > 0. ? smoothstep(0., .45, c) * smoothstep(0., .54, .25 + .75 * sqrt(c)) : 0.;
      }

      float outerCloudOcc(vec2 p){
        vec2 local = p * ${CLOUD_GRID.toFixed(7)} - uCloudShadowAnchor;
        if (uCloudShadowReady > .5 && max(abs(local.x), abs(local.y)) < 510.) {
          vec2 uv = clamp((local + vec2(1536., 512.)) * vec2(1. / 2048., 1. / 1024.), vec2(.50025, .0005), vec2(.99975, .9995));
          vec3 col = textureLod(uCloudShadowColumns, uv, 0.).rgb;
          return col.g * smoothstep(0., .54, col.r);
        }
        return cloudColFallbackOcc(p);
      }

      void main(){
        float rawDepth = textureLod(uSceneDepth, vUv, 0.).r;
        vec4 vp = uViewFromClip * vec4(vUv * 2. - 1., rawDepth * 2. - 1., 1.);
        float sceneDist = rawDepth >= .99999 ? 1e9 : length(vp.xyz) / max(abs(vp.w), 1e-6);

        vec4 clipFar = vec4(vUv * 2. - 1., 1., 1.);
        vec4 viewFar = uViewFromClip * clipFar;
        vec3 viewDir = normalize(viewFar.xyz / max(abs(viewFar.w), 1e-6));
        vec3 rd = normalize((uWorldFromView * vec4(viewDir, 0.)).xyz);

        float camVis = smoothstep(uCloudShadowTop, uCloudShadowBase - 60., uCameraPos.y);
        if (camVis <= .001) {
          gl_FragColor = vec4(0., 0., 0., 1.);
          return;
        }

        float slab = max(uCloudShadowTop - uCloudShadowBase, 100.);
        float yCloud = uCloudShadowBase + min(slab * .22, 360.);
        float yCeil = uCloudShadowBase + min(slab * .28, 340.);
        float tCeil = rd.y > 1e-5 ? max(0., (yCeil - uCameraPos.y) / rd.y) : 26000.;
        float tStart = 55.;
        float tEnd = min(sceneDist, min(tCeil, 26000.));
        float linDepth = clamp(min(sceneDist, 40000.) / 40000., 0., 1.);
        if (tEnd <= tStart + 5.) {
          gl_FragColor = vec4(0., 0., 0., linDepth);
          return;
        }

        vec3 sunDir = normalize(uCloudShadowSun);
        float sunSin = max(sunDir.y, .065);
        float blurLen = length(uCloudShadowBlur);
        vec2 blurDir = blurLen > 1e-5 ? uCloudShadowBlur / blurLen : normalize(vec2(-sunDir.z, sunDir.x) + vec2(1e-5, 0.));
        float sunLag = clamp(1. - length(uSunDir - sunDir) * 3.5, 0., 1.) * uShadowOn;
        float dt = (tEnd - tStart) / float(RAY_STEPS);
        float jitter = ign(gl_FragCoord.xy);
        float sunFocus = smoothstep(.15, .92, dot(rd, sunDir));
        float cloudPresent = smoothstep(.04, .24, uCloudShadowCover);
        float jitterFringe = mix(1., .35, smoothstep(.01, .14, blurLen));
        float falloff = max(uFogFalloff, .00025);

        float scatter = 0.;
        float camTrans = 1.;
        for (int i = 0; i < RAY_STEPS; i++) {
          float t = tStart + (float(i) + jitter) * dt;
          vec3 pos = uCameraPos + rd * t;
          if (pos.y > uCloudShadowBase) {
            float selfOcc = outerCloudOcc(pos.xz * ${WEATHER_SCALE} - uCloudShadowWind + uCloudShadowOffset);
            camTrans *= 1. - .65 * selfOcc;
            if (camTrans <= .02) break;
          }

          float dy = max(yCloud - pos.y, 0.);
          vec2 hit = pos.xz + sunDir.xz * (dy / sunSin);
          vec2 pBase = hit * ${WEATHER_SCALE} - uCloudShadowWind + uCloudShadowOffset;
          float penumbra = clamp(dy * .16, 120., 340.) * ${WEATHER_SCALE};

          float occ;
          if (blurLen <= .004) {
            vec2 off = blurDir * penumbra;
            occ = .5 * outerCloudOcc(pBase) + .25 * (outerCloudOcc(pBase + off) + outerCloudOcc(pBase - off));
          } else {
            vec2 span = blurDir * (penumbra + blurLen * .85);
            occ = .4 * outerCloudOcc(pBase) + .3 * (outerCloudOcc(pBase + span) + outerCloudOcc(pBase - span));
          }
          float lit = pow(clamp(1. - occ, 0., 1.), 1.75);

          float ang = float(i) * 2.3999632;
          float nearOcc = max(
            outerCloudOcc(pBase + vec2(cos(ang), sin(ang)) * .16),
            outerCloudOcc(pBase - vec2(cos(ang), sin(ang)) * .16)
          );
          float edgeFactor = smoothstep(.06, .52, nearOcc) * smoothstep(.88, .18, occ);
          float cloudGate = mix(.18 + .52 * sunFocus, 1., edgeFactor);
          float fringe = 1. - jitterFringe * (.22 * vnoise(pBase * 15.5 + 3.1) + .14 * vnoise(pBase * 33. - 7.4));
          float rayClear = lit * cloudGate * mix(.92, fringe, edgeFactor);

          float groundVis = 1.;
          if (sunLag > .02) {
            vec4 sc = uShadowMatrix * vec4(pos, 1.);
            vec3 sp = sc.xyz / max(abs(sc.w), 1e-6) * .5 + .5;
            if (sp.x > .002 && sp.x < .998 && sp.y > .002 && sp.y < .998 && sp.z > 0. && sp.z < .999) {
              groundVis = mix(1., textureLod(uShadowMap, vec3(sp.xy, sp.z - uShadowBias * 2.), 0.), sunLag);
            }
          }

          float aboveFloor = max(pos.y - uFogBase, 0.);
          float subCloud = mix(.55, 1., smoothstep(uCloudShadowBase - 950., uCloudShadowBase + 60., pos.y))
                         * exp(-max(pos.y - uCloudShadowBase, 0.) * .0035);
          float basin = .45 * exp(-aboveFloor * falloff * .65);
          float nearFade = smoothstep(55., 460., t);
          float stepWeight = (subCloud + basin) * nearFade * exp(-t * .000058) * (dt / 11500.);
          scatter += rayClear * groundVis * camTrans * stepWeight;
        }

        float mu = dot(rd, sunDir);
        float phase = .28 + .68 * clamp(hg(mu, .74) * .24, 0., 1.4) + .30 * pow(max(mu, 0.), 5.);
        float altFade = smoothstep(.015, .14, min(uSunDir.y, sunDir.y)) * mix(1., .76, smoothstep(.45, .85, sunDir.y));
        float beam = scatter * phase * altFade * cloudPresent * camVis;
        float energy = (beam * .68) / (1. + beam * 1.35);
        vec3 rayTint = mix(vec3(1.06, .95, .78), vec3(1.02, .99, .94), smoothstep(.12, .55, sunDir.y));
        vec3 rgb = (uSunLight * .78 + uCloudLight * .22) * rayTint * energy;
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        if (!ok || any(isnan(rgb))) rgb = vec3(0.);
        gl_FragColor = vec4(clamp(rgb, 0., 16.), linDepth);
      }
    `,
  });

  const rayScene = new THREE.Scene();
  const rayCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const rayMesh = new THREE.Mesh(quadGeo, rayMaterial);
  rayMesh.frustumCulled = false;
  rayScene.add(rayMesh);

  const compositeUniforms = {
    uRays: { value: rayTarget.texture as THREE.Texture },
    uSceneDepth: { value: null as THREE.Texture | null },
    uViewFromClip: { value: new THREE.Matrix4() },
    uRayRes: { value: new THREE.Vector2(1, 1) },
  };

  const compositeMaterial = new THREE.ShaderMaterial({
    uniforms: compositeUniforms,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    vertexShader: SUN_RAYS_QUAD_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D uRays;
      uniform sampler2D uSceneDepth;
      uniform mat4 uViewFromClip;
      uniform vec2 uRayRes;
      varying vec2 vUv;

      float linearDepthAt(vec2 uv){
        float raw = textureLod(uSceneDepth, uv, 0.).r;
        if (raw >= .99999) return 1.;
        vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
        float dist = length(vp.xyz) / max(abs(vp.w), 1e-6);
        return clamp(dist / 40000., 0., 1.);
      }

      float bsplineWeight(float d){
        float ad = abs(d);
        return ad < .5 ? .75 - ad * ad : ad < 1.5 ? .5 * (1.5 - ad) * (1.5 - ad) : 0.;
      }

      void main(){
        float centerDepth = linearDepthAt(vUv);
        vec2 coord = vUv * uRayRes;
        ivec2 kBase = ivec2(floor(coord));
        vec2 s = fract(coord) - .5;
        ivec2 maxIdx = max(ivec2(uRayRes) - 1, ivec2(0));

        vec3 sumRgb = vec3(0.);
        float sumW = 0.;
        for (int j = -1; j <= 1; j++) {
          float wy = bsplineWeight(float(j) - s.y);
          for (int i = -1; i <= 1; i++) {
            float wx = bsplineWeight(float(i) - s.x);
            ivec2 tc = clamp(kBase + ivec2(i, j), ivec2(0), maxIdx);
            vec4 tap = texelFetch(uRays, tc, 0);
            float w = wx * wy * exp(-abs(tap.a - centerDepth) * 80.);
            sumRgb += tap.rgb * w;
            sumW += w;
          }
        }
        vec3 rgb = sumW > 1e-4 ? sumRgb / sumW : texelFetch(uRays, clamp(kBase, ivec2(0), maxIdx), 0).rgb;
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20;
        if (!ok || any(isnan(rgb))) rgb = vec3(0.);
        gl_FragColor = vec4(clamp(rgb, 0., 16.), 0.);
      }
    `,
  });

  const compositeScene = new THREE.Scene();
  const compositeMesh = new THREE.Mesh(quadGeo, compositeMaterial);
  compositeMesh.frustumCulled = false;
  compositeScene.add(compositeMesh);

  let depthTexture: THREE.Texture | null = null;
  let fullWidth = 1;
  let fullHeight = 1;
  let failed = false;
  let verified = false;
  let fboVerified = false;
  let verifiedW = 0;
  let verifiedH = 0;
  const clearColor = new THREE.Color();

  const shouldDraw = () =>
    !failed &&
    Boolean(depthTexture) &&
    env.uCloudShadowOn.value >= 0.5 &&
    env.uSunDir.value.y > 0.012 &&
    env.uCloudShadowSun.value.y > 0.012 &&
    env.uCloudShadowCover.value > 0.04;

  class SunRaysPass extends Pass {
    constructor() {
      super();
      this.needsSwap = false;
    }

    override setSize(width: number, height: number) {
      fullWidth = Math.max(1, Math.round(width));
      fullHeight = Math.max(1, Math.round(height));
    }

    override render(
      renderer: THREE.WebGLRenderer,
      _writeBuffer: THREE.WebGLRenderTarget,
      readBuffer: THREE.WebGLRenderTarget,
    ) {
      if (!shouldDraw()) return;
      camera.updateMatrixWorld();

      if (!env.uShadowMap.value) {
        if (!fallbackShadow) fallbackShadow = createFallbackShadowDepth();
        rayUniforms.uShadowMap.value = fallbackShadow.depth;
      } else {
        rayUniforms.uShadowMap.value = env.uShadowMap.value;
      }

      const w = Math.max(1, fullWidth > 1 ? fullWidth : (readBuffer?.width || fullWidth));
      const h = Math.max(1, fullHeight > 1 ? fullHeight : (readBuffer?.height || fullHeight));
      const scale = Math.min(maxScale, Math.sqrt(650_000 / (w * h)));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      if (rayTarget.width !== tw || rayTarget.height !== th) rayTarget.setSize(tw, th);

      rayUniforms.uSceneDepth.value = depthTexture;
      rayUniforms.uCameraPos.value.copy(camera.position);
      rayUniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
      rayUniforms.uWorldFromView.value.copy(camera.matrixWorld);
      compositeUniforms.uSceneDepth.value = depthTexture;
      compositeUniforms.uViewFromClip.value.copy(camera.projectionMatrixInverse);
      compositeUniforms.uRayRes.value.set(tw, th);

      const previousTarget = renderer.getRenderTarget();
      const previousAutoClear = renderer.autoClear;
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      const previousShaderError = renderer.debug.onShaderError;
      const diagnostics = renderer.debug.checkShaderErrors;
      let shaderFailed = false;
      if (!verified) {
        if (diagnostics !== false) renderer.debug.checkShaderErrors = true;
        renderer.debug.onShaderError = (...args) => {
          shaderFailed = true;
          if (previousShaderError) previousShaderError(...args);
          else console.warn('Sun rays shader unavailable');
        };
      }

      try {
        const gl = renderer.getContext();
        if (fallbackShadow && rayUniforms.uShadowMap.value === fallbackShadow.depth && !fallbackCleared) {
          renderer.setRenderTarget(fallbackShadow.target);
          renderer.clear(false, true, false);
          fallbackCleared = true;
        }
        renderer.setRenderTarget(rayTarget);
        const grew = tw > verifiedW || th > verifiedH;
        if ((!fboVerified || grew) && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error('Sun rays framebuffer is incomplete');
        }
        fboVerified = true;
        if (tw > verifiedW) verifiedW = tw;
        if (th > verifiedH) verifiedH = th;

        renderer.autoClear = false;
        renderer.setClearColor(0, 0);
        renderer.clear(true, false, false);
        renderer.render(rayScene, rayCamera);
        if (shaderFailed) {
          failed = true;
          return;
        }

        renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
        renderer.render(compositeScene, rayCamera);
        if (shaderFailed) failed = true;
        else verified = true;
      } catch (error) {
        failed = true;
        console.warn('Volumetric sun rays unavailable', error);
      } finally {
        renderer.debug.checkShaderErrors = diagnostics;
        renderer.debug.onShaderError = previousShaderError;
        renderer.setRenderTarget(previousTarget);
        renderer.autoClear = previousAutoClear;
        renderer.setClearColor(clearColor, clearAlpha);
      }
    }

    override dispose() {
      rayTarget.dispose();
      fallbackShadow?.target.dispose();
      quadGeo.dispose();
      rayMaterial.dispose();
      compositeMaterial.dispose();
    }
  }

  const pass = new SunRaysPass();
  return {
    pass,
    rayMesh,
    compositeMesh,
    setDepthTexture(texture: THREE.Texture | null) {
      depthTexture = texture;
      rayUniforms.uSceneDepth.value = texture;
      compositeUniforms.uSceneDepth.value = texture;
    },
    restored() {
      failed = false;
      verified = false;
      fboVerified = false;
      verifiedW = 0;
      verifiedH = 0;
      fallbackCleared = false;
    },
    dispose() {
      pass.dispose();
    },
  };
}
