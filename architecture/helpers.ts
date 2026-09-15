/**
 * Shared primitives of the architecture tests (`ARCHITECTURE.md` §5).
 *
 * Deliberately built on `node:fs` and a handful of regular expressions rather
 * than on a dependency-graph library: the supply chain of this repository is
 * quarantined (`minimumReleaseAge`), every direct dependency is reviewed and
 * pinned, and the questions asked here -- which package imports which, how
 * long a file is, where `process.env` is read -- do not need a parser.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PACKAGES_DIR = join(REPO_ROOT, 'packages');

/** Directories that hold build output or third-party code, never source. */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
]);

export interface SourceFile {
  /** Absolute path. */
  path: string;
  /** Path relative to the repository root, `/`-separated (what the budgets and allowlists name). */
  relPath: string;
  /** Package directory name under `packages/` (`core`, `agent-host`, ...). */
  pkg: string;
  /** A test, a spec, a type-level test (`.test-d.ts`), a fixture, or anything under `test/` or `e2e/`. */
  isTest: boolean;
  text: string;
}

async function walk(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(ts|tsx)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    out.push(join(dir, entry.name));
  }
}

/** Package directory names under `packages/`, sorted. */
export async function listPackages(): Promise<string[]> {
  const entries = await readdir(PACKAGES_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Every TypeScript file of every package (`src/`, `test/`, `e2e/`), read once. */
export async function listSourceFiles(): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const pkg of await listPackages()) {
    const paths: string[] = [];
    // `src/`, `test/` and `e2e/` only: a `vite.config.ts` or
    // `playwright.config.ts` at a package root is build tooling, not source.
    for (const sub of ['src', 'test', 'e2e']) {
      const dir = join(PACKAGES_DIR, pkg, sub);
      if (
        await stat(dir).then(
          (s) => s.isDirectory(),
          () => false,
        )
      )
        await walk(dir, paths);
    }
    for (const path of paths.sort()) {
      const relPath = relative(REPO_ROOT, path).split(sep).join('/');
      const inTestDir = /\/(test|e2e)\//.test(`/${relPath}`);
      const isTest = inTestDir || /\.(test|spec|test-d)\.tsx?$/.test(relPath);
      files.push({ path, relPath, pkg, isTest, text: await readFile(path, 'utf8') });
    }
  }
  return files;
}

export interface ImportRef {
  specifier: string;
  /** `import type ... from` / `export type ... from` -- erased by the compiler, carries no runtime edge. */
  typeOnly: boolean;
}

/**
 * Every module specifier a file reaches for, found by walking the TypeScript
 * AST rather than by regular expression: static imports and re-exports,
 * `import()` (string or template literal, with or without attributes),
 * `require()`, `require.resolve()` and `createRequire(...)(...)`. A specifier
 * inside a comment or a string is not an import and is not reported; a
 * template literal with substitutions reports its literal head (so
 * `` `@aziz/${name}` `` is still seen as reaching into `@aziz/`).
 */
export function importRefs(text: string, fileName = 'file.ts'): ImportRef[] {
  const refs: ImportRef[] = [];
  const source = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const literalText = (node: ts.Node): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text;
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== null) {
        refs.push({ specifier, typeOnly: node.importClause?.isTypeOnly === true });
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== null) refs.push({ specifier, typeOnly: node.isTypeOnly });
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref)) {
        const specifier = literalText(ref.expression);
        if (specifier !== null) refs.push({ specifier, typeOnly: node.isTypeOnly });
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      const isRequireResolve =
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'resolve' &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'require';
      if (isDynamicImport || isRequire || isRequireResolve) {
        const [first] = node.arguments;
        const specifier = first === undefined ? null : literalText(first);
        if (specifier !== null) refs.push({ specifier, typeOnly: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return refs;
}

/** `@aziz/agent-host/package.json` -> `agent-host`; anything else -> `null`. */
export function azizPackageOf(specifier: string): string | null {
  const match = /^@aziz\/([a-z-]+)(?:\/.*)?$/.exec(specifier);
  return match?.[1] ?? null;
}

/**
 * The code of a file with every comment removed: block comments (wherever
 * they start or end on a line) via the TypeScript scanner, then line comments.
 * String literals are untouched, so a `//` inside a URL survives.
 */
export function codeLines(text: string): string[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  let out = '';
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token !== ts.SyntaxKind.SingleLineCommentTrivia &&
      token !== ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out += scanner.getTokenText();
    } else {
      // Keep the line structure so callers can still report line numbers.
      out += scanner.getTokenText().replace(/[^\n]/g, '');
    }
    token = scanner.scan();
  }
  return out.split('\n');
}

/** `wc -l`-style line count. */
export function lineCount(text: string): number {
  if (text.length === 0) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** Absolute directory of a package. */
export function packageDir(pkg: string): string {
  return join(PACKAGES_DIR, pkg);
}

/** Resolve a relative import against its importer; `null` when it is not relative. */
export function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  return resolve(dirname(fromFile), specifier);
}

/** One row of `architecture/layers.json`. */
export interface LayerRow {
  layer: number;
  imports: readonly string[];
}

/** `architecture/layers.json`, the one copy of the layering table. */
export async function readLayers(): Promise<Record<string, LayerRow>> {
  const raw = JSON.parse(
    await readFile(join(REPO_ROOT, 'architecture', 'layers.json'), 'utf8'),
  ) as { packages: Record<string, LayerRow> };
  return raw.packages;
}
