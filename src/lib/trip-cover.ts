/**
 * Pure legibility guard for trip-page lock-screen depth covers.
 *
 * Accepts only cutoffs where one or two compact solid subjects rise cleanly from
 * below into the lower edge of the title without slicing a depth slope, shredding
 * characters with twigs/leaves, or burying any glyph across parallax travel.
 */

export const COVER_STRENGTH = 0.025;
const COVER_FOCUS_DEPTH = 0.5;
const CUTOFF_FEATHER = 0.03;

export const OCCLUSION_MIN = 0.06;
export const OCCLUSION_MAX = 0.30;
export const GLYPH_OCCLUSION_MAX = 0.45;
export const SHORT_TITLE_MAX_GLYPHS = 3;
export const SHORT_OCCLUSION_MAX = 0.20;
export const SHORT_GLYPH_OCCLUSION_MAX = 0.35;
const HEAVY_GLYPH_THRESHOLD = 0.25;
const SHORT_HEAVY_GLYPH_THRESHOLD = 0.20;
const HEAVY_GLYPH_RATIO_MAX = 0.35;

const SLOPE_DELTA = 0.08;
const SLOPE_RATIO_MAX = 0.35;
const SUPPORT_RATIO_MIN = 0.85;
const COMPACT_RATIO_MIN = 0.90;
const MAX_COMPONENTS = 2;
const TARGET_OCCLUSION = 0.14;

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
  /** Per-glyph ink rects relative to the cover frame's top-left corner, in CSS px. */
  glyphs: readonly GlyphRect[];
}

export interface CoverGuardResult {
  /** Qualifying cutoff in 0..1, or null when the title must stay fully in front. */
  cutoff: number | null;
  totalOcclusion: number;
  maxTotalOcclusion: number;
  maxGlyphOcclusion: number;
}

const clamp01 = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v);

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

const FOCUS_KEYWORDS: Record<string, number> = {
  left: 0,
  top: 0,
  center: 0.5,
  right: 1,
  bottom: 1,
};

/** Parse a CSS `object-position` pair like `"50% 35%"` into normalized `[x, y]` fractions. */
export function parseFocusPosition(focus?: string): [number, number] {
  if (!focus) return [0.5, 0.5];
  const parts = focus.trim().toLowerCase().split(/\s+/);
  if (parts.length !== 2) return [0.5, 0.5];
  const parseAxis = (token: string): number | null => {
    if (token in FOCUS_KEYWORDS) return FOCUS_KEYWORDS[token];
    const m = token.match(/^(\d+(?:\.\d+)?)%$/);
    return m ? clamp01(Number(m[1]) / 100) : null;
  };
  const x = parseAxis(parts[0]);
  const y = parseAxis(parts[1]);
  return x !== null && y !== null ? [x, y] : [0.5, 0.5];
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

function autoZoomScale(pointer: readonly [number, number], aspect: number): number {
  const pull = Math.max(Math.abs(pointer[0]), Math.abs(pointer[1]));
  const reach = COVER_STRENGTH * Math.max(COVER_FOCUS_DEPTH, 1 - COVER_FOCUS_DEPTH) * pull;
  return 1 - 2 * Math.max(reach / aspect, reach);
}

interface ClippedGlyph {
  left: number;
  top: number;
  right: number;
  bottom: number;
  area: number;
  /** Precomputed cover-cropped image UV sample coordinates `[u0, v0, u1, v1, ...]`. */
  uvs: Float32Array;
  /** Depth nearness sampled at rest (`pointer = [0, 0]`). */
  restDepths: Float32Array;
}

function prepareGlyphs(
  depth: DepthMap,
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

    const sampleCount = GLYPH_GRID * GLYPH_GRID;
    const uvs = new Float32Array(sampleCount * 2);
    const restDepths = new Float32Array(sampleCount);
    let uvIdx = 0;
    let dIdx = 0;
    for (let gy = 0; gy < GLYPH_GRID; gy++) {
      const cy = (y0 + ((gy + 0.5) / GLYPH_GRID) * h) / bh;
      const v = cy * fit.scale[1] + fit.offset[1];
      for (let gx = 0; gx < GLYPH_GRID; gx++) {
        const cx = (x0 + ((gx + 0.5) / GLYPH_GRID) * w) / bw;
        const u = cx * fit.scale[0] + fit.offset[0];
        uvs[uvIdx++] = u;
        uvs[uvIdx++] = v;
        restDepths[dIdx++] = sampleDepthBilinear(depth, u, v);
      }
    }
    prepared.push({ left: x0, top: y0, right: x1, bottom: y1, area: w * h, uvs, restDepths });
  }
  return prepared;
}

interface TitleGrid {
  gw: number;
  gh: number;
  depths: Float32Array;
  /** >= 0 when cell overlaps a glyph (stores the bottom row index of that glyph's text line); -1 otherwise. */
  glyphLineBottomRow: Int16Array;
}

/**
 * Sample a regular 2D depth grid across the title bounding box plus a short strip below it
 * so support-from-below and connected-component checks run on exact spatial geometry.
 */
function buildTitleGrid(
  depth: DepthMap,
  glyphs: readonly ClippedGlyph[],
  box: readonly [number, number],
  fit: CoverFit,
): TitleGrid {
  const [bw, bh] = box;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxH = 0;

  // Group glyphs into horizontal text lines to determine each line's bottom edge.
  const lines: { cy: number; bottom: number; indices: number[] }[] = [];
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (g.left < minX) minX = g.left;
    if (g.right > maxX) maxX = g.right;
    if (g.top < minY) minY = g.top;
    if (g.bottom > maxY) maxY = g.bottom;
    const h = g.bottom - g.top;
    if (h > maxH) maxH = h;

    const cy = (g.top + g.bottom) * 0.5;
    let matched = false;
    for (const line of lines) {
      if (Math.abs(cy - line.cy) < h * 0.6) {
        line.indices.push(i);
        if (g.bottom > line.bottom) line.bottom = g.bottom;
        matched = true;
        break;
      }
    }
    if (!matched) lines.push({ cy, bottom: g.bottom, indices: [i] });
  }

  const glyphLineBottom = new Float32Array(glyphs.length);
  for (const line of lines) {
    for (const gi of line.indices) glyphLineBottom[gi] = line.bottom;
  }

  // Extend slightly below the title to confirm foreground subjects continue into the photo below.
  const belowPad = Math.min(bh - maxY, Math.max(4, maxH * 0.25));
  const gridBottom = maxY + belowPad;
  const gridW = Math.max(1, maxX - minX);
  const gridH = Math.max(1, gridBottom - minY);
  const cell = Math.max(2, maxH / GLYPH_GRID);
  const gw = Math.max(4, Math.round(gridW / cell));
  const gh = Math.max(4, Math.round(gridH / cell));
  const stepX = gridW / gw;
  const stepY = gridH / gh;

  const depths = new Float32Array(gw * gh);
  for (let r = 0; r < gh; r++) {
    const y = minY + (r + 0.5) * stepY;
    const v = (y / bh) * fit.scale[1] + fit.offset[1];
    for (let col = 0; col < gw; col++) {
      const x = minX + (col + 0.5) * stepX;
      const u = (x / bw) * fit.scale[0] + fit.offset[0];
      depths[r * gw + col] = sampleDepthBilinear(depth, u, v);
    }
  }

  const glyphLineBottomRow = new Int16Array(gw * gh).fill(-1);
  for (let gi = 0; gi < glyphs.length; gi++) {
    const g = glyphs[gi];
    let c0 = Math.max(0, Math.ceil((g.left - minX) / stepX - 0.5));
    let c1 = Math.min(gw - 1, Math.floor((g.right - minX) / stepX - 0.5));
    if (c0 > c1) {
      c0 = c1 = Math.max(0, Math.min(gw - 1, Math.floor(((g.left + g.right) * 0.5 - minX) / stepX)));
    }
    let r0 = Math.max(0, Math.ceil((g.top - minY) / stepY - 0.5));
    let r1 = Math.min(gh - 1, Math.floor((g.bottom - minY) / stepY - 0.5));
    if (r0 > r1) {
      r0 = r1 = Math.max(0, Math.min(gh - 1, Math.floor(((g.top + g.bottom) * 0.5 - minY) / stepY)));
    }
    const lbRow = Math.min(gh - 1, Math.max(r1, Math.floor((glyphLineBottom[gi] - minY) / stepY - 0.5)));
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * gw;
      for (let col = c0; col <= c1; col++) {
        if (lbRow > glyphLineBottomRow[rowOff + col]) {
          glyphLineBottomRow[rowOff + col] = lbRow;
        }
      }
    }
  }

  return { gw, gh, depths, glyphLineBottomRow };
}

function hardOcclusionAt(glyphs: readonly ClippedGlyph[], totalArea: number, threshold: number): number {
  let weighted = 0;
  for (let gi = 0; gi < glyphs.length; gi++) {
    const g = glyphs[gi];
    const ds = g.restDepths;
    let count = 0;
    for (let i = 0; i < ds.length; i++) {
      if (ds[i] >= threshold) count++;
    }
    weighted += (count / ds.length) * g.area;
  }
  return weighted / totalArea;
}

interface ShapeMetrics {
  supportRatio: number;
  compactRatio: number;
  significantComponents: number;
}

/** Check vertical support-from-below and connected-component compactness on the title grid. */
function evaluateShape(grid: TitleGrid, cutoff: number): ShapeMetrics | null {
  const { gw, gh, depths, glyphLineBottomRow } = grid;
  const total = gw * gh;
  const fg = new Uint8Array(total);
  let hitCount = 0;

  for (let i = 0; i < total; i++) {
    if (depths[i] >= cutoff) {
      fg[i] = 1;
      if (glyphLineBottomRow[i] >= 0) hitCount++;
    }
  }
  if (hitCount === 0) return null;

  // Rule 1b: every hidden sample must have solid foreground straight down to its line's bottom.
  let supported = 0;
  for (let r = 0; r < gh; r++) {
    const rowOff = r * gw;
    for (let col = 0; col < gw; col++) {
      const idx = rowOff + col;
      const lbRow = glyphLineBottomRow[idx];
      if (!fg[idx] || lbRow < 0) continue;
      let ok = true;
      for (let rr = r + 1; rr <= lbRow; rr++) {
        if (!fg[rr * gw + col]) {
          ok = false;
          break;
        }
      }
      if (ok) supported++;
    }
  }

  // Rule 1c: 8-connected foreground blobs overlapping glyphs; count those continuing below title.
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const compHits: number[] = [];
  const groundedHits: number[] = [];

  for (let i = 0; i < total; i++) {
    if (!fg[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let hits = 0;
    let maxR = (i / gw) | 0;

    while (head < tail) {
      const cur = queue[head++];
      const r = (cur / gw) | 0;
      const col = cur - r * gw;
      if (r > maxR) maxR = r;
      if (glyphLineBottomRow[cur] >= 0) hits++;

      for (let dr = -1; dr <= 1; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= gh) continue;
        const nRowOff = nr * gw;
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nc = col + dc;
          if (nc < 0 || nc >= gw) continue;
          const nIdx = nRowOff + nc;
          if (fg[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (hits > 0) {
      compHits.push(hits);
      if (maxR >= gh - 1) groundedHits.push(hits);
    }
  }

  groundedHits.sort((a, b) => b - a);
  const topGrounded = (groundedHits[0] ?? 0) + (groundedHits[1] ?? 0);
  const sigThreshold = Math.max(2, hitCount * 0.05);
  let significantComponents = 0;
  for (let i = 0; i < compHits.length; i++) {
    if (compHits[i] >= sigThreshold) significantComponents++;
  }

  return {
    supportRatio: supported / hitCount,
    compactRatio: topGrounded / hitCount,
    significantComponents,
  };
}

/**
 * Choose a depth `cutoff` for the foreground parallax layer so the `<h1>` slips subtly
 * behind a solid rising subject while staying clearly legible across all parallax motion.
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
  const fit = coverFitTransform(box, image, focus);
  const glyphs = prepareGlyphs(depth, input.glyphs, box, fit);
  if (!glyphs.length) return empty;

  let totalArea = 0;
  for (const g of glyphs) totalArea += g.area;

  const shortTitle = glyphs.length <= SHORT_TITLE_MAX_GLYPHS;
  const maxOccCap = shortTitle ? SHORT_OCCLUSION_MAX : OCCLUSION_MAX;
  const maxGlyphCap = shortTitle ? SHORT_GLYPH_OCCLUSION_MAX : GLYPH_OCCLUSION_MAX;
  const heavyThreshold = shortTitle ? SHORT_HEAVY_GLYPH_THRESHOLD : HEAVY_GLYPH_THRESHOLD;
  const maxHeavyGlyphs = shortTitle ? 1 : Math.floor(glyphs.length * HEAVY_GLYPH_RATIO_MAX + 1e-9);

  const aspect = image[0] / Math.max(image[1], 1);
  const grid = buildTitleGrid(depth, glyphs, box, fit);
  const samplesPerGlyph = GLYPH_GRID * GLYPH_GRID;
  const perGlyphMax = new Float32Array(glyphs.length);

  let best: CoverGuardResult | null = null;
  let bestCost = Infinity;

  for (let step = 10; step <= 90; step++) {
    const c = step / 100;

    // Rule 1a: reject depth slopes (water, ground, grass) whose mask shifts rapidly with cutoff.
    const hardOcc = hardOcclusionAt(glyphs, totalArea, c);
    if (hardOcc < OCCLUSION_MIN * 0.7 || hardOcc > maxOccCap + 0.05) continue;
    const occLo = hardOcclusionAt(glyphs, totalArea, c - SLOPE_DELTA);
    const occHi = hardOcclusionAt(glyphs, totalArea, c + SLOPE_DELTA);
    const slopeRatio = (occLo - occHi) / hardOcc;
    if (slopeRatio > SLOPE_RATIO_MAX) continue;

    // Rest-pose smoothstep occlusion (matches the WebGPU foreground shader).
    const lo = c - CUTOFF_FEATHER;
    const hi = c + CUTOFF_FEATHER;
    let restWeighted = 0;
    let restMaxGlyph = 0;
    for (let gi = 0; gi < glyphs.length; gi++) {
      const g = glyphs[gi];
      const ds = g.restDepths;
      let occSum = 0;
      for (let i = 0; i < ds.length; i++) {
        const n = ds[i];
        if (n >= hi) occSum += 1;
        else if (n > lo) occSum += smoothstep(lo, hi, n);
      }
      const gOcc = occSum / samplesPerGlyph;
      perGlyphMax[gi] = gOcc;
      if (gOcc > restMaxGlyph) restMaxGlyph = gOcc;
      restWeighted += gOcc * g.area;
    }
    const restTotal = restWeighted / totalArea;
    if (restTotal < OCCLUSION_MIN || restTotal > maxOccCap || restMaxGlyph > maxGlyphCap) continue;

    // Rules 1b & 1c: supported from below and compact (<= 2 grounded blobs continuing below title).
    const shape = evaluateShape(grid, c);
    if (
      !shape ||
      shape.supportRatio < SUPPORT_RATIO_MIN ||
      shape.compactRatio < COMPACT_RATIO_MIN ||
      shape.significantComponents > MAX_COMPONENTS
    ) {
      continue;
    }

    // Rule 1d: readability across the full parallax travel envelope.
    const plane = (1 + c) * 0.5;
    let maxTotal = restTotal;
    let minTotal = restTotal;
    let maxGlyph = restMaxGlyph;
    let exceeded = false;

    for (let p = 1; p < TRAVEL_POSES.length; p++) {
      const pointer = TRAVEL_POSES[p];
      const zoom = autoZoomScale(pointer, aspect);
      const shiftX = ((pointer[0] * COVER_STRENGTH) / aspect) * (plane - COVER_FOCUS_DEPTH);
      const shiftY = pointer[1] * COVER_STRENGTH * (plane - COVER_FOCUS_DEPTH);

      let poseWeighted = 0;
      for (let gi = 0; gi < glyphs.length; gi++) {
        const g = glyphs[gi];
        const uvs = g.uvs;
        let occSum = 0;
        for (let i = 0; i < uvs.length; i += 2) {
          const sx = clamp01(0.5 + (uvs[i] - 0.5) * zoom + shiftX);
          const sy = clamp01(0.5 + (uvs[i + 1] - 0.5) * zoom + shiftY);
          const n = sampleDepthBilinear(depth, sx, sy);
          if (n >= hi) occSum += 1;
          else if (n > lo) occSum += smoothstep(lo, hi, n);
        }
        const gOcc = occSum / samplesPerGlyph;
        if (gOcc > perGlyphMax[gi]) perGlyphMax[gi] = gOcc;
        if (gOcc > maxGlyph) maxGlyph = gOcc;
        poseWeighted += gOcc * g.area;
      }

      const poseTotal = poseWeighted / totalArea;
      if (poseTotal > maxTotal) maxTotal = poseTotal;
      if (poseTotal < minTotal) minTotal = poseTotal;
      if (maxTotal > maxOccCap || maxGlyph > maxGlyphCap) {
        exceeded = true;
        break;
      }
    }
    if (exceeded) continue;

    let heavyGlyphs = 0;
    for (let gi = 0; gi < glyphs.length; gi++) {
      if (perGlyphMax[gi] > heavyThreshold) heavyGlyphs++;
    }
    if (heavyGlyphs > maxHeavyGlyphs) continue;

    const cost =
      Math.abs(restTotal - TARGET_OCCLUSION) * 1.5 +
      slopeRatio * 2.0 +
      (1 - shape.supportRatio) * 2.0 +
      (1 - shape.compactRatio) * 2.0 +
      Math.max(0, maxGlyph - 0.35) * 0.8 +
      (maxTotal - minTotal) * 0.35;

    if (cost < bestCost) {
      bestCost = cost;
      best = {
        cutoff: c,
        totalOcclusion: restTotal,
        maxTotalOcclusion: maxTotal,
        maxGlyphOcclusion: maxGlyph,
      };
    }
  }

  return best ?? empty;
}
