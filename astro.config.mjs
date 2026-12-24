// @ts-check
import { defineConfig } from 'astro/config';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vercel from '@astrojs/vercel';
import sitemap from '@astrojs/sitemap';

const HOME_MODULEPRELOAD_PATTERNS = [
  { pattern: /^HomePage\.astro_astro_type_script_index_0_lang\.[^/]+\.js$/, highPriority: true },
  { pattern: /^home\.[^/]+\.js$/, highPriority: false },
  { pattern: /^three\.core\.[^/]+\.js$/, highPriority: false },
  { pattern: /^three\.module\.[^/]+\.js$/, highPriority: false },
  { pattern: /^home-scene\.[^/]+\.js$/, highPriority: false },
];

/** @param {string} outDir */
function injectHomePreloads(outDir) {
  const astroDir = join(outDir, '_astro');
  if (!existsSync(astroDir)) return;
  const files = readdirSync(astroDir).sort();
  /** @type {{ href: string; tag: string }[]} */
  const hints = [];
  // Preload only the critical ESM module graph (prioritizing the tiny entry script so Wave 2
  // asset priming starts early). Keep basis_transcoder.wasm/.js out of <head> preload because
  // KTX2Loader fetches them right when home-scene boots, long before aerial KTX2 downloads finish.
  for (const { pattern, highPriority } of HOME_MODULEPRELOAD_PATTERNS) {
    for (const file of files) {
      if (!pattern.test(file)) continue;
      const href = `/_astro/${file}`;
      const tag = highPriority
        ? `<link rel="modulepreload" href="${href}" fetchpriority="high">`
        : `<link rel="modulepreload" href="${href}">`;
      hints.push({ href, tag });
    }
  }
  if (!hints.length) return;

  for (const rel of ['index.html', join('en', 'index.html')]) {
    const htmlPath = join(outDir, rel);
    if (!existsSync(htmlPath)) continue;
    const html = readFileSync(htmlPath, 'utf8');
    const headEnd = html.indexOf('</head>');
    if (headEnd === -1) continue;
    const head = html.slice(0, headEnd);
    const missing = hints.filter(({ href }) => !head.includes(`href="${href}"`));
    if (!missing.length) continue;
    const injected = missing.map(({ tag }) => tag).join('');
    writeFileSync(htmlPath, html.slice(0, headEnd) + injected + html.slice(headEnd), 'utf8');
  }
}

/** @returns {import('astro').AstroIntegration} */
function homePreloadHints() {
  let rootDir = '';
  return {
    name: 'home-preload-hints',
    hooks: {
      'astro:config:done': ({ config }) => {
        rootDir = fileURLToPath(config.root);
      },
      'astro:build:done': ({ dir }) => {
        const targets = new Set([fileURLToPath(dir)]);
        if (rootDir) {
          const vercelStatic = join(rootDir, '.vercel', 'output', 'static');
          if (existsSync(vercelStatic)) targets.add(vercelStatic);
        }
        for (const outDir of targets) {
          injectHomePreloads(outDir);
        }
      },
    },
  };
}

function computeMapDataVersion() {
  const hash = createHash('sha256');
  const inputs = [
    'public/kyoto/terrain.json',
    'public/kyoto/regions.json',
    'public/kyoto/buildings.json',
    'public/kyoto/woodland-density-near.bin',
    'public/kyoto/forest-biome-near.bin',
    'public/kyoto/forest-tint-kyoto.bin.gz',
    'public/kyoto/voxel-landmarks-opening.vxb.gz',
    'public/kyoto/voxel-landmarks-deferred.vxb.gz',
    'public/kyoto/voxel-kyoto-station-far.vxb.gz',
    'public/kyoto/voxel-street-props.vsp.gz',
    'public/kyoto/kansai/ground.json',
    'public/kyoto/kansai/districts/index.json',
    'src/scripts/hero/ktx2-manifest.ts',
    'public/sw.js',
  ];
  for (const rel of inputs) {
    const file = fileURLToPath(new URL(rel, import.meta.url));
    if (!existsSync(file)) continue;
    hash.update(rel);
    hash.update(readFileSync(file));
  }
  return hash.digest('hex').slice(0, 10);
}

const mapDataVersion = computeMapDataVersion();

// Static site on Vercel. Everything is prerendered except the admin API (src/pages/api/admin/),
// which runs as Vercel functions.
export default defineConfig({
  site: 'https://kuas-photography-club.vercel.app',
  adapter: vercel(),
  integrations: [homePreloadHints(), sitemap({
    // Only prerendered public pages; never advertise admin/API/error routes.
    filter: (page) => !/^\/(?:admin(?:\/|$)|api(?:\/|$)|404(?:\.html|\/|$)|admin-build\.json)/.test(new URL(page).pathname),
  })],
  trailingSlash: 'ignore',
  build: { format: 'directory' },
  vite: {
    define: {
      __MAP_DATA_VERSION__: JSON.stringify(mapDataVersion),
    },
    optimizeDeps: {
      exclude: ['img-auto-parallax', 'onnxruntime-web'],
    },
    resolve: {
      alias: {
        // The package ships its JavaScript decoder alongside its public WebAssembly entry.
        'meshoptimizer/reference': fileURLToPath(new URL('meshopt_decoder_reference.js', import.meta.resolve('meshoptimizer'))),
      },
    },
    build: {
      // three.js is a large single dependency; it is only loaded by pages that use WebGL.
      chunkSizeWarningLimit: 900,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              // Keep Vite's preload helper and Rolldown's runtime out of optional ONNX/parallax chunks so home never imports onnxruntime-web.
              { name: 'vite-preload-helper', test: /preload-helper/, priority: 45 },
              { name: 'rolldown-runtime', test: /rolldown:runtime/, priority: 40 },
              { name: 'onnxruntime-web', test: /node_modules[\\/](?:onnxruntime-web|img-auto-parallax)/, priority: 30 },
            ],
          },
        },
      },
    },
  },
});
