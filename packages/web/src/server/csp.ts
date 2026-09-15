/**
 * En-têtes de sécurité et CSP du bundle.
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017) : aucune valeur n'a
 * changé, seul l'emplacement. Toute réponse du serveur passe par
 * {@link SECURITY_HEADERS} ; seule la page `GET /` ajoute la CSP à nonce.
 */

/**
 * Applied to EVERY response (HTML and JSON alike): the dashboard reads
 * sensitive on-disk state, so nothing it serves may be cached, sniffed into
 * another content type, or leak `?token=...` via a `Referer` header on an
 * outbound link.
 */
export const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Never framable: this dashboard reads sensitive on-disk state and mutates
  // live agents, so it must never be embeddable in someone else's page.
  'x-frame-options': 'DENY',
} as const;

/**
 * CSP for the React bundle (`GET /`) -- the ONLY page this server serves.
 *
 * - `script-src 'nonce-<n>'`: Vite emits `<script type="module">` and
 *   `<link rel="modulepreload">`, and `injectNonce` stamps this exact
 *   nonce on every one of them. No `'unsafe-inline'`, no `'strict-dynamic'`.
 * - `style-src 'self' 'nonce-<n>'`: Tailwind ships as a real CSS FILE we serve
 *   ourselves, hence `'self'`. The nonce covers the one runtime `<style>`
 *   element in the app -- `react-remove-scroll`'s body-scroll lock, pulled in
 *   by Radix's Dialog/Sheet/Select/DropdownMenu -- which `main.tsx` teaches to
 *   carry it via `get-nonce`'s `setNonce`. React's own `style={{...}}` props
 *   are applied through CSSOM, which CSP does not govern, so they need
 *   nothing. `'unsafe-inline'` is deliberately ABSENT: a nonce in this
 *   directive would make browsers ignore it anyway, and nothing needs it.
 * - `font-src 'self'`: system font stack only, but the directive is stated so
 *   a future webfont must be served by us rather than fetched from a CDN.
 * - `img-src 'self' data:`: `data:` for inline art, `'self'` for emitted assets.
 * - `connect-src 'self'`: the API polling, and nothing else.
 * - `base-uri 'none'` / `form-action 'none'`: nothing in this app submits or
 *   rebases URLs, so both are closed rather than left to `default-src`.
 * - `frame-ancestors 'none'`: `default-src` does NOT cover this directive, so
 *   it must be stated explicitly. `x-frame-options: DENY` (see
 *   {@link SECURITY_HEADERS}) already blocks framing in every browser that
 *   reads it, but `frame-ancestors` is the modern replacement and some
 *   browsers ignore `x-frame-options` when both are present -- belt and
 *   suspenders.
 */
export function bundleContentSecurityPolicy(nonce: string): string {
  return (
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; ` +
    `img-src 'self' data:; font-src 'self'; connect-src 'self'; ` +
    `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  );
}
