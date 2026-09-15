/**
 * Version reported by `aziz --version`, read at runtime from `@aziz/cli`'s
 * own `package.json` (phase 6, lot C, revision 2 point 9). Not the repo
 * root's `package.json`: once installed via `install.sh` the CLI is invoked
 * from `packages/cli/dist/main.js`, and only its own package's metadata is
 * guaranteed to sit one directory up in every layout. `scripts/set-version.mjs`
 * keeps this file's value in sync with the root, which stays the single
 * source of truth for the version number itself.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const CLI_VERSION: string = (require('../package.json') as { version: string }).version;
