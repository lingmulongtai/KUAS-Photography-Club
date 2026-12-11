/**
 * Generate precompiled depth maps (public/depth/<slug>/<name>.png) for every published roll photo.
 *
 * Uses Depth Anything V2 Small via img-auto-parallax-build (resolution 518, 128 levels).
 * Run `node tools/make-depth-maps.mjs` after adding photos; up-to-date maps are skipped,
 * `--force` regenerates all maps, and maps of removed photos are deleted.
 */
import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDepthMap } from 'img-auto-parallax-build';

const args = process.argv.slice(2);
const force = args.includes('--force');
const dirArg = args.find((a) => !a.startsWith('-'));
const WORKTREE = dirArg ? resolve(dirArg) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = join(WORKTREE, 'public', 'photos');
const DEPTH = join(WORKTREE, 'public', 'depth');
const OPTIONS = { model: 'depth-anything', resolution: 518, levels: 128 };

const sources = [];
if (existsSync(PHOTOS)) {
  for (const slug of readdirSync(PHOTOS).sort()) {
    if (slug === 'samples') continue;
    const dir = join(PHOTOS, slug);
    if (!statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).sort()) {
      if (extname(file).toLowerCase() !== '.jpg') continue;
      sources.push({ slug, file, src: join(dir, file) });
    }
  }
}

let made = 0;
let skipped = 0;
let failed = 0;
let total = 0;

for (let i = 0; i < sources.length; i++) {
  const { slug, file, src } = sources[i];
  const base = file.slice(0, -extname(file).length);
  const dst = join(DEPTH, slug, `${base}.png`);
  try {
    const srcStat = statSync(src);
    if (!force && existsSync(dst)) {
      const dstStat = statSync(dst);
      if (dstStat.mtimeMs >= srcStat.mtimeMs) {
        skipped++;
        total += dstStat.size;
        continue;
      }
    }
    mkdirSync(dirname(dst), { recursive: true });
    const bytes = await readFile(src);
    const map = await generateDepthMap(bytes, OPTIONS);
    await writeFile(dst, map.png);
    made++;
    total += map.png.byteLength;
    if (made % 25 === 0 || i === sources.length - 1) {
      console.log(`[${i + 1}/${sources.length}] ${slug}/${base}.png (${map.width}x${map.height}, ${(map.png.byteLength / 1024).toFixed(1)} KB)`);
    }
  } catch (err) {
    failed++;
    console.error(`FAILED ${slug}/${file}:`, err instanceof Error ? err.message : err);
  }
}

// Remove depth maps whose source photo no longer exists and prune empty folders.
let removed = 0;
if (existsSync(DEPTH)) {
  for (const slug of readdirSync(DEPTH).sort()) {
    const dir = join(DEPTH, slug);
    if (!statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).sort()) {
      if (extname(file).toLowerCase() !== '.png') continue;
      const base = file.slice(0, -extname(file).length);
      const photo = join(PHOTOS, slug, `${base}.jpg`);
      if (slug === 'samples' || !existsSync(photo)) {
        unlinkSync(join(dir, file));
        removed++;
      }
    }
    if (readdirSync(dir).length === 0) {
      rmdirSync(dir);
    }
  }
}

console.log(`made ${made}, up to date ${skipped}, removed ${removed}, failed ${failed}, total ${(total / 1e6).toFixed(1)} MB`);
if (failed > 0) process.exitCode = 1;
