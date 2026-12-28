import * as THREE from 'three';

/**
 * Zero-network procedural Japanese urban signage atlas (`256×256`, 4×4 grid = 16 sign tiles).
 *
 * Used strictly at close range (`< 260 m`, Nyquist-faded cleanly beyond) on 1F storefront
 * fascia signboards and 2F–5F vertical `sode-kanban` signs to give dense urban quarters
 * (Marunouchi, Shibuya, Shinjuku, Ginza, Susukino, Tenjin) authentic Japanese typographic
 * texture without external network fetches or extra draw calls.
 *
 * Tile layout (col 0..3, row 0..3):
 * - Rows 0–1 (tiles 0..7): Horizontal shopfront fascia signboards (`kanji / katakana`).
 * - Rows 2–3 (tiles 8..15): Vertical `sode-kanban` pilaster signboards (stacked vertical glyphs).
 */

export const FACADE_SIGNAGE_GRID = 4;
export const FACADE_SIGNAGE_SIZE = 256;

export interface SignageTileSpec {
  readonly text: string;
  readonly vertical: boolean;
  readonly bg: string;
  readonly fg: string;
  readonly accent: string;
}

export const FACADE_SIGNAGE_TILES: readonly SignageTileSpec[] = [
  // Row 0–1: Horizontal storefront fascias
  { text: '珈琲館', vertical: false, bg: '#201814', fg: '#f4e6cc', accent: '#c98842' },
  { text: '書店', vertical: false, bg: '#18304d', fg: '#f2f5f8', accent: '#d9a441' },
  { text: '薬局', vertical: false, bg: '#144c34', fg: '#f6faf7', accent: '#62c38f' },
  { text: '食堂', vertical: false, bg: '#7a221d', fg: '#fff2dc', accent: '#e3b256' },
  { text: '写真館', vertical: false, bg: '#1c2b3a', fg: '#f4f7fa', accent: '#58b7c4' },
  { text: '喫茶', vertical: false, bg: '#3e271a', fg: '#f6e7ce', accent: '#d49a52' },
  { text: '和菓子', vertical: false, bg: '#2c3d28', fg: '#f5f1e6', accent: '#cfa65c' },
  { text: 'ホテル', vertical: false, bg: '#1d212b', fg: '#efe4c8', accent: '#b7975b' },
  // Row 2–3: Vertical sode-kanban signs
  { text: '珈琲', vertical: true, bg: '#251a14', fg: '#f7e9cf', accent: '#c98a44' },
  { text: '書店', vertical: true, bg: '#16355c', fg: '#f4f8fc', accent: '#e2b548' },
  { text: '写真', vertical: true, bg: '#153a45', fg: '#f2f9fb', accent: '#66c9d4' },
  { text: '居酒屋', vertical: true, bg: '#8a1f1c', fg: '#fff5e4', accent: '#ebb95b' },
  { text: '麺処', vertical: true, bg: '#8c4b14', fg: '#fff6e8', accent: '#f3d28a' },
  { text: '銀行', vertical: true, bg: '#193d6b', fg: '#f2f6fa', accent: '#7ab0e8' },
  { text: '美術', vertical: true, bg: '#282c34', fg: '#f2efe8', accent: '#c9a468' },
  { text: '本舗', vertical: true, bg: '#1b4a33', fg: '#f5f4ea', accent: '#d9b566' },
];

/**
 * Create a lightweight procedural 256×256 signage atlas texture.
 * Falls back cleanly to a 1×1 neutral `DataTexture` in non-DOM / Node unit-test environments.
 */
export function createFacadeSignageTexture(maxAnisotropy = 4): THREE.Texture {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    const fallback = new THREE.DataTexture(new Uint8Array([215, 208, 196, 255]), 1, 1);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = FACADE_SIGNAGE_SIZE;
  canvas.height = FACADE_SIGNAGE_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const fallback = new THREE.DataTexture(new Uint8Array([215, 208, 196, 255]), 1, 1);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    return fallback;
  }

  const cell = FACADE_SIGNAGE_SIZE / FACADE_SIGNAGE_GRID;
  ctx.fillStyle = '#1e2228';
  ctx.fillRect(0, 0, FACADE_SIGNAGE_SIZE, FACADE_SIGNAGE_SIZE);

  for (let i = 0; i < FACADE_SIGNAGE_TILES.length; i++) {
    const spec = FACADE_SIGNAGE_TILES[i];
    const col = i % FACADE_SIGNAGE_GRID;
    const row = Math.floor(i / FACADE_SIGNAGE_GRID);
    const x0 = col * cell;
    const y0 = row * cell;

    // Background plate
    ctx.fillStyle = spec.bg;
    ctx.fillRect(x0, y0, cell, cell);

    // Subtle crisp architectural border frame inside each tile (leaves 2px bleed gutter)
    ctx.strokeStyle = spec.accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(x0 + 3, y0 + 3, cell - 6, cell - 6);

    ctx.fillStyle = spec.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (!spec.vertical) {
      // Horizontal fascia band
      ctx.fillStyle = spec.accent;
      ctx.fillRect(x0 + 5, y0 + cell - 9, cell - 10, 3);
      ctx.fillStyle = spec.fg;
      const fontSize = spec.text.length <= 2 ? 22 : 17;
      ctx.font = `700 ${fontSize}px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif`;
      ctx.fillText(spec.text, x0 + cell * 0.5, y0 + cell * 0.46, cell - 10);
    } else {
      // Vertical sode-kanban stacked glyphs
      const chars = Array.from(spec.text);
      const n = Math.max(1, chars.length);
      const fontSize = n <= 2 ? 21 : 15;
      ctx.font = `700 ${fontSize}px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif`;
      const padY = 10;
      const usableH = cell - padY * 2;
      const stepY = usableH / n;
      for (let c = 0; c < n; c++) {
        ctx.fillText(chars[c], x0 + cell * 0.5, y0 + padY + stepY * (c + 0.5), cell - 12);
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, Math.min(4, maxAnisotropy));
  tex.needsUpdate = true;
  return tex;
}
