import * as THREE from 'three';
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { markStaticBufferReleased } from './geometry-memory.ts';
import { KYOTO_KTX2_FILES } from './ktx2-manifest.ts';
import { takeHeroAsset, type fetchWithRetry } from './startup-assets.ts';

export interface CompressedTextureSupport {
  astc: boolean;
  etc2: boolean;
  etc1: boolean;
  bptc: boolean;
  s3tc: boolean;
  pvrtc: boolean;
  any: boolean;
}

export interface ExtensionProbe {
  has(name: string): boolean;
}

const EMPTY_U8 = new Uint8Array(0);
const KTX2_WORKER_LIMIT = 2;

/** Inspect WebGL compressed texture extensions to decide whether KTX2 transcoding targets real GPU compression. */
export function detectCompressedTextureSupport(
  extensions: ExtensionProbe | null | undefined,
): CompressedTextureSupport {
  const has = (name: string) => Boolean(extensions?.has?.(name));
  const astc = has('WEBGL_compressed_texture_astc');
  const etc2 = has('WEBGL_compressed_texture_etc');
  const etc1 = has('WEBGL_compressed_texture_etc1');
  const bptc = has('EXT_texture_compression_bptc');
  const s3tc = has('WEBGL_compressed_texture_s3tc');
  const pvrtc = has('WEBGL_compressed_texture_pvrtc') || has('WEBKIT_WEBGL_compressed_texture_pvrtc');
  return {
    astc,
    etc2,
    etc1,
    bptc,
    s3tc,
    pvrtc,
    any: astc || etc2 || etc1 || bptc || s3tc || pvrtc,
  };
}

/**
 * Resolve a `/kyoto/` relative WebP asset name to its companion `.ktx2` path when
 * hardware compressed textures are available and the file is registered in the manifest.
 */
export function resolveKtx2File(
  file: string,
  manifest: ReadonlySet<string> = KYOTO_KTX2_FILES,
  support: Pick<CompressedTextureSupport, 'any'> | null | undefined = activeSupport,
): string | null {
  if (!support?.any) return null;
  if (!file.endsWith('.webp')) return null;
  if (!manifest.has(file)) return null;
  return file.slice(0, -5) + '.ktx2';
}

/**
 * Release CPU-side transcoded block arrays once WebGLRenderer has uploaded every mip level to the GPU.
 * Keeps mip dimensions intact while freeing JS heap memory (the hero reloads cleanly on context restore).
 */
export function releaseCompressedMipmapsOnUpload(texture: THREE.CompressedTexture): void {
  const prevOnUpdate = texture.onUpdate;
  texture.onUpdate = (uploaded) => {
    if (prevOnUpdate) prevOnUpdate(uploaded);
    if (!uploaded.source.dataReady) return;
    const mipmaps = (uploaded as THREE.CompressedTexture).mipmaps;
    if (!Array.isArray(mipmaps) || !mipmaps.length) return;
    let released = false;
    for (const mip of mipmaps) {
      if (mip?.data && mip.data.byteLength > 0) {
        mip.data = EMPTY_U8;
        released = true;
      }
    }
    if (released) {
      markStaticBufferReleased();
      uploaded.onUpdate = prevOnUpdate ?? null;
    }
  };
}

let activeLoader: KTX2Loader | null = null;
let activeSupport: CompressedTextureSupport | null = null;
let transcoderBroken = false;

export type Ktx2LoaderConstructor = new () => KTX2Loader;

/** Initialize the shared worker-backed KTX2Loader for the active hero WebGLRenderer. */
export function initKtx2Textures(
  renderer: THREE.WebGLRenderer,
  LoaderCtor: Ktx2LoaderConstructor,
): {
  loader: KTX2Loader | null;
  support: CompressedTextureSupport;
  dispose(): void;
} {
  const support = detectCompressedTextureSupport(renderer.extensions);
  activeSupport = support;
  transcoderBroken = false;

  if (!support.any || typeof Worker !== 'function' || typeof WebAssembly !== 'object') {
    activeLoader?.dispose();
    activeLoader = null;
    return { loader: null, support, dispose() {} };
  }

  activeLoader?.dispose();
  const loader = new LoaderCtor().setWorkerLimit(KTX2_WORKER_LIMIT).detectSupport(renderer);
  activeLoader = loader;
  // Pre-fetch & compile basis_transcoder.js + basis_transcoder.wasm in parallel with terrain/aerial
  // downloads instead of waiting serially until the first .ktx2 finishes downloading.
  const initFn = (loader as unknown as { init?: () => Promise<unknown> }).init;
  if (typeof initFn === 'function') {
    void Promise.resolve(initFn.call(loader)).catch(() => {});
  }

  return {
    loader,
    support,
    dispose() {
      if (activeLoader === loader) {
        activeLoader = null;
        activeSupport = null;
      }
      loader.dispose();
    },
  };
}

/** Return the shared hero KTX2Loader instance when initialized and healthy. */
export function getSharedKtx2Loader(): KTX2Loader | null {
  return transcoderBroken ? null : activeLoader;
}

/** Return the last detected compressed texture capability summary (or null before init). */
export function getCompressedTextureSupport(): CompressedTextureSupport | null {
  return activeSupport;
}

export interface Ktx2LoadDeps {
  loader?: Pick<KTX2Loader, 'parse'> | null;
  support?: Pick<CompressedTextureSupport, 'any'> | null;
  manifest?: ReadonlySet<string>;
  fetchImpl?: typeof fetchWithRetry;
}

/**
 * Attempt to fetch and worker-transcode a companion `.ktx2` texture for `file` under `baseUrl`.
 * Returns `null` when KTX2 is unavailable, unsupported, or not present in the manifest, or when
 * fetching/transcoding fails (allowing the caller to fall back seamlessly to the original `.webp`).
 */
export async function tryLoadKtx2Texture(
  baseUrl: string,
  file: string,
  maxAniso: number,
  priority?: RequestPriority,
  deps?: Ktx2LoadDeps,
): Promise<THREE.CompressedTexture | null> {
  if (!deps && transcoderBroken) return null;
  const support = deps ? deps.support : activeSupport;
  const loader = deps ? deps.loader : activeLoader;
  const manifest = deps?.manifest ?? KYOTO_KTX2_FILES;
  const request = deps?.fetchImpl ?? takeHeroAsset;

  if (!loader) return null;
  const ktxFile = resolveKtx2File(file, manifest, support);
  if (!ktxFile) return null;

  const url = baseUrl + ktxFile;
  try {
    const res = await request(url, priority ? { priority } : undefined);
    if (!res.ok) throw new Error(`${url} ${res.status}`);
    const buffer = await res.arrayBuffer();
    const texture = await new Promise<THREE.CompressedTexture>((resolve, reject) => {
      loader.parse(buffer, resolve, reject);
    });
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = maxAniso;
    texture.minFilter = texture.mipmaps.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    releaseCompressedMipmapsOnUpload(texture);
    return texture;
  } catch (error) {
    if (!deps && error instanceof Error && /transcoder|wasm|worker|basis/i.test(error.message)) {
      transcoderBroken = true;
    }
    console.warn(`KTX2 texture unavailable for ${file}; falling back to WebP`, error);
    return null;
  }
}

export interface CompressedTextureSampleRequest {
  texture: THREE.CompressedTexture;
  uv?: readonly [number, number, number, number];
  maxWidth?: number;
}

/**
 * Downsample a batch of GPU-compressed sRGB texture crops into sRGB RGBA Uint8Arrays
 * (north at row 0) using a single shared render target and shader program.
 */
export function sampleCompressedTextureBatch(
  renderer: THREE.WebGLRenderer,
  requests: readonly CompressedTextureSampleRequest[],
): { pixels: Uint8Array; width: number; height: number }[] {
  if (!requests.length) return [];
  const plans = requests.map(({ texture, uv = [0, 0, 1, 1], maxWidth = 512 }) => {
    const texW = Math.max(1, (texture.image as { width?: number } | undefined)?.width ?? 1);
    const texH = Math.max(1, (texture.image as { height?: number } | undefined)?.height ?? 1);
    const sw = Math.max(1, Math.round((uv[2] - uv[0]) * texW));
    const sh = Math.max(1, Math.round((uv[3] - uv[1]) * texH));
    const width = Math.max(1, Math.min(maxWidth, sw));
    const height = Math.max(1, Math.round((sh * width) / sw));
    return { texture, uv, width, height };
  });
  let maxW = 1, maxH = 1;
  for (const p of plans) {
    if (p.width > maxW) maxW = p.width;
    if (p.height > maxH) maxH = p.height;
  }

  const target = new THREE.WebGLRenderTarget(maxW, maxH, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const uMap = { value: plans[0].texture as THREE.Texture };
  const uRect = { value: new THREE.Vector4() };
  const material = new THREE.ShaderMaterial({
    uniforms: { uMap, uRect },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = position.xy * 0.5 + 0.5;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform vec4 uRect;
      varying vec2 vUv;
      void main() {
        // Row 0 of readRenderTargetPixels is bottom (vUv.y = 0) = north (uRect.w).
        vec2 sampleUv = vec2(mix(uRect.x, uRect.z, vUv.x), mix(uRect.w, uRect.y, vUv.y));
        vec3 lin = texture2D(uMap, sampleUv).rgb;
        vec3 srgb = mix(
          lin * 12.92,
          1.055 * pow(max(lin, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055,
          step(vec3(0.0031308), lin)
        );
        gl_FragColor = vec4(clamp(srgb, 0.0, 1.0), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const quad = new THREE.Mesh(geometry, material);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  const camera = new THREE.Camera();

  const prevTarget = renderer.getRenderTarget();
  const prevTone = renderer.toneMapping;
  const prevColorSpace = renderer.outputColorSpace;
  const prevAutoClear = renderer.autoClear;
  const results: { pixels: Uint8Array; width: number; height: number }[] = [];
  try {
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.autoClear = false;
    for (const plan of plans) {
      uMap.value = plan.texture;
      uRect.value.set(plan.uv[0], plan.uv[1], plan.uv[2], plan.uv[3]);
      target.viewport.set(0, 0, plan.width, plan.height);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      const pixels = new Uint8Array(plan.width * plan.height * 4);
      renderer.readRenderTargetPixels(target, 0, 0, plan.width, plan.height, pixels);
      results.push({ pixels, width: plan.width, height: plan.height });
    }
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.toneMapping = prevTone;
    renderer.outputColorSpace = prevColorSpace;
    renderer.autoClear = prevAutoClear;
    geometry.dispose();
    material.dispose();
    target.dispose();
  }
  return results;
}

/** Convenience wrapper for downsampling a single GPU-compressed texture crop. */
export function sampleCompressedTexturePixels(
  renderer: THREE.WebGLRenderer,
  texture: THREE.CompressedTexture,
  uv: readonly [number, number, number, number] = [0, 0, 1, 1],
  maxWidth = 512,
): { pixels: Uint8Array; width: number; height: number } {
  return sampleCompressedTextureBatch(renderer, [{ texture, uv, maxWidth }])[0];
}

/** Test helper to reset module-level loader state cleanly between unit tests. */
export function resetKtx2StateForTests(): void {
  activeLoader = null;
  activeSupport = null;
  transcoderBroken = false;
}
