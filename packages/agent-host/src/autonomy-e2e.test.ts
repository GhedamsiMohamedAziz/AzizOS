/**
 * The `azizco` MCP path, proven end to end against a REAL `claude` session.
 *
 * One test, deliberately: it spends real subscription quota. The chain it
 * proves is the one no unit test can — real CLI, real `--mcp-config` with two
 * stdio servers, real `azizco` server process, real Unix socket, real policy
 * evaluation, real {@link Company} on disk. If the model calls
 * `mcp__azizco__task_update`, the task really moves in the real database.
 *
 * Bounded on purpose (revision 2 §13): a single agent, a minimal prompt, no
 * repository work, `max_turns: 4`, and a task seeded in `review` so that ONE
 * legal transition (`review -> done`) is enough. The GitHub end-to-end — issue
 * to pull request — belongs to lot G.
 */

import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { parseAgentConfig } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import {
  claudeVersion,
  ensureBuilt,
  inboundDm,
  makeAgent,
  testAgentYaml,
} from '../test/fixtures.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[autonomy-e2e.test] SKIPPED (loud): the `claude` binary is not on PATH, so the real ' +
      'azizco end-to-end cannot run. No mock is substituted.',
  );
} else {
  ensureBuilt();
}

describe.skipIf(CLI_VERSION === null)('azizco end-to-end against a real claude session', () => {
  it('moves a real company task to done through mcp__azizco__task_update', async () => {
    // The agent directory and its company come first: the task id has to
    // exist before the persona that names it can be written.
    const agent = await makeAgent(
      testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
    );

    const company = new Company({
      dbPath: join(agent.dir, 'company.sqlite'),
      journal: agent.journal,
    });
    const human = { name: 'boss', kind: 'human' as const };
    const goal = await company.createGoal(human, {
      title: 'Prouver la boucle',
      why: 'La company doit refleter le travail reel',
    });
    const project = await company.createProject(human, { goalId: goal.id, title: 'Lot D' });
    const created = await company.createTask(human, {
      projectId: project.id,
      title: 'Cloturer la tache de demonstration',
      assignee: agent.options.config.name,
    });
    // review -> done is one legal transition, so one tool call is enough.
    await company.updateTaskStatus(human, created.id, 'ready');
    await company.updateTaskStatus(human, created.id, 'in_progress');
    await company.updateTaskStatus(human, created.id, 'review');

    // The order lives in the TRUSTED half of the prompt: an instruction
    // arriving as user text is (correctly) refused by the anti-injection
    // framing, which would make this a test of nothing.
    // `mcp__azizco__task_update` in `auto` is what the agent template ships
    // (rev. 2 §1): the tool is usable without an approval, while everything
    // else in the company namespace still falls through to `ask`.
    const yaml = testAgentYaml({
      auto: ['mcp__aziz__*', 'mcp__azizco__task_update'],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      maxTurns: 4,
      persona:
        `A chaque message, appelle immediatement l'outil mcp__azizco__task_update avec ` +
        `taskId="${created.id}" et status="done", puis confirme en une phrase via ` +
        `mcp__aziz__slack_reply. N'utilise aucun autre outil.`,
    });
    const runtime = new AgentRuntime({
      ...agent.options,
      config: parseAgentConfig(yaml),
      company,
    });

    await runtime.start();
    try {
      await runtime.handleInbound(inboundDm('Vas-y.'));

      // The real database, not the event stream: this is the assertion that
      // proves the whole MCP path.
      expect(company.getTask(created.id)?.status).toBe('done');

      const types = (await agent.journal.read()).map((event) => event.type);
      expect(types).toContain('company.task.updated');
      expect(await agent.journal.verify()).toBeNull();
    } finally {
      await runtime.shutdown();
      company.close();
      await rm(agent.dir, { recursive: true, force: true });
    }
  }, 300_000);
});
