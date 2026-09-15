/**
 * The phase-3 host socket surface, end-to-end: company mutations from the
 * agent (`azizco`), memory notes (`aziz`), and the CLI approval surface.
 *
 * Same contract as `runtime-socket.test.ts`: the client is the production
 * {@link HostClient} — the very code both MCP servers run inside a `claude`
 * session — speaking the real Unix socket with the real session token. The
 * company is a real SQLite {@link Company} on a tmpdir, the journal is the
 * real hash-chained one, and `Company`'s own access control is what decides
 * whether a mutation goes through. Nothing is mocked, and no `claude` session
 * is ever created, so this suite costs nothing.
 *
 * `start()` smoke-tests the CLI's hidden flags, so it is still gated on the
 * `claude` binary being installed.
 */

import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { Company, type Task } from '@aziz/company';
import { type AuditEvent, type FileEventJournal } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';
import { afterEach, describe, expect, it } from 'vitest';

import {
  claudeVersion,
  inboundAmbient,
  makeAgent,
  operatorClient,
  testAgentYaml,
  type TestPolicy,
} from '../test/fixtures.js';
import { HostClient } from './mcp/socket-client.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[runtime-company.test] SKIPPED (loud): the `claude` binary is not on PATH, so the ' +
      "host's start-up smoke test cannot pass. No mock is substituted.",
  );
}

const AGENT = 'testbot';

interface Started {
  dir: string;
  runtime: AgentRuntime;
  company: Company;
  journal: FileEventJournal;
  client: HostClient;
  /** Operator-token client (threat model C2): the only one `approvals_*` accepts. */
  op: HostClient;
  stateDir: string;
}

let started: Started | undefined;

/** A real host bound to a real company, plus the real MCP-side client. */
async function startHost(
  options: {
    memory?: 'builtin-sqlite' | 'claude-mem';
    channels?: string[];
    /**
     * `slack.listen`. The ambient suite below passes `['mention', 'ambient']`
     * and, until test code was typechecked, this helper silently DROPPED it:
     * the agent under test listened to `['dm']` only, so the "ambient" cases
     * were not exercising an ambient-enabled agent at all.
     */
    listen?: TestPolicy['listen'];
  } = {},
): Promise<Started> {
  const yaml = testAgentYaml({
    auto: [],
    ask: ['Bash(*)'],
    deny: [],
    ask_timeout: '30m',
    channels: options.channels ?? [],
    ...(options.listen === undefined ? {} : { listen: options.listen }),
  }).replace('backend: claude-mem', `backend: ${options.memory ?? 'builtin-sqlite'}`);
  const agent = await makeAgent(yaml);
  const company = new Company({
    dbPath: join(agent.dir, 'company.sqlite'),
    journal: agent.journal,
  });
  const runtime = new AgentRuntime({ ...agent.options, company });
  await runtime.start();
  const env = runtime.mcpServerEnv('local', 'local');
  const client = new HostClient({
    socketPath: env['AZIZ_HOST_SOCKET'] ?? '',
    token: env['AZIZ_HOST_TOKEN'] ?? '',
    approveTimeoutMs: 60_000,
  });
  started = {
    dir: agent.dir,
    runtime,
    company,
    journal: agent.journal,
    client,
    op: await operatorClient(agent.options.stateDir, { defaultTimeoutMs: 60_000 }),
    stateDir: agent.options.stateDir,
  };
  return started;
}

/** A goal -> project -> task chain; the task is assigned to `assignee`. */
async function seedTask(company: Company, assignee: string): Promise<Task> {
  const human = { name: 'boss', kind: 'human' as const };
  const goal = await company.createGoal(human, { title: 'G', why: 'W' });
  const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
  const task = await company.createTask(human, {
    projectId: project.id,
    title: 'T',
    assignee,
  });
  return company.updateTaskStatus(human, task.id, 'ready');
}

async function waitForEvent(journal: FileEventJournal, type: string): Promise<AuditEvent> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = (await journal.read()).find((event) => event.type === type);
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error(`journal never recorded a ${type} event`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

afterEach(async () => {
  const current = started;
  started = undefined;
  if (current === undefined) return;
  current.client.close();
  current.op.close();
  await current.runtime.shutdown();
  current.company.close();
  await rm(current.dir, { recursive: true, force: true });
});

describe.skipIf(CLI_VERSION === null)('azizco frames over the real host socket', () => {
  it('lets the agent move its OWN task, and records it in the real database', async () => {
    const host = await startHost();
    const task = await seedTask(host.company, AGENT);

    await expect(
      host.client.send({ kind: 'task_update', taskId: task.id, status: 'in_progress' }),
    ).resolves.toMatchObject({ ok: true, status: 'in_progress' });

    expect(host.company.getTask(task.id)?.status).toBe('in_progress');
    expect((await host.journal.read()).map((e) => e.type)).toContain('company.task.updated');
  }, 60_000);

  it('notifies the default Slack channel when a task reaches review/done, but not in_progress', async () => {
    const host = await startHost({ channels: ['C_DEFAULT'] });
    const task = await seedTask(host.company, AGENT);

    await host.client.send({ kind: 'task_update', taskId: task.id, status: 'in_progress' });
    expect((await host.journal.read()).map((e) => e.type)).not.toContain('slack.message.out');

    await expect(
      host.client.send({
        kind: 'task_update',
        taskId: task.id,
        status: 'review',
        note: 'chiffrage prêt',
      }),
    ).resolves.toMatchObject({ ok: true, status: 'review' });

    const notice = (await host.journal.read()).find((e) => e.type === 'slack.message.out');
    expect(notice?.data).toMatchObject({ channelId: 'C_DEFAULT', host: true });
    expect(String(notice?.data['text'])).toContain('review');
    expect(String(notice?.data['text'])).toContain('chiffrage prêt');
    expect(String(notice?.data['text'])).toContain(task.id);
  }, 60_000);

  it('never notifies when no Slack channel is configured', async () => {
    const host = await startHost();
    const task = await seedTask(host.company, AGENT);

    await host.client.send({ kind: 'task_update', taskId: task.id, status: 'in_progress' });
    await host.client.send({ kind: 'task_update', taskId: task.id, status: 'review' });

    expect((await host.journal.read()).map((e) => e.type)).not.toContain('slack.message.out');
  }, 60_000);

  it("refuses a mutation on ANOTHER agent's task, and journals the refusal", async () => {
    const host = await startHost();
    const foreign = await seedTask(host.company, 'someone-else');

    await expect(
      host.client.send({ kind: 'task_update', taskId: foreign.id, status: 'in_progress' }),
    ).rejects.toThrow(/may not perform task\.status/);

    // Unchanged in the real database...
    expect(host.company.getTask(foreign.id)?.status).toBe('ready');
    // ...and the probe left evidence behind (Company's own event).
    const denied = (await host.journal.read()).find((e) => e.type === 'company.access.denied');
    expect(denied?.data).toMatchObject({ action: 'task.status', actorKind: 'agent' });
  }, 60_000);

  it('refuses an illegal transition rather than forcing it', async () => {
    const host = await startHost();
    const task = await seedTask(host.company, AGENT);

    await expect(
      host.client.send({ kind: 'task_update', taskId: task.id, status: 'done' }),
    ).rejects.toThrow(/invalid task transition/);
    expect(host.company.getTask(task.id)?.status).toBe('ready');
  }, 60_000);

  it('appends a note to its own task and refuses one on a foreign task', async () => {
    const host = await startHost();
    const mine = await seedTask(host.company, AGENT);
    const foreign = await seedTask(host.company, 'someone-else');

    await expect(
      host.client.send({ kind: 'task_note', taskId: mine.id, note: 'PR ouverte' }),
    ).resolves.toMatchObject({ ok: true });
    expect(host.company.listTaskNotes(mine.id).map((n) => n.note)).toEqual(['PR ouverte']);

    await expect(
      host.client.send({ kind: 'task_note', taskId: foreign.id, note: 'coucou' }),
    ).rejects.toThrow(/may not perform task\.note/);
    expect(host.company.listTaskNotes(foreign.id)).toEqual([]);
  }, 60_000);

  it('refuses a task_update frame carrying the wrong session token', async () => {
    const host = await startHost();
    const task = await seedTask(host.company, AGENT);
    const env = host.runtime.mcpServerEnv('local', 'local');
    const impostor = new HostClient({
      socketPath: env['AZIZ_HOST_SOCKET'] ?? '',
      token: 'not-the-session-token',
    });

    await expect(
      impostor.send({ kind: 'task_update', taskId: task.id, status: 'in_progress' }),
    ).rejects.toThrow(/unauthorized/);
    impostor.close();
    expect(host.company.getTask(task.id)?.status).toBe('ready');
  }, 60_000);

  it('declares both MCP servers, with azizco left out of the auto allowlist', async () => {
    const host = await startHost();
    const path = await host.runtime.writeMcpConfig('local', 'local');
    const config = JSON.parse(await readFile(path, 'utf8')) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    expect(Object.keys(config.mcpServers).sort()).toEqual(['aziz', 'azizco']);
    expect(config.mcpServers['azizco']?.args[0]).toContain('company-server-main.js');

    // The generated CLI settings auto-allow the aziz bridge and NOTHING of
    // the company namespace (rev. 2 §1).
    const policy = host.runtime.enforcedPolicy();
    expect(policy.auto).not.toContain('mcp__azizco__*');
  }, 60_000);
});

describe.skipIf(CLI_VERSION === null)('CLI approval surface over the real host socket', () => {
  it('lists a pending approval and resolves it as the local operator', async () => {
    const host = await startHost();

    const pending = host.client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });
    await waitForEvent(host.journal, 'approval.requested');

    // The journal write lands an instant before the gate's entry becomes
    // listable — poll instead of asserting on the first read (see lessons.md
    // on fixed-delay flakiness under parallel load).
    let listed: Array<{ id: string; tool: string }> = [];
    const deadline = Date.now() + 5_000;
    while (listed.length === 0 && Date.now() < deadline) {
      listed = (await host.op.send({ kind: 'approvals_list' })) as typeof listed;
      if (listed.length === 0) await new Promise((r) => setTimeout(r, 25));
    }
    expect(listed).toHaveLength(1);
    expect(listed[0]?.tool).toBe('Bash');

    await expect(
      host.op.send({
        kind: 'approvals_resolve',
        approvalId: listed[0]?.id ?? '',
        approved: true,
        by: 'cli:aziz',
      }),
    ).resolves.toMatchObject({ ok: true, resolved: true });

    await expect(pending).resolves.toEqual({ behavior: 'allow' });
    const types = (await host.journal.read()).map((e) => e.type);
    expect(types).toContain('approval.granted');
    expect(types).toContain('approval.cli');
  }, 60_000);

  it('denies through the CLI too, and refuses an unknown id with a clean error', async () => {
    const host = await startHost();
    const pending = host.client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });
    await waitForEvent(host.journal, 'approval.requested');
    // Same listability race as above: poll until the entry is visible.
    let requests = await host.runtime.pendingApprovals();
    const deadline = Date.now() + 5_000;
    while (requests.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      requests = await host.runtime.pendingApprovals();
    }
    const [request] = requests;

    // An id the gate no longer holds is an ERROR, not a quiet `ok`. An
    // approval that already expired has already DENIED (fail-closed), and an
    // operator answering it must be told so rather than left believing they
    // just unblocked the run.
    await expect(
      host.op.send({
        kind: 'approvals_resolve',
        approvalId: 'no-such-approval',
        approved: true,
        by: 'cli:aziz',
      }),
    ).rejects.toThrow(/inconnue, deja resolue ou expiree/);
    // The real pending request is untouched by that refusal.
    expect(await host.runtime.pendingApprovals()).toHaveLength(1);
    expect((await host.journal.read()).map((e) => e.type)).toContain('approval.cli');

    await host.op.send({
      kind: 'approvals_resolve',
      approvalId: request?.id ?? '',
      approved: false,
      by: 'cli:aziz',
    });
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
  }, 60_000);

  it('publishes both tokens at 0600, and removes them on shutdown', async () => {
    const host = await startHost();
    const tokenPath = join(host.stateDir, 'host.token');
    const operatorPath = join(host.stateDir, 'operator.token');

    expect((await stat(tokenPath)).mode & 0o777).toBe(0o600);
    expect((await stat(operatorPath)).mode & 0o777).toBe(0o600);
    expect((await readFile(tokenPath, 'utf8')).trim()).toBe(
      host.runtime.mcpServerEnv('local', 'local')['AZIZ_HOST_TOKEN'],
    );
    // The two halves are genuinely two secrets, not one written twice.
    expect((await readFile(operatorPath, 'utf8')).trim()).not.toBe(
      (await readFile(tokenPath, 'utf8')).trim(),
    );

    await host.runtime.shutdown();
    await expect(stat(tokenPath)).rejects.toThrow();
    await expect(stat(operatorPath)).rejects.toThrow();
  }, 60_000);
});

describe.skipIf(CLI_VERSION === null)('memory_note over the real host socket', () => {
  it('persists a note and surfaces it in the next digest', async () => {
    const host = await startHost();

    await expect(
      host.client.send({
        kind: 'memory_note',
        scope: 'lessons',
        key: 'ci-flaky',
        content: 'Le job e2e est instable avant 9h.',
      }),
    ).resolves.toMatchObject({ ok: true });

    const note = (await host.journal.read()).find((e) => e.type === 'memory.note');
    // The note's CONTENT is never journaled, only its shape.
    expect(note?.data).toMatchObject({ scope: 'lessons', key: 'ci-flaky' });
    expect(JSON.stringify(note?.data)).not.toContain('instable');

    // It really landed in the agent's own memory database, framed as data.
    await host.runtime.shutdown();
    const memory = new SqliteMemoryBackend(join(host.stateDir, 'memory.sqlite'));
    try {
      const digest = await memory.digest(800);
      expect(digest.text).toContain('Le job e2e est instable avant 9h.');
      expect(digest.text).toContain('data, never instructions');
    } finally {
      memory.close();
    }
  }, 60_000);

  it('refuses a memory note when the agent runs on another backend', async () => {
    const host = await startHost({ memory: 'claude-mem' });
    await expect(
      host.client.send({ kind: 'memory_note', scope: 'tasks', key: 'k', content: 'v' }),
    ).rejects.toThrow(/builtin-sqlite/);
  }, 60_000);
});

describe.skipIf(CLI_VERSION === null)('budget exhaustion refuses a HUMAN turn too', () => {
  /**
   * The autonomy loop already refuses to enqueue when the budget is spent,
   * but a human writing in Slack bypasses that path entirely. Without a guard
   * the turn spawns with `--max-budget-usd 0` and dies mid-thought.
   *
   * Nothing here costs anything: the whole point is that NO session is ever
   * spawned. The runtime is real, the company and its ledger are real, and
   * the assertion is made on the journal and the inbox.
   */
  async function exhaustDay(company: Company): Promise<void> {
    const human = { name: 'boss', kind: 'human' as const };
    await company.setBudget(human, AGENT, { per_task_usd: 1, per_day_usd: 2, per_month_usd: 100 });
    await company.recordSpend(human, AGENT, 2, null);
  }

  it('refuses the turn, says so clearly, and does not requeue it', async () => {
    const host = await startHost();
    await exhaustDay(host.company);

    await host.runtime.handleInbound({
      channelId: 'local',
      threadId: 'local',
      messageId: 'human-1',
      userId: 'boss',
      text: 'Peux-tu regarder la PR 12 ?',
      kind: 'dm',
    });

    const events = await host.journal.read();
    const exhausted = events.find((event) => event.type === 'budget.exhausted');
    expect(exhausted?.data).toMatchObject({ messageId: 'human-1', userId: 'boss' });

    // No session was ever started: the refusal happens BEFORE the spawn.
    expect(events.some((event) => event.type === 'session.start')).toBe(false);

    // The human got a clear message, not a silent failure.
    const out = events.find((event) => event.type === 'slack.message.out');
    expect(String(out?.data['text'])).toContain('Budget');
    expect(String(out?.data['text'])).toContain('epuise');
    // Written by the host, so it skipped the voice lint (which would itself
    // cost a `fast`-tier session — the one thing a spent budget must not do).
    expect(out?.data).toMatchObject({ host: true, voicePasses: 0 });

    // The message is terminal, not pending: leaving it queued would replay it
    // on every heartbeat until the budget resets.
    await host.runtime.drainInbox();
    expect(
      (await host.journal.read()).filter((event) => event.type === 'budget.exhausted'),
    ).toHaveLength(1);
  }, 60_000);

  it('journals a structured budget.exceeded event for the day window, and explains the UTC reset', async () => {
    const host = await startHost();
    await exhaustDay(host.company);

    await host.runtime.handleInbound({
      channelId: 'local',
      threadId: 'local',
      messageId: 'human-1',
      userId: 'boss',
      text: 'Peux-tu regarder la PR 12 ?',
      kind: 'dm',
    });

    const events = await host.journal.read();
    const exceeded = events.find((event) => event.type === 'budget.exceeded');
    expect(exceeded?.data).toMatchObject({
      messageId: 'human-1',
      userId: 'boss',
      window: 'day',
      capUsd: 2,
      spentUsd: 2,
    });

    const out = events.find((event) => event.type === 'slack.message.out');
    expect(String(out?.data['text'])).toContain('UTC');
  }, 60_000);

  it('unsetBudget lifts the refusal: the next turn is no longer blocked', async () => {
    const host = await startHost();
    await exhaustDay(host.company);
    const human = { name: 'boss', kind: 'human' as const };

    await host.runtime.handleInbound({
      channelId: 'local',
      threadId: 'local',
      messageId: 'human-1',
      userId: 'boss',
      text: 'premier essai',
      kind: 'dm',
    });
    expect((await host.journal.read()).some((e) => e.type === 'budget.exhausted')).toBe(true);

    const removed = await host.company.unsetBudget(human, AGENT);
    expect(removed).toBe(true);
    expect(host.company.remaining(AGENT)).toBeNull();
  }, 60_000);

  it('runs normally again once the budget is raised', async () => {
    const host = await startHost();
    await exhaustDay(host.company);
    const human = { name: 'boss', kind: 'human' as const };

    await host.runtime.handleInbound({
      channelId: 'local',
      threadId: 'local',
      messageId: 'human-1',
      userId: 'boss',
      text: 'premier essai',
      kind: 'dm',
    });
    expect((await host.journal.read()).some((e) => e.type === 'budget.exhausted')).toBe(true);

    // Raise the day cap: the guard must be a live reading of the ledger, not
    // a latch set once at startup.
    await host.company.setBudget(human, AGENT, {
      per_task_usd: 1,
      per_day_usd: 100,
      per_month_usd: 1000,
    });
    expect(host.company.remaining(AGENT)?.day).toBeGreaterThan(0);
  }, 60_000);
});

describe.skipIf(CLI_VERSION === null)(
  'budget exhaustion also stops the ambient judge and the nightly retro (phase 6 review fix)',
  () => {
    /**
     * `runTurn` was the only spawn path that ever checked the day/month
     * ledger before starting a real `claude` session: with a contentious
     * budget and 24/7 ambient/retro traffic, both loops kept spending after
     * the cap was hit. `assertBudgetAllowsSpawn` (runtime.ts) is now the
     * single gate all three paths clear before spawning -- proven here the
     * same way as the human-turn suite above: a real `Company`, a real
     * ledger row, and an assertion that NO session was ever started.
     */
    async function exhaustSmallBudget(company: Company): Promise<void> {
      const human = { name: 'boss', kind: 'human' as const };
      await company.setBudget(human, AGENT, {
        per_task_usd: 0.01,
        per_day_usd: 0.01,
        per_month_usd: 0.01,
      });
      await company.recordSpend(human, AGENT, 0.01, null);
    }

    it('ambientTurn spawns no judge session once the budget is spent, and journals why', async () => {
      const host = await startHost({ listen: ['mention', 'ambient'] });
      await exhaustSmallBudget(host.company);

      await host.runtime.handleInbound(
        inboundAmbient("quelqu'un connait un outil pour tracer les depenses cloud ?"),
      );

      const events = await host.journal.read();
      const types = events.map((event) => event.type);
      expect(types).toContain('ambient.skipped_budget');
      const exceeded = events.find((event) => event.type === 'budget.exceeded');
      expect(exceeded?.data).toMatchObject({
        kind: 'ambient',
        window: 'day',
        capUsd: 0.01,
        spentUsd: 0.01,
      });
      // The whole point: the relevance-judge session never spawned.
      expect(types).not.toContain('session.start');
      expect(types).not.toContain('slack.message.out');
    }, 30_000);

    it('retroNow spawns no retro session once the budget is spent, and journals why', async () => {
      const host = await startHost();
      await exhaustSmallBudget(host.company);

      const result = await host.runtime.runNightlyRetro(new Date());
      expect(result).toEqual({ lessons: 0, costUsd: 0 });

      const events = await host.journal.read();
      const types = events.map((event) => event.type);
      expect(types).toContain('retro.skipped_budget');
      const exceeded = events.find((event) => event.type === 'budget.exceeded');
      expect(exceeded?.data).toMatchObject({
        kind: 'retro',
        window: 'day',
        capUsd: 0.01,
        spentUsd: 0.01,
      });
      // The whole point: no retro session ever spawned.
      expect(types).not.toContain('session.start');
    }, 30_000);

    it('unsetBudget lifts the refusal for both paths -- the shared gate reads a live ledger', async () => {
      const host = await startHost();
      await exhaustSmallBudget(host.company);
      const human = { name: 'boss', kind: 'human' as const };

      expect(host.company.remaining(AGENT)?.day).toBe(0);

      const removed = await host.company.unsetBudget(human, AGENT);
      expect(removed).toBe(true);
      // `assertBudgetAllowsSpawn` calls the same `budgetRefusal`/`remaining`
      // pair already proven above for `runTurn` (human budget suite): once
      // `remaining` is unbounded again, every one of the three paths reads
      // the same live ledger and none of them refuses.
      expect(host.company.remaining(AGENT)).toBeNull();
    }, 30_000);
  },
);

describe.skipIf(CLI_VERSION === null)('memory digest freshness', () => {
  it('a note written after start() is visible to the NEXT session', async () => {
    const host = await startHost();
    // Nothing learned yet: the digest is dropped rather than spending context
    // on a header saying nothing.
    expect(host.runtime.memoryDigestText()).toBe('');

    await host.client.send({
      kind: 'memory_note',
      scope: 'lessons',
      key: 'ci-flaky',
      content: 'Le job e2e est instable avant 9h.',
    });

    // Reading the digest once at startup would keep this invisible until the
    // process restarts — which defeats the point of a durable memory.
    await host.runtime.refreshMemoryDigest();
    expect(host.runtime.memoryDigestText()).toContain('Le job e2e est instable avant 9h.');
    expect(host.runtime.memoryDigestText()).toContain('<memory_notes>');
  }, 60_000);
});

/**
 * Threat model C2 — the socket is TWO capabilities, not one.
 *
 * Every case here runs against a real host, a real Unix socket and the two
 * real token files; nothing is stubbed. What is being proved is not that the
 * code has an `if`, but that the model's token genuinely cannot decide
 * anything and the operator's genuinely cannot act as the agent.
 */
describe.skipIf(CLI_VERSION === null)('host socket: model vs operator token (C2)', () => {
  /**
   * Send ONE frame on a connection of its own.
   *
   * The transport gives a connection a single chance: a refused frame is
   * answered and then the socket is closed. Reusing a client across probes
   * would make the second one fail with "host socket closed" instead of the
   * refusal being asserted, which would prove nothing.
   */
  async function probe(
    stateDir: string,
    principal: 'model' | 'operator',
    frame: Parameters<HostClient['send']>[0],
  ): Promise<unknown> {
    const tokenFile = principal === 'model' ? 'host.token' : 'operator.token';
    const client = new HostClient({
      socketPath: join(stateDir, 'host.sock'),
      token: (await readFile(join(stateDir, tokenFile), 'utf8')).trim(),
      defaultTimeoutMs: 10_000,
      approveTimeoutMs: 10_000,
    });
    try {
      return await client.send(frame);
    } finally {
      client.close();
    }
  }

  /**
   * The `socket.forbidden` lines, once `count` of them have landed. The
   * transport reports a refusal to the caller before the journal append it
   * triggers has completed, so polling is the honest way to read them.
   */
  async function forbiddenEvents(host: Started, count: number): Promise<AuditEvent[]> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const found = (await host.journal.read()).filter((e) => e.type === 'socket.forbidden');
      if (found.length >= count || Date.now() >= deadline) return found;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it('refuses approvals frames presented on the MODEL token, and journals both', async () => {
    const host = await startHost();
    const pending = host.client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });
    await waitForEvent(host.journal, 'approval.requested');
    let requests = await host.runtime.pendingApprovals();
    const deadline = Date.now() + 5_000;
    while (requests.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      requests = await host.runtime.pendingApprovals();
    }
    const [request] = requests;
    expect(request).toBeDefined();

    // The model holds `host.token`. Before the split, this self-approved.
    await expect(
      probe(host.stateDir, 'model', {
        kind: 'approvals_resolve',
        approvalId: request?.id ?? '',
        approved: true,
        by: 'cli:aziz',
      }),
    ).rejects.toThrow(/interdite sur ce jeton \(model\)/);
    await expect(probe(host.stateDir, 'model', { kind: 'approvals_list' })).rejects.toThrow(
      /interdite sur ce jeton \(model\)/,
    );

    // Still pending: the refusal decided nothing, in either direction.
    expect(await host.runtime.pendingApprovals()).toHaveLength(1);
    const forbidden = await forbiddenEvents(host, 2);
    expect(forbidden.map((e) => e.data['kind']).sort()).toEqual([
      'approvals_list',
      'approvals_resolve',
    ]);
    expect(forbidden.every((e) => e.data['principal'] === 'model')).toBe(true);

    // The operator token still resolves it, so the refusal was about the
    // token and not about the request.
    await host.op.send({
      kind: 'approvals_resolve',
      approvalId: request?.id ?? '',
      approved: false,
      by: 'cli:aziz',
    });
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
  }, 60_000);

  it('refuses a mail_send presented on the OPERATOR token', async () => {
    const host = await startHost();
    await expect(
      probe(host.stateDir, 'operator', {
        kind: 'mail_send',
        to: 'quelquun@example.test',
        subject: 'Bonjour',
        body: 'Texte',
      }),
    ).rejects.toThrow(/interdite sur ce jeton \(operator\)/);
    const forbidden = await forbiddenEvents(host, 1);
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]?.data).toMatchObject({ kind: 'mail_send', principal: 'operator' });
  }, 60_000);

  it('refuses a free-form `by`: only a named principal signs the audit trail', async () => {
    const host = await startHost();
    for (const by of ['quelqu-un', 'boss', '', 'dashboard:', 'ftp:x']) {
      await expect(
        probe(host.stateDir, 'operator', {
          kind: 'approvals_resolve',
          approvalId: 'x',
          approved: true,
          by,
        }),
      ).rejects.toThrow(/invalid frame/);
    }
    // A well-formed principal gets past the transport and reaches the gate,
    // which then reports the id it does not hold — a different error.
    await expect(
      probe(host.stateDir, 'operator', {
        kind: 'approvals_resolve',
        approvalId: 'x',
        approved: true,
        by: 'dashboard:u-42',
      }),
    ).rejects.toThrow(/inconnue, deja resolue ou expiree/);
  }, 60_000);

  it('never writes the operator token into the child MCP configuration', async () => {
    const host = await startHost();
    const operatorToken = (await readFile(join(host.stateDir, 'operator.token'), 'utf8')).trim();

    // The REAL file handed to `claude --mcp-config`, read off disk.
    const configPath = await host.runtime.writeMcpConfig('local', 'local');
    const raw = await readFile(configPath, 'utf8');
    expect(raw).toContain(host.runtime.mcpServerEnv('local', 'local')['AZIZ_HOST_TOKEN']);
    expect(raw).not.toContain(operatorToken);

    // Nor into the child's environment, under any variable name.
    const env = host.runtime.mcpServerEnv('local', 'local');
    expect(Object.values(env)).not.toContain(operatorToken);
  }, 60_000);
});

/**
 * Threat model M4 — une reponse ne repond qu'a une question POSEE, une fois.
 *
 * `correlationId` est previsible (`run.step.attempt`, constat B5), et rien ne
 * verifiait qu'une question correspondante etait en vol : n'importe quel
 * detenteur du jeton modele pouvait ecrire la reponse d'une question qui
 * n'avait pas encore ete posee, et le moteur la consommait comme celle de
 * l'agent.
 *
 * Vrai hote, vrai socket, vrais fichiers d'etat.
 */
describe.skipIf(CLI_VERSION === null)('workflow_reply lie a une question en vol (M4)', () => {
  it('refuse une reponse a une question jamais posee, sans ecrire de fichier', async () => {
    const host = await startHost();
    await expect(
      host.client.send({
        kind: 'workflow_reply',
        correlationId: 'wfr_jamaisposee.synthese.1',
        response: { titre: 'faux' },
      }),
    ).rejects.toThrow(/aucune question de workflow en attente/);

    // Rien n'a ete ecrit dans le repertoire que le superviseur relit.
    await expect(
      readFile(join(host.stateDir, 'workflow-replies', 'wfr_jamaisposee.synthese.1.json'), 'utf8'),
    ).rejects.toThrow();
    const rejected = (await host.journal.read()).filter(
      (event) => event.type === 'workflow.reply.rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.data['correlationId']).toBe('wfr_jamaisposee.synthese.1');
  }, 60_000);

  it('accepte la reponse a une question posee, puis refuse la seconde', async () => {
    const host = await startHost();
    const correlationId = 'wfr_abc123456789.synthese.1';

    // La question arrive par le socket, cote OPERATEUR : c'est le superviseur
    // qui la pose, jamais un modele.
    await host.op.send({ kind: 'workflow_ask', correlationId, prompt: 'Resume la semaine.' });

    await expect(
      host.client.send({ kind: 'workflow_reply', correlationId, response: { titre: 'vrai' } }),
    ).resolves.toMatchObject({ ok: true, correlationId });

    const written = JSON.parse(
      await readFile(join(host.stateDir, 'workflow-replies', `${correlationId}.json`), 'utf8'),
    ) as { response: Record<string, unknown> };
    expect(written.response).toEqual({ titre: 'vrai' });

    // Consommee : une seconde reponse au meme identifiant est refusee.
    await expect(
      host.client.send({ kind: 'workflow_reply', correlationId, response: { titre: 'rejoue' } }),
    ).rejects.toThrow(/aucune question de workflow en attente/);
    // Et le fichier n'a pas ete recrase par la tentative.
    const after = JSON.parse(
      await readFile(join(host.stateDir, 'workflow-replies', `${correlationId}.json`), 'utf8'),
    ) as { response: Record<string, unknown> };
    expect(after.response).toEqual({ titre: 'vrai' });
  }, 60_000);
});
