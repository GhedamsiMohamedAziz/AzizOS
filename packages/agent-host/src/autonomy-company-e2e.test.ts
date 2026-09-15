/**
 * The Company self-assign path, proven end to end against a REAL `claude`
 * session — WITHOUT the `handleInbound` shortcut every other Company e2e
 * test uses.
 *
 * Phase 5, lot C review finding: `autonomy-e2e.test.ts` proves
 * `mcp__azizco__task_update` works, but it starts the session directly via
 * `runtime.handleInbound(inboundDm(...))`, which skips the exact mechanism
 * the phase-5 gate depends on — a human assigns a task and walks away, the
 * agent notices on its own. The GitHub side of that claim already has a real
 * unattended test (`phase3-e2e.test.ts`); the Company side did not.
 *
 * This test drives the same two calls `HostRhythm.beat()` makes on every
 * heartbeat (`autonomyTick()` then `drainInbox()`, `rhythm.ts`), and nothing
 * else: no `handleInbound`, no manual status transition before the tick. If
 * `companyCandidates()` (`autonomy.ts`) ever stops seeing a `ready` task
 * assigned to the agent, this fails at the enqueue assertion, before a single
 * dollar of session cost is spent.
 *
 * One test, deliberately (real subscription quota, same discipline as
 * `autonomy-e2e.test.ts`): a single legal transition (`ready -> in_progress`)
 * is enough to prove the pickup, `max_turns: 4`, no repository work.
 */

import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { parseAgentConfig } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { claudeVersion, ensureBuilt, makeAgent, testAgentYaml } from '../test/fixtures.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[autonomy-company-e2e.test] SKIPPED (loud): the `claude` binary is not on PATH, so the ' +
      'real heartbeat-driven pickup cannot run. No mock is substituted.',
  );
} else {
  ensureBuilt();
}

describe.skipIf(CLI_VERSION === null)(
  'Company self-assign, real heartbeat, no handleInbound',
  () => {
    it('picks up a READY task on its own via autonomyTick, then moves it through drainInbox', async () => {
      const agent = await makeAgent(
        testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
      );

      const company = new Company({
        dbPath: join(agent.dir, 'company.sqlite'),
        journal: agent.journal,
      });
      const human = { name: 'boss', kind: 'human' as const };
      const goal = await company.createGoal(human, {
        title: 'Prouver le relais sans intervention humaine',
        why: "Le gate a 3 agents suppose qu'un agent demarre seul sur une tache assignee.",
      });
      const project = await company.createProject(human, { goalId: goal.id, title: 'Lot C' });
      const created = await company.createTask(human, {
        projectId: project.id,
        title: 'Demarrer sans handleInbound',
        assignee: agent.options.config.name,
      });
      // Left in `ready`, on purpose: this is the exact state a human assignment
      // leaves behind, and the one `companyCandidates` polls for.
      await company.updateTaskStatus(human, created.id, 'ready');

      const yaml = testAgentYaml({
        auto: ['mcp__aziz__*', 'mcp__azizco__task_update'],
        ask: [],
        deny: [],
        ask_timeout: '30m',
        maxTurns: 4,
        persona:
          `A chaque message, appelle immediatement l'outil mcp__azizco__task_update avec ` +
          `taskId="${created.id}" et status="in_progress", puis confirme en une phrase via ` +
          `mcp__aziz__slack_reply. N'utilise aucun autre outil.`,
      });
      const runtime = new AgentRuntime({
        ...agent.options,
        config: parseAgentConfig(yaml),
        company,
      });

      await runtime.start();
      try {
        // (1) The loop notices the task ON ITS OWN — no handleInbound anywhere
        // above this line.
        await runtime.autonomyTick();

        const afterTick = await agent.journal.read();
        const enqueued = afterTick.filter((event) => event.type === 'autonomy.task.enqueued');
        expect(enqueued, 'the heartbeat never self-assigned the ready company task').toHaveLength(
          1,
        );
        expect(enqueued[0]?.data['task']).toBe(created.id);
        // Still untouched: the tick only enqueues, it never runs a session.
        expect(company.getTask(created.id)?.status).toBe('ready');

        // (2) The billed part: one real session, started by the drain alone.
        await runtime.drainInbox();

        expect(company.getTask(created.id)?.status).toBe('in_progress');
        const events = await agent.journal.read();
        const types = events.map((event) => event.type);
        expect(types).toContain('company.task.updated');
        expect(await agent.journal.verify()).toBeNull();

        // Phase 5 gate has a hard $3 ceiling on real-session spend; log it so
        // the number is visible instead of trusting an estimate.
        const spent = events
          .filter((event) => event.type === 'session.usage')
          .reduce((total, event) => total + Number(event.data['costUsd'] ?? 0), 0);
        console.log(
          `[autonomy-company-e2e] cost of the heartbeat-driven run: $${spent.toFixed(4)}`,
        );
      } finally {
        await runtime.shutdown();
        company.close();
        await rm(agent.dir, { recursive: true, force: true });
      }
    }, 300_000);
  },
);
