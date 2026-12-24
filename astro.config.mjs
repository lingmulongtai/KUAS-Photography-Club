// @ts-check
import { defineConfig } from 'astro/config';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vercel from '@astrojs/vercel';
import sitemap from '@astrojs/sitemap';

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
  integrations: [sitemap({
    // Only prerendered public pages; never advertise admin/API/error/spike routes.
    filter: (page) => !/^\/(?:admin(?:\/|$)|api(?:\/|$)|404(?:\.html|\/|$)|admin-build\.json|webgpu-spike(?:\/|$))/.test(new URL(page).pathname),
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
