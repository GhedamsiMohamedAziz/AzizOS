/**
 * Le service du bundle React : `GET /` (index + nonce) et `GET /assets/*`.
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017). Le 503 « bundle
 * absent », le nonce par requête et l'unique dérogation au `no-store` (les
 * assets, dont le nom porte leur empreinte) sont inchangés.
 */

import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

import {
  bundleMissingPage,
  injectNonce,
  readDashboardAsset,
  readDashboardIndex,
} from '../dashboard-bundle.js';
import { bundleContentSecurityPolicy, SECURITY_HEADERS } from './csp.js';
import { writeJson } from './http.js';

/**
 * `GET /`: the React bundle's `index.html`, with a fresh per-request nonce
 * stamped on every tag Vite marked, under {@link bundleContentSecurityPolicy}.
 *
 * When the bundle has not been built (`dist/` is gitignored build output, so
 * a fresh clone has none) this answers **503** with a page that names the
 * command to run. A missing build is an operational state, not a crash: the
 * API routes keep working, which is what a monitor or the CLI needs.
 */
export async function serveBundleIndex(res: ServerResponse): Promise<void> {
  const html = await readDashboardIndex();
  if (html === null) {
    res.writeHead(503, {
      ...SECURITY_HEADERS,
      'content-type': 'text/html; charset=utf-8',
    });
    res.end(bundleMissingPage());
    return;
  }
  const nonce = randomBytes(16).toString('base64');
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': bundleContentSecurityPolicy(nonce),
  });
  res.end(injectNonce(html, nonce));
}

/**
 * The bundle's hashed assets. Content-addressed filenames make them safe
 * to cache forever, so this is the ONE route that opts out of the
 * no-store default in {@link SECURITY_HEADERS}.
 */
export async function serveBundleAsset(
  res: ServerResponse,
  relativeSegments: string[],
): Promise<void> {
  const asset = await readDashboardAsset(relativeSegments);
  if (asset === null) {
    writeJson(res, 404, { error: 'ressource inconnue' });
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': asset.contentType,
    'cache-control': 'public, max-age=31536000, immutable',
    'content-length': String(asset.body.byteLength),
  });
  res.end(asset.body);
}
