/**
 * Pure legibility guard for trip-page lock-screen depth covers.
 *
 * Mirrors img-auto-parallax@0.3.3 (`fit.ts`, `utils.ts`, `shaders/parallax.wgsl`):
 * - Precompiled depth maps are 0..1 nearness (1 = nearest / brightest, 0 = farthest).
 * - `layer="foreground"` moves rigidly on plane `(1 + cutoff) * 0.5` with soft alpha
 *   `smoothstep(cutoff - 0.03, cutoff + 0.03, nearness)`.
 * - `zoom="auto"` zooms inward around UV center `(0.5, 0.5)` with pointer travel so edges
 *   never reveal out-of-frame pixels.
 */

export const COVER_STRENGTH = 0.025;
export const COVER_FOCUS_DEPTH = 0.5;
export const CUTOFF_FEATHER = 0.03;

export const OCCLUSION_MIN = 0.06;
export const OCCLUSION_MAX = 0.30;
export const GLYPH_OCCLUSION_MAX = 0.55;
export const SOLID_OCCLUSION_MIN = 0.04;
const TARGET_OCCLUSION = 0.16;

const GLYPH_GRID = 6;
const TRAVEL_POSES: readonly (readonly [number, number])[] = [
  [0, 0],
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

export interface DepthMap {
  width: number;
  height: number;
  /** Row-major 0..1 nearness values (1 = nearest, 0 = farthest). */
  nearness: ArrayLike<number>;
}

export interface GlyphRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CoverFit {
  scale: readonly [number, number];
  offset: readonly [number, number];
}

export interface CoverGuardInput {
  depth: DepthMap;
  /** Rendered cover frame [width, height] in CSS px. */
  box: readonly [number, number];
  /** Natural cover photo [width, height] in px. */
  image: readonly [number, number];
  /** Normalized object-position [x, y] in 0..1 (default [0.5, 0.5]). */
  focus?: readonly [number, number];
  /** Per-glyph rects relative to the cover frame's top-left corner, in CSS px. */
  glyphs: readonly GlyphRect[];
  strength?: number;
  focusDepth?: number;
  zoom?: 'auto' | 'fixed' | 'none';
}

export interface CutoffMetrics {
  cutoff: number;
  /** Area-weighted glyph occlusion at rest (`pointer = [0, 0]`). */
  totalOcclusion: number;
  /** Area-weighted solid foreground coverage (`nearness >= cutoff + 0.03`) at rest. */
  solidOcclusion: number;
  /** Fraction of glyph samples in the soft cutoff transition band at rest. */
  softBandRatio: number;
  /** Minimum total glyph occlusion across the parallax travel envelope. */
  minTotalOcclusion: number;
  /** Maximum total glyph occlusion across the parallax travel envelope. */
  maxTotalOcclusion: number;
  /** Maximum single-glyph occlusion across the parallax travel envelope. */
  maxGlyphOcclusion: number;
}

export interface CoverGuardResult {
  /** Qualifying cutoff in 0..1, or null when the title must stay fully in front. */
  cutoff: number | null;
  totalOcclusion: number;
  maxTotalOcclusion: number;
  maxGlyphOcclusion: number;
}

const clamp01 = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v);

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Parse a CSS percentage focus pair like `"50% 35%"` into normalized `[x, y]` fractions. */
export function parseFocusPosition(focus?: string): [number, number] {
  if (!focus) return [0.5, 0.5];
  const m = focus.trim().match(/^(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/);
  if (!m) return [0.5, 0.5];
  return [clamp01(Number(m[1]) / 100), clamp01(Number(m[2]) / 100)];
}

/** Decode grayscale RGBA pixel bytes (red channel, near = bright) into 0..1 nearness. */
export function rgbaToNearness(rgba: ArrayLike<number>, width: number, height: number): Float32Array {
  const count = width * height;
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = rgba[i * 4] / 255;
  return out;
}

/** Exact `object-fit: cover` canvas-UV to image-UV transform matching img-auto-parallax. */
export function coverFitTransform(
  box: readonly [number, number],
  image: readonly [number, number],
  focus: readonly [number, number] = [0.5, 0.5],
): CoverFit {
  const [bw, bh] = box;
  const [iw, ih] = image;
  if (!(bw > 0 && bh > 0 && iw > 0 && ih > 0)) {
    return { scale: [1, 1], offset: [0, 0] };
  }
  const factor = Math.max(bw / iw, bh / ih);
  const rw = iw * factor;
  const rh = ih * factor;
  return {
    scale: [bw / rw, bh / rh],
    offset: [(focus[0] * (rw - bw)) / rw, (focus[1] * (rh - bh)) / rh],
  };
}

/** Bilinear sample of a 0..1 nearness grid at normalized image UV `(u, v)`. */
export function sampleDepthBilinear(depth: DepthMap, u: number, v: number): number {
  const { width, height, nearness } = depth;
  if (!(width > 0 && height > 0)) return 0;
  const gx = Math.max(0, Math.min(width - 1, clamp01(u) * width - 0.5));
  const gy = Math.max(0, Math.min(height - 1, clamp01(v) * height - 0.5));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = gx - x0;
  const fy = gy - y0;
  const top = nearness[y0 * width + x0] * (1 - fx) + nearness[y0 * width + x1] * fx;
  const bottom = nearness[y1 * width + x0] * (1 - fx) + nearness[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

function parallaxZoomScale(
  mode: 'auto' | 'fixed' | 'none',
  pointer: readonly [number, number],
  strength: number,
  focusDepth: number,
  aspect: number,
): number {
  if (mode === 'none') return 1;
  const pull = Math.max(Math.abs(pointer[0]), Math.abs(pointer[1]));
  const reach = strength * Math.max(focusDepth, 1 - focusDepth) * (mode === 'fixed' ? Math.max(1, pull) : pull);
  return 1 - 2 * Math.max(reach / aspect, reach);
}

interface ClippedGlyph {
  area: number;
  /** Precomputed cover-cropped image UV sample coordinates `[u0, v0, u1, v1, ...]`. */
  uvs: Float32Array;
}

function prepareGlyphs(
  glyphs: readonly GlyphRect[],
  box: readonly [number, number],
  fit: CoverFit,
): ClippedGlyph[] {
  const [bw, bh] = box;
  if (!(bw > 0 && bh > 0)) return [];
  const prepared: ClippedGlyph[] = [];
  for (const g of glyphs) {
    if (!(g.width > 0.5 && g.height > 0.5)) continue;
    const x0 = Math.max(0, g.left);
    const y0 = Math.max(0, g.top);
    const x1 = Math.min(bw, g.left + g.width);
    const y1 = Math.min(bh, g.top + g.height);
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 0.5 && h > 0.5)) continue;

    const uvs = new Float32Array(GLYPH_GRID * GLYPH_GRID * 2);
    let idx = 0;
    for (let gy = 0; gy < GLYPH_GRID; gy++) {
      const cy = (y0 + ((gy + 0.5) / GLYPH_GRID) * h) / bh;
      const v = cy * fit.scale[1] + fit.offset[1];
      for (let gx = 0; gx < GLYPH_GRID; gx++) {
        const cx = (x0 + ((gx + 0.5) / GLYPH_GRID) * w) / bw;
        uvs[idx++] = cx * fit.scale[0] + fit.offset[0];
        uvs[idx++] = v;
      }
    }
    prepared.push({ area: w * h, uvs });
  }
  return prepared;
}

/** Evaluate one candidate cutoff across resting pose and full parallax travel. */
export function evaluateCutoff(input: CoverGuardInput, cutoff: number): CutoffMetrics | null {
  const { depth, box, image } = input;
  const focus = input.focus ?? [0.5, 0.5];
  const strength = input.strength ?? COVER_STRENGTH;
  const focusDepth = input.focusDepth ?? COVER_FOCUS_DEPTH;
  const zoomMode = input.zoom ?? 'auto';
  const fit = coverFitTransform(box, image, focus);
  const glyphs = prepareGlyphs(input.glyphs, box, fit);
  if (!glyphs.length) return null;

  const aspect = image[0] / Math.max(image[1], 1);
  return evaluatePrepared(depth, glyphs, aspect, strength, focusDepth, zoomMode, cutoff);
}

function evaluatePrepared(
  depth: DepthMap,
  glyphs: readonly ClippedGlyph[],
  aspect: number,
  strength: number,
  focusDepth: number,
  zoomMode: 'auto' | 'fixed' | 'none',
  cutoff: number,
): CutoffMetrics {
  const plane = (1 + cutoff) * 0.5;
  const lo = cutoff - CUTOFF_FEATHER;
  const hi = cutoff + CUTOFF_FEATHER;
  const samplesPerGlyph = GLYPH_GRID * GLYPH_GRID;

  let totalArea = 0;
  for (const g of glyphs) totalArea += g.area;

  let restTotal = 0;
  let restSolid = 0;
  let restSoft = 0;
  let minTotal = Infinity;
  let maxTotal = 0;
  let maxGlyph = 0;

  for (let p = 0; p < TRAVEL_POSES.length; p++) {
    const pointer = TRAVEL_POSES[p];
    const zoom = parallaxZoomScale(zoomMode, pointer, strength, focusDepth, aspect);
    const shiftX = (pointer[0] * strength / aspect) * (plane - focusDepth);
    const shiftY = pointer[1] * strength * (plane - focusDepth);

    let poseWeightedOcc = 0;
    let poseWeightedSolid = 0;
    let poseWeightedSoft = 0;

    for (let gi = 0; gi < glyphs.length; gi++) {
      const g = glyphs[gi];
      const uvs = g.uvs;
      let occSum = 0;
      let solidCount = 0;
      let softCount = 0;

      for (let i = 0; i < uvs.length; i += 2) {
        const sx = clamp01(0.5 + (uvs[i] - 0.5) * zoom + shiftX);
        const sy = clamp01(0.5 + (uvs[i + 1] - 0.5) * zoom + shiftY);
        const n = sampleDepthBilinear(depth, sx, sy);
        if (n >= hi) {
          occSum += 1;
          solidCount += 1;
        } else if (n > lo) {
          occSum += smoothstep(lo, hi, n);
          softCount += 1;
        }
      }

      const glyphOcc = occSum / samplesPerGlyph;
      if (glyphOcc > maxGlyph) maxGlyph = glyphOcc;
      poseWeightedOcc += glyphOcc * g.area;
      if (p === 0) {
        poseWeightedSolid += (solidCount / samplesPerGlyph) * g.area;
        poseWeightedSoft += (softCount / samplesPerGlyph) * g.area;
      }
    }

    const totalOcc = poseWeightedOcc / totalArea;
    if (p === 0) {
      restTotal = totalOcc;
      restSolid = poseWeightedSolid / totalArea;
      restSoft = poseWeightedSoft / totalArea;
    }
    if (totalOcc < minTotal) minTotal = totalOcc;
    if (totalOcc > maxTotal) maxTotal = totalOcc;
  }

  return {
    cutoff,
    totalOcclusion: restTotal,
    solidOcclusion: restSolid,
    softBandRatio: restSoft,
    minTotalOcclusion: minTotal,
    maxTotalOcclusion: maxTotal,
    maxGlyphOcclusion: maxGlyph,
  };
}

/**
 * Sample a coarse grid across the visible cropped frame once so we can prefer cutoffs
 * sitting in a genuine depth gap (few pixels near the threshold) over ones slicing a slope.
 */
function sampleFrameHistogram(depth: DepthMap, fit: CoverFit): Float32Array {
  const steps = 16;
  const values = new Float32Array(steps * steps);
  let idx = 0;
  for (let y = 0; y < steps; y++) {
    const v = ((y + 0.5) / steps) * fit.scale[1] + fit.offset[1];
    for (let x = 0; x < steps; x++) {
      const u = ((x + 0.5) / steps) * fit.scale[0] + fit.offset[0];
      values[idx++] = sampleDepthBilinear(depth, u, v);
    }
  }
  return values;
}

/**
 * Choose a depth `cutoff` for the foreground parallax layer so the `<h1>` slips subtly
 * behind the foreground subject while staying clearly legible across all parallax motion.
 * Returns `{ cutoff: null, ... }` when no threshold qualifies for the current viewport.
 */
export function chooseCoverCutoff(input: CoverGuardInput): CoverGuardResult {
  const empty: CoverGuardResult = {
    cutoff: null,
    totalOcclusion: 0,
    maxTotalOcclusion: 0,
    maxGlyphOcclusion: 0,
  };
  const { depth, box, image } = input;
  if (!(depth.width > 0 && depth.height > 0 && box[0] > 0 && box[1] > 0 && image[0] > 0 && image[1] > 0)) {
    return empty;
  }
  const focus = input.focus ?? [0.5, 0.5];
  const strength = input.strength ?? COVER_STRENGTH;
  const focusDepth = input.focusDepth ?? COVER_FOCUS_DEPTH;
  const zoomMode = input.zoom ?? 'auto';
  const fit = coverFitTransform(box, image, focus);
  const glyphs = prepareGlyphs(input.glyphs, box, fit);
  if (!glyphs.length) return empty;

  const aspect = image[0] / Math.max(image[1], 1);
  const frameSamples = sampleFrameHistogram(depth, fit);

  let best: CutoffMetrics | null = null;
  let bestCost = Infinity;

  for (let step = 12; step <= 94; step++) {
    const c = step / 100;
    const m = evaluatePrepared(depth, glyphs, aspect, strength, focusDepth, zoomMode, c);

    // Reject if too little visible tucking, too much occlusion, or a single glyph is buried.
    if (m.totalOcclusion < OCCLUSION_MIN) continue;
    if (m.maxTotalOcclusion > OCCLUSION_MAX) continue;
    if (m.maxGlyphOcclusion > GLYPH_OCCLUSION_MAX) continue;
    // Require genuine opaque foreground rather than a semi-transparent veil on a flat surface.
    if (m.solidOcclusion < SOLID_OCCLUSION_MIN || m.solidOcclusion < m.totalOcclusion * 0.5) continue;

    let marginLoad = 0;
    const marginRadius = 0.15;
    for (let i = 0; i < frameSamples.length; i++) {
      const dist = Math.abs(frameSamples[i] - c);
      if (dist < marginRadius) marginLoad += 1 - dist / marginRadius;
    }
    const edgeBandRatio = marginLoad / frameSamples.length;

    const cost =
      Math.abs(m.totalOcclusion - TARGET_OCCLUSION) * 1.4 +
      m.softBandRatio * 1.2 +
      edgeBandRatio * 0.9 +
      Math.max(0, m.maxGlyphOcclusion - 0.40) * 0.8 +
      (m.maxTotalOcclusion - m.minTotalOcclusion) * 0.35;

    if (cost < bestCost) {
      bestCost = cost;
      best = m;
    }
  }

  if (!best) return empty;
  return {
    cutoff: best.cutoff,
    totalOcclusion: best.totalOcclusion,
    maxTotalOcclusion: best.maxTotalOcclusion,
    maxGlyphOcclusion: best.maxGlyphOcclusion,
  };
}
