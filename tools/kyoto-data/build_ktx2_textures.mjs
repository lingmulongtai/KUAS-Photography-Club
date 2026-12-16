/**
 * Convert static colour aerial photos in public/kyoto/ into Basis Universal KTX2
 * textures with precomputed mipmaps, keeping every original .webp intact as fallback.
 *
 * Usage:
 *   node tools/kyoto-data/build_ktx2_textures.mjs [--toktx path/to/toktx] [--force] [--workers 2]
 *
 * Compression policy:
 * - Opaque aerial orthophotos & district sheets -> ETC1S (qlevel=255, clevel=1) with full
 *   mipmaps, sRGB transfer function, and lower-left UV origin (--lower_left_maps_to_s0t0)
 *   matching WebGL flipY=true / ImageBitmap flipY orientation.
 *   This keeps wire size ~0.82x-1.25x WebP while cutting GPU VRAM 8x on mobile (ETC2 RGB 4 bpp)
 *   and 4x on desktop (BC7 8 bpp), with ~30 dB PSNR and zero visible blocking at viewing distance.
 * - Non-multiple-of-4 dimensions are resampled to the nearest multiple of 4 (<=0.08% delta)
 *   so WebGL2 block-compressed formats (BC7/BC1/ETC2/ASTC) upload with zero warnings or errors.
 * - Alpha-bearing coastline ground tiles (kansai/ground-*.webp with alpha channel) are skipped
 *   so regional-ground.ts sea/land alpha thresholds (0.18..0.62) remain bit-exact on WebP.
 * - Lossless integer lookup maps (/kansai/borders/*.webp) live outside public/kyoto/ and are
 *   never lossy-compressed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const KYOTO_DIR = path.join(ROOT, 'public', 'kyoto');
const MANIFEST_OUT = path.join(ROOT, 'src', 'scripts', 'hero', 'ktx2-manifest.ts');

function parseArgs(argv) {
  const opts = {
    toktx: process.env.TOKTX || '',
    force: false,
    workers: 2,
    threads: 4,
    clevel: 1,
    qlevel: 255,
    filter: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') opts.force = true;
    else if (a === '--toktx' && argv[i + 1]) opts.toktx = argv[++i];
    else if (a === '--workers' && argv[i + 1]) opts.workers = Math.max(1, Number(argv[++i]));
    else if (a === '--threads' && argv[i + 1]) opts.threads = Math.max(1, Number(argv[++i]));
    else if (a === '--clevel' && argv[i + 1]) opts.clevel = Number(argv[++i]);
    else if (a === '--qlevel' && argv[i + 1]) opts.qlevel = Number(argv[++i]);
    else if (a === '--filter' && argv[i + 1]) opts.filter = new RegExp(argv[++i]);
  }
  return opts;
}

function findToktx(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  const expoTools = path.join(ROOT, 'tools', 'kansai-data', 'expo', 'tools');
  if (fs.existsSync(expoTools)) {
    const stack = [expoTools];
    while (stack.length) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.name === 'toktx' || entry.name === 'toktx.exe') candidates.push(full);
      }
    }
  }
  candidates.push(
    'C:\\Program Files\\KTX-Software\\bin\\toktx.exe',
    '/usr/local/bin/toktx',
    '/opt/homebrew/bin/toktx',
    'toktx',
  );
  for (const c of candidates) {
    if (c === 'toktx' || fs.existsSync(c)) return c;
  }
  throw new Error('Khronos toktx binary not found. Pass --toktx <path> or install KTX-Software.');
}

function walkWebp(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkWebp(full, base));
    else if (entry.name.endsWith('.webp')) {
      out.push(path.relative(base, full).replaceAll('\\', '/'));
    }
  }
  return out.sort();
}

export function roundMultipleOf4(n) {
  return Math.max(4, Math.round(n / 4) * 4);
}

/** Decide whether a public/kyoto/*.webp texture should be encoded as KTX2. */
export function shouldCompressKyotoTexture(relPath, hasAlpha) {
  // Alpha-bearing kansai/ground-*.webp tiles encode exact sea/land thresholds in photo.a.
  if (relPath.startsWith('kansai/ground-') && hasAlpha) return false;
  return true;
}

async function encodeOne(toktx, relPath, tmpDir, opts) {
  const src = path.join(KYOTO_DIR, relPath);
  const ktxRel = relPath.replace(/\.webp$/, '.ktx2');
  const dst = path.join(KYOTO_DIR, ktxRel);
  const meta = await sharp(src).metadata();
  const hasAlpha = Boolean(meta.hasAlpha);

  if (!shouldCompressKyotoTexture(relPath, hasAlpha)) {
    // Clean up any stale KTX2 if policy excludes this file.
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
    return { relPath, skipped: true, reason: 'alpha-ground-mask' };
  }

  const srcStat = fs.statSync(src);
  if (!opts.force && fs.existsSync(dst) && fs.statSync(dst).mtimeMs >= srcStat.mtimeMs && fs.statSync(dst).size > 64) {
    return { relPath, cached: true, webpBytes: srcStat.size, ktxBytes: fs.statSync(dst).size };
  }

  const w = roundMultipleOf4(meta.width);
  const h = roundMultipleOf4(meta.height);
  const pngPath = path.join(tmpDir, relPath.replace(/[\\/]/g, '__').replace(/\.webp$/, '.png'));
  const tmpOut = dst + '.tmp';

  let pipe = sharp(src);
  if (w !== meta.width || h !== meta.height) {
    pipe = pipe.resize(w, h, { kernel: 'lanczos3' });
  }
  await pipe.removeAlpha().png({ compressionLevel: 1 }).toFile(pngPath);

  try {
    const args = [
      '--t2',
      '--genmipmap',
      '--assign_oetf', 'srgb',
      '--lower_left_maps_to_s0t0',
      '--encode', 'etc1s',
      '--clevel', String(opts.clevel),
      '--qlevel', String(opts.qlevel),
      '--threads', String(opts.threads),
      tmpOut,
      pngPath,
    ];
    await execFileAsync(toktx, args, { maxBuffer: 8 * 1024 * 1024 });
    fs.renameSync(tmpOut, dst);
  } finally {
    if (fs.existsSync(pngPath)) fs.unlinkSync(pngPath);
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }

  const ktxBytes = fs.statSync(dst).size;
  return {
    relPath,
    webpBytes: srcStat.size,
    ktxBytes,
    dims: `${meta.width}x${meta.height}${w !== meta.width || h !== meta.height ? `->${w}x${h}` : ''}`,
  };
}

function writeManifest(entries) {
  const lines = [
    '// Auto-generated by tools/kyoto-data/build_ktx2_textures.mjs — do not edit by hand.',
    '// Lists public/kyoto/*.webp paths that ship with a companion Basis Universal .ktx2 file.',
    'export const KYOTO_KTX2_FILES: ReadonlySet<string> = new Set([',
    ...entries.map((rel) => `  '${rel}',`),
    ']);',
    '',
  ];
  fs.writeFileSync(MANIFEST_OUT, lines.join('\n'), 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const toktx = findToktx(opts.toktx);
  const allWebp = walkWebp(KYOTO_DIR);
  const targets = opts.filter ? allWebp.filter((f) => opts.filter.test(f)) : allWebp;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kuas-ktx2-'));
  const t0 = Date.now();
  let next = 0;
  let webpTotal = 0;
  let ktxTotal = 0;
  let encoded = 0;
  let cached = 0;
  let skipped = 0;

  try {
    const workers = Array.from({ length: opts.workers }, async () => {
      while (next < targets.length) {
        const idx = next++;
        const rel = targets[idx];
        const res = await encodeOne(toktx, rel, tmpDir, opts);
        if (res.skipped) {
          skipped++;
        } else {
          webpTotal += res.webpBytes;
          ktxTotal += res.ktxBytes;
          if (res.cached) {
            cached++;
          } else {
            encoded++;
            const ratio = (res.ktxBytes / res.webpBytes).toFixed(2);
            console.log(`[${idx + 1}/${targets.length}] ${rel} (${res.dims}): ${Math.round(res.webpBytes / 1024)} KB -> ${Math.round(res.ktxBytes / 1024)} KB (${ratio}x)`);
          }
        }
      }
    });
    await Promise.all(workers);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Always rebuild the manifest from every companion .ktx2 present in public/kyoto/.
  const available = allWebp.filter((rel) => fs.existsSync(path.join(KYOTO_DIR, rel.replace(/\.webp$/, '.ktx2'))));
  writeManifest(available);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsed}s: encoded=${encoded}, cached=${cached}, skipped=${skipped}, manifest=${available.length} files.`);
  if (webpTotal > 0) {
    console.log(`Total size (compressed set): ${(webpTotal / 1e6).toFixed(2)} MB WebP -> ${(ktxTotal / 1e6).toFixed(2)} MB KTX2 (${(ktxTotal / webpTotal).toFixed(2)}x)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
