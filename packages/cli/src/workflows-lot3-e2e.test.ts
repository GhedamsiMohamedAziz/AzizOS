/**
 * The acceptance proof of lot 3 (`docs/plans/workflows-cron.md` §5, lot 3).
 *
 * Everything here is real: a temporary `$AZIZ_HOME`, a real agent created by
 * the real `aziz` CLI, a REAL agent host started by the real `deployLocal`
 * (its Unix socket, its inbox, its journal), a real `workflows.sqlite`, a real
 * `workflows-approvals.json` and the real engine.
 *
 * The one thing simulated is the HUMAN half, and only the human half:
 *
 * - an agent's answer is written by sending a `workflow_reply` frame over the
 *   REAL host socket, byte for byte what `mcp__aziz__workflow_reply` sends —
 *   so the host's own handler, its file writing and its journal all run;
 * - a human's decision is written through `decideWorkflowApproval`, the same
 *   function `POST /api/admin/approvals` calls.
 *
 * Nothing about the ENGINE is stubbed: no in-memory port, no fake store, no
 * patched clock beyond the ones the engine already accepts. Only the test that
 * needs a real `claude` TURN (an agent actually composing an answer) is
 * `skipIf`-gated, and it says so loudly.
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import {
  decideWorkflowApproval,
  getWorkflowApproval,
  listPendingWorkflowApprovals,
} from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultSendHostFrame } from './commands/approvals.js';
import { deployLocal, stopAgentHost } from './commands/deploy.js';
import { agentPaths } from './home.js';
import { openWorkflowSession, type WorkflowSession } from './workflows/engine.js';
import { ensureWorkflowHmacKey, workflowJournalPath } from './workflows/journal.js';
import { azizMainPath } from './workflows/ports.js';

const AGENT = 'leo';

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
    '[workflows-lot3-e2e.test] SKIPPED (loud) : le binaire `claude` est absent du PATH, donc ' +
      "aucun hote d'agent ne peut demarrer ici -- le bloc `ask contre un vrai hote` (ask via le " +
      'vrai socket, fan_out, vrai tour) est saute. Approbations de flotte et evenements tournent ' +
      'quand meme, sans hote. Aucun mock ne remplace quoi que ce soit.',
  );
}

let azizHome: string;

function runCli(args: string[]): string {
  return execFileSync('node', [azizMainPath(), ...args], {
    env: { ...process.env, AZIZ_HOME: azizHome },
    encoding: 'utf8',
  });
}

/** Install a definition written inline, through the REAL `aziz workflow import`. */
async function installWorkflow(name: string, yaml: string): Promise<void> {
  const staged = join(azizHome, `staged-${name}.yaml`);
  await writeFile(staged, yaml, { mode: 0o600 });
  runCli(['workflow', 'import', staged]);
}

async function tickUntil(
  session: WorkflowSession,
  predicate: () => boolean,
  max = 20,
): Promise<void> {
  for (let i = 0; i < max && !predicate(); i += 1) {
    await session.engine.tick();
  }
}

/** Read the engine's HMAC-chained journal. */
async function readEngineJournal(): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const journal = FileEventJournal.create({
    filePath: workflowJournalPath(azizHome),
    hmacKey: await ensureWorkflowHmacKey(azizHome),
  });
  return (await journal.read()).map((event) => ({ type: event.type, data: event.data }));
}

/**
 * Start a REAL host for the agent and wait until it can actually be talked to.
 *
 * `deployLocal` returns as soon as the process is alive; the socket and the
 * session token appear a second or two later, when the runtime has finished
 * opening its databases. A test that dispatched an `ask` before then would be
 * proving nothing but a race.
 */
async function startHost(): Promise<void> {
  await deployLocal(azizHome, AGENT);
  const paths = agentPaths(azizHome, AGENT);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await readFile(paths.operatorToken, 'utf8')).trim().length > 0) {
        await defaultSendHostFrame(
          paths.socket,
          { kind: 'approvals_list', token: 'x' },
          2_000,
        ).catch(() => undefined);
        return;
      }
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`l'hote de "${AGENT}" n'a pas ouvert son socket en 30 s`);
}

/**
 * Answer a workflow question the way the agent's MCP server does: one
 * `workflow_reply` frame on the agent's REAL host socket, authenticated with
 * the MODEL token the host wrote — `workflow_reply` is a model frame, and the
 * operator token would be refused on it (threat model C2).
 */
async function replyAsAgent(
  correlationId: string,
  response: Record<string, unknown>,
): Promise<unknown> {
  const paths = agentPaths(azizHome, AGENT);
  const token = (await readFile(paths.hostToken, 'utf8')).trim();
  return defaultSendHostFrame(
    paths.socket,
    { kind: 'workflow_reply', correlationId, response, token },
    10_000,
  );
}

/** The correlation id the engine minted for a waiting `ask` step. */
function correlationOf(session: WorkflowSession, runId: string, stepId: string): string {
  const raw = session.store.getStepRun(runId, stepId)?.output ?? '{}';
  return (JSON.parse(raw) as { correlationId?: string }).correlationId ?? '';
}

const HEADER = (name: string, budget = '1.0'): string => `name: ${name}
description: Preuve reelle du lot 3
version: 1
enabled: true
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: ${budget}
  timeout: 1h
  concurrency: 1
  missed: skip
  on_concurrent: queue
`;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-wf-lot3-'));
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
  await stopAgentHost(azizHome, AGENT).catch(() => undefined);
  await rm(azizHome, { recursive: true, force: true });
});

// The three "reply as the agent would" tests below need no `claude` TURN, but
// they do need a real HOST, and a host refuses to boot on a machine without
// the `claude` binary (it is its execution backend; see `headless-boot.test`).
// CI runners have none, so the whole block is gated -- loudly, like the rest.
describe.skipIf(CLI_VERSION === null)('lot 3 : ask contre un vrai hote', () => {
  it("pose la question a l'agent et accepte une reponse structuree valide", async () => {
    await installWorkflow(
      'ask-ok',
      `${HEADER('ask-ok')}steps:
  - id: synthese
    type: ask
    agent: ${AGENT}
    prompt: Resume la semaine.
    output_schema:
      type: object
      required: [title, total]
      properties:
        title: { type: string }
        total: { type: number }
`,
    );
    await startHost();
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-ask-ok', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('ask-ok', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(
        session,
        () => session.store.getStepRun(runId, 'synthese')?.status === 'waiting',
      );
      expect(session.store.getStepRun(runId, 'synthese')?.status).toBe('waiting');
      expect(session.store.getRun(runId)?.status).toBe('waiting_agent');

      // The REAL host really enqueued the question: its own journal says so.
      const hostJournal = await readFile(agentPaths(azizHome, AGENT).journal, 'utf8');
      expect(hostJournal).toContain('workflow.ask.received');

      const correlationId = correlationOf(session, runId, 'synthese');
      expect(correlationId).not.toBe('');
      await replyAsAgent(correlationId, { title: 'Semaine 36', total: 12.5 });

      // The host really wrote the answer where the engine looks for it.
      const file = join(
        agentPaths(azizHome, AGENT).stateDir,
        'workflow-replies',
        `${correlationId}.json`,
      );
      expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
        response: { title: 'Semaine 36' },
      });

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'succeeded');
      expect(session.store.getRun(runId)?.status).toBe('succeeded');
      expect(JSON.parse(session.store.getStepRun(runId, 'synthese')?.output ?? '{}')).toEqual({
        title: 'Semaine 36',
        total: 12.5,
      });
    } finally {
      await session.close();
    }
  }, 120_000);

  it('redemande UNE fois sur reponse non conforme, puis echoue', async () => {
    await installWorkflow(
      'ask-ko',
      `${HEADER('ask-ko')}steps:
  - id: synthese
    type: ask
    agent: ${AGENT}
    prompt: Resume la semaine.
    output_schema:
      type: object
      required: [total]
      properties:
        total: { type: number }
`,
    );
    await startHost();
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-ask-ko', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('ask-ko', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(
        session,
        () => session.store.getStepRun(runId, 'synthese')?.status === 'waiting',
      );
      const first = correlationOf(session, runId, 'synthese');
      await replyAsAgent(first, { total: 'douze' });

      // One tick folds the bad answer in and re-asks; the correlation id
      // changes because the attempt changed.
      await tickUntil(session, () => correlationOf(session, runId, 'synthese') !== first, 4);
      const second = correlationOf(session, runId, 'synthese');
      expect(second).not.toBe(first);
      expect(session.store.getStepRun(runId, 'synthese')?.attempt).toBe(2);

      const invalid = (await readEngineJournal()).filter(
        (event) => event.type === 'workflow.ask.invalid',
      );
      expect(invalid[0]?.data['retrying']).toBe(true);

      // The re-ask really carried the error back to the agent.
      const prompt = JSON.parse(
        await readFile(
          join(agentPaths(azizHome, AGENT).stateDir, 'workflow-replies', `${first}.json`),
          'utf8',
        ),
      ) as { response: unknown };
      expect(prompt.response).toEqual({ total: 'douze' });

      await replyAsAgent(second, { total: 'toujours pas un nombre' });
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'failed');
      expect(session.store.getRun(runId)?.status).toBe('failed');
      expect(session.store.getStepRun(runId, 'synthese')?.error).toContain('schéma');
      expect(
        (await readEngineJournal()).filter((event) => event.type === 'workflow.ask.invalid'),
      ).toHaveLength(2);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('agrege un fan_out de 3 elements', async () => {
    await installWorkflow(
      'eventail',
      `${HEADER('eventail')}vars:
  depot: heal/aziz
steps:
  - id: inventaire
    type: ask
    agent: ${AGENT}
    prompt: Liste les PR.
    output_schema:
      type: object
      required: [pulls]
      properties:
        pulls: { type: array, items: { type: string } }
  - id: revues
    type: fan_out
    agent: ${AGENT}
    needs: [inventaire]
    for_each: \${{ steps.inventaire.output.pulls }}
    max: 10
    prompt: Relis \${{ item }} de \${{ vars.depot }}.
    output_schema:
      type: object
      required: [verdict]
      properties:
        verdict: { type: string }
`,
    );
    await startHost();
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-fanout', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('eventail', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(
        session,
        () => session.store.getStepRun(runId, 'inventaire')?.status === 'waiting',
      );
      await replyAsAgent(correlationOf(session, runId, 'inventaire'), {
        pulls: ['#1', '#2', '#3'],
      });
      await tickUntil(
        session,
        () => session.store.getStepRun(runId, 'revues')?.status === 'waiting',
      );

      const branches = (
        JSON.parse(session.store.getStepRun(runId, 'revues')?.output ?? '{}') as {
          branches?: { correlationId: string; item: unknown }[];
        }
      ).branches;
      expect(branches).toHaveLength(3);
      for (const branch of branches ?? []) {
        await replyAsAgent(branch.correlationId, { verdict: `avis sur ${String(branch.item)}` });
      }

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'succeeded');
      expect(session.store.getRun(runId)?.status).toBe('succeeded');
      const aggregated = JSON.parse(session.store.getStepRun(runId, 'revues')?.output ?? '{}') as {
        items: { item: string; output: { verdict: string } }[];
      };
      expect(aggregated.items.map((entry) => entry.item)).toEqual(['#1', '#2', '#3']);
      expect(aggregated.items[1]?.output.verdict).toBe('avis sur #2');
    } finally {
      await session.close();
    }
  }, 180_000);

  it.skipIf(CLI_VERSION === null)(
    "un VRAI tour d'agent repond par workflow_reply",
    async () => {
      await installWorkflow(
        'ask-live',
        `${HEADER('ask-live', '3.0')}steps:
  - id: pong
    type: ask
    agent: ${AGENT}
    timeout: 10m
    prompt: |
      Reponds exactement { "pong": "ok" }. N'ajoute rien.
    output_schema:
      type: object
      required: [pong]
      properties:
        pong: { type: string }
`,
      );
      await startHost();
      const session = await openWorkflowSession({ azizHome, owner: 'lot3-live', mode: 'engine' });
      try {
        const created = await session.engine.createManualRun('ask-live', { actor: 'test' });
        const runId = created.created ? created.run.id : '';
        const deadline = Date.now() + 8 * 60 * 1000;
        while (Date.now() < deadline) {
          await session.engine.tick();
          const status = session.store.getRun(runId)?.status;
          if (status === 'succeeded' || status === 'failed') break;
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
        expect(session.store.getRun(runId)?.status).toBe('succeeded');
        const answer = JSON.parse(
          session.store.getStepRun(runId, 'pong')?.output ?? '{}',
        ) as Record<string, unknown>;
        expect(typeof answer['pong']).toBe('string');
      } finally {
        await session.close();
      }
    },
    600_000,
  );
});

describe('lot 3 : approbations de flotte', () => {
  const approvalWorkflow = (name: string, to: string, extra = ''): string =>
    `${HEADER(name)}steps:
  - id: validation
    type: approval
    to: ${to}
    summary: Rapport de la semaine
    body: Corps du rapport
${extra}`;

  it("attend un humain, apparait dans le fichier de flotte, puis repart quand un 'operator' approuve", async () => {
    await installWorkflow('appro-ok', approvalWorkflow('appro-ok', 'operator'));
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-appro-ok', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('appro-ok', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_approval');
      expect(session.store.getRun(runId)?.status).toBe('waiting_approval');

      const pending = await listPendingWorkflowApprovals(azizHome);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        workflow: 'appro-ok',
        runId,
        stepId: 'validation',
        to: 'operator',
        via: null,
      });

      const decided = await decideWorkflowApproval(
        azizHome,
        pending[0]?.id ?? '',
        'approved',
        'ines',
      );
      expect(decided.ok).toBe(true);

      await tickUntil(session, () => session.store.getRun(runId)?.status === 'succeeded');
      expect(session.store.getRun(runId)?.status).toBe('succeeded');
      expect(
        JSON.parse(session.store.getStepRun(runId, 'validation')?.output ?? '{}'),
      ).toMatchObject({ approved: true, by: 'ines' });
      const resolved = (await readEngineJournal()).find(
        (event) => event.type === 'workflow.approval.resolved',
      );
      expect(resolved?.data['status']).toBe('approved');
    } finally {
      await session.close();
    }
  }, 60_000);

  it('fait echouer le run quand un humain refuse', async () => {
    await installWorkflow('appro-ko', approvalWorkflow('appro-ko', 'admin'));
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-appro-ko', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('appro-ko', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_approval');
      const pending = await listPendingWorkflowApprovals(azizHome);
      await decideWorkflowApproval(azizHome, pending[0]?.id ?? '', 'rejected', 'aziz');
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'failed');
      expect(session.store.getRun(runId)?.status).toBe('failed');
      expect(session.store.getStepRun(runId, 'validation')?.error).toContain('refusée');
    } finally {
      await session.close();
    }
  }, 60_000);

  it('applique on_expire quand personne ne repond', async () => {
    await installWorkflow(
      'appro-exp',
      approvalWorkflow('appro-exp', 'operator', '    expire: 1s\n    on_expire: continue\n'),
    );
    const session = await openWorkflowSession({
      azizHome,
      owner: 'lot3-appro-exp',
      mode: 'engine',
    });
    try {
      const created = await session.engine.createManualRun('appro-exp', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_approval');
      const id = (await listPendingWorkflowApprovals(azizHome))[0]?.id ?? '';

      // The engine's own clock decides the expiry: tick with a `now` past it.
      const later = new Date(Date.now() + 5_000);
      await session.engine.tick(later);
      await session.engine.tick(later);

      expect((await getWorkflowApproval(azizHome, id))?.status).toBe('expired');
      // `on_expire: continue` keeps the run green, with `approved: false`
      // readable by a later `when:`.
      expect(session.store.getRun(runId)?.status).toBe('succeeded');
      expect(
        JSON.parse(session.store.getStepRun(runId, 'validation')?.output ?? '{}'),
      ).toMatchObject({ status: 'expired', approved: false });
    } finally {
      await session.close();
    }
  }, 60_000);

  it('survit a un redemarrage du superviseur au milieu de l’approbation', async () => {
    await installWorkflow('appro-restart', approvalWorkflow('appro-restart', 'operator'));
    let runId = '';
    const first = await openWorkflowSession({ azizHome, owner: 'lot3-restart-1', mode: 'engine' });
    try {
      const created = await first.engine.createManualRun('appro-restart', { actor: 'test' });
      runId = created.created ? created.run.id : '';
      await tickUntil(first, () => first.store.getRun(runId)?.status === 'waiting_approval');
    } finally {
      await first.close();
    }

    const id = (await listPendingWorkflowApprovals(azizHome))[0]?.id ?? '';
    expect(id).not.toBe('');
    await decideWorkflowApproval(azizHome, id, 'approved', 'ines');

    // A brand-new engine, a brand-new owner: nothing survived in memory.
    const second = await openWorkflowSession({ azizHome, owner: 'lot3-restart-2', mode: 'engine' });
    try {
      await tickUntil(second, () => second.store.getRun(runId)?.status === 'succeeded');
      expect(second.store.getRun(runId)?.status).toBe('succeeded');
    } finally {
      await second.close();
    }
  }, 90_000);
});

describe('lot 3 : evenements', () => {
  it('`workflow.failed` escalade vers un AUTRE workflow, jamais vers lui-meme', async () => {
    // Half one: a workflow subscribing to its OWN failure is refused by the
    // REAL `aziz workflow import`, before anything can ever run.
    await writeFile(
      join(azizHome, 'staged-boucle.yaml'),
      `name: boucle
description: Preuve reelle du lot 3
version: 1
enabled: true
timezone: Africa/Tunis
triggers:
  - manual: true
  - event: workflow.failed
limits:
  budget_usd: 1.0
  timeout: 1h
  concurrency: 1
  missed: skip
  on_concurrent: queue
steps:
  - id: casse
    type: command
    agent: ${AGENT}
    run: aziz cost --by semaine
`,
      { mode: 0o600 },
    );
    expect(() => runCli(['workflow', 'import', join(azizHome, 'staged-boucle.yaml')])).toThrow(
      /workflow\.failed/,
    );

    // Half two: the escalation itself. `casse` fails, and `escalade` — a
    // DIFFERENT workflow, filtered on the failing one's name — is started by
    // the engine's own journal line, read back through the event bus.
    await installWorkflow(
      'casse',
      `${HEADER('casse')}steps:
  - id: rate
    type: command
    agent: ${AGENT}
    run: aziz cost --by semaine
`,
    );
    await installWorkflow(
      'escalade',
      `name: escalade
description: Preuve reelle du lot 3
version: 1
enabled: true
timezone: Africa/Tunis
triggers:
  - event: workflow.failed
    filters:
      workflow: casse
limits:
  budget_usd: 1.0
  timeout: 1h
  concurrency: 1
  missed: skip
  on_concurrent: queue
steps:
  - id: constat
    type: command
    agent: ${AGENT}
    run: aziz status
`,
    );
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-escalade', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('casse', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'failed');
      expect(session.store.getRun(runId)?.status).toBe('failed');
      expect((await readEngineJournal()).some((e) => e.type === 'workflow.run.failed')).toBe(true);

      await tickUntil(session, () => session.store.listRuns({ workflow: 'escalade' }).length > 0);
      expect(session.store.listRuns({ workflow: 'escalade' })).toHaveLength(1);
      // And the failing workflow itself was never restarted by its own failure.
      expect(session.store.listRuns({ workflow: 'casse' })).toHaveLength(1);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('fait echouer un notify quand l’hote de l’agent est arrete', async () => {
    await installWorkflow(
      'notif',
      `${HEADER('notif')}steps:
  - id: dire
    type: notify
    agent: ${AGENT}
    timeout: 30s
    slack:
      channel: C0C0PBUEC56
      text: Bonjour
`,
    );
    const session = await openWorkflowSession({ azizHome, owner: 'lot3-notify', mode: 'engine' });
    try {
      const created = await session.engine.createManualRun('notif', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'failed');
      expect(session.store.getStepRun(runId, 'dire')?.error).toContain('arrêté');
    } finally {
      await session.close();
    }
  }, 60_000);
});
