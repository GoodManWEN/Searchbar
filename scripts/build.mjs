import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

const root = process.cwd();

// Step 1: Build Side Panel (HTML + ESM) and Service Worker (ESM)
await build({
  configFile: false,
  plugins: [react()],
  publicDir: resolve(root, 'public'),
  build: {
    outDir: resolve(root, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        sidepanel: resolve(root, 'src/sidepanel/index.html'),
        background: resolve(root, 'src/background/service-worker.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
});

// Step 2: Build each Content Script independently as self-contained IIFE (no top-level ESM imports)
const contentEntries = [
  ['search-watcher', 'src/content/search-watcher.ts'],
  ['detail-net-tap', 'src/content/detail-net-tap.ts'],
  ['detail-extractor', 'src/content/detail-extractor.ts'],
];

for (const [name, entry] of contentEntries) {
  await build({
    configFile: false,
    publicDir: false,
    build: {
      outDir: resolve(root, 'dist/content'),
      emptyOutDir: false,
      sourcemap: false,
      lib: {
        entry: resolve(root, entry),
        name: `CNKIHarvester_${name.replace(/-/g, '_')}`,
        formats: ['iife'],
        fileName: () => `${name}.js`,
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}

console.log('[CNKI Harvester] Production MV3 build complete -> dist/');
