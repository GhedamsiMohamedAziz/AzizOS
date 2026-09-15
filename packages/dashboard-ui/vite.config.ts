/**
 * Vite build for the AZIZ dashboard front-end.
 *
 * SOVEREIGNTY: no CDN, no external font, no remote asset of any kind. The
 * whole bundle is emitted into `dist/` and served by `@aziz/web`'s
 * `DashboardServer` from 127.0.0.1 behind the same token guard as the rest
 * of the dashboard.
 *
 * CSP: `html.cspNonce` makes Vite stamp `nonce="__AZIZ_CSP_NONCE__"` on every
 * `<script>` / `<link rel="modulepreload">` / `<style>` tag it generates into
 * `index.html`. The server replaces that literal placeholder with a fresh
 * per-request nonce (see `dashboard-server.ts`'s `serveDashboardIndex`), so a
 * strict `script-src 'nonce-<n>'` policy holds without ever parsing HTML at
 * runtime -- a string replace on a placeholder Vite itself emitted, not a
 * regex guessing at tag shapes.
 *
 * `base: './'` keeps every emitted asset URL relative (`./assets/x.js`), so
 * the bundle does not care which path the server mounts it at.
 */
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** Literal placeholder Vite stamps into index.html; swapped per request by the server. */
export const CSP_NONCE_PLACEHOLDER = '__AZIZ_CSP_NONCE__';

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  html: {
    cspNonce: CSP_NONCE_PLACEHOLDER,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // No sourcemaps: they would ship the whole front-end source to any
    // browser that can reach the dashboard, for no operational benefit.
    sourcemap: false,
    assetsInlineLimit: 0,
  },
});
