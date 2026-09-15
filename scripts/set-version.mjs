#!/usr/bin/env node
// Version sync: package.json at the repo root is the single source of
// truth. This script copies its "version" field into every workspace
// package's package.json (phase 6, lot C, revision 2 point 9 -- no more
// hardcoded "0.0.1" scattered across the CLI, azizd and every workspace).
//
// Usage:
//   node scripts/set-version.mjs           # sync workspaces to the root's current version
//   node scripts/set-version.mjs 0.1.0     # set the root version, then sync
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const ROOT_PKG_PATH = join(ROOT, 'package.json');

const WORKSPACE_PACKAGES = [
  'agent-host',
  'azizd',
  'cli',
  'company',
  'core',
  'evals',
  'memory',
  'web',
];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const requestedVersion = process.argv[2];

const rootPkg = readJson(ROOT_PKG_PATH);
if (requestedVersion !== undefined) {
  if (!/^\d+\.\d+\.\d+$/.test(requestedVersion)) {
    console.error(
      `[set-version] version invalide : ${JSON.stringify(requestedVersion)} (attendu x.y.z)`,
    );
    process.exit(1);
  }
  rootPkg.version = requestedVersion;
  writeJson(ROOT_PKG_PATH, rootPkg);
}

const version = rootPkg.version;
console.log(`[set-version] source (package.json racine) : ${version}`);

for (const name of WORKSPACE_PACKAGES) {
  const pkgPath = join(ROOT, 'packages', name, 'package.json');
  const pkg = readJson(pkgPath);
  const oldVersion = pkg.version;
  if (oldVersion === version) {
    console.log(`[set-version] packages/${name}: deja a jour (${version})`);
    continue;
  }
  pkg.version = version;
  writeJson(pkgPath, pkg);
  console.log(`[set-version] packages/${name}: ${oldVersion} -> ${version}`);
}
