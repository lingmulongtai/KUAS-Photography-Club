// @ts-check
import { defineConfig } from 'astro/config';
import { fileURLToPath } from 'node:url';
import vercel from '@astrojs/vercel';
import sitemap from '@astrojs/sitemap';

// Static site on Vercel. Everything is prerendered except the admin API (src/pages/api/admin/),
// which runs as Vercel functions.
export default defineConfig({
  site: 'https://kuas-photography-club.vercel.app',
  adapter: vercel(),
  integrations: [sitemap({
    // Only prerendered public pages; never advertise admin/API/error routes.
    filter: (page) => !/^\/(?:admin(?:\/|$)|api(?:\/|$)|404(?:\.html|\/|$)|admin-build\.json)/.test(new URL(page).pathname),
  })],
  trailingSlash: 'ignore',
  build: { format: 'directory' },
  vite: {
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
              // Keep Rolldown's tiny runtime helpers out of optional ONNX/parallax chunks so home never imports onnxruntime-web.
              { name: 'rolldown-runtime', test: /rolldown:runtime/, priority: 40 },
              { name: 'onnxruntime-web', test: /node_modules[\\/](?:onnxruntime-web|img-auto-parallax)/, priority: 30 },
            ],
          },
        },
      },
    },
  },
});
