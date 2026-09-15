/**
 * The direction of dependencies between packages (`ARCHITECTURE.md` §2,
 * rules [R-8], [R-9], [R-11]).
 *
 * `layers.json` IS the rule (one copy, shared with `eslint.config.js`). It is
 * checked four ways, because each one catches what the others miss:
 *
 *  1. `dependencies` in every `package.json` -- what pnpm would install, and
 *     that graph must be acyclic;
 *  2. every import in production source, found on the AST (static, dynamic,
 *     `require`, `require.resolve`) -- what the code actually reaches for. A
 *     devDependency used from `src/` passes pnpm and the build, and is still
 *     a layering violation: that is exactly how `web` came to hold five
 *     hand-copies of `cli` functions;
 *  3. every import in test code -- allowed to reach a declared devDependency
 *     at most ONE layer up (the "no mocks" rule needs the real `AdminActions`
 *     to test the dashboard), never further;
 *  4. no relative import may leave its package.
 *
 * `dashboard-ui` is a browser bundle: it may import NOTHING from `@aziz/*`
 * at runtime and nothing from `node:`; the one exception is `import type`
 * from `@aziz/web/api`, erased by the compiler.
 */

import { readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  azizPackageOf,
  importRefs,
  listPackages,
  listSourceFiles,
  packageDir,
  readLayers,
  resolveRelative,
  type SourceFile,
} from './helpers.js';

/** The one type-only import a browser bundle may take from the server side. */
const UI_TYPE_IMPORT = '@aziz/web/api';

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

async function readPackageJson(pkg: string): Promise<PackageJson> {
  return JSON.parse(await readFile(join(packageDir(pkg), 'package.json'), 'utf8')) as PackageJson;
}

function azizDeps(record: Record<string, string> | undefined): string[] {
  return Object.keys(record ?? {})
    .map(azizPackageOf)
    .filter((name): name is string => name !== null);
}

function violation(file: SourceFile, specifier: string, why: string): string {
  return `${file.relPath} -> '${specifier}' (${why})`;
}

/** Depth-first cycle search over `edges`; returns the first cycle found as a trail, or `null`. */
function findCycle(edges: Map<string, readonly string[]>): string[] | null {
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (node: string, trail: string[]): string[] | null => {
    if (done.has(node)) return null;
    if (visiting.has(node)) return [...trail, node];
    visiting.add(node);
    for (const next of edges.get(node) ?? []) {
      const cycle = visit(next, [...trail, node]);
      if (cycle !== null) return cycle;
    }
    visiting.delete(node);
    done.add(node);
    return null;
  };
  for (const node of edges.keys()) {
    const cycle = visit(node, []);
    if (cycle !== null) return cycle;
  }
  return null;
}

describe('package graph [R-8]', () => {
  it('every package under packages/ has a row in layers.json, and every row names a real package', async () => {
    const layers = await readLayers();
    const packages = await listPackages();
    for (const pkg of packages) {
      expect(layers, `packages/${pkg} is not in architecture/layers.json`).toHaveProperty(pkg);
    }
    for (const pkg of Object.keys(layers)) {
      expect(packages, `layers.json names ${pkg}, which is not under packages/`).toContain(pkg);
    }
  });

  it('a package only imports packages on its own layer or below, and the table is acyclic', async () => {
    const layers = await readLayers();
    const upward: string[] = [];
    for (const [pkg, row] of Object.entries(layers)) {
      for (const dep of row.imports) {
        const target = layers[dep];
        expect(target, `${pkg} imports unknown package ${dep}`).toBeDefined();
        if (target !== undefined && target.layer > row.layer) {
          upward.push(`${pkg} (L${String(row.layer)}) -> ${dep} (L${String(target.layer)})`);
        }
      }
    }
    expect(upward).toEqual([]);
    const edges = new Map(Object.entries(layers).map(([pkg, row]) => [pkg, row.imports]));
    expect(findCycle(edges)).toBeNull();
  });

  it('package.json `dependencies` stay inside the allowed set and form an acyclic graph', async () => {
    const layers = await readLayers();
    const violations: string[] = [];
    const edges = new Map<string, string[]>();
    for (const pkg of await listPackages()) {
      const allowed = new Set(layers[pkg]?.imports ?? []);
      const deps = azizDeps((await readPackageJson(pkg)).dependencies);
      edges.set(pkg, deps);
      for (const dep of deps) {
        if (!allowed.has(dep))
          violations.push(`packages/${pkg}/package.json depends on @aziz/${dep}`);
      }
    }
    expect(violations).toEqual([]);
    expect(findCycle(edges)).toBeNull();
  });

  it('production source imports only what its layer allows', async () => {
    const layers = await readLayers();
    const violations: string[] = [];
    for (const file of await listSourceFiles()) {
      if (file.isTest) continue;
      const allowed = new Set(layers[file.pkg]?.imports ?? []);
      for (const ref of importRefs(file.text, file.path)) {
        const target = azizPackageOf(ref.specifier);
        if (target === null) continue;
        if (file.pkg === 'dashboard-ui') {
          if (!(ref.typeOnly && ref.specifier === UI_TYPE_IMPORT)) {
            violations.push(
              violation(
                file,
                ref.specifier,
                'browser bundle: only `import type` from @aziz/web/api',
              ),
            );
          }
          continue;
        }
        if (target === file.pkg) continue;
        if (!allowed.has(target)) {
          violations.push(
            violation(
              file,
              ref.specifier,
              `${file.pkg} may not import ${target}; move the code down instead of copying it`,
            ),
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('dashboard-ui never imports node:* (it runs in a browser)', async () => {
    const violations: string[] = [];
    for (const file of await listSourceFiles()) {
      if (file.pkg !== 'dashboard-ui' || file.isTest) continue;
      for (const ref of importRefs(file.text, file.path)) {
        if (ref.specifier.startsWith('node:')) {
          violations.push(violation(file, ref.specifier, 'node built-in in a browser bundle'));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('test code may reach a declared devDependency at most one layer up, and nothing beyond', async () => {
    const layers = await readLayers();
    const violations: string[] = [];
    const devDeps = new Map<string, Set<string>>();
    for (const pkg of await listPackages()) {
      devDeps.set(pkg, new Set(azizDeps((await readPackageJson(pkg)).devDependencies)));
    }
    const layerOf = (pkg: string): number => layers[pkg]?.layer ?? -1;
    for (const file of await listSourceFiles()) {
      if (!file.isTest) continue;
      const row = layers[file.pkg];
      const allowed = new Set(row?.imports ?? []);
      for (const ref of importRefs(file.text, file.path)) {
        const target = azizPackageOf(ref.specifier);
        if (target === null || target === file.pkg || allowed.has(target)) continue;
        const declared = devDeps.get(file.pkg)?.has(target) === true;
        const oneLayerUp = layerOf(target) <= layerOf(file.pkg) + 1;
        if (!declared) {
          violations.push(violation(file, ref.specifier, 'not a declared devDependency'));
        } else if (!oneLayerUp) {
          violations.push(
            violation(file, ref.specifier, `${target} is more than one layer above ${file.pkg}`),
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('no relative import crosses a package boundary [R-9]', async () => {
    const violations: string[] = [];
    for (const file of await listSourceFiles()) {
      if (file.isTest) continue;
      const root = packageDir(file.pkg);
      for (const ref of importRefs(file.text, file.path)) {
        const resolved = resolveRelative(file.path, ref.specifier);
        if (resolved === null) continue;
        const rel = relative(root, resolved);
        if (rel.startsWith('..') || rel.split(sep).includes('dist')) {
          violations.push(
            violation(file, ref.specifier, 'leaves the package; import @aziz/<name> instead'),
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
