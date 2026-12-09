import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { defineConfig } from 'vitest/config';
import { bakedVersion } from './src/build-version.ts';

const pdfjsVersion = (JSON.parse(readFileSync(new URL('./node_modules/pdfjs-dist/package.json', import.meta.url), 'utf8')) as { version: string }).version;
const pdfjsAssets = 'assets/pdfjs-' + pdfjsVersion;
const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// The version the side column shows, baked in and fetched from nowhere.
const version = bakedVersion(process.env, (JSON.parse(readFileSync(at('../package.json'), 'utf8')) as { version: string }).version);

// The service a development page talks to. Its port is a setting of that service, so a
// developer whose service listens elsewhere says where: TYCHO_URL=http://127.0.0.1:8799.
const service = process.env.TYCHO_URL ?? 'http://127.0.0.1:8787';

export default defineConfig({
  base: process.env.TYCHO_CONSOLE_BASE ?? '/',
  plugins: [react(), tailwindcss(), viteStaticCopy({
    targets: ['cmaps', 'standard_fonts', 'iccs', 'wasm', 'LICENSE'].map(name => ({
      src: 'node_modules/pdfjs-dist/' + name, dest: pdfjsAssets, rename: { stripBase: 2 },
    })),
  })],
  define: { __TYCHO_VERSION__: JSON.stringify(version), __PDFJS_ASSETS__: JSON.stringify(pdfjsAssets + '/') },
  resolve: {
    alias: { '@shared': at('../shared'), '@': at('./src') },
  },
  build: {
    // The page is served under a policy that takes scripts, styles and fonts from this
    // origin only: nothing is inlined as a data: address.
    assetsInlineLimit: 0,
  },
  server: {
    fs: {
      allow: [at('.'), at('../shared'), at('../adapters')],
      // Linked worktrees managed by Tycho live under `<repo>/.git/tycho-worktrees/<id>/`, which
      // Vite's default `**/.git/**` deny glob matches against every source file in the worktree.
      ...(/(?:^|[\\/])\.git[\\/]tycho-worktrees(?:[\\/]|$)/.test(at('..'))
        ? { deny: ['.env', '.env.*', '*.{crt,pem}', at('../.git'), at('../.git/**')] }
        : {}),
    },
    // The Host header goes through as the browser sent it: the service checks a write's
    // Origin against it.
    proxy: { '/api': { target: service, changeOrigin: false }, '/login': { target: service, changeOrigin: false } },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
    restoreMocks: true,
  },
});
