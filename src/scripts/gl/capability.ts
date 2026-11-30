/** Probe the actual canvas so Three.js can reuse the context and its attributes. */
export function canRenderWebGL(canvas: HTMLCanvasElement | null, antialias: boolean): boolean {
  try {
    return typeof WebGL2RenderingContext !== 'undefined' && !!canvas?.getContext('webgl2', {
      alpha: true, depth: true, stencil: false, antialias, premultipliedAlpha: true,
      preserveDrawingBuffer: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false,
    });
  } catch {
    return false;
  }
}
