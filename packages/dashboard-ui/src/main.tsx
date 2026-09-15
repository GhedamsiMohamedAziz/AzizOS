/**
 * Entry point.
 *
 * IMPORT ORDER MATTERS, and this is the one file where it is load-bearing.
 * `./csp-nonce` installs the CSP nonce shim as a MODULE SIDE EFFECT, and it is
 * imported first: `sonner` injects its stylesheet while its own module is
 * being evaluated — before any component renders — and ES modules are
 * evaluated in the order they are imported. Putting the shim in the first
 * import is therefore what guarantees it is in place before any dependency can
 * insert a `<style>`. See `csp-nonce.ts` for the whole story.
 */
import './csp-nonce';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from '@/App';
import './index.css';

const container = document.getElementById('root');
if (container === null) throw new Error('#root introuvable');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
