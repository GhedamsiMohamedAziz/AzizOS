/**
 * CSP nonce plumbing. **This module must be imported FIRST**, before anything
 * that can reach a third-party library — see `main.tsx`.
 *
 * THE POLICY. The server sends `style-src 'self' 'nonce-<n>'` with no
 * `'unsafe-inline'`, so a `<style>` ELEMENT is applied only if it carries that
 * exact nonce. Everything we write ourselves is either a real CSS file
 * (Tailwind, `'self'`) or a React `style={{…}}` prop, which React applies
 * through CSSOM and CSP does not govern — so our own code needs nothing.
 *
 * THE PROBLEM. Two dependencies insert real `<style>` elements at runtime:
 *  - `sonner` injects its stylesheet with a bare `document.createElement`
 *    at MODULE-EVALUATION time, and exposes no way to pass a nonce;
 *  - `@radix-ui/react-scroll-area` renders a `<style>` for its viewport, and
 *    `react-remove-scroll` (Radix Dialog/Select/DropdownMenu scroll lock) does
 *    the same for the scroll lock.
 * Without a nonce every one of them is refused, the scroll lock and the
 * toaster silently lose their styling, and the console fills with violations.
 *
 * THE FIX, in two parts:
 *  1. `setNonce` teaches `react-style-singleton` (what `react-remove-scroll`
 *     inserts through) to stamp the nonce itself.
 *  2. `document.createElement` is wrapped so that EVERY `<style>` element
 *     created in this document is born carrying the nonce — including ones
 *     created inside a dependency we do not control, and including React's
 *     own, since React creates DOM nodes through this same function. The
 *     attribute has to exist before the element is inserted, which is why
 *     this is a creation-time wrapper and not a `MutationObserver`.
 *
 * The wrapper touches nothing but `style` elements, forwards its arguments
 * untouched, and is a no-op when the page was served without a nonce.
 *
 * WHY THE NONCE IS READ OFF A SCRIPT TAG: the server stamps a fresh nonce on
 * every tag Vite marked. The `nonce` CONTENT attribute is hidden from
 * `getAttribute` by design, but the `.nonce` IDL property still exposes it to
 * same-document script — which is exactly the intended way to read it back.
 */
import { setNonce } from 'get-nonce';

function readNonce(): string {
  const carrier = document.querySelector<HTMLScriptElement>('script[nonce]');
  return carrier?.nonce ?? '';
}

/**
 * Installs the shim. Exported for readability, and CALLED BELOW as a module
 * side effect: a caller in `main.tsx`'s body would already be too late, since
 * every static import — `sonner` included — is evaluated before that body runs.
 */
export function installCspNonce(): void {
  const nonce = readNonce();
  if (nonce.length === 0) return;

  setNonce(nonce);

  const originalCreateElement = document.createElement.bind(document);
  document.createElement = function createElementWithNonce(
    tagName: string,
    options?: ElementCreationOptions,
  ): HTMLElement {
    const element = originalCreateElement(tagName, options);
    if (element instanceof HTMLStyleElement) element.setAttribute('nonce', nonce);
    return element;
  };
}

installCspNonce();
