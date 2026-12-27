import * as THREE from 'three';
import type { Env } from './env';
import { isLiveScene } from './task-yield.ts';
import {
  compileWithTimeout,
  createSlicedShaderWarmup,
  LIVE_COMPILE_SAFETY_MS,
  type SlicedShaderWarmup,
  type SlicedWarmupTarget,
  type WarmupPriority,
  type WarmupProgressListener,
} from './shader-compile.ts';

/** Layer for everything that casts a sun shadow. */
export const SHADOW_LAYER = 1;

export interface CreateSunShadowOptions {
  /** Shared sliced shader warmup instance so post and shadow share one time-sliced queue on non-KHR devices. */
  shaderWarmup?: SlicedShaderWarmup;
}

export interface SunShadowPrepareOptions {
  priority?: WarmupPriority;
  onProgress?: WarmupProgressListener;
}

/**
 * Sun shadows: a depth map rendered from the sun with an orthographic camera fitted around
 * the part of the city in view, reaching far enough toward the sun that the western mountains
 * throw their evening shadow across the basin. Re-rendered only when the sun or the region moves.
 * Objects with custom vertex shaders (the instanced buildings) bring their own depth material
 * in userData.depthMaterial. Shaders read the map through SHADOW_GLSL (env.ts) as a depth
 * texture with hardware comparison, which gives bilinear-filtered shadow edges.
 */
export function createSunShadow(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  env: Env,
  size: number,
  sharedWarmupOrOptions?: SlicedShaderWarmup | CreateSunShadowOptions,
) {
  let shadowSize = Math.max(1, Math.round(size));
  const createShadowTarget = (w: number, h: number) => {
    const nextDepth = new THREE.DepthTexture(w, h);
    nextDepth.compareFunction = THREE.LessEqualCompare;
    nextDepth.minFilter = THREE.LinearFilter;
    nextDepth.magFilter = THREE.LinearFilter;
    // Three requires a color attachment. RedFormat (1 B/px) is the slimmest WebGL2-valid format;
    // only the comparison depth texture is sampled.
    const nextTarget = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      depthTexture: nextDepth,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
    });
    nextTarget.texture.generateMipmaps = false;
    return { target: nextTarget, depth: nextDepth };
  };
  let { target, depth } = createShadowTarget(1, 1);
  let targetAllocated = false;
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 4000);
  camera.layers.set(SHADOW_LAYER);
  // Use BasicDepthPacking (color buffer is disabled via gl.drawBuffers([gl.NONE])) and FrontSide
  // culling by default to halve rasterized triangles on closed CCW meshes; keep DoubleSide only
  // when the caster's own material is explicitly DoubleSide (open sheets, foliage, thin canopies).
  const fallbackFront = new THREE.MeshDepthMaterial({
    depthPacking: THREE.BasicDepthPacking,
    side: THREE.FrontSide,
  });
  const fallbackDouble = new THREE.MeshDepthMaterial({
    depthPacking: THREE.BasicDepthPacking,
    side: THREE.DoubleSide,
  });
  function isDoubleSidedMaterial(material: THREE.Material | THREE.Material[] | undefined): boolean {
    if (!material) return false;
    if (Array.isArray(material)) return material.some((m) => m.side === THREE.DoubleSide);
    return material.side === THREE.DoubleSide;
  }
  function resolveDepthMaterial(mesh: THREE.Mesh): THREE.Material {
    const custom = mesh.userData.depthMaterial as THREE.Material | undefined;
    if (custom) return custom;
    return isDoubleSidedMaterial(mesh.material) ? fallbackDouble : fallbackFront;
  }
  env.uShadowMap.value = depth;
  // Even an unlit frame needs a complete depth texture bound to the shadow sampler.
  function clearShadow() {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.clear(false, true, false);
    renderer.setRenderTarget(prev);
    targetAllocated = true;
  }
  clearShadow();
  env.uShadowTexel.value.set(1 / shadowSize, 1 / shadowSize);

  const region = new THREE.Box3(new THREE.Vector3(-7500, 0, -6000), new THREE.Vector3(3200, 450, 6000));
  const center = new THREE.Vector3();
  const corner = new THREE.Vector3();
  const last = new THREE.Vector3(0, -1, 0);
  let dirty = true;
  let softDirty = false;
  let fastFlight = false;
  let disposed = false;
  const onContextLost = () => {
    target.dispose();
    targetAllocated = false;
    warmupTarget?.depthTexture?.dispose();
    warmupTarget?.dispose();
    warmupTarget = null;
  };
  const onContextRestored = () => {
    if (disposed) return;
    clearShadow();
    dirty = true;
    softDirty = false;
  };
  renderer.domElement.addEventListener('webglcontextlost', onContextLost);
  renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);
  let lastRender = 0;
  const providedWarmup =
    sharedWarmupOrOptions && 'enqueue' in sharedWarmupOrOptions
      ? sharedWarmupOrOptions
      : sharedWarmupOrOptions?.shaderWarmup;
  const ownsWarmup = !providedWarmup;
  const slicedWarmup = providedWarmup ?? createSlicedShaderWarmup(renderer);
  let warmupTarget: THREE.WebGLRenderTarget | null = null;
  const getWarmupTarget = (): THREE.WebGLRenderTarget => {
    if (!warmupTarget) {
      const wDepth = new THREE.DepthTexture(1, 1);
      wDepth.compareFunction = THREE.LessEqualCompare;
      wDepth.minFilter = THREE.LinearFilter;
      wDepth.magFilter = THREE.LinearFilter;
      warmupTarget = new THREE.WebGLRenderTarget(1, 1, {
        format: THREE.RedFormat,
        type: THREE.UnsignedByteType,
        depthTexture: wDepth,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        generateMipmaps: false,
        depthBuffer: true,
        stencilBuffer: false,
      });
      warmupTarget.texture.generateMipmaps = false;
    }
    return warmupTarget;
  };
  const depthWarmupDomain: SlicedWarmupTarget = {
    tag: 'sun-shadow-depth',
    getRenderTarget: getWarmupTarget,
    beforeRender(gl) {
      if ('drawBuffers' in gl && typeof gl.drawBuffers === 'function') {
        gl.drawBuffers([(gl as WebGL2RenderingContext).NONE]);
      }
    },
  };
  const swapped: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];

  function visitVisible(node: THREE.Object3D) {
    if (!node.visible) return;
    const m = node as THREE.Mesh;
    if (m.isMesh && node.layers.isEnabled(SHADOW_LAYER)) {
      swapped.push([m, m.material]);
      m.material = resolveDepthMaterial(m);
    }
    const children = node.children;
    for (let i = 0; i < children.length; i++) visitVisible(children[i]);
  }

  const shadowDir = new THREE.Vector3();

  function fit(sunDir: THREE.Vector3) {
    region.getCenter(center);
    // Keep the orthographic shadow camera slightly above the horizon plane during sub-horizon
    // twilight (alt -1.2°..+1.0°) so mountains still cast watertight basin shadows without
    // grazing coplanar shadow acne or terrain backface flips across alt = 0°.
    shadowDir.copy(sunDir);
    if (shadowDir.y < 0.018) {
      const hLen = Math.hypot(shadowDir.x, shadowDir.z) || 1;
      const clampedH = Math.sqrt(1 - 0.018 * 0.018);
      shadowDir.set(shadowDir.x / hLen * clampedH, 0.018, shadowDir.z / hLen * clampedH);
    }
    camera.position.copy(center).addScaledVector(shadowDir, 20000);
    camera.up.set(0, 1, 0);
    if (Math.abs(shadowDir.y) > 0.98) camera.up.set(0, 0, -1);
    camera.lookAt(center);
    camera.updateMatrixWorld();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? region.max.x : region.min.x, i & 2 ? region.max.y : region.min.y, i & 4 ? region.max.z : region.min.z);
      corner.applyMatrix4(camera.matrixWorldInverse);
      minX = Math.min(minX, corner.x); maxX = Math.max(maxX, corner.x);
      minY = Math.min(minY, corner.y); maxY = Math.max(maxY, corner.y);
      minZ = Math.min(minZ, corner.z); maxZ = Math.max(maxZ, corner.z);
    }
    camera.left = minX;
    camera.right = maxX;
    camera.bottom = minY;
    camera.top = maxY;
    // reach 16 km toward the sun so mountains between it and the city cast their shadows
    camera.near = Math.max(1, -maxZ - 16000);
    camera.far = -minZ + 50;
    camera.updateProjectionMatrix();
    env.uShadowMatrix.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    env.uShadowWorld.value = Math.max(maxX - minX, maxY - minY) / shadowSize;
    const grazing = 1 + 2.5 * Math.max(0, 1 - shadowDir.y / 0.12);
    env.uShadowBias.value = (1.5 * grazing) / (camera.far - camera.near);
  }

  return {
    /** Underlying sliced shader warmup scheduler (shared when provided to `createSunShadow`). */
    shaderWarmup: slicedWarmup,
    /** Precompile shadow-pass depth shaders (custom depthMaterial or fallback) before first sunlit render. */
    async prepare(
      object: THREE.Object3D,
      priorityOrOptions?: WarmupPriority | WarmupProgressListener | SunShadowPrepareOptions,
      onProgressArg?: WarmupProgressListener,
    ) {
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
      // Compile only actual shadow casters inside a dedicated proxy group. Traversing `object`
      // directly with the SHADOW_LAYER-only camera would also compile every non-caster's colour
      // material against zero lights, producing unused duplicate programs and clogging D3D11.
      const scratch = new THREE.Group();
      const instancedProxies: THREE.InstancedMesh[] = [];
      const seen = new Map<THREE.Material, Set<string>>();
      object.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || (!o.layers.isEnabled(SHADOW_LAYER) && !o.userData.depthMaterial)) return;
        const depthMat = resolveDepthMaterial(m);
        const isInstanced = Boolean((m as THREE.InstancedMesh).isInstancedMesh);
        const geo = m.geometry;
        const variant = `${isInstanced ? 1 : 0}:${geo?.attributes?.position ? 1 : 0}:${geo?.morphAttributes?.position?.length ? 1 : 0}`;
        let variants = seen.get(depthMat);
        if (!variants) {
          variants = new Set();
          seen.set(depthMat, variants);
        }
        if (variants.has(variant)) return;
        variants.add(variant);
        if (isInstanced) {
          const proxy = new THREE.InstancedMesh(geo, depthMat, 1);
          proxy.frustumCulled = false;
          instancedProxies.push(proxy);
          scratch.add(proxy);
        } else {
          const proxy = new THREE.Mesh(geo, depthMat);
          proxy.frustumCulled = false;
          scratch.add(proxy);
        }
      });
      if (!scratch.children.length) return;
      const disposeProxies = () => {
        for (const proxy of instancedProxies) proxy.dispose();
      };
      if (renderer.extensions?.has?.('KHR_parallel_shader_compile') && typeof renderer.compileAsync === 'function') {
        try {
          const total = scratch.children.length;
          if (onProgress && total > 1) {
            let done = 0;
            const prevTarget = renderer.getRenderTarget();
            const compiledJobs: Promise<unknown>[] = [];
            try {
              renderer.setRenderTarget(target);
              for (const child of scratch.children) {
                const compiled = renderer.compileAsync(child, camera, scene);
                compiledJobs.push(
                  compileWithTimeout(() => compiled, renderer.getContext?.(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000).then(() => {
                    onProgress(++done, total);
                  }),
                );
              }
            } finally {
              renderer.setRenderTarget(prevTarget);
            }
            await Promise.all(compiledJobs);
          } else {
            const prevTarget = renderer.getRenderTarget();
            let compiled: Promise<unknown>;
            try {
              renderer.setRenderTarget(target);
              compiled = renderer.compileAsync(scratch, camera, scene);
            } finally {
              renderer.setRenderTarget(prevTarget);
            }
            await compileWithTimeout(() => compiled, renderer.getContext?.(), isLiveScene() ? LIVE_COMPILE_SAFETY_MS : 12000);
            onProgress?.(total, total);
          }
        } finally {
          disposeProxies();
        }
        return;
      }
      if (typeof renderer.compile !== 'function' && typeof renderer.render !== 'function') {
        disposeProxies();
        return;
      }
      try {
        await slicedWarmup.enqueue(scratch, {
          camera,
          targetScene: scene,
          target: depthWarmupDomain,
          priority,
          onProgress,
        });
      } finally {
        disposeProxies();
      }
    },
    /** Fit the shadow to a new part of the world (for the campus view). */
    setRegion(box: THREE.Box3) {
      region.copy(box);
      dirty = true;
    },
    /** Resize the shadow map dynamically when the quality tier changes. */
    setSize(nextSize: number) {
      if (disposed) return;
      const clamped = Math.max(1, Math.min(renderer.capabilities?.maxTextureSize || 8192, Math.round(nextSize)));
      if (clamped === shadowSize) return;
      shadowSize = clamped;
      env.uShadowTexel.value.set(1 / shadowSize, 1 / shadowSize);
      // Immediately dispose an oversized RT so shrinking tiers or nighttime changes free VRAM right away.
      if (target.width > 1 && target.width !== shadowSize) {
        const oldTarget = target;
        const oldDepth = depth;
        oldTarget.dispose();
        oldDepth.dispose();
        const fresh = createShadowTarget(1, 1);
        target = fresh.target;
        depth = fresh.depth;
        env.uShadowMap.value = depth;
        clearShadow();
      }
      dirty = true;
    },
    /** Estimated GPU bytes held by the sun shadow depth + R8 color render target. */
    getRenderTargetBytes(): number {
      let bytes = 0;
      if (targetAllocated && !disposed) {
        // R8 color (1 B/px) + 24/32-bit depth texture (4 B/px) = 5 B/px, no mipmaps.
        bytes += target.width * target.height * 5;
      }
      if (warmupTarget && !disposed) {
        bytes += warmupTarget.width * warmupTarget.height * 5;
      }
      return bytes;
    },
    getRenderTargetTextures(): THREE.Texture[] {
      if (disposed) return [];
      const out: THREE.Texture[] = [depth, target.texture];
      if (warmupTarget) {
        out.push(warmupTarget.texture);
        if (warmupTarget.depthTexture) out.push(warmupTarget.depthTexture);
      }
      return out;
    },
    invalidate(immediate = true) {
      if (immediate) dirty = true;
      else softDirty = true;
    },
    /** Throttle deferred shadow invalidations during high-speed flight to avoid 4096^2 mid-cruise spikes. */
    setFastFlight(active: boolean) {
      fastFlight = Boolean(active);
    },
    /** The first directly lit frame needs the current shadow, including below the horizon at twilight. */
    update(sunDir: THREE.Vector3, directSun: number) {
      if (disposed) return;
      env.uShadowOn.value = directSun > 0 ? 1 : 0;
      if (directSun <= 0) {
        dirty = true;
        softDirty = false;
        return;
      }
      const alignment = last.dot(sunDir);
      const now = performance.now();
      const softInterval = fastFlight ? 1400 : 250;
      const softDue = softDirty && now - lastRender >= softInterval;
      if (!dirty && !softDue && alignment > Math.cos(0.0012)) return;
      // During active flight, pace region-shift shadow redraws to at most once every 1.4 s
      // unless the sun itself jumped significantly (> 2 deg), no shadow map exists yet, or tier resized the target.
      if (fastFlight && lastRender > 0 && target.width === shadowSize && now - lastRender < 1400 && alignment > Math.cos(2 * Math.PI / 180)) {
        return;
      }
      // Small movements can reuse a recent map. A time-slider jump needs the
      // new direction immediately, especially for long shadows at low sun.
      const lowSun = sunDir.y < 0.14;
      const minInterval = fastFlight ? 1400 : (lowSun ? 50 : 200);
      const minJump = lowSun ? 0.45 * Math.PI / 180 : 2 * Math.PI / 180;
      if (!dirty && !softDue && now - lastRender < minInterval && alignment > Math.cos(minJump)) return;
      lastRender = now;
      dirty = false;
      softDirty = false;
      last.copy(sunDir);
      if (target.width !== shadowSize) {
        const oldTarget = target;
        const oldDepth = depth;
        oldTarget.dispose();
        oldDepth.dispose();
        const fresh = createShadowTarget(shadowSize, shadowSize);
        target = fresh.target;
        depth = fresh.depth;
        env.uShadowMap.value = depth;
      }
      fit(sunDir);
      visitVisible(scene);
      const prevTarget = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      try {
        renderer.setRenderTarget(target);
        targetAllocated = true;
        // The draw buffer selection belongs to this framebuffer. Casters still run their discard tests.
        const gl = renderer.getContext() as WebGL2RenderingContext;
        gl.drawBuffers([gl.NONE]);
        renderer.autoClear = false;
        renderer.clear(false, true, false);
        renderer.render(scene, camera);
      } finally {
        for (const [mesh, material] of swapped) mesh.material = material;
        swapped.length = 0;
        renderer.setRenderTarget(prevTarget);
        renderer.autoClear = prevAutoClear;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      targetAllocated = false;
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      if (ownsWarmup) slicedWarmup.dispose();
      warmupTarget?.depthTexture?.dispose();
      warmupTarget?.dispose();
      warmupTarget = null;
      target.dispose();
      depth.dispose();
      fallbackFront.dispose();
      fallbackDouble.dispose();
    },
  };
}
