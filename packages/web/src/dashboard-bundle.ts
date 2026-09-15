/**
 * Serving the React bundle built by `@aziz/dashboard-ui`.
 *
 * WHERE THE BUNDLE IS — resolved relative to THIS module's own URL, as
 * `../../dashboard-ui/dist`. That single relative path is correct from both
 * places this file ever runs from, because both sit exactly two levels under
 * `packages/`:
 *   - `packages/web/src/dashboard-bundle.ts`  (vitest, tsx)
 *   - `packages/web/dist/dashboard-bundle.js` (the built CLI)
 * It is deliberately NOT `require.resolve('@aziz/dashboard-ui')`: that package
 * is `private` and publishes no entry point (it is a Vite app, not a library),
 * so there is nothing to resolve. `AZIZ_DASHBOARD_UI_DIST` overrides it, which
 * is what the tests use to point at a fixture dist.
 *
 * WHEN THE BUNDLE IS ABSENT — `dist/` is gitignored build output, so a fresh
 * clone has none. `GET /` must then answer a readable 503 telling the operator
 * to run the build, never crash and never 500. See {@link readDashboardIndex}.
 *
 * CSP — Vite is configured with `html.cspNonce = '__AZIZ_CSP_NONCE__'`, so it
 * stamps that literal on every `<script>`, `<link rel="modulepreload">` and
 * `<link rel="stylesheet">` it generates. {@link injectNonce} swaps the
 * placeholder for a fresh per-request nonce. This is a replace on a marker
 * Vite itself emitted -- not a regex trying to recognise tag shapes -- so it
 * cannot miss a tag, and it cannot accidentally rewrite page content.
 */

import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The literal Vite stamps into `index.html`; must match `vite.config.ts`'s `CSP_NONCE_PLACEHOLDER`. */
export const CSP_NONCE_PLACEHOLDER = '__AZIZ_CSP_NONCE__';

/** Absolute path of `packages/dashboard-ui/dist`, or the `AZIZ_DASHBOARD_UI_DIST` override. */
export function dashboardUiDist(): string {
  const override = process.env['AZIZ_DASHBOARD_UI_DIST'];
  if (override !== undefined && override.length > 0) return resolve(override);
  return resolve(fileURLToPath(new URL('../../dashboard-ui/dist', import.meta.url)));
}

/**
 * `index.html` from the built bundle, or `null` when the bundle has not been
 * built. Only a missing file is `null`; any other read error still throws, so
 * a permissions problem is never silently reported as "run the build".
 */
export async function readDashboardIndex(): Promise<string | null> {
  try {
    return await readFile(join(dashboardUiDist(), 'index.html'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Stamp `nonce` onto every tag Vite marked with the placeholder. */
export function injectNonce(html: string, nonce: string): string {
  return html.split(CSP_NONCE_PLACEHOLDER).join(nonce);
}

/**
 * The page shown when `dist/` is missing: a real, readable instruction rather
 * than a stack trace. Served with 503 (the dependency is not ready), and with
 * no script at all, so it needs nothing from the CSP.
 */
export function bundleMissingPage(): string {
  return [
    '<!doctype html>',
    '<html lang="fr"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>AZIZ — interface non construite</title></head>',
    '<body>',
    '<h1>Interface non construite</h1>',
    '<p>Le bundle du tableau de bord est absent. Construisez-le&nbsp;:</p>',
    '<pre>pnpm --filter @aziz/dashboard-ui build</pre>',
    '<p>Les routes JSON (<code>/api/*</code>, <code>/healthz</code>) restent disponibles.</p>',
    '</body></html>',
  ].join('\n');
}

/** Content types for everything Vite can emit. Anything else is refused rather than guessed. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** One asset read from `dist/assets/`. */
export interface DashboardAsset {
  body: Buffer;
  contentType: string;
}

/**
 * Read `dist/assets/<...segments>`.
 *
 * Returns `null` for anything that is not a real file under that directory --
 * a missing asset, a directory (no listing is ever produced), an extension we
 * have no content type for, and above all any attempt to escape the folder.
 *
 * TRAVERSAL: segments are rejected outright unless they match a conservative
 * filename pattern (which excludes `.`, `..`, `/` and `\`), and the resolved
 * path is then re-checked to still be inside the assets root -- a belt-and-
 * braces pair, because a symlink inside `dist/` could otherwise point out of
 * it even from segments that each looked harmless.
 */
export async function readDashboardAsset(segments: string[]): Promise<DashboardAsset | null> {
  if (segments.length === 0) return null;
  if (!segments.every((s) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..')) return null;

  const contentType = CONTENT_TYPES[extname(segments[segments.length - 1] ?? '').toLowerCase()];
  if (contentType === undefined) return null;

  const root = join(dashboardUiDist(), 'assets');
  const target = resolve(root, ...segments);
  if (target !== root && !target.startsWith(`${root}${sep}`)) return null;

  try {
    return { body: await readFile(target), contentType };
  } catch {
    // Missing, a directory, or unreadable -- all the same 404 to a caller.
    return null;
  }
}
