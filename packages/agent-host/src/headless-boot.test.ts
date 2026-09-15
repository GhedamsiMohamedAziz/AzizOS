/**
 * Phase 5, lot B — proves a host boots cleanly for an agent with NO `slack:`
 * section at all in its `agent.yaml` (`templates/agents/*.agent.yaml`,
 * finance-analyste and ops-reporting).
 *
 * Every agent that has run in this repo so far (leo, abedaziz-darragi, every
 * test fixture) has a `slack:` block, even if empty of tokens — and the unit
 * test fixtures (`makeAgent`/`makeHomeAgent` in `test/fixtures.ts`) hard-code
 * `channel: null` directly into `AgentRuntimeOptions`, bypassing the real
 * decision function entirely. Neither proves what a genuinely headless role
 * needs: that `parseAgentConfig` accepts an absent `slack:` key, that the
 * real {@link buildChannel} (not a test shortcut) resolves it to `null`
 * without throwing, and that {@link AgentRuntime.start}/`shutdown` complete
 * cleanly on that basis — reviewer requirement: prove it before lot E's e2e,
 * not during it.
 */

import { claudeVersion } from '../test/fixtures.js';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgeFileVault, FileEventJournal, parseAgentConfig } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { buildChannel } from './host-config.js';
import { AgentRuntime } from './runtime.js';

const TEMPLATES_DIR = join(import.meta.dirname, '..', '..', '..', 'templates', 'agents');

let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe.each(['finance-analyste', 'ops-reporting'])(
  '%s.agent.yaml: boots with no Slack surface at all',
  (name) => {
    it('has no `slack:` key in the document, yet parses to the empty default', async () => {
      const yamlText = await readFile(join(TEMPLATES_DIR, `${name}.agent.yaml`), 'utf8');
      expect(yamlText).not.toMatch(/^slack:/m);

      const config = parseAgentConfig(yamlText);
      expect(config.slack).toEqual({
        channels: [],
        allow_users: [],
        listen: [],
        peer_agents: [],
        peer_exchange_limit: 6,
      });
    });

    // start() smoke-tests the real claude binary's hidden flags (no quota
    // spent) -- so this boot needs the binary present, like every real boot.
    it.skipIf(claudeVersion() === null)(
      'resolves to a null channel through the REAL buildChannel, and starts/stops cleanly',
      async () => {
        const yamlText = await readFile(join(TEMPLATES_DIR, `${name}.agent.yaml`), 'utf8');
        const config = parseAgentConfig(yamlText);

        dir = await mkdtemp(join(tmpdir(), 'aziz-headless-'));
        const stateDir = join(dir, 'state');
        const workspace = join(dir, 'workspace');
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        await mkdir(workspace, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, 'voice.md'), 'Direct, sans fioriture.\n', 'utf8');

        const { identity } = await AgeFileVault.generateIdentity();
        const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
        const journal = FileEventJournal.create({
          filePath: join(stateDir, 'audit.ndjson'),
          hmacKey: randomBytes(32),
        });

        // The real function, not a test shortcut: an empty vault has neither
        // SLACK_BOT_TOKEN nor SLACK_APP_TOKEN, so this must resolve to null on
        // its own merits.
        const { channel } = await buildChannel(vault, config);
        expect(channel).toBeNull();

        const runtime = new AgentRuntime({
          config,
          stateDir,
          vault,
          journal,
          channel,
          configDir: '',
          workspaceCwd: workspace,
          voicePath: join(dir, 'voice.md'),
          agentDir: dir,
          print: () => undefined,
        });

        await expect(runtime.start()).resolves.toBeUndefined();
        await expect(runtime.shutdown()).resolves.toBeUndefined();
      },
    );
  },
);
