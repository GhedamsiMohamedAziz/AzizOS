/**
 * Version reported in `DaemonHealth.version`, read at runtime from
 * `@aziz/azizd`'s own `package.json` (phase 6, lot C, revision 2 point 9).
 * Kept in sync with the repo root's `package.json` (the single source of
 * truth) by `scripts/set-version.mjs`.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const AZIZD_VERSION: string = (require('../package.json') as { version: string }).version;
