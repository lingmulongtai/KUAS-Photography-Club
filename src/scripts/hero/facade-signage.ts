import * as THREE from 'three';

/**
 * Zero-network procedural Japanese urban signage atlas (`512×512`, 4×4 grid = 16 sign tiles,
 * crisp `128×128` per tile with 4 px solid bleed gutters).
 *
 * Used strictly at close range (`< 260 m`, Nyquist-faded cleanly beyond) on 1F storefront
 * fascia signboards and 2F–5F vertical `sode-kanban` signs to give dense urban quarters
 * (Shijo-Karasuma, Kawaramachi, Kyoto Station, Umeda, Namba, Shibuya, Ginza, Susukino)
 * authentic Japanese typographic texture without external network fetches or extra draw calls.
 *
 * Tile layout (col 0..3, row 0..3):
 * - Rows 0–1 (tiles 0..7): Horizontal shopfront fascia signboards (`kanji / katakana`).
 * - Rows 2–3 (tiles 8..15): Vertical `sode-kanban` pilaster signboards (stacked vertical glyphs).
 */

export const FACADE_SIGNAGE_GRID = 4;
export const FACADE_SIGNAGE_SIZE = 512;

export interface SignageTileSpec {
  readonly text: string;
  readonly vertical: boolean;
  readonly bg: string;
  readonly fg: string;
  readonly accent: string;
  readonly sub?: string;
}

export const FACADE_SIGNAGE_TILES: readonly SignageTileSpec[] = [
  // Row 0–1: Horizontal storefront fascias (warm wood, indigo navy, emerald, vermilion, tea-house, hotel)
  { text: '珈琲館', vertical: false, bg: '#221712', fg: '#f6e8ce', accent: '#cf8e46', sub: 'COFFEE' },
  { text: '書店', vertical: false, bg: '#162d4b', fg: '#f3f6fa', accent: '#dda842', sub: 'BOOKS' },
  { text: '薬局', vertical: false, bg: '#124a32', fg: '#f6fbf7', accent: '#5cc88e', sub: 'PHARMACY' },
  { text: '食堂', vertical: false, bg: '#7c201b', fg: '#fff3dd', accent: '#e7b658', sub: 'KYOTO' },
  { text: '写真館', vertical: false, bg: '#1a2c3c', fg: '#f4f8fb', accent: '#58bcc9', sub: 'PHOTO' },
  { text: '喫茶', vertical: false, bg: '#422819', fg: '#f7e9d0', accent: '#d99e54', sub: 'CAFE' },
  { text: '和菓子', vertical: false, bg: '#283f26', fg: '#f6f2e7', accent: '#d4ab60', sub: 'SWEETS' },
  { text: 'ホテル', vertical: false, bg: '#1b202b', fg: '#f2e7cc', accent: '#c2a060', sub: 'HOTEL' },
  // Row 2–3: Vertical sode-kanban signs
  { text: '珈琲', vertical: true, bg: '#261a13', fg: '#f8ead1', accent: '#ce8f48' },
  { text: '書店', vertical: true, bg: '#15345c', fg: '#f4f8fc', accent: '#e5b94c' },
  { text: '写真', vertical: true, bg: '#143b46', fg: '#f2fafc', accent: '#68cdd8' },
  { text: '居酒屋', vertical: true, bg: '#8c1e1b', fg: '#fff5e5', accent: '#eebc5e' },
  { text: '麺処', vertical: true, bg: '#8e4c14', fg: '#fff6e8', accent: '#f5d58e' },
  { text: '銀行', vertical: true, bg: '#183d6d', fg: '#f3f7fb', accent: '#7db4ec' },
  { text: '美術', vertical: true, bg: '#262b34', fg: '#f3f0e8', accent: '#cda86b' },
  { text: '本舗', vertical: true, bg: '#194b32', fg: '#f6f5eb', accent: '#dcb869' },
];

/**
 * Create a crisp procedural 512×512 Japanese shopfront & signage atlas texture (128×128 per tile).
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

  const cell = FACADE_SIGNAGE_SIZE / FACADE_SIGNAGE_GRID; // 128 px
  const gutter = 4;
  ctx.fillStyle = '#1e2228';
  ctx.fillRect(0, 0, FACADE_SIGNAGE_SIZE, FACADE_SIGNAGE_SIZE);

  for (let i = 0; i < FACADE_SIGNAGE_TILES.length; i++) {
    const spec = FACADE_SIGNAGE_TILES[i];
    const col = i % FACADE_SIGNAGE_GRID;
    const row = Math.floor(i / FACADE_SIGNAGE_GRID);
    const x0 = col * cell;
    const y0 = row * cell;

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, cell, cell);
    ctx.clip();

    // Solid full-cell plate color (ensures clean 4 px bleed gutter across mip levels)
    ctx.fillStyle = spec.bg;
    ctx.fillRect(x0, y0, cell, cell);

    // Subtle lightbox sheen inside the safe gutter area
    const sheen = ctx.createLinearGradient(x0, y0 + gutter, x0, y0 + cell - gutter);
    sheen.addColorStop(0, 'rgba(255, 250, 238, 0.11)');
    sheen.addColorStop(0.55, 'rgba(255, 250, 238, 0.0)');
    sheen.addColorStop(1, 'rgba(0, 0, 0, 0.18)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x0 + gutter, y0 + gutter, cell - gutter * 2, cell - gutter * 2);

    // Crisp outer architectural accent frame (leaves 4 px bleed gutter + 2 px margin)
    ctx.strokeStyle = spec.accent;
    ctx.lineWidth = 3;
    ctx.strokeRect(x0 + gutter + 2.5, y0 + gutter + 2.5, cell - (gutter + 2.5) * 2, cell - (gutter + 2.5) * 2);

    // Delicate inner hairline frame
    ctx.strokeStyle = 'rgba(255, 248, 232, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + gutter + 7, y0 + gutter + 7, cell - (gutter + 7) * 2, cell - (gutter + 7) * 2);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (!spec.vertical) {
      // Top thin accent rule & lower fascia ribbon bar
      ctx.fillStyle = spec.accent;
      ctx.fillRect(x0 + 12, y0 + 13, cell - 24, 2);
      ctx.fillRect(x0 + 11, y0 + cell - 24, cell - 22, 11);

      // Subtle small crest dots flanking the horizontal signboard
      ctx.beginPath();
      ctx.arc(x0 + 16, y0 + cell * 0.45, 2.5, 0, Math.PI * 2);
      ctx.arc(x0 + cell - 16, y0 + cell * 0.45, 2.5, 0, Math.PI * 2);
      ctx.fill();

      // Main crisp kanji/katakana typography with clean drop contrast
      const fontSize = spec.text.length <= 2 ? 38 : 30;
      ctx.font = `800 ${fontSize}px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif`;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
      ctx.fillText(spec.text, x0 + cell * 0.5 + 1.5, y0 + cell * 0.45 + 1.5, cell - 24);
      ctx.fillStyle = spec.fg;
      ctx.fillText(spec.text, x0 + cell * 0.5, y0 + cell * 0.45, cell - 24);

      if (spec.sub) {
        ctx.fillStyle = spec.bg;
        ctx.font = '800 9px sans-serif';
        ctx.fillText(spec.sub, x0 + cell * 0.5, y0 + cell - 18.5, cell - 26);
      }
    } else {
      // Vertical sode-kanban: small traditional crest emblem + crisp stacked vertical glyphs
      ctx.fillStyle = spec.accent;
      ctx.beginPath();
      ctx.arc(x0 + cell * 0.5, y0 + 21, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = spec.bg;
      ctx.beginPath();
      ctx.arc(x0 + cell * 0.5, y0 + 21, 2.6, 0, Math.PI * 2);
      ctx.fill();

      const chars = Array.from(spec.text);
      const n = Math.max(1, chars.length);
      const fontSize = n <= 2 ? 34 : 25;
      ctx.font = `800 ${fontSize}px "Hiragino Kaku Gothic ProN", "Yu Gothic", "Meiryo", sans-serif`;
      const topY = 33;
      const usableH = cell - topY - 14;
      const stepY = usableH / n;
      for (let c = 0; c < n; c++) {
        const cy = y0 + topY + stepY * (c + 0.5);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
        ctx.fillText(chars[c], x0 + cell * 0.5 + 1.2, cy + 1.2, cell - 24);
        ctx.fillStyle = spec.fg;
        ctx.fillText(chars[c], x0 + cell * 0.5, cy, cell - 24);
      }
    }

    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = Math.max(1, Math.min(8, maxAnisotropy));
  tex.needsUpdate = true;
  return tex;
}
