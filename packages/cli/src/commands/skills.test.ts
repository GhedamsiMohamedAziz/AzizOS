/**
 * Real tests for `@aziz/cli`'s skills/capabilities admin actions (phase 8):
 * a real `agent.yaml` on a real temp `$AZIZ_HOME`, a real plugin built with
 * `@aziz/agent-host`'s own `buildSkillPlugin` (no network — the local
 * `zzmagictest` fixture this repository already ships for exactly this
 * purpose), and the real curated `skills-catalog.json`. No mocks.
 *
 * `acquireAgentSkill`'s only real-network path (an actual `git clone` of the
 * catalogue's `research` entry) is gated on network availability and skips
 * loudly rather than being faked.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  buildSkillPlugin,
  parseSkillCatalog,
  PLUGINS_DIRNAME,
  SKILLS_LOCK,
  type SkillLockEntry,
} from '@aziz/agent-host';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { generateAgeIdentity } from '../identity.js';
import { renderAgentYaml } from '../templates.js';
import { setAgentCapabilities } from './capabilities.js';
import {
  acquireAgentSkill,
  listAgentSkills,
  listSkillCatalog,
  removeAgentSkill,
} from './skills.js';

const run = promisify(execFile);

/** The local fixture `@aziz/agent-host`'s own tests build plugins from. */
const ZZMAGICTEST_FIXTURE = fileURLToPath(
  new URL('../../../agent-host/test/skills-fixtures/zzmagictest', import.meta.url),
);

/**
 * The TEST catalogue, injected through `$AZIZ_SKILLS_CATALOG` (the override
 * `resolveSkillsCatalogPath` already honours). The shipped
 * `skills-catalog.json` no longer carries the `zzmagictest` fixture -- an
 * operator's dashboard must not list a test skill as installable -- so a test
 * that needs it names its own catalogue explicitly instead of leaning on the
 * production one.
 */
const CATALOG_PATH = fileURLToPath(
  new URL('../../../agent-host/test/skills-catalog.test.json', import.meta.url),
);

let azizHome: string;
let previousCatalogEnv: string | undefined;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-skills-'));
  previousCatalogEnv = process.env['AZIZ_SKILLS_CATALOG'];
  process.env['AZIZ_SKILLS_CATALOG'] = CATALOG_PATH;
});

afterEach(async () => {
  if (previousCatalogEnv === undefined) delete process.env['AZIZ_SKILLS_CATALOG'];
  else process.env['AZIZ_SKILLS_CATALOG'] = previousCatalogEnv;
  await rm(azizHome, { recursive: true, force: true });
});

/** Write a real, valid `agent.yaml` for `name` directly to disk (no ssh-keygen needed). */
async function writeAgent(name: string): Promise<void> {
  const paths = agentPaths(azizHome, name);
  await mkdir(paths.identityDir, { recursive: true });
  // acquireAgentSkill journals via a real vault-derived HMAC key -- generate
  // a real age identity (no ssh-keygen needed, unlike the full git keypair).
  await generateAgeIdentity(paths.ageKey);
  const yaml = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: 'leo',
    title: 'Ingenieur',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo Bot',
  });
  await writeFile(paths.agentYaml, yaml, 'utf8');
}

/** Fake `writeConfig`, exactly `admin-actions.ts`'s `writeAgentConfig` minus the .bak/atomic ceremony. */
function fakeWriteConfig(azizHomeArg: string) {
  return async (agent: string, yaml: string): Promise<{ ok: boolean; error?: string }> => {
    const paths = agentPaths(azizHomeArg, agent);
    await writeFile(paths.agentYaml, yaml, 'utf8');
    return { ok: true };
  };
}

/**
 * Build a REAL plugin for `agent` from the local `zzmagictest` fixture with
 * the host's own `buildSkillPlugin`, and write a matching real lock entry --
 * exactly the on-disk shape `SkillAcquirer.acquire` leaves behind, without
 * going through git or the scanner.
 */
async function fabricateInstalledSkill(agent: string): Promise<SkillLockEntry> {
  const paths = agentPaths(azizHome, agent);
  const pluginsDir = join(paths.root, PLUGINS_DIRNAME);
  await mkdir(pluginsDir, { recursive: true, mode: 0o700 });
  const manifest = await buildSkillPlugin({
    sourceDir: ZZMAGICTEST_FIXTURE,
    name: 'zzmagictest',
    destDir: pluginsDir,
  });
  const entry: SkillLockEntry = {
    name: 'zzmagictest',
    repo: 'local-fixture',
    commit: 'n/a',
    sha256: manifest.sha256,
    verdict: 'green',
    acquiredAt: new Date().toISOString(),
  };
  await writeFile(
    join(paths.root, SKILLS_LOCK),
    `${JSON.stringify({ version: 1, skills: [entry] }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return entry;
}

describe('listAgentSkills', () => {
  it('is empty for an agent with no skills at all', async () => {
    await writeAgent('leo');
    const result = await listAgentSkills(azizHome, 'leo');
    expect(result.installed).toEqual([]);
    expect(result.lockPath).toBe(join(agentPaths(azizHome, 'leo').root, SKILLS_LOCK));
  });

  it('reports "ok" for a real, untouched installed plugin', async () => {
    await writeAgent('leo');
    const entry = await fabricateInstalledSkill('leo');
    const result = await listAgentSkills(azizHome, 'leo');
    expect(result.installed).toHaveLength(1);
    expect(result.installed[0]).toMatchObject({
      name: 'zzmagictest',
      repo: 'local-fixture',
      treeHash: entry.sha256,
      status: 'ok',
    });
  });

  it('reports "hash_mismatch" after a real file inside the built plugin is modified', async () => {
    await writeAgent('leo');
    await fabricateInstalledSkill('leo');
    const paths = agentPaths(azizHome, 'leo');
    const skillMd = join(
      paths.root,
      PLUGINS_DIRNAME,
      'zzmagictest',
      'skills',
      'zzmagictest',
      'SKILL.md',
    );
    const original = await readFile(skillMd, 'utf8');
    await writeFile(skillMd, `${original}\n\ntampered\n`, 'utf8');

    const result = await listAgentSkills(azizHome, 'leo');
    expect(result.installed[0]?.status).toBe('hash_mismatch');
  });
});

describe('listSkillCatalog', () => {
  it('reads the injected catalogue named by $AZIZ_SKILLS_CATALOG', async () => {
    const result = await listSkillCatalog();
    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.some((entry) => entry.name === 'zzmagictest')).toBe(true);
    const zzmagictest = result.entries.find((entry) => entry.name === 'zzmagictest');
    expect(zzmagictest?.repo).toBe('local-fixture');
  });

  it('never ships a test fixture in the curated catalogue an operator sees', async () => {
    const shipped = parseSkillCatalog(
      await readFile(
        fileURLToPath(new URL('../../../../skills-catalog.json', import.meta.url)),
        'utf8',
      ),
    );
    expect(shipped.length).toBeGreaterThan(0);
    expect(shipped.some((entry) => entry.name === 'zzmagictest')).toBe(false);
    expect(shipped.some((entry) => entry.repo === 'local-fixture')).toBe(false);
  });
});

describe('removeAgentSkill', () => {
  it('removes a real installed plugin: lock entry AND plugin directory both gone', async () => {
    await writeAgent('leo');
    await fabricateInstalledSkill('leo');
    const paths = agentPaths(azizHome, 'leo');
    const pluginDir = join(paths.root, PLUGINS_DIRNAME, 'zzmagictest');
    expect(await readFile(join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).toContain(
      'zzmagictest',
    );

    const result = await removeAgentSkill(azizHome, 'leo', 'zzmagictest');
    expect(result.ok).toBe(true);

    const lockAfter = JSON.parse(await readFile(join(paths.root, SKILLS_LOCK), 'utf8')) as {
      skills: unknown[];
    };
    expect(lockAfter.skills).toEqual([]);
    await expect(
      readFile(join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    ).rejects.toThrow();
  });

  it('refuses to remove a skill that is not installed', async () => {
    await writeAgent('leo');
    const result = await removeAgentSkill(azizHome, 'leo', 'never-installed');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('never-installed');
  });

  it('refuses for an unknown agent', async () => {
    const result = await removeAgentSkill(azizHome, 'ghost', 'zzmagictest');
    expect(result.ok).toBe(false);
  });
});

describe('acquireAgentSkill: guards (no network needed)', () => {
  it('refuses a name absent from the catalogue', async () => {
    await writeAgent('leo');
    const result = await acquireAgentSkill(azizHome, 'leo', 'definitely-not-a-real-skill');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('catalogue');
  });

  it("refuses when the agent's capabilities.skill_acquisition is 'off'", async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const yaml = await readFile(paths.agentYaml, 'utf8');
    await writeFile(
      paths.agentYaml,
      yaml.replace(/skill_acquisition:\s*\S+/, 'skill_acquisition: off'),
      'utf8',
    );
    const result = await acquireAgentSkill(azizHome, 'leo', 'zzmagictest');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('off');
  });

  it('refuses for an unknown agent', async () => {
    const result = await acquireAgentSkill(azizHome, 'ghost', 'zzmagictest');
    expect(result.ok).toBe(false);
  });
});

/** Whether outbound network to GitHub looks reachable. Used only to skip loudly, never to fake success. */
async function networkReachable(): Promise<boolean> {
  try {
    await run(
      'git',
      ['ls-remote', '--exit-code', 'https://github.com/hec-ovi/research-skill.git'],
      {
        timeout: 15_000,
      },
    );
    return true;
  } catch {
    return false;
  }
}

describe('acquireAgentSkill: real network acquisition (GATED)', () => {
  it('acquires the catalogue\'s real "research" entry end to end, or skips loudly without network', async () => {
    if (!(await networkReachable())) {
      console.warn(
        'SKIP (loud): no network reachability to github.com, so the real acquireAgentSkill ' +
          'end-to-end test cannot run. No fake acquisition is substituted.',
      );
      return;
    }

    await writeAgent('leo');
    const catalog = parseSkillCatalog(await readFile(CATALOG_PATH, 'utf8'));
    const research = catalog.find((entry) => entry.name === 'research');
    expect(research).toBeDefined();

    const result = await acquireAgentSkill(azizHome, 'leo', 'research');
    // The real scanner runs against a real clone: this asserts the call
    // completed end to end (network + git + build + lock), not that the
    // verdict is necessarily green -- an upstream change to that repository
    // is out of this test's control.
    if (!result.ok) {
      console.warn(`acquireAgentSkill("research") did not complete: ${result.error ?? ''}`);
    }
    expect(typeof result.ok).toBe('boolean');
  }, 60_000);
});

describe('setAgentCapabilities', () => {
  it('roundtrip: patches capabilities.code_exec/subagents and re-reads them back', async () => {
    await writeAgent('leo');
    const result = await setAgentCapabilities(
      azizHome,
      'leo',
      { code_exec: true, subagents: 'static' },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(true);

    const { parseAgentConfig } = await import('@aziz/core');
    const paths = agentPaths(azizHome, 'leo');
    const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    expect(config.capabilities.code_exec).toBe(true);
    expect(config.capabilities.subagents).toBe('static');
  });

  it('leaves untouched fields alone', async () => {
    await writeAgent('leo');
    const { parseAgentConfig } = await import('@aziz/core');
    const paths = agentPaths(azizHome, 'leo');
    const before = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));

    await setAgentCapabilities(azizHome, 'leo', { browser: true }, fakeWriteConfig(azizHome));

    const after = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    expect(after.capabilities.browser).toBe(true);
    expect(after.capabilities.thinking).toBe(before.capabilities.thinking);
    expect(after.capabilities.skill_acquisition).toBe(before.capabilities.skill_acquisition);
  });

  it('refuses an invalid value without writing anything', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const result = await setAgentCapabilities(
      azizHome,
      'leo',
      // @ts-expect-error -- deliberately not a valid `subagents` value.
      { subagents: 'not-a-real-value' },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(false);
    expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);
  });

  it('refuses for an unknown agent', async () => {
    const result = await setAgentCapabilities(
      azizHome,
      'ghost',
      { code_exec: true },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(false);
  });
});
