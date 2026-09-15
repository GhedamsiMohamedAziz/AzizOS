/**
 * Host-built skill plugins (phase 4, revision 2 §1).
 *
 * ## Why the host builds the plugin instead of loading the clone
 *
 * A skill is loaded into a `claude` session through `--plugin-dir <path>`,
 * and that flag loads a *plugin*, not a skill. A plugin directory may carry
 * `hooks/hooks.json`, an `.mcp.json`, `commands/` and `agents/` — and a
 * plugin hook executes shell **outside the permission engine**. That was
 * verified empirically on CLI 2.1.261 and is the whole reason this file
 * exists: a third-party clone must never be made loadable as it stands.
 *
 * So the host *builds* the plugin. It creates the directory itself, writes
 * `.claude-plugin/plugin.json` itself (name and description, nothing else),
 * and copies in only what an allowlist permits:
 *
 * ```
 * <destDir>/<name>/
 *   .claude-plugin/plugin.json   written by the host, minimal, never copied
 *   skills/<name>/SKILL.md       mandatory
 *   skills/<name>/*.md           top-level documentation
 *   skills/<name>/references/**  data the skill reads
 *   skills/<name>/scripts/**     scripts, which only ever run through Bash
 * ```
 *
 * That layout is the one the CLI really loads (measured: `--plugin-dir` on a
 * directory shaped like this makes the skill appear in `system/init`'s
 * `skills` list as `<plugin>:<skill>`).
 *
 * Everything else is dropped: `hooks/`, `.mcp.json`, `commands/`, `agents/`,
 * `.git/`, the upstream `plugin.json`, and any file whose extension is not in
 * {@link ALLOWED_EXTENSIONS}. Dropping is silent but *recorded* — the manifest
 * returns the refused paths, so the journal shows what a source contained.
 *
 * Three things are hard errors rather than skips, because each of them means
 * the copy itself would leave the tree it is supposed to be confined to:
 *
 * - a **symlink** anywhere in the source (an `lstat` on every entry, never a
 *   `stat`): copying it would either import a file from outside the source or
 *   leave a link the agent can follow out of `plugins/`;
 * - a **hard link** (`nlink > 1` on a regular file): the same file under two
 *   names, one of which may live outside the tree;
 * - a **traversing or absolute** entry name, or a destination that resolves
 *   outside the plugin directory.
 *
 * ## What this is NOT
 *
 * It is not a judgement on the skill's *content*. `SKILL.md` is prose fed to a
 * model, and prompt injection inside it is not mechanically detectable (see
 * `scanner.ts`). This module bounds what a skill can *be* — files under
 * policy, and no out-of-band execution path — not what it can *say*.
 */

import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Thrown when a source tree cannot be copied safely. Never recoverable. */
export class SkillCopyError extends Error {
  /** Source-relative path (or entry name) that caused the refusal. */
  readonly entry: string;

  constructor(entry: string, detail: string) {
    super(`skill copy refused for ${JSON.stringify(entry)}: ${detail}`);
    this.name = 'SkillCopyError';
    this.entry = entry;
  }
}

/**
 * File extensions a skill may ship. Anything else is dropped.
 *
 * Executables, archives and binaries are absent on purpose: a `.sh` or a `.py`
 * is inert until `Bash` runs it, and `Bash` is under the agent's policy; a
 * `.dylib`, a `.zip` or a bare `run` is not something a skill needs and is
 * exactly the shape a payload takes.
 */
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.txt',
  '.py',
  '.sh',
  '.js',
  '.mjs',
  '.json',
  '.yaml',
  '.yml',
]);

/** Top-level directories of a source skill that may be copied, recursively. */
export const COPYABLE_DIRS: readonly string[] = ['references', 'scripts'];

/** Plugin (and skill) names: a single lowercase path segment, no dots. */
export const SKILL_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The file the CLI reads to recognise a directory as a plugin. */
export const PLUGIN_MANIFEST_PATH = join('.claude-plugin', 'plugin.json');

/** Longest description the host will put in the generated `plugin.json`. */
const MAX_DESCRIPTION = 300;

/** Largest single file the builder will copy (1 MiB). */
const MAX_FILE_BYTES = 1024 * 1024;

export interface BuildSkillPluginOptions {
  /** Directory holding the third-party `SKILL.md` (a clone, or a fixture). */
  sourceDir: string;
  /** Plugin and skill name; must match {@link SKILL_NAME_PATTERN}. */
  name: string;
  /** Where the plugin directory is created (`<agentDir>/plugins`). */
  destDir: string;
  /**
   * Description for the generated `plugin.json`. Defaults to the `description`
   * of `SKILL.md`'s frontmatter, then to a fixed sentence.
   */
  description?: string | undefined;
}

export interface SkillPluginManifest {
  /** Absolute path of the built plugin directory. */
  pluginDir: string;
  /** Plugin-relative paths of every file in the built plugin, sorted. */
  files: string[];
  /**
   * sha256 over the built tree: for every file in sorted path order, the
   * plugin-relative path, a NUL, then the file's bytes. The path is hashed
   * alongside the content so renaming a file is a hash change too — a manifest
   * that hashed contents alone would call `scripts/a.sh` moved to
   * `scripts/b.sh` an untouched install.
   */
  sha256: string;
  /** Source-relative paths the allowlist refused. Evidence, not an error. */
  skipped: string[];
}

/** Reject an entry name that is not a plain, non-hidden path segment. */
function assertSafeEntryName(entryName: string, sourceRelative: string): void {
  if (
    entryName === '' ||
    entryName === '.' ||
    entryName === '..' ||
    entryName.includes('/') ||
    entryName.includes('\\') ||
    entryName.includes('\0') ||
    isAbsolute(entryName)
  ) {
    throw new SkillCopyError(join(sourceRelative, entryName), 'traversing or absolute entry name');
  }
}

/** Reject a destination that resolves outside `root`. */
function assertInside(root: string, candidate: string, sourceRelative: string): void {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new SkillCopyError(sourceRelative, `destination escapes ${root}`);
  }
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? '' : fileName.slice(dot).toLowerCase();
}

/**
 * `lstat` one entry and classify it, refusing every shape that could reach
 * outside the source tree.
 *
 * `lstat`, never `stat`: `stat` follows the link and would happily report a
 * symlink to `/etc/passwd` as an ordinary file.
 */
async function classify(path: string, sourceRelative: string): Promise<'file' | 'dir'> {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) {
    throw new SkillCopyError(sourceRelative, 'symlinks are refused');
  }
  if (stats.isDirectory()) {
    return 'dir';
  }
  if (!stats.isFile()) {
    throw new SkillCopyError(sourceRelative, 'not a regular file or directory');
  }
  if (stats.nlink > 1) {
    throw new SkillCopyError(
      sourceRelative,
      `hard link refused (nlink=${String(stats.nlink)}): the same inode under another name`,
    );
  }
  if (stats.size > MAX_FILE_BYTES) {
    throw new SkillCopyError(
      sourceRelative,
      `file too large (${String(stats.size)} bytes, cap ${String(MAX_FILE_BYTES)})`,
    );
  }
  return 'file';
}

/**
 * Copy one allowlisted subtree (`references/`, `scripts/`) recursively.
 *
 * @param skipped - Accumulates the source-relative paths that were dropped.
 */
async function copySubtree(
  sourceRoot: string,
  destRoot: string,
  relPath: string,
  skipped: string[],
): Promise<void> {
  const from = join(sourceRoot, relPath);
  const to = join(destRoot, relPath);
  await mkdir(to, { recursive: true, mode: 0o700 });

  for (const entryName of await readdir(from)) {
    assertSafeEntryName(entryName, relPath);
    const childRel = join(relPath, entryName);
    const childFrom = join(from, entryName);
    const childTo = join(to, entryName);
    assertInside(destRoot, childTo, childRel);

    // A dotted entry is skipped before anything else: `.git`, `.github`,
    // `.mcp.json` and friends never belong to a skill's payload.
    if (entryName.startsWith('.')) {
      skipped.push(childRel);
      continue;
    }

    const kind = await classify(childFrom, childRel);
    if (kind === 'dir') {
      await copySubtree(sourceRoot, destRoot, childRel, skipped);
      continue;
    }
    if (!ALLOWED_EXTENSIONS.has(extensionOf(entryName))) {
      skipped.push(childRel);
      continue;
    }
    // Copied as bytes through read + write rather than `cp`: the destination
    // is created fresh with 0600, so no source mode (setuid, +x) is carried
    // over. A script a skill ships is data until `Bash` is allowed to run it.
    await writeFile(childTo, await readFile(childFrom), { mode: 0o600 });
  }
}

/** First `description:` of a YAML frontmatter block, if there is one. */
export function frontmatterDescription(skillMarkdown: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMarkdown);
  if (match === null) {
    return null;
  }
  const line = /^description:\s*(.+)$/m.exec(match[1] ?? '');
  if (line === null) {
    return null;
  }
  return line[1]?.trim().replace(/^["']|["']$/g, '') ?? null;
}

/**
 * Every file of a built plugin, plugin-relative and sorted, with the tree's
 * sha256. Recomputed at start-up to detect tampering (see `acquirer.ts`).
 */
export async function hashPluginTree(
  pluginDir: string,
): Promise<{ files: string[]; sha256: string }> {
  const files: string[] = [];
  const walk = async (relPath: string): Promise<void> => {
    for (const entryName of (await readdir(join(pluginDir, relPath))).sort()) {
      const childRel = relPath === '' ? entryName : join(relPath, entryName);
      const stats = await lstat(join(pluginDir, childRel));
      if (stats.isDirectory()) {
        await walk(childRel);
      } else if (stats.isFile()) {
        files.push(childRel);
      } else {
        // A symlink (or anything else) inside an installed plugin is itself a
        // tampering signal: the builder never creates one.
        throw new SkillCopyError(childRel, 'unexpected non-regular file in an installed plugin');
      }
    }
  };
  await walk('');
  files.sort();

  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update('\0');
    hash.update(await readFile(join(pluginDir, file)));
  }
  return { files, sha256: hash.digest('hex') };
}

/**
 * Build `<destDir>/<name>/` from a third-party skill source.
 *
 * The destination is removed first: a build is a full replacement, never a
 * merge onto whatever an earlier (possibly quarantined) install left behind.
 *
 * @throws {SkillCopyError} on a symlink, a hard link, a traversing name, a
 *   destination escaping the plugin directory, an invalid name, or a missing
 *   `SKILL.md`.
 */
export async function buildSkillPlugin(
  options: BuildSkillPluginOptions,
): Promise<SkillPluginManifest> {
  const { sourceDir, name, destDir } = options;
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new SkillCopyError(name, `invalid skill name, expected ${String(SKILL_NAME_PATTERN)}`);
  }

  const pluginDir = join(destDir, name);
  assertInside(destDir, pluginDir, name);
  const skillDir = join(pluginDir, 'skills', name);
  const skipped: string[] = [];

  await rm(pluginDir, { recursive: true, force: true });
  await mkdir(skillDir, { recursive: true, mode: 0o700 });

  // SKILL.md first: without it there is no skill, and its frontmatter is
  // where the generated description comes from.
  await classify(join(sourceDir, 'SKILL.md'), 'SKILL.md').catch((error: unknown) => {
    if (error instanceof SkillCopyError) throw error;
    throw new SkillCopyError('SKILL.md', 'missing: a skill source must carry a SKILL.md');
  });
  const skillMarkdown = await readFile(join(sourceDir, 'SKILL.md'), 'utf8');
  await writeFile(join(skillDir, 'SKILL.md'), skillMarkdown, { mode: 0o600 });

  for (const entryName of await readdir(sourceDir)) {
    assertSafeEntryName(entryName, '.');
    if (entryName === 'SKILL.md') {
      continue;
    }
    const from = join(sourceDir, entryName);
    // Refuse a symlink/hardlink even when the entry would be skipped anyway:
    // a source tree containing one is not a tree this host copies from, and
    // saying so loudly is the point of the fixture that carries one.
    const kind = await classify(from, entryName);

    if (kind === 'dir') {
      if (!COPYABLE_DIRS.includes(entryName)) {
        // hooks/, commands/, agents/, .git/ … all land here.
        skipped.push(`${entryName}/`);
        continue;
      }
      await copySubtree(sourceDir, skillDir, entryName, skipped);
      continue;
    }
    // Top level: documentation only. `plugin.json`, `.mcp.json`, `LICENSE`,
    // `Makefile`, binaries — none of them are copied.
    if (extensionOf(entryName) !== '.md') {
      skipped.push(entryName);
      continue;
    }
    const to = join(skillDir, entryName);
    assertInside(pluginDir, to, entryName);
    await writeFile(to, await readFile(from), { mode: 0o600 });
  }

  // The manifest is the host's, written from three literal fields. There is
  // deliberately no spread of anything read from the source: `hooks`, `mcp`,
  // `commands` and `agents` cannot appear because nothing can put them here.
  const description = (
    options.description ??
    frontmatterDescription(skillMarkdown) ??
    `Skill ${name} acquired by AZIZ`
  )
    .replace(/\s+/g, ' ')
    .slice(0, MAX_DESCRIPTION);
  await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(pluginDir, PLUGIN_MANIFEST_PATH),
    `${JSON.stringify({ name, description, version: '0.0.0' }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const { files, sha256 } = await hashPluginTree(pluginDir);
  skipped.sort();
  return { pluginDir, files, sha256, skipped };
}
