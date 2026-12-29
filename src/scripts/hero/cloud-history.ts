import * as THREE from 'three';
import { ENV_GLSL } from './env.ts';
import { CLOUD_DEPTH_GLSL, HIGH_CLOUD_GLSL, HIGH_CLOUD_V2_GLSL } from './high-clouds.ts';
import { hasGuaranteedHalfFloatFbo, WEATHER_SCALE } from './cloud-columns.ts';

// Update vertical strips so every frame gets a similar share of the expensive sky rays.
const MIN_STRIPS = 6, MAX_STRIPS = 12;
const MAX_TEXELS = Math.floor(64 * 1024 * 1024 / (3 * 8)); // Three RGBA16F images.
const MAX_TURN = THREE.MathUtils.degToRad(2);

function skyImage() {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
  });
  target.texture.generateMipmaps = false;
  target.scissorTest = true;
  return { target, camera: new THREE.PerspectiveCamera(), clip: new THREE.Matrix4(), checked: false, allocated: false };
}
type SkyImage = ReturnType<typeof skyImage>;

/** Reproject two fully sampled cloud images about a fixed eye. Foreground depth and MSAA stay live. */
export function createCloudHistory(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, mesh: THREE.Mesh) {
  const original = mesh.material as THREE.ShaderMaterial;
  const isV2 = Boolean(original.defines?.CLOUDS_V2);
  const frozen = original.clone();
  const scene = new THREE.Scene();
  const proxy = new THREE.Mesh(mesh.geometry, frozen);
  proxy.frustumCulled = false;
  // Match main scene light counts so Three's program cache reuses the precompiled CLOUDS program.
  scene.add(proxy, new THREE.DirectionalLight(0), new THREE.HemisphereLight(0, 0));
  const images = [skyImage(), skyImage(), skyImage()];
  const fallbackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  fallbackTex.needsUpdate = true;
  const uniforms = {
    uSceneDepth: { value: null as THREE.Texture | null },
    uViewFromClip: { value: new THREE.Matrix4() },
    uDepthRes: { value: new THREE.Vector2(1, 1) },
    uDepthJitterUv: { value: new THREE.Vector2(0, 0) },
    uUseDepth: { value: false },
    uBase: { value: 850 },
    uTop: { value: 2600 },
    ...original.uniforms,
    uCloudPast: { value: fallbackTex as THREE.Texture }, uCloudPresent: { value: fallbackTex as THREE.Texture },
    uPastClip: { value: images[0].clip }, uPresentClip: { value: images[0].clip }, uCloudMix: { value: 0 },
  };
  const composite = new THREE.ShaderMaterial({
    uniforms, side: THREE.BackSide, transparent: true, depthTest: false, depthWrite: false,
    vertexShader: /* glsl */ `
      uniform mat4 uPastClip, uPresentClip;
      varying vec3 vPast, vPresent;
      varying vec3 vRay;
      void main(){
        vec4 world = modelMatrix * vec4(position, 1.);
        vec4 ray = vec4(world.xyz - cameraPosition, 0.);
        vRay = ray.xyz;
        vPast = (uPastClip * ray).xyw;
        vPresent = (uPresentClip * ray).xyw;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uCloudPast, uCloudPresent;
      uniform float uCloudMix;
      uniform float uBase, uTop;
      varying vec3 vPast, vPresent;
      varying vec3 vRay;
      ${ENV_GLSL}
      ${CLOUD_DEPTH_GLSL}
      uniform vec2 uDepthJitterUv;
      float cloudSceneDistJittered(){
        if (!uUseDepth) return 1e9;
        vec2 uv = clamp(gl_FragCoord.xy / max(uDepthRes, vec2(1.)), vec2(.0001), vec2(.9999));
        vec2 dUv = clamp(uv + uDepthJitterUv, vec2(.0001), vec2(.9999));
        float raw = textureLod(uSceneDepth, dUv, 0.).r;
        if (raw >= .99999) return 1e9;
        vec4 vp = uViewFromClip * vec4(uv * 2. - 1., raw * 2. - 1., 1.);
        return length(vp.xyz) / max(abs(vp.w), 1e-6);
      }
      const float K = ${WEATHER_SCALE};
      ${isV2 ? HIGH_CLOUD_V2_GLSL : HIGH_CLOUD_GLSL}
      void main(){
        vec3 rd = normalize(vRay);
        float sceneDist = cloudSceneDistJittered();
        float t0 = cloudSlabEntry(cameraPosition, rd, uBase, uTop);
        float slabVis = uUseDepth ? smoothstep(t0, t0 + 40., sceneDist) : 1.;
        bool pastOk = vPast.z > 1e-4;
        bool presOk = vPresent.z > 1e-4;
        vec2 past = pastOk ? vPast.xy / vPast.z : vec2(2.);
        vec2 pres = presOk ? vPresent.xy / vPresent.z : vec2(2.);
        vec4 a = pastOk ? texture2D(uCloudPast, .5 + .5 * past) : vec4(0.);
        vec4 b = presOk ? texture2D(uCloudPresent, .5 + .5 * pres) : vec4(0.);
        float edge = pastOk ? smoothstep(.96, .995, max(abs(past.x), abs(past.y))) : 1.;
        vec4 c = mix(a, b, max(uCloudMix, edge)) * slabVis;
        ${isV2 ? 'c = compositeHighClouds(c, highClouds(cameraPosition, rd, sceneDist), cameraPosition.y, rd.y);' : 'c += (1. - clamp(c.a, 0., 1.)) * highClouds(cameraPosition, rd, sceneDist);'}
        vec3 rgb = c.a > .00001 ? c.rgb / c.a : vec3(0.);
        bool ok = rgb.r < 1e20 && rgb.g < 1e20 && rgb.b < 1e20 && rgb.r > -1e20 && rgb.g > -1e20 && rgb.b > -1e20 && c.a >= 0. && c.a <= 1.001;
        gl_FragColor = ok && !any(isnan(rgb)) && !isnan(c.a) ? vec4(clamp(rgb, 0., 2000.), clamp(c.a, 0., 1.)) : vec4(0.);
      }
    `,
  });
  const mapping = new THREE.Matrix4(), corner = new THREE.Vector4();
  const savedColor = new THREE.Color(), lastEye = new THREE.Vector3(), lastTurn = new THREE.Quaternion();
  let present: SkyImage | undefined, past: SkyImage | undefined, writing: SkyImage | undefined;
  let strip = 0, strips = MIN_STRIPS, frameSeconds = .05, failed = false, verified = false, fboVerified = false;
  let weather: object | undefined, lastTravel = NaN, lastDate = NaN, lastFov = NaN, lastW = 0, lastH = 0;

  function reset() { past = present = writing = undefined; strip = 0; }

  function disposeAllocatedTargets() {
    reset();
    uniforms.uCloudPast.value = fallbackTex;
    uniforms.uCloudPresent.value = fallbackTex;
    for (const image of images) {
      if (!image.allocated && !image.checked) continue;
      image.target.dispose();
      image.allocated = false;
      image.checked = false;
    }
  }

  function releaseTargets() {
    disposeAllocatedTargets();
    weather = undefined;
  }

  function invalidate() {
    releaseTargets();
  }

  // All four live viewport corners must project inside the actual source image.
  function coverage(image: SkyImage) {
    mapping.multiplyMatrices(image.clip, camera.matrixWorld).multiply(camera.projectionMatrixInverse);
    let extent = 0;
    for (const x of [-1, 1]) for (const y of [-1, 1]) {
      corner.set(x, y, 0, 1).applyMatrix4(mapping);
      if (corner.w <= 0) return Infinity;
      extent = Math.max(extent, Math.abs(corner.x / corner.w), Math.abs(corner.y / corner.w));
    }
    return extent;
  }

  function begin(image: SkyImage, w: number, h: number, tw: number, th: number, paddedW: number, paddedH: number) {
    if (image.target.width !== tw || image.target.height !== th) { image.target.setSize(tw, th); image.checked = false; }
    const anchorLimit = 1 - .8 * (1 - Math.max(w / paddedW, h / paddedH));
    if (present && coverage(present) < anchorLimit) {
      // Keep identical sample positions on the cloud while the visitor slowly pans.
      image.camera.copy(present.camera, false);
      image.clip.copy(present.clip);
    } else {
      image.camera.copy(camera, false);
      const projection = image.camera.projectionMatrix;
      projection.elements[0] *= w / paddedW;
      projection.elements[5] *= h / paddedH;
      image.camera.projectionMatrixInverse.copy(projection).invert();
      image.clip.multiplyMatrices(projection, image.camera.matrixWorldInverse);
    }
    proxy.position.copy(mesh.position); proxy.quaternion.copy(mesh.quaternion); proxy.scale.copy(mesh.scale);
    // All strips of one image see one wind position, sun colour and weather.
    for (const name of Object.keys(original.uniforms)) {
      const value = original.uniforms[name].value, dest = frozen.uniforms[name];
      if (value && !value.isTexture && dest.value?.copy) dest.value.copy(value);
      else dest.value = value;
    }
    frozen.uniforms.uVolumeOnly.value = true;
    if (frozen.uniforms.uUseDepth) frozen.uniforms.uUseDepth.value = false;
  }

  function capture(image: SkyImage, part: number, count: number) {
    const target = image.target;
    const x = Math.floor(target.width * part / count);
    target.scissor.set(x, 0, Math.floor(target.width * (part + 1) / count) - x, target.height);
    const previous = renderer.getRenderTarget(), alpha = renderer.getClearAlpha(), auto = renderer.autoClear;
    renderer.getClearColor(savedColor);
    try {
      renderer.setRenderTarget(target);
      if (!image.checked) {
        // checkFramebufferStatus forces a synchronous GPU-process IPC flush on Chromium/ANGLE;
        // skip it when WebGL2 + EXT_color_buffer_(half_)float spec-guarantees RGBA16F completeness,
        // and otherwise verify once per context to avoid re-stalling on every view arrival.
        if (!fboVerified) {
          if (!hasGuaranteedHalfFloatFbo(renderer)) {
            const gl = renderer.getContext();
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete cloud framebuffer');
          }
          fboVerified = true;
        }
        image.checked = true;
      }
      image.allocated = true;
      renderer.autoClear = false;
      renderer.setClearColor(0, 0);
      renderer.clear(true, false, false);
      renderer.render(scene, image.camera);
    } finally {
      renderer.autoClear = auto;
      renderer.setClearColor(savedColor, alpha);
      renderer.setRenderTarget(previous);
    }
  }

  function disable(error: unknown) {
    console.warn('Using direct cloud rendering', error);
    failed = true;
    releaseTargets();
  }

  return {
    compositeMesh:new THREE.Mesh(mesh.geometry,composite),
    setDepthJitterUv(offset: THREE.Vector2) {
      uniforms.uDepthJitterUv.value = offset;
    },
    invalidate,
    releaseTargets,
    getRenderTargetBytes(): number {
      let bytes = 0;
      for (const image of images) {
        if (image.allocated) bytes += image.target.width * image.target.height * 8;
      }
      return bytes;
    },
    restored() {
      reset();
      weather = undefined;
      failed = verified = fboVerified = false;
      uniforms.uCloudPast.value = fallbackTex;
      uniforms.uCloudPresent.value = fallbackTex;
      for (const image of images) {
        image.allocated = false;
        image.checked = false;
      }
    },
    dispose() {
      releaseTargets();
      fallbackTex.dispose();
      frozen.dispose();
      composite.dispose();
    },
    render(w: number, h: number, currentWeather: object, travel: number, date: number, draw: () => void, elapsed = .05) {
      if (failed) return false;
      let paddedW = w + 2 * Math.ceil(w / 8), paddedH = h + 2 * Math.ceil(h / 8);
      const limit = renderer.capabilities.maxTextureSize;
      // Large buffers spend more rays beyond the viewport. Keep full sampling density,
      // use the narrower guard band, and let the coverage check re-anchor as the eye turns.
      if (w * h >= 1_000_000 || paddedW * paddedH > MAX_TEXELS || Math.max(paddedW, paddedH) > limit) {
        paddedW = w + 2 * Math.ceil(w / 16);
        paddedH = h + 2 * Math.ceil(h / 16);
      }
      const density = Math.min(1.125, limit / Math.max(paddedW, paddedH), Math.sqrt(MAX_TEXELS / (paddedW * paddedH)));
      const tw = Math.floor(paddedW * density), th = Math.floor(paddedH * density);
      if (density < 1) { invalidate(); return false; }
      camera.updateMatrixWorld();
      const turn = lastTurn.angleTo(camera.quaternion);
      const cut = weather !== currentWeather || travel !== lastTravel || Math.abs(date - lastDate) > 1500 ||
        lastW !== w || lastH !== h || lastFov !== camera.fov || lastEye.distanceToSquared(camera.position) > .0001 ||
        turn > MAX_TURN;
      if (elapsed > 0 && elapsed < .15) frameSeconds += (elapsed - frameSeconds) * .12;
      weather = currentWeather; lastTravel = travel; lastDate = date; lastW = w; lastH = h; lastFov = camera.fov;
      lastEye.copy(camera.position); lastTurn.copy(camera.quaternion);
      const activeSource = present ?? writing;
      if (cut || (activeSource && coverage(activeSource) > .995)) { disposeAllocatedTargets(); return false; }

      let shaderFailed = false;
      const oldHandler = renderer.debug.onShaderError,diagnostics=renderer.debug.checkShaderErrors;
      if(!verified && diagnostics!==false)renderer.debug.checkShaderErrors=true;
      if (!verified) renderer.debug.onShaderError = (...args) => { shaderFailed = true; oldHandler?.(...args); };
      try {
        try {
          if (!present || !past) {
            // Build the first high-resolution cloud field progressively across vertical strips while
            // cloudBlur keeps drawing smooth frames, avoiding a full-screen raymarch spike on arrival.
            if (!writing || strip === 0) {
              writing = images[0];
              strip = 0;
              begin(writing, w, h, tw, th, paddedW, paddedH);
              const margin = Math.min(paddedW / w - 1, paddedH / h - 1);
              const angle = Math.atan(margin * Math.tan(THREE.MathUtils.degToRad(camera.fov) * .5) * Math.min(1, camera.aspect));
              const turnLimit = Math.floor(.65 * angle / Math.max(turn, .0001));
              strips = THREE.MathUtils.clamp(Math.min(Math.round(.30 / frameSeconds), turnLimit), MIN_STRIPS, MAX_STRIPS);
            }
            capture(writing, strip++, strips);
            if (strip < strips) return false;
            present = past = writing;
            writing = undefined;
            strip = 0;
          } else {
            if (strip === 0) {
              writing = images.find(image => image !== past && image !== present)!;
              begin(writing, w, h, tw, th, paddedW, paddedH);
              // Refresh the full-resolution field about every 0.3 s, including on faster GPUs.
              // During a faster turn, finish sooner so the source still covers the viewport.
              const margin = Math.min(paddedW / w - 1, paddedH / h - 1);
              const angle = Math.atan(margin * Math.tan(THREE.MathUtils.degToRad(camera.fov) * .5) * Math.min(1, camera.aspect));
              const turnLimit = Math.floor(.65 * angle / Math.max(turn, .0001));
              strips = THREE.MathUtils.clamp(Math.min(Math.round(.30 / frameSeconds), turnLimit), MIN_STRIPS, MAX_STRIPS);
            }
            capture(writing!, strip++, strips);
          }
        } catch (error) { disable(error); return false; }
        uniforms.uCloudPast.value = past.target.texture; uniforms.uPastClip.value = past.clip;
        uniforms.uCloudPresent.value = present.target.texture; uniforms.uPresentClip.value = present.clip;
        uniforms.uCloudMix.value = strip / strips;
        mesh.material = composite;
        if (!shaderFailed) draw();
        if (shaderFailed) { disable(new Error('Cloud reprojection shader failed')); return false; }
        verified = true;
        if (strip === strips) { past = present; present = writing; strip = 0; }
        return true;
      } finally {
        mesh.material = original;
        renderer.debug.onShaderError = oldHandler;renderer.debug.checkShaderErrors=diagnostics;
      }
    },
  };
}
