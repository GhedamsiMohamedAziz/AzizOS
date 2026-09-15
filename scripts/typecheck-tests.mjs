#!/usr/bin/env node
/**
 * Typecheck EVERY source file, tests included.
 *
 * `pnpm build` (`tsc -b`) compiles the shipped code only: each package's
 * `tsconfig.build.json` carries `"exclude": ["src/**\/*.test.ts"]`, because a
 * test file has no business landing in `dist/`. The consequence is that until
 * now nothing typechecked the test suites at all -- they were only ever
 * *transpiled* by vitest, which strips types without checking them. Test code
 * drifted away from the interfaces it exercises (handler objects missing the
 * methods added since, helpers called with arguments their signature refuses)
 * and nothing said a word.
 *
 * This script closes that hole: for every package it runs `tsc --noEmit`
 * against the package's own `tsconfig.json`, the one whose `include` covers
 * `src` (and `test`, where fixtures live) WITHOUT the build config's test
 * exclusion. It is wired into `pnpm verify` and therefore into CI, so a test
 * file that stops matching production types now fails the gate instead of
 * rotting.
 *
 * Packages are checked in parallel and every failing package is reported --
 * the run does not stop at the first one, so a single pass shows the whole
 * drift.
 */

import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');

/** Packages that own a non-build `tsconfig.json` (the one that includes tests). */
async function packagesToCheck() {
  const entries = await readdir(PACKAGES_DIR, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const config = join(PACKAGES_DIR, entry.name, 'tsconfig.json');
    const exists = await stat(config).then(
      () => true,
      () => false,
    );
    if (exists) found.push({ name: entry.name, config });
  }
  // The architecture tests live outside `packages/` and have their own
  // tsconfig (ARCHITECTURE.md §5); they are typechecked like a package.
  const archConfig = join(REPO_ROOT, 'architecture', 'tsconfig.json');
  if (
    await stat(archConfig).then(
      () => true,
      () => false,
    )
  ) {
    found.push({ name: 'architecture', config: archConfig });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

async function checkOne(pkg) {
  try {
    // The workspace's pinned TypeScript, never whatever `npx` resolves.
    await execFileAsync(process.execPath, [TSC, '-p', pkg.config, '--noEmit'], {
      cwd: REPO_ROOT,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { name: pkg.name, ok: true, output: '' };
  } catch (error) {
    // tsc reports diagnostics on stdout, not stderr.
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    return { name: pkg.name, ok: false, output: output === '' ? String(error) : output };
  }
}

const packages = await packagesToCheck();
if (packages.length === 0) {
  console.error('typecheck:tests: no packages/*/tsconfig.json found');
  process.exit(1);
}

console.log(`typecheck:tests: ${String(packages.length)} packages (tests included)`);
const results = await Promise.all(packages.map(checkOne));

let failed = 0;
for (const result of results) {
  if (result.ok) {
    console.log(`  ok   ${result.name}`);
    continue;
  }
  failed += 1;
  console.log(`  FAIL ${result.name}`);
  console.log(result.output.replace(/^/gm, '    '));
}

if (failed > 0) {
  console.error(
    `\ntypecheck:tests: ${String(failed)} package(s) failed. ` +
      'Test code must compile against the interfaces it exercises.',
  );
  process.exit(1);
}
console.log('typecheck:tests: all packages typecheck, tests included.');
