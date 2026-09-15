/**
 * A system-enqueued message runs NOW, not at the next heartbeat.
 *
 * Incident 2026-09-10: « Décrire un workflow » on the dashboard sends a
 * `workflow_ask` to an agent and waits at most three minutes for the answer.
 * In channel mode nothing drained the inbox between two rhythm ticks (five
 * minutes apart by default), so on an idle agent the question sat `queued`
 * until the tick -- past the dashboard's deadline -- and the operator saw a
 * timeout for a feature that worked.
 *
 * Real runtime, real inbox, real `claude` turn (hence the `claude-serial`
 * project and the loud skip without the binary): nobody calls `drainInbox()`
 * or drives a rhythm here, and the session must still start on its own.
 */

import { rm } from 'node:fs/promises';

import type { AuditEvent } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { claudeVersion, makeAgent, testAgentYaml } from '../test/fixtures.js';
import { withTempHome } from '../test/temp-home.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[runtime-enqueue-drain.test] SKIPPED (loud): the `claude` binary is not on PATH, so a ' +
      'real AgentRuntime cannot start. No mock is substituted.',
  );
}

describe.skipIf(CLI_VERSION === null)('enqueueSystem drains without waiting for a tick', () => {
  it(
    'starts the session by itself, before any heartbeat',
    () =>
      withTempHome('aziz-enqueue-drain-', async (home) => {
        const yaml = testAgentYaml({
          auto: [],
          ask: ['Bash(*)'],
          deny: [],
          ask_timeout: '30m',
          channels: [],
        }).replace('backend: claude-mem', 'backend: builtin-sqlite');
        const agent = await makeAgent(yaml, { azizHome: home.dir });
        // `makeAgent` mints its own directory next to the home; it is part of
        // this test's fixture, so it is torn down with it.
        home.onClose(() => rm(agent.dir, { recursive: true, force: true }));
        const runtime = new AgentRuntime(agent.options);
        await runtime.start();
        // `shutdown()` resolves once the drain chain is idle, which is exactly
        // the turn this test kicks off: no retry is needed on the removal that
        // follows it.
        home.onClose(() => runtime.shutdown());

        const accepted = await runtime.enqueueSystem(
          'kick',
          'Reponds uniquement par le mot OK, sans utiliser aucun outil.',
        );
        expect(accepted).toBe(true);

        // No `drainInbox()`, no rhythm: the enqueue itself must have kicked it.
        const deadline = Date.now() + 90_000;
        let started: AuditEvent | undefined;
        while (Date.now() < deadline && started === undefined) {
          const events = await agent.journal.read();
          started = events.find(
            (event) =>
              event.type === 'session.start' &&
              (event.data as { messageId?: unknown }).messageId === 'kick',
          );
          if (started === undefined) await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(started, 'session.start for the enqueued message').toBeDefined();
      }),
    120_000,
  );
});
