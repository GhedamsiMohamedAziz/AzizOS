/**
 * Threat model H10: the repository claimed « tous les tiers sont épinglés »
 * while 23 of 568 installed packages were actually reviewed, none carried an
 * integrity hash in the review registry, and the gate read neither
 * `pnpm-lock.yaml` nor a single `package.json`.
 *
 * `scripts/scan-supply-chain.mjs` is the gate that closes it. These tests run
 * the real script as a real process:
 *
 *  - against THIS repository, which must pass;
 *  - against small but REAL pnpm-shaped checkouts on disk (a lockfile, a
 *    workspace file, manifests, and a `node_modules/.pnpm` store holding real
 *    package.json files), each mutated in exactly one way.
 *
 * No mock and no fake filesystem: a supply-chain gate proven against a
 * simulated tree proves nothing about the tree it will actually run on.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'scan-supply-chain.mjs');

interface ScanResult {
  readonly code: number;
  readonly output: string;
}

function runScan(root: string, ...flags: readonly string[]): ScanResult {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, ...flags], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return { code: result.status ?? -1, output: `${result.stdout}${result.stderr}` };
}

const INTEGRITY_LEFT_PAD =
  'sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQGinBN9yTQT3bFlCBy/aVx2HrNcqQGsdot8ghrjyrvMCoEg==';
const INTEGRITY_TINY = `sha512-${'A'.repeat(86)}==`;

interface FixtureOptions {
  /** Version specifier written in `packages/app/package.json` for `tiny-dep`. */
  readonly tinySpecifier?: string;
  /** Drop `tiny-dep`'s integrity line from the lockfile. */
  readonly dropIntegrity?: boolean;
  /** SPDX identifier the installed `tiny-dep` declares. */
  readonly tinyLicense?: string;
  /** Give the installed `tiny-dep` an install script. */
  readonly tinyPostinstall?: string;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Writes a real, minimal pnpm workspace: two packages, one of them installed. */
function buildFixture(root: string, options: FixtureOptions = {}): void {
  const tinySpecifier = options.tinySpecifier ?? '2.0.0';
  const tinyIntegrity = options.dropIntegrity ? '' : ` {integrity: ${INTEGRITY_TINY}}`;

  mkdirSync(join(root, 'docs', 'security'), { recursive: true });
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n', 'utf8');
  writeJson(join(root, 'package.json'), {
    name: 'fixture',
    private: true,
    devDependencies: { 'left-pad': '1.3.0' },
  });
  writeJson(join(root, 'packages', 'app', 'package.json'), {
    name: '@fixture/app',
    dependencies: { 'tiny-dep': tinySpecifier },
  });

  writeFileSync(
    join(root, 'pnpm-lock.yaml'),
    [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    devDependencies:',
      '      left-pad:',
      '        specifier: 1.3.0',
      '        version: 1.3.0',
      '',
      '  packages/app:',
      '    dependencies:',
      '      tiny-dep:',
      `        specifier: ${tinySpecifier}`,
      '        version: 2.0.0',
      '',
      'packages:',
      '',
      '  left-pad@1.3.0:',
      `    resolution: {integrity: ${INTEGRITY_LEFT_PAD}}`,
      '',
      '  tiny-dep@2.0.0:',
      `    resolution:${tinyIntegrity === '' ? ' {}' : tinyIntegrity}`,
      '',
      'snapshots:',
      '',
      '  left-pad@1.3.0: {}',
      '',
      '  tiny-dep@2.0.0: {}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeJson(join(root, 'stack.lock.json'), {
    updated_at: '2026-09-09',
    allowed_install_scripts: [],
    license_exceptions: [],
    dependencies: [
      {
        name: 'left-pad',
        kind: 'npm',
        version: '1.3.0',
        license: 'MIT',
        scan: 'green',
        status: 'pinned',
        role: 'fixture',
      },
      {
        name: 'tiny-dep',
        kind: 'npm',
        version: '2.0.0',
        license: 'MIT',
        scan: 'green',
        status: 'pinned',
        role: 'fixture',
      },
    ],
  });

  const store = join(root, 'node_modules', '.pnpm');
  writeJson(join(store, 'left-pad@1.3.0', 'node_modules', 'left-pad', 'package.json'), {
    name: 'left-pad',
    version: '1.3.0',
    license: 'MIT',
  });
  writeJson(join(store, 'tiny-dep@2.0.0', 'node_modules', 'tiny-dep', 'package.json'), {
    name: 'tiny-dep',
    version: '2.0.0',
    license: options.tinyLicense ?? 'MIT',
    ...(options.tinyPostinstall === undefined
      ? {}
      : { scripts: { postinstall: options.tinyPostinstall } }),
  });
}

describe('scan-supply-chain', () => {
  it('accepte le depot reel, rapport a jour compris', () => {
    const { code, output } = runScan(REPO_ROOT, '--check');
    expect(output).toContain('OK');
    expect(code).toBe(0);
  });

  it("nomme le paquet dont l'integrite manque dans le lock", async () => {
    const root = await mkdtemp(join(tmpdir(), 'aziz-supply-integrity-'));
    try {
      buildFixture(root, { dropIntegrity: true });
      const { code, output } = runScan(root);
      expect(code).toBe(1);
      expect(output).toContain('intégrité absente pour tiny-dep@2.0.0');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuse une dependance directe declaree en plage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aziz-supply-range-'));
    try {
      buildFixture(root, { tinySpecifier: '^2.0.0' });
      const { code, output } = runScan(root);
      expect(code).toBe(1);
      expect(output).toContain('packages/app/package.json : tiny-dep est déclaré "^2.0.0"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuse une licence hors allowlist tant quaucune exception nest justifiee', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aziz-supply-license-'));
    try {
      buildFixture(root, { tinyLicense: 'GPL-3.0-only' });
      const refused = runScan(root);
      expect(refused.code).toBe(1);
      expect(refused.output).toContain('tiny-dep@2.0.0 : licence "GPL-3.0-only" hors allowlist');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuse un script d'installation non allowliste, et l'accepte une fois justifie", async () => {
    const root = await mkdtemp(join(tmpdir(), 'aziz-supply-scripts-'));
    try {
      buildFixture(root, { tinyPostinstall: 'node steal.js' });
      const refused = runScan(root);
      expect(refused.code).toBe(1);
      expect(refused.output).toContain(
        "tiny-dep@2.0.0 : script d'installation (postinstall) non listé",
      );

      const registryPath = join(root, 'stack.lock.json');
      const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as Record<string, unknown>;
      registry['allowed_install_scripts'] = [
        {
          name: 'tiny-dep',
          version: '2.0.0',
          hooks: ['postinstall'],
          runs: false,
          justification: 'fixture : le script est neutralise par ignore-scripts',
        },
      ];
      writeJson(registryPath, registry);

      const accepted = runScan(root);
      expect(accepted.output).toContain('OK');
      expect(accepted.code).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
