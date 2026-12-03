/** Probe the actual canvas so Three.js can reuse the context and its attributes. */
export function canRenderWebGL(canvas: HTMLCanvasElement | null, antialias: boolean): boolean {
  if (!canvas || typeof WebGL2RenderingContext === 'undefined') return false;
  const base: WebGLContextAttributes = {
    alpha: true,
    depth: true,
    stencil: false,
    antialias,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    failIfMajorPerformanceCaveat: false,
  };
  try {
    return !!(
      canvas.getContext('webgl2', { ...base, powerPreference: 'high-performance' }) ||
      canvas.getContext('webgl2', base)
    );
  } catch {
    return false;
  }
}
