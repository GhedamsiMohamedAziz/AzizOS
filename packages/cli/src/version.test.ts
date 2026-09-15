/**
 * Phase 6, lot C, revision 2 point 9: `aziz --version` must match the repo
 * root's `package.json` -- the single source of truth `scripts/set-version.mjs`
 * syncs into every workspace package, `@aziz/cli` included.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildProgram } from './main.js';
import { CLI_VERSION } from './version.js';

const HERE = dirname(fileURLToPath(import.meta.url));
// packages/cli/src -> repo root
const REPO_ROOT = join(HERE, '..', '..', '..');

describe('CLI version', () => {
  it('matches the repo root package.json (single source of truth)', () => {
    const rootVersion = (
      JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }
    ).version;
    expect(CLI_VERSION).toBe(rootVersion);
  });

  it('is what `aziz --version` reports', () => {
    const program = buildProgram();
    expect(program.version()).toBe(CLI_VERSION);
  });
});
