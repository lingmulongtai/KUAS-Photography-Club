import * as THREE from 'three';

const EMPTY_F32 = new Float32Array(0);
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_U8 = new Uint8Array(0);
const EMPTY_I16 = new Int16Array(0);
const EMPTY_I8 = new Int8Array(0);

function emptyLike(array: THREE.TypedArray): THREE.TypedArray {
  if (array instanceof Float32Array) return EMPTY_F32;
  if (array instanceof Uint32Array) return EMPTY_U32;
  if (array instanceof Uint16Array) return EMPTY_U16;
  if (array instanceof Uint8Array || array instanceof Uint8ClampedArray) return EMPTY_U8;
  if (array instanceof Int16Array) return EMPTY_I16;
  if (array instanceof Int8Array) return EMPTY_I8;
  return EMPTY_F32;
}

const RELEASED_FLAG = Symbol('releasedAfterUpload');
let anyStaticBufferReleased = false;

/** Record that a static GPU resource released its CPU backing store after upload. */
export function markStaticBufferReleased(): void {
  anyStaticBufferReleased = true;
}

/** Returns true if any static geometry attribute or texture released its CPU backing store after GPU upload. */
export function hasReleasedStaticBuffers(): boolean {
  return anyStaticBufferReleased;
}

const MIN_RELEASE_BYTES = 4096;

/**
 * Release a static BufferAttribute's CPU TypedArray once WebGLRenderer uploads it to a VBO.
 * Preserves `count`, `itemSize`, and TypedArray type via a shared zero-length sentinel so
 * draw counts and byteLength inspections keep working without retaining megabytes on the JS heap.
 * Skips small (< 4 KB) attributes so shared unit primitives (unit boxes, sprite quads) stay intact.
 */
export function releaseAttributeOnUpload(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null | undefined,
): void {
  if (!attr) return;
  const target = attr instanceof THREE.InterleavedBufferAttribute ? attr.data : attr;
  if (!target || target.usage === THREE.DynamicDrawUsage) return;
  if ((target as unknown as Record<symbol, boolean>)[RELEASED_FLAG]) return;
  if (!target.array || target.array.byteLength < MIN_RELEASE_BYTES) return;
  (target as unknown as Record<symbol, boolean>)[RELEASED_FLAG] = true;
  const sentinel = emptyLike(target.array);
  const prev = target.onUploadCallback;
  target.onUpload(function (this: THREE.BufferAttribute | THREE.InterleavedBuffer) {
    if (prev && prev !== noop) prev.call(this);
    if (this.array && this.array.byteLength > 0) {
      this.array = sentinel;
      anyStaticBufferReleased = true;
    }
  });
}

function noop() {}

/**
 * Mark every static attribute (and index) of a BufferGeometry for CPU release after GPU upload.
 * Computes boundingSphere first when missing so frustum culling never needs CPU vertex reads later.
 */
export function releaseGeometryOnUpload(
  geometry: THREE.BufferGeometry | null | undefined,
  options?: { keep?: readonly string[]; skipBounds?: boolean },
): void {
  if (!geometry) return;
  const keep = options?.keep ? new Set(options.keep) : null;
  if (!options?.skipBounds && !geometry.boundingSphere && geometry.getAttribute('position')) {
    try {
      geometry.computeBoundingSphere();
    } catch {
      // Custom instanced/procedural geometries may supply explicit bounds separately.
    }
  }
  for (const [name, attr] of Object.entries(geometry.attributes)) {
    if (keep?.has(name)) continue;
    releaseAttributeOnUpload(attr);
  }
  if (!keep?.has('index') && geometry.index) {
    releaseAttributeOnUpload(geometry.index);
  }
}

/** Recursively mark all static mesh/points geometries in an Object3D subtree for post-upload CPU release. */
export function releaseObjectGeometriesOnUpload(
  root: THREE.Object3D | null | undefined,
  options?: { keep?: readonly string[]; skipBounds?: boolean },
): void {
  if (!root) return;
  const seen = new Set<THREE.BufferGeometry>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    const geo = mesh.geometry;
    if (geo && geo instanceof THREE.BufferGeometry && !seen.has(geo)) {
      seen.add(geo);
      releaseGeometryOnUpload(geo, options);
    }
  });
}
