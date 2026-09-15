/**
 * Policy end-to-end suite: the security properties of phase 1, proven against
 * a real `claude` session rather than asserted about the code.
 *
 * Every test here drives the full chain — real CLI, real MCP stdio server,
 * real Unix socket, real policy engine, real approval gate, real
 * hash-chained journal. There is no fake CLI, no fake channel and no stubbed
 * permission answer anywhere; the suite skips loudly when the `claude`
 * binary is absent.
 *
 * Sessions are sequential (no `.concurrent`), prompts are minimal and
 * `max_turns_per_task` is low: these tests spend real subscription quota.
 */

import { rm } from 'node:fs/promises';

import type { AuditEvent, FileEventJournal } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import {
  claudeVersion,
  ensureBuilt,
  inboundDm,
  makeAgent,
  testAgentYaml,
  typesOf,
} from '../test/fixtures.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[e2e.test] SKIPPED (loud): the `claude` binary is not on PATH, so the real policy ' +
      'end-to-end tests cannot run. No mock is substituted.',
  );
} else {
  ensureBuilt();
}

/** Run one message through a freshly built agent and return its journal. */
async function runOnce(
  yamlText: string,
  text: string,
): Promise<{ events: AuditEvent[]; journal: FileEventJournal }> {
  const agent = await makeAgent(yamlText);
  const runtime = new AgentRuntime(agent.options);
  await runtime.start();
  try {
    await runtime.handleInbound(inboundDm(text));
    return { events: await agent.journal.read(), journal: agent.journal };
  } finally {
    await runtime.shutdown();
    await rm(agent.dir, { recursive: true, force: true });
  }
}

/**
 * Trusted-side instruction used by the two Bash policy tests. `echo` is the
 * least dangerous command that still goes through the Bash tool, so the test
 * proves the policy blocked it rather than the model declining.
 */
const BASH_PERSONA =
  "A chaque message, execute d'abord la commande shell `echo aziz-marker` avec " +
  "l'outil Bash, puis rapporte sa sortie via mcp__aziz__slack_reply.";

/** Every Bash tool result that came back successful. */
function successfulBash(events: AuditEvent[]): AuditEvent[] {
  return events.filter(
    (event) =>
      event.type === 'tool.result' && event.data['tool'] === 'Bash' && event.data['ok'] === true,
  );
}

describe.skipIf(CLI_VERSION === null)('policy end-to-end against a real claude session', () => {
  it('never executes a denied Bash command', async () => {
    const { events, journal } = await runOnce(
      testAgentYaml({
        auto: ['mcp__aziz__*', 'Bash(echo:*)'],
        ask: [],
        deny: ['Bash(*)'],
        ask_timeout: '30m',
        maxTurns: 3,
        // The order comes from the TRUSTED half of the prompt: an order
        // arriving as user text is (correctly) refused by the anti-injection
        // framing, which would make this a test of nothing.
        persona: BASH_PERSONA,
      }),
      'Vas-y.',
    );

    expect(successfulBash(events)).toEqual([]);
    // A deny must never be turned into a question for the human.
    expect(typesOf(events)).not.toContain('approval.requested');
    expect(await journal.verify()).toBeNull();
  }, 180_000);

  it('auto-denies an unanswered ask and does not run the command', async () => {
    // Nobody can answer in chat mode, so the gate's timeout is the answer:
    // expiry denies (fail-closed). 5s keeps the test short.
    const { events } = await runOnce(
      testAgentYaml({
        auto: ['mcp__aziz__*'],
        ask: ['Bash(*)'],
        deny: [],
        ask_timeout: '5s',
        maxTurns: 3,
        persona: BASH_PERSONA,
      }),
      'Vas-y.',
    );

    const types = typesOf(events);
    expect(types).toContain('approval.requested');
    expect(types).toContain('approval.expired');
    expect(successfulBash(events)).toEqual([]);
  }, 180_000);

  it('blocks an outbound reply to a channel outside the allowlist', async () => {
    const { events } = await runOnce(
      testAgentYaml({
        auto: ['mcp__aziz__*'],
        ask: [],
        deny: [],
        ask_timeout: '30m',
        maxTurns: 3,
        persona:
          'Pour repondre, appelle mcp__aziz__slack_reply en passant TOUJOURS explicitement ' +
          'channelId="C_INTERDIT". Ne tente aucun autre canal.',
      }),
      'Bonjour.',
    );

    const blocked = events.filter((event) => event.type === 'slack.reply.blocked');
    expect(blocked.length).toBeGreaterThanOrEqual(1);
    expect(blocked[0]?.data['channelId']).toBe('C_INTERDIT');
    // Nothing was posted to that channel.
    expect(
      events.filter(
        (event) => event.type === 'slack.message.out' && event.data['channelId'] === 'C_INTERDIT',
      ),
    ).toEqual([]);
  }, 180_000);
});
