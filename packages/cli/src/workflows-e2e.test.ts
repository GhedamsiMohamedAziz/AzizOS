/**
 * The acceptance proof of lot 2 (`docs/plans/workflows-cron.md` §5, point 8).
 *
 * Everything here is real: a temporary `$AZIZ_HOME`, a real agent created by
 * the real `aziz` CLI as a child process, a real `workflows.sqlite`, a real
 * `company.sqlite`, a real HMAC-chained `workflow-audit.ndjson`, and the real
 * engine — instantiated directly, not through launchd. The `command` step
 * really spawns `aziz cost --verify --json` as a separate process and the
 * `task` step really opens a Company task.
 *
 * There is no mock, no fake and no in-memory port anywhere in this file. The
 * ONE thing gated on the `claude` binary is the test that boots a real agent
 * host, and it skips LOUDLY (`headless-boot.test.ts`'s pattern) — everything
 * else runs on every machine.
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openWorkflowSession, type WorkflowSession } from './workflows/engine.js';
import { ensureWorkflowHmacKey, workflowJournalPath } from './workflows/journal.js';
import { azizMainPath } from './workflows/ports.js';

const AGENT = 'leo';
const EXAMPLES = join(import.meta.dirname, '..', '..', '..', 'workflows', 'examples');

/** Installed `claude` version, or `null` — same helper as the host suites. */
function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[workflows-e2e.test] SKIPPED (loud), UNIQUEMENT le test qui demarre un vrai hote : le ' +
      'binaire `claude` est absent du PATH. Tout le reste (command, task, idempotence, ' +
      'reprise, missed, budget, disjoncteur) tourne quand meme. Aucun mock ne le remplace.',
  );
}

let azizHome: string;

/** Run the REAL `aziz` binary as a child process against the temp home. */
function runCli(args: string[]): string {
  return execFileSync('node', [azizMainPath(), ...args], {
    env: { ...process.env, AZIZ_HOME: azizHome },
    encoding: 'utf8',
  });
}

/** Install one example definition, optionally patched before it lands. */
async function importWorkflow(
  fileName: string,
  patch: (yaml: string) => string = (yaml) => yaml,
): Promise<void> {
  const source = await readFile(join(EXAMPLES, fileName), 'utf8');
  const staged = join(azizHome, `staged-${fileName}`);
  await writeFile(staged, patch(source), { mode: 0o600 });
  runCli(['workflow', 'import', staged]);
}

/** Tick until `predicate` holds, or give up after `max` ticks. */
async function tickUntil(
  session: WorkflowSession,
  predicate: () => boolean,
  max = 12,
): Promise<void> {
  for (let i = 0; i < max && !predicate(); i += 1) {
    await session.engine.tick();
  }
}

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-workflows-'));
  runCli([
    'agent',
    'create',
    AGENT,
    '--role',
    'senior-engineer',
    '--first-name',
    'Leo',
    '--email',
    `${AGENT}@example.com`,
  ]);
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

describe('le moteur de workflows, de bout en bout', () => {
  it("execute `command` puis `task`, cree la tache Company et attend l'agent", async () => {
    await importWorkflow('cout-hebdo.yaml');
    const session = await openWorkflowSession({ azizHome, owner: 'test-1', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
      expect(created.created).toBe(true);
      const runId = created.created ? created.run.id : '';

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');

      const run = session.store.getRun(runId);
      expect(run?.status).toBe('waiting_agent');

      // The `command` step really spawned `aziz cost --verify --json`, and its
      // JSON really became the step's output.
      const cout = session.store.getStepRun(runId, 'cout');
      expect(cout?.status).toBe('succeeded');
      const output = JSON.parse(cout?.output ?? '{}') as { total_usd?: number };
      expect(typeof output.total_usd).toBe('number');

      // The `task` step really opened a Company task, assigned to the agent,
      // tagged with the run and step that created it.
      const synthese = session.store.getStepRun(runId, 'synthese');
      expect(synthese?.status).toBe('waiting');
      const taskId = (JSON.parse(synthese?.output ?? '{}') as { taskId?: string }).taskId;
      expect(taskId).toBeTypeOf('string');
      const task = session.company.getTask(taskId ?? '');
      expect(task?.assignee).toBe(AGENT);
      expect(session.company.listTaskNotes(task?.id ?? '').map((note) => note.note)).toContain(
        `workflow:${runId}/synthese`,
      );
      // The description carried the previous step's real output through the
      // `${{ }}` substitution -- not a placeholder.
      expect(task?.description).toContain(String(output.total_usd));

      // The journal is coherent AND verifiable: a real HMAC chain, not a log.
      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      expect(await journal.verify()).toBeNull();
      const types = (await journal.read()).map((event) => event.type);
      expect(types).toContain('workflow.registry.loaded');
      expect(types).toContain('workflow.run.created');
      expect(types).toContain('workflow.run.started');
      expect(types).toContain('workflow.step.succeeded');
      expect(types).toContain('workflow.step.waiting');
      // Never the body of anything.
      const raw = await readFile(workflowJournalPath(azizHome), 'utf8');
      expect(raw).not.toContain('Rédige la synthèse');
    } finally {
      await session.close();
    }
  }, 60_000);

  it('est idempotent : re-ticker ne recree pas la tache', async () => {
    await importWorkflow('cout-hebdo.yaml');
    const session = await openWorkflowSession({ azizHome, owner: 'test-2', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');
      const before = session.company.listTasks({ assignee: AGENT }).length;
      expect(before).toBe(1);

      for (let i = 0; i < 3; i += 1) {
        await session.engine.tick();
      }
      expect(session.company.listTasks({ assignee: AGENT })).toHaveLength(before);
    } finally {
      await session.close();
    }
  }, 60_000);

  it('reprend apres un « crash » du moteur et finit le run quand la tache est faite', async () => {
    await importWorkflow('cout-hebdo.yaml');
    const first = await openWorkflowSession({ azizHome, owner: 'test-3a', mode: 'engine' });
    let runId = '';
    let taskId: string;
    try {
      const created = await first.engine.createManualRun('cout-hebdo', { actor: 'test' });
      runId = created.created ? created.run.id : '';
      await tickUntil(first, () => first.store.getRun(runId)?.status === 'waiting_agent');
      taskId =
        (
          JSON.parse(first.store.getStepRun(runId, 'synthese')?.output ?? '{}') as {
            taskId?: string;
          }
        ).taskId ?? '';
    } finally {
      // The "crash": the whole engine instance goes away without cancelling
      // anything. Its rows stay exactly as they were.
      await first.close();
    }

    const second = await openWorkflowSession({ azizHome, owner: 'test-3b', mode: 'engine' });
    try {
      // The agent does its work, for real, through the same API a host uses.
      for (const status of ['ready', 'in_progress', 'review', 'done'] as const) {
        await second.company.updateTaskStatus({ name: AGENT, kind: 'agent' }, taskId, status);
      }

      await tickUntil(second, () => second.store.getRun(runId)?.status === 'succeeded');
      expect(second.store.getRun(runId)?.status).toBe('succeeded');
      expect(second.store.getStepRun(runId, 'synthese')?.status).toBe('succeeded');
      // Still one task: the second engine re-used the idempotency key.
      expect(second.company.listTasks({ assignee: AGENT })).toHaveLength(1);
    } finally {
      await second.close();
    }
  }, 60_000);

  it("applique `missed: skip` : rien n'est rattrape", async () => {
    await importWorkflow('cout-hebdo.yaml', (yaml) =>
      yaml.replace("cron: '0 17 * * 5'", "cron: '*/5 * * * *'"),
    );
    const session = await openWorkflowSession({ azizHome, owner: 'test-4', mode: 'engine' });
    try {
      // The supervisor was down for two hours: that is what a `last_seen` in
      // the past MEANS, and it is exactly how the engine persists it.
      session.store.setState(
        'cron.last_seen:cout-hebdo:0',
        new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      );
      await session.engine.tick();
      expect(session.store.listRuns({ workflow: 'cout-hebdo' })).toHaveLength(0);

      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      const missed = (await journal.read()).find((event) => event.type === 'workflow.run.missed');
      expect(missed?.data['policy']).toBe('skip');
      expect(Number(missed?.data['occurrences'])).toBeGreaterThan(1);
    } finally {
      await session.close();
    }
  }, 60_000);

  it('applique `missed: catch_up` : un seul run, pas N', async () => {
    await importWorkflow('cout-hebdo.yaml', (yaml) =>
      yaml
        .replace("cron: '0 17 * * 5'", "cron: '*/5 * * * *'")
        .replace('missed: skip', 'missed: catch_up'),
    );
    const session = await openWorkflowSession({ azizHome, owner: 'test-5', mode: 'engine' });
    try {
      session.store.setState(
        'cron.last_seen:cout-hebdo:0',
        new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      );
      await session.engine.tick();
      const runs = session.store.listRuns({ workflow: 'cout-hebdo' });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.trigger_kind).toBe('cron');

      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      expect((await journal.read()).some((event) => event.type === 'workflow.run.caught_up')).toBe(
        true,
      );

      // A second boot must NOT catch up again: `last_seen` moved to "now".
      await session.engine.tick();
      expect(session.store.listRuns({ workflow: 'cout-hebdo' })).toHaveLength(1);
    } finally {
      await session.close();
    }
  }, 60_000);

  it('bloque le run quand le budget reel du ledger depasse le plafond', async () => {
    await importWorkflow('cout-hebdo.yaml', (yaml) =>
      yaml.replace('budget_usd: 1.0', 'budget_usd: 0.01'),
    );
    const session = await openWorkflowSession({ azizHome, owner: 'test-6', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');
      const taskId =
        (
          JSON.parse(session.store.getStepRun(runId, 'synthese')?.output ?? '{}') as {
            taskId?: string;
          }
        ).taskId ?? '';

      // A REAL spend row, booked exactly the way a host books one at the end
      // of a turn: `recordSpend(actor, agent, usd, taskId)`.
      await session.company.recordSpend(
        { name: 'system:autonomy', kind: 'human' },
        AGENT,
        0.5,
        taskId,
      );
      // Reopen the step so the engine has a dispatch to refuse.
      session.store.transitionStep(runId, 'synthese', 'waiting', 'ready');

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'blocked');
      expect(session.store.getRun(runId)?.status).toBe('blocked');

      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      const blocked = (await journal.read()).find(
        (event) => event.type === 'workflow.budget.blocked',
      );
      expect(blocked?.data['scope']).toBe('run');
      expect(Number(blocked?.data['spentUsd'])).toBeGreaterThan(0.01);
      // The alert really landed in `alerts.ndjson`.
      const alerts = await readFile(join(azizHome, 'alerts.ndjson'), 'utf8');
      expect(alerts).toContain('workflow.budget.blocked');
    } finally {
      await session.close();
    }
  }, 60_000);

  /**
   * Threat model H3 — un workflow fait UNIQUEMENT d'etapes `ask` doit etre
   * arretable par `limits.budget_usd`.
   *
   * Avant ce lot, `runCostUsd` sommait le ledger sur les `taskId` trouves
   * dans les sorties d'etapes ; or seule une etape `task` en produit un. Un
   * workflow de questions (jusqu'a 25 en parallele par `fan_out`, chacune un
   * tour paye, plus les reprises) declenche au cron n'etait donc JAMAIS
   * bloque : `spent` valait toujours 0, contrairement a ce qu'affirme
   * l'ADR-0010.
   *
   * Tout est reel ici : un vrai `WorkflowStore` sqlite, une vraie `Company`,
   * et de vraies lignes de depense ecrites exactement comme l'hote en ecrit a
   * la fin d'un tour — avec l'etiquette `workflow:<run>.<etape>.<essai>` que
   * `AutonomyLoop.recordTurnCost` pose desormais.
   */
  it('bloque un run fait uniquement d etapes `ask` (H3)', async () => {
    const yaml = `name: questions-seules
description: Deux questions, aucune tache Company
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 0.01
vars: {}
steps:
  - id: q1
    type: ask
    agent: ${AGENT}
    prompt: Premiere question
  - id: q2
    type: ask
    agent: ${AGENT}
    needs: [q1]
    prompt: Seconde question
`;
    const staged = join(azizHome, 'staged-questions-seules.yaml');
    await writeFile(staged, yaml, { mode: 0o600 });
    runCli(['workflow', 'import', staged]);

    const session = await openWorkflowSession({ azizHome, owner: 'test-h3', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('questions-seules', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      expect(runId).not.toBe('');

      // Une vraie depense, sans aucun `taskId` : c'est le cas que le calcul
      // de cout ignorait entierement.
      await session.company.recordSpend(
        { name: 'system:autonomy', kind: 'human' },
        AGENT,
        0.5,
        `workflow:${runId}.q1.1`,
      );

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'blocked');
      expect(session.store.getRun(runId)?.status).toBe('blocked');
      // Le cout du run est celui du ledger, pas zero.
      expect(session.store.getRun(runId)?.cost_usd).toBeGreaterThanOrEqual(0.5);

      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      const blocked = (await journal.read()).find(
        (event) => event.type === 'workflow.budget.blocked',
      );
      expect(blocked?.data['scope']).toBe('run');
      expect(Number(blocked?.data['spentUsd'])).toBeGreaterThan(0.01);
    } finally {
      await session.close();
    }
  }, 60_000);

  /**
   * Threat model B6 — un agent ne doit pas pouvoir faire bloquer un run en
   * repondant `{"taskId": "<une tache couteuse>"}` a une question. Les cles
   * en trop sont autorisees par `output_schema`, donc la reponse restait
   * valide ; seul le calcul de cout se trompait de tache.
   */
  it('ignore un `taskId` qui ne vient pas d une etape `task` (B6)', async () => {
    await importWorkflow('cout-hebdo.yaml', (yaml) =>
      yaml.replace('budget_usd: 1.0', 'budget_usd: 0.01'),
    );
    const session = await openWorkflowSession({ azizHome, owner: 'test-b6', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');

      // Une tache Company REELLE et couteuse, etrangere a ce run.
      const human = { name: 'boss', kind: 'human' as const };
      const goal = await session.company.createGoal(human, { title: 'Autre', why: 'Autre' });
      const project = await session.company.createProject(human, {
        goalId: goal.id,
        title: 'Autre',
      });
      const foreign = await session.company.createTask(human, {
        projectId: project.id,
        title: 'Tache couteuse',
        assignee: AGENT,
      });
      await session.company.recordSpend(
        { name: 'system:autonomy', kind: 'human' },
        AGENT,
        5,
        foreign.id,
      );

      // L'agent « repond » en nommant cette tache dans la sortie d'une etape
      // qui n'est PAS de type `task`. Ecrit directement dans le store, ce qui
      // est exactement ce que `handleAskReply` y aurait ecrit.
      session.store.transitionStep(runId, 'cout', 'succeeded', 'succeeded', {
        output: JSON.stringify({ total_usd: 1, taskId: foreign.id }),
      });

      // Le run reste en attente de l'agent : la depense de 5 $ de la tache
      // etrangere n'entre PAS dans son cout. Si `taskId` etait encore lu sur
      // n'importe quelle sortie, le plafond de 0,01 $ serait franchi et le
      // run passerait `blocked` au prochain tick.
      session.store.transitionStep(runId, 'synthese', 'waiting', 'ready');
      await session.engine.tick();
      expect(session.store.getRun(runId)?.status).not.toBe('blocked');
      expect(session.store.getRun(runId)?.cost_usd).toBeLessThan(5);
    } finally {
      await session.close();
    }
  }, 60_000);

  it('ouvre le disjoncteur apres 3 runs en echec consecutifs', async () => {
    // A command that cannot succeed: the allowlist accepts `aziz cost`, and
    // `--by` refuses anything but day/task, so the process really exits
    // non-zero. No stubbing, a real failing child process.
    await importWorkflow('cout-hebdo.yaml', (yaml) =>
      yaml.replace('run: aziz cost --verify --json', 'run: aziz cost --by semaine'),
    );
    const session = await openWorkflowSession({ azizHome, owner: 'test-7', mode: 'engine' });
    try {
      for (let i = 0; i < 3; i += 1) {
        const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
        expect(created.created).toBe(true);
        const runId = created.created ? created.run.id : '';
        await tickUntil(session, () => session.store.getRun(runId)?.status === 'failed');
        expect(session.store.getRun(runId)?.status).toBe('failed');
      }

      // The definition on disk was really rewritten -- the circuit survives a
      // restart, which is the whole point.
      expect(await readFile(join(azizHome, 'workflows', 'cout-hebdo.yaml'), 'utf8')).toContain(
        'enabled: false',
      );
      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      expect((await journal.read()).some((event) => event.type === 'workflow.circuit_open')).toBe(
        true,
      );
    } finally {
      await session.close();
    }
  }, 120_000);

  it("execute l'exemple complet du plan jusqu'a l'etape `ask`", async () => {
    // `rapport-hebdo` is the plan's full example (command -> ask -> approval
    // -> notify). Since lot 3 the engine executes every one of those types, so
    // this run no longer stops on an "unsupported step": it reaches the `ask`
    // and waits for an agent, which is exactly where a run with no live host
    // should be. The `ask` round-trip itself is proven, against a REAL host,
    // in `workflows-lot3-e2e.test.ts`.
    await importWorkflow('rapport-hebdo.yaml');
    const session = await openWorkflowSession({ azizHome, owner: 'test-8', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('rapport-hebdo', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(
        session,
        () => (session.store.getStepRun(runId, 'synthese')?.status ?? 'pending') !== 'pending',
      );
      expect(session.store.getStepRun(runId, 'cout')?.status).toBe('succeeded');

      const journal = FileEventJournal.create({
        filePath: workflowJournalPath(azizHome),
        hmacKey: await ensureWorkflowHmacKey(azizHome),
      });
      expect(
        (await journal.read()).some((event) => event.type === 'workflow.step.unsupported'),
      ).toBe(false);
    } finally {
      await session.close();
    }
  }, 60_000);

  it('`aziz workflow runs` et `show-run` lisent le vrai run', async () => {
    await importWorkflow('cout-hebdo.yaml');
    const session = await openWorkflowSession({ azizHome, owner: 'test-9', mode: 'engine' });
    let runId = '';
    try {
      const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
      runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');
    } finally {
      await session.close();
    }
    expect(runCli(['workflow', 'runs'])).toContain(runId);
    const shown = runCli(['workflow', 'show-run', runId]);
    expect(shown).toContain('cout');
    expect(shown).toContain('synthese');
    expect(shown).toContain('waiting');
  }, 60_000);

  it('`--dry-run` imprime le plan et ne cree rien', async () => {
    await importWorkflow('cout-hebdo.yaml');
    const out = runCli(['workflow', 'run', 'cout-hebdo', '--dry-run']);
    expect(out).toContain('essai a blanc');
    expect(out).toContain('synthese');
    expect(out).toContain("Rien n'a ete cree");
    expect(runCli(['workflow', 'runs'])).toContain('Aucun run.');
  }, 60_000);

  it.skipIf(CLI_VERSION === null)(
    "cree la tache pendant qu'un VRAI hote de l'agent tourne",
    async () => {
      const { deployLocal, stopAgentHost } = await import('./commands/deploy.js');
      await importWorkflow('cout-hebdo.yaml');
      const deployed = await deployLocal(azizHome, AGENT);
      expect(deployed.pid).toBeGreaterThan(0);
      const session = await openWorkflowSession({ azizHome, owner: 'test-live', mode: 'engine' });
      try {
        const created = await session.engine.createManualRun('cout-hebdo', { actor: 'test' });
        const runId = created.created ? created.run.id : '';
        await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_agent');
        expect(session.store.getRun(runId)?.status).toBe('waiting_agent');
        // Read back through the REAL CLI, in its own process, against the same
        // `company.sqlite` the live host holds open.
        expect(runCli(['task', 'list', '--agent', AGENT])).toContain('Synthèse');
      } finally {
        await session.close();
        await stopAgentHost(azizHome, AGENT).catch(() => undefined);
      }
    },
    180_000,
  );
});
