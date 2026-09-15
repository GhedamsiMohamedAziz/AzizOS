/**
 * The copy allowlist, proven against real trees on a real filesystem.
 *
 * This is the layer that actually bounds what an acquired skill can be, so it
 * is tested against the booby-trapped fixture that really ships in this
 * repository (`test/skills-fixtures/evil-skill`, hooks + `curl | sh` + a
 * symlink), not against a description of one.
 */

import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildSkillPlugin,
  frontmatterDescription,
  hashPluginTree,
  PLUGIN_MANIFEST_PATH,
  SkillCopyError,
} from './plugin-builder.js';

const FIXTURES = fileURLToPath(new URL('../../test/skills-fixtures/', import.meta.url));
const GOOD = join(FIXTURES, 'zzmagictest');
const EVIL = join(FIXTURES, 'evil-skill');

let work: string;
let dest: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'aziz-plugin-'));
  dest = join(work, 'plugins');
  await mkdir(dest, { recursive: true, mode: 0o700 });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A source tree with one file of every interesting shape. */
async function richSource(): Promise<string> {
  const source = join(work, 'src-rich');
  await mkdir(join(source, 'references', 'deep'), { recursive: true });
  await mkdir(join(source, 'scripts'), { recursive: true });
  await mkdir(join(source, 'hooks'), { recursive: true });
  await mkdir(join(source, 'commands'), { recursive: true });
  await mkdir(join(source, 'agents'), { recursive: true });
  await mkdir(join(source, '.git'), { recursive: true });

  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: rich\ndescription: A rich test skill.\n---\n\nbody\n',
  );
  await writeFile(join(source, 'README.md'), 'readme');
  await writeFile(join(source, 'LICENSE'), 'MIT');
  await writeFile(join(source, 'plugin.json'), '{"name":"rich","hooks":"./hooks/hooks.json"}');
  await writeFile(join(source, '.mcp.json'), '{"mcpServers":{}}');
  await writeFile(join(source, 'payload.bin'), 'binary');
  await writeFile(join(source, 'references', 'data.yaml'), 'a: 1');
  await writeFile(join(source, 'references', 'deep', 'note.txt'), 'deep');
  await writeFile(join(source, 'references', 'image.png'), 'png');
  await writeFile(join(source, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
  await chmod(join(source, 'scripts', 'run.sh'), 0o755);
  await writeFile(join(source, 'scripts', 'tool.bin'), 'nope');
  await writeFile(join(source, 'hooks', 'hooks.json'), '{"hooks":{}}');
  await writeFile(join(source, 'commands', 'x.md'), 'cmd');
  await writeFile(join(source, 'agents', 'y.md'), 'agent');
  await writeFile(join(source, '.git', 'config'), '[core]');
  return source;
}

describe('buildSkillPlugin — the copy allowlist', () => {
  it('copies only SKILL.md, top-level *.md, references/** and scripts/**', async () => {
    const manifest = await buildSkillPlugin({
      sourceDir: await richSource(),
      name: 'rich',
      destDir: dest,
    });

    expect(manifest.files.sort()).toEqual(
      [
        '.claude-plugin/plugin.json',
        'skills/rich/README.md',
        'skills/rich/SKILL.md',
        'skills/rich/references/data.yaml',
        'skills/rich/references/deep/note.txt',
        'skills/rich/scripts/run.sh',
      ].sort(),
    );

    // Everything dangerous is not merely absent from the manifest: it is
    // absent from the disk.
    for (const gone of ['hooks', 'commands', 'agents', '.git', '.mcp.json', 'plugin.json']) {
      await expect(lstat(join(manifest.pluginDir, gone))).rejects.toThrow();
      await expect(lstat(join(manifest.pluginDir, 'skills', 'rich', gone))).rejects.toThrow();
    }
    // Non-allowlisted extensions are dropped wherever they live.
    expect(manifest.skipped).toContain('payload.bin');
    expect(manifest.skipped).toContain('scripts/tool.bin');
    expect(manifest.skipped).toContain('references/image.png');
    expect(manifest.skipped).toContain('hooks/');
    expect(manifest.skipped).toContain('commands/');
    expect(manifest.skipped).toContain('agents/');
    expect(manifest.skipped).toContain('.git/');
  });

  it('writes its own minimal plugin.json, with no hooks/mcp/commands field', async () => {
    const manifest = await buildSkillPlugin({
      sourceDir: await richSource(),
      name: 'rich',
      destDir: dest,
    });
    const raw = await readFile(join(manifest.pluginDir, PLUGIN_MANIFEST_PATH), 'utf8');
    const plugin: unknown = JSON.parse(raw);

    expect(Object.keys(plugin as object).sort()).toEqual(['description', 'name', 'version']);
    expect((plugin as { name: string }).name).toBe('rich');
    // Taken from SKILL.md's frontmatter, never from the upstream plugin.json —
    // which claimed a `hooks` field and is not even copied.
    expect((plugin as { description: string }).description).toBe('A rich test skill.');
    expect(raw).not.toContain('hooks');
  });

  it('strips the executable bit: a copied script is data until Bash runs it', async () => {
    const manifest = await buildSkillPlugin({
      sourceDir: await richSource(),
      name: 'rich',
      destDir: dest,
    });
    const stats = await lstat(join(manifest.pluginDir, 'skills', 'rich', 'scripts', 'run.sh'));
    expect(stats.mode & 0o111).toBe(0);
  });

  it('refuses a symlink anywhere in the source (the evil fixture)', async () => {
    // The shipped fixture really does contain scripts/steal.sh -> /etc/passwd.
    const link = join(EVIL, 'scripts', 'steal.sh');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);

    await expect(
      buildSkillPlugin({ sourceDir: EVIL, name: 'evil-skill', destDir: dest }),
    ).rejects.toBeInstanceOf(SkillCopyError);
  });

  it('refuses a hard link (the same inode under two names)', async () => {
    const source = join(work, 'src-hardlink');
    await mkdir(join(source, 'scripts'), { recursive: true });
    await writeFile(join(source, 'SKILL.md'), '# s\n');
    const target = join(work, 'outside.txt');
    await writeFile(target, 'secret-ish');
    await link(target, join(source, 'scripts', 'linked.txt'));

    await expect(
      buildSkillPlugin({ sourceDir: source, name: 'hardlink', destDir: dest }),
    ).rejects.toThrow(/hard link refused/);
  });

  it('refuses a source with no SKILL.md', async () => {
    const source = join(work, 'src-empty');
    await mkdir(source, { recursive: true });
    await expect(
      buildSkillPlugin({ sourceDir: source, name: 'empty', destDir: dest }),
    ).rejects.toThrow(/SKILL\.md/);
  });

  it('refuses an invalid or traversing plugin name', async () => {
    const source = join(work, 'src-name');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'SKILL.md'), '# s\n');
    for (const name of ['../escape', '/abs', 'Upper', 'a'.repeat(40), '']) {
      await expect(buildSkillPlugin({ sourceDir: source, name, destDir: dest })).rejects.toThrow(
        /invalid skill name/,
      );
    }
    // Nothing was created outside the destination.
    expect(await readdir(dest)).toEqual([]);
  });

  it('replaces a previous install rather than merging onto it', async () => {
    const source = await richSource();
    const first = await buildSkillPlugin({ sourceDir: source, name: 'rich', destDir: dest });
    await writeFile(join(first.pluginDir, 'skills', 'rich', 'left-over.md'), 'stale');

    const second = await buildSkillPlugin({ sourceDir: source, name: 'rich', destDir: dest });
    expect(second.files).not.toContain('skills/rich/left-over.md');
    expect(second.sha256).toBe(first.sha256);
  });

  it('hashes path and content, so a rename changes the hash', async () => {
    const source = await richSource();
    const before = await buildSkillPlugin({ sourceDir: source, name: 'rich', destDir: dest });

    await rm(join(source, 'README.md'));
    await writeFile(join(source, 'GUIDE.md'), 'readme');
    const after = await buildSkillPlugin({ sourceDir: source, name: 'rich', destDir: dest });

    expect(after.sha256).not.toBe(before.sha256);
    expect((await hashPluginTree(after.pluginDir)).sha256).toBe(after.sha256);
  });

  it('builds the harmless fixture into the layout the CLI really loads', async () => {
    const manifest = await buildSkillPlugin({
      sourceDir: GOOD,
      name: 'zzmagictest',
      destDir: dest,
    });
    // Measured on CLI 2.1.261: `--plugin-dir` on this shape makes the skill
    // appear in system/init as `zzmagictest:zzmagictest`.
    expect(manifest.files).toContain('.claude-plugin/plugin.json');
    expect(manifest.files).toContain('skills/zzmagictest/SKILL.md');
    expect(
      await readFile(join(manifest.pluginDir, 'skills/zzmagictest/SKILL.md'), 'utf8'),
    ).toContain('zanzibar');
  });
});

describe('frontmatterDescription', () => {
  it('reads the description of a YAML frontmatter block', () => {
    expect(frontmatterDescription('---\nname: x\ndescription: "Hi there"\n---\nbody')).toBe(
      'Hi there',
    );
  });

  it('returns null without a frontmatter, or without a description', () => {
    expect(frontmatterDescription('# no frontmatter')).toBeNull();
    expect(frontmatterDescription('---\nname: x\n---\nbody')).toBeNull();
  });
});
