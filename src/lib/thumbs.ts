import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Small gallery thumbnail for a roll photo: public/thumbs/<slug>/<name>.webp when it has been
 * generated, otherwise the full photo so newly uploaded pictures still show.
 */
export function thumbOf(src: string): string {
  const m = src.match(/^\/photos\/([^/]+)\/([^/]+)\.jpg$/);
  if (!m) return src;
  const thumb = `/thumbs/${m[1]}/${m[2]}.webp`;
  return existsSync(join(process.cwd(), 'public', thumb)) ? thumb : src;
}

/**
 * Precompiled depth map for a roll photo: public/depth/<slug>/<name>.png when it has been
 * generated, otherwise '' so the 3D viewer falls back to in-browser estimation.
 */
export function depthOf(src: string): string {
  const m = src.match(/^\/photos\/([^/]+)\/([^/]+)\.jpg$/);
  if (!m || m[1] === 'samples') return '';
  const depth = `/depth/${m[1]}/${m[2]}.png`;
  return existsSync(join(process.cwd(), 'public', depth)) ? depth : '';
}
