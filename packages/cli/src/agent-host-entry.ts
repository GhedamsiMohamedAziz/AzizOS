/**
 * Locating the built `agent-host` process entry point.
 *
 * Resolved through Node's own module resolution on
 * `@aziz/agent-host/package.json` (which the package exports for exactly this
 * purpose) rather than a hard-coded relative path: the CLI must keep working
 * whether it runs from the pnpm workspace, from a global install, or from a
 * linked checkout, where `../agent-host/dist` is not a stable location.
 */

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Absolute path of the agent-host package root. */
export function resolveAgentHostRoot(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve('@aziz/agent-host/package.json'));
}

/** Absolute path of the built `agent-host` entry point (`dist/main.js`). */
export function resolveAgentHostEntry(): string {
  return join(resolveAgentHostRoot(), 'dist', 'main.js');
}
