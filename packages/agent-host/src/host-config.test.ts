/**
 * `host-config` tests: real age vault on a real tmpdir, real config parsing.
 * No mocks — `buildChannel`'s Slack branch is exercised with syntactically
 * real tokens and asserted on the port it builds, not on any network call
 * (connecting requires a live workspace, which the gated live suite covers).
 */

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgeFileVault, parseAgentConfig, withClaudeConfigDir } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ChannelPort } from '@aziz/core';

import { MAIL_CHANNEL } from './mail/mail-parse.js';
import {
  agentDirLayout,
  buildChannel,
  chatLineToMessage,
  CompositeChannelPort,
  ensureJournalHmacKey,
  InsecureProductOverrideError,
  JOURNAL_HMAC_KEY,
  resolveClaudeConfigDir,
  resolveForeignAgentDirs,
  resolvePlaybooksDir,
  resolveSkillsCatalogPath,
} from './host-config.js';
import { SlackChannelPort } from './slack/slack-port.js';
import { testAgentYaml } from '../test/fixtures.js';

const CONFIG = parseAgentConfig(testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }));

describe('agentDirLayout', () => {
  it('places state, identity and workspace under the agent directory', () => {
    const layout = agentDirLayout('/agents/leo');
    expect(layout).toEqual({
      agentYaml: '/agents/leo/agent.yaml',
      voiceMd: '/agents/leo/voice.md',
      secretsAge: '/agents/leo/secrets.age',
      ageKey: '/agents/leo/identity/age.key',
      stateDir: '/agents/leo/state',
      journal: '/agents/leo/state/audit.ndjson',
      hostPid: '/agents/leo/state/host.pid',
      hostToken: '/agents/leo/state/host.token',
      operatorToken: '/agents/leo/state/operator.token',
      memory: '/agents/leo/state/memory.sqlite',
      heartbeat: '/agents/leo/state/heartbeat',
      workspace: '/agents/leo/workspace',
    });
  });
});

describe('resolveClaudeConfigDir', () => {
  it("resolves to '' for an agent with no accounts.claude (inherited login)", () => {
    // This is what `aziz agent create` writes, and '' is what leaves
    // CLAUDE_CONFIG_DIR unset in the child: the agent runs on the host user's
    // own subscription login instead of a directory nobody has logged into.
    expect(CONFIG.accounts.claude).toBeUndefined();
    expect(resolveClaudeConfigDir(CONFIG)).toBe('');
  });

  it('resolves to the configured directory once one is connected', () => {
    const yamlText = withClaudeConfigDir(
      testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
      '/agents/testbot/claude-config',
    );
    expect(resolveClaudeConfigDir(parseAgentConfig(yamlText))).toBe(
      '/agents/testbot/claude-config',
    );
  });
});

describe('chatLineToMessage', () => {
  it('keeps every local line in one thread but with distinct message ids', () => {
    const first = chatLineToMessage('bonjour', 1);
    const second = chatLineToMessage('bonjour', 2);
    expect(first.threadId).toBe('local');
    expect(second.threadId).toBe('local');
    expect(first.kind).toBe('dm');
    expect(first.text).toBe('bonjour');
    expect(first.messageId).not.toBe(second.messageId);
  });
});

describe('vault-backed host configuration', () => {
  let dir: string;
  let vault: AgeFileVault;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-hostcfg-'));
    const { identity } = await AgeFileVault.generateIdentity();
    vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('generates the journal HMAC key once and reuses it afterwards', async () => {
    expect(await vault.has(JOURNAL_HMAC_KEY)).toBe(false);

    const first = await ensureJournalHmacKey(vault);
    expect(first).toHaveLength(32);
    expect(await vault.has(JOURNAL_HMAC_KEY)).toBe(true);

    const second = await ensureJournalHmacKey(vault);
    expect(second.equals(first)).toBe(true);
  });

  it('stays in chat mode until BOTH Slack tokens are in the vault', async () => {
    expect((await buildChannel(vault, CONFIG)).channel).toBeNull();

    await vault.set('SLACK_BOT_TOKEN', 'xoxb-not-a-real-token');
    expect((await buildChannel(vault, CONFIG)).channel).toBeNull();

    await vault.set('SLACK_APP_TOKEN', 'xapp-not-a-real-token');
    const built = await buildChannel(vault, CONFIG);
    expect(built.channel).toBeInstanceOf(SlackChannelPort);
    // An agent with no `mail:` section has no mail adapter, whatever it holds
    // in its vault (phase 9).
    expect(built.mail).toBeNull();
  });
});

describe('resolveForeignAgentDirs', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'aziz-foreign-'));
  });

  afterEach(async () => {
    // Restore any mode the unreadable-directory test changed, or rm fails.
    await chmod(join(home, 'agents'), 0o700).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  it('lists the OTHER agents, sorted, and excludes the agent itself', async () => {
    for (const name of ['sara', 'leo', 'mia']) {
      await mkdir(join(home, 'agents', name), { recursive: true });
    }
    // A stray file is not an agent directory.
    await writeFile(join(home, 'agents', 'README'), 'x');

    expect(await resolveForeignAgentDirs(home, 'leo')).toEqual([
      join(home, 'agents', 'mia'),
      join(home, 'agents', 'sara'),
    ]);
  });

  it('returns nothing outside a $AZIZ_HOME', async () => {
    expect(await resolveForeignAgentDirs(undefined, 'leo')).toEqual([]);
    expect(await resolveForeignAgentDirs('   ', 'leo')).toEqual([]);
  });

  it('returns nothing when agents/ does not exist (no colleagues yet)', async () => {
    expect(await resolveForeignAgentDirs(home, 'leo')).toEqual([]);
  });

  it('THROWS when agents/ exists but cannot be read (fail-closed)', async () => {
    const agentsDir = join(home, 'agents');
    await mkdir(join(agentsDir, 'sara'), { recursive: true });
    await chmod(agentsDir, 0o000);

    // Returning [] here would silently produce a host with NO foreign-agent
    // deny rules at all — the exact configuration this function exists to
    // prevent — from a transient permissions problem.
    let threw = false;
    try {
      await resolveForeignAgentDirs(home, 'leo');
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('Refusing to start');
    } finally {
      await chmod(agentsDir, 0o700);
    }
    // Running as root defeats the 0o000; the assertion only holds otherwise.
    if (process.getuid?.() !== 0) {
      expect(threw).toBe(true);
    }
  });

  it('reflects an agent created AFTER a first resolution (the list is a snapshot)', async () => {
    await mkdir(join(home, 'agents', 'leo'), { recursive: true });
    expect(await resolveForeignAgentDirs(home, 'leo')).toEqual([]);

    // This is why the runtime re-resolves before every spawn instead of
    // enumerating once at startup.
    await mkdir(join(home, 'agents', 'sara'), { recursive: true });
    expect(await resolveForeignAgentDirs(home, 'leo')).toEqual([join(home, 'agents', 'sara')]);
  });
});

describe('resolvePlaybooksDir / resolveSkillsCatalogPath', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'aziz-product-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('accepts an override that is really a directory, and refuses a FILE named playbooks', async () => {
    // Phase 4 review, minor 12: `stat` alone accepted anything that existed,
    // so a file named `playbooks` was returned as the playbooks directory and
    // every `loadPlaybookRegistry` call on it failed at read time instead of
    // degrading to "this host ships no playbooks".
    const realDir = join(home, 'playbooks');
    await mkdir(realDir, { recursive: true });
    expect(await resolvePlaybooksDir({ AZIZ_PLAYBOOKS_DIR: realDir })).toBe(realDir);

    const notADir = join(home, 'playbooks-file');
    await writeFile(notADir, 'not a directory');
    // Falls through the bad override to the real product candidates: either a
    // real directory elsewhere, or undefined — never the file.
    expect(await resolvePlaybooksDir({ AZIZ_PLAYBOOKS_DIR: notADir })).not.toBe(notADir);
  });

  it('requires the skills catalogue to be a FILE, never a directory', async () => {
    const realFile = join(home, 'skills-catalog.json');
    await writeFile(realFile, '{"entries":[]}');
    expect(await resolveSkillsCatalogPath({ AZIZ_SKILLS_CATALOG: realFile })).toBe(realFile);

    const asDir = join(home, 'catalog-dir');
    await mkdir(asDir, { recursive: true });
    expect(await resolveSkillsCatalogPath({ AZIZ_SKILLS_CATALOG: asDir })).not.toBe(asDir);
  });

  // M3: `resolveProductPath`'s override candidate is `lstat`ed (never
  // `stat`, which follows symlinks and would report the TARGET's mode/owner)
  // before it is trusted as the playbook corpus / skills-catalog trust root.
  it('refuses a $AZIZ_PLAYBOOKS_DIR override that is a symlink', async () => {
    const realDir = join(home, 'real-playbooks');
    await mkdir(realDir, { recursive: true, mode: 0o700 });
    const link = join(home, 'playbooks-link');
    await symlink(realDir, link);

    await expect(resolvePlaybooksDir({ AZIZ_PLAYBOOKS_DIR: link })).rejects.toThrow(
      InsecureProductOverrideError,
    );
  });

  it('refuses a $AZIZ_SKILLS_CATALOG override that is group/world-writable', async () => {
    const realFile = join(home, 'writable-catalog.json');
    await writeFile(realFile, '{"entries":[]}');
    await chmod(realFile, 0o666);

    await expect(resolveSkillsCatalogPath({ AZIZ_SKILLS_CATALOG: realFile })).rejects.toThrow(
      InsecureProductOverrideError,
    );
  });

  it('still accepts a well-formed (non-symlink, private) override', async () => {
    const realDir = join(home, 'well-formed-playbooks');
    await mkdir(realDir, { recursive: true, mode: 0o700 });
    expect(await resolvePlaybooksDir({ AZIZ_PLAYBOOKS_DIR: realDir })).toBe(realDir);

    const realFile = join(home, 'well-formed-catalog.json');
    await writeFile(realFile, '{"entries":[]}', { mode: 0o600 });
    expect(await resolveSkillsCatalogPath({ AZIZ_SKILLS_CATALOG: realFile })).toBe(realFile);
  });
});

/**
 * The composite channel and the Slack-shaped NARROWINGS.
 *
 * `openDm`, `selfUserId` and `fetchThreadHistory` are additions to the
 * concrete Slack port, probed by the runtime with `typeof … === 'function'`.
 * A composite implementing only the frozen `ChannelPort` answered no to all
 * three even with a Slack half present — so every approval of a Slack+mail
 * agent fell back to a public channel post, with
 * `approval.dm.unavailable: channel adapter has no openDm` in the journal.
 */
describe('CompositeChannelPort et les capacités Slack', () => {
  /** A minimal real adapter: no network, but no substitute for the composite either. */
  function slackLike(): ChannelPort & {
    openDm: (userId: string) => Promise<string>;
    selfUserId: () => string;
    fetchThreadHistory: (channelId: string, threadId: string, limit: number) => Promise<unknown[]>;
    posted: { channelId: string; text: string }[];
  } {
    const posted: { channelId: string; text: string }[] = [];
    return {
      posted,
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      post: (message) => {
        posted.push({ channelId: message.channelId, text: message.text });
        return Promise.resolve('1700000000.000100');
      },
      react: () => Promise.resolve(),
      setStatus: () => Promise.resolve(),
      openDm: (userId) => Promise.resolve(`D-${userId}`),
      selfUserId: () => 'U0LEO',
      fetchThreadHistory: () => Promise.resolve([{ ts: '1', userId: 'U0AZIZ', text: 'bonjour' }]),
    };
  }

  /** A mail-shaped adapter: none of the three narrowings. */
  function mailLike(): ChannelPort {
    return {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      post: () => Promise.resolve('<id@exp.test>'),
      react: () => Promise.resolve(),
      setStatus: () => Promise.resolve(),
    };
  }

  it('expose openDm, selfUserId et fetchThreadHistory quand Slack est là', async () => {
    const slack = slackLike();
    const composite = new CompositeChannelPort(slack, mailLike());

    // Exactement la sonde que fait le runtime.
    expect(typeof (composite as { openDm?: unknown }).openDm).toBe('function');
    expect(typeof (composite as { selfUserId?: unknown }).selfUserId).toBe('function');
    expect(typeof (composite as { fetchThreadHistory?: unknown }).fetchThreadHistory).toBe(
      'function',
    );

    // Et elles délèguent vraiment.
    await expect(
      (composite as unknown as { openDm: (id: string) => Promise<string> }).openDm('U0AZIZ'),
    ).resolves.toBe('D-U0AZIZ');
    expect((composite as unknown as { selfUserId: () => string }).selfUserId()).toBe('U0LEO');
    await expect(
      (
        composite as unknown as {
          fetchThreadHistory: (c: string, t: string, l: number) => Promise<unknown[]>;
        }
      ).fetchThreadHistory('C1', '1.0', 10),
    ).resolves.toHaveLength(1);
  });

  it("répond NON aux trois quand il n'y a pas de Slack, plutôt que d'échouer à l'usage", () => {
    const composite = new CompositeChannelPort(null, mailLike());
    expect(typeof (composite as { openDm?: unknown }).openDm).toBe('undefined');
    expect(typeof (composite as { selfUserId?: unknown }).selfUserId).toBe('undefined');
    expect(typeof (composite as { fetchThreadHistory?: unknown }).fetchThreadHistory).toBe(
      'undefined',
    );
  });

  it('route toujours les messages par canal, Slack et mail chacun le sien', async () => {
    const slack = slackLike();
    const composite = new CompositeChannelPort(slack, mailLike());
    await composite.post({ channelId: 'C0LEO', text: 'sur Slack' });
    await composite.post({ channelId: MAIL_CHANNEL, text: 'par mail' });
    expect(slack.posted.map((entry) => entry.text)).toEqual(['sur Slack']);
  });
});
