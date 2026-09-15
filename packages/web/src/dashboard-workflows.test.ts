/**
 * Les routes du lot 4 (`docs/plans/workflows-cron.md` §5), pour de vrai.
 *
 * NOTHING IS SIMULATED HERE. Each test builds a temporary `$AZIZ_HOME`,
 * installs a real definition through the real registry, boots a real
 * `DashboardServer` on a real port with the real `buildAdminActions`, and —
 * where a run's steps have to have actually HAPPENED — drives the real
 * `WorkflowEngine` against a real `workflows.sqlite` and a real
 * `company.sqlite`, exactly as `packages/cli/src/workflows-e2e.test.ts` does.
 * There is no mock, no fake store and no hand-written fixture row: a route
 * that reads a database this suite filled by hand would only prove the suite
 * agrees with itself.
 *
 * WHY ITS OWN FILE. `dashboard-server.test.ts` is seven thousand lines and
 * already carries the lot-2 and lot-3 workflow blocks; lot 4 adds a dozen
 * routes with their own fixtures (a definition with several steps, a version
 * history, a run with a structured output). Keeping them here means the two
 * can be run separately, and the shared helpers below are the four every
 * dashboard suite needs rather than the whole file's toolbox.
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardUser } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildAdminActions, openWorkflowSession } from '@aziz/cli';

import { DashboardServer } from './dashboard-server.js';
import type {
  AdminWorkflowDefinition,
  AdminWorkflowDiffResult,
  AdminWorkflowExample,
  AdminWorkflowRunDetail,
  AdminWorkflowRunEventsResult,
  AdminWorkflowRunsPage,
  AdminWorkflowSummary,
  AdminWorkflowUpcoming,
  AdminWorkflowValidation,
  AdminWorkflowVersionsResult,
} from './admin-actions.js';

/**
 * Le budget de `packages/cli/src/cli.test.ts`, pour la meme raison : les tests
 * d'ici pilotent le VRAI moteur de workflows, qui `spawn` de vrais `aziz` pour
 * ses etapes `command` et attend vraiment ses etapes `wait`. Sous la suite
 * complete, ces sous-processus se disputent la machine avec treize autres
 * fichiers de test et le defaut de 5 s de vitest est franchi.
 *
 * Le degat n'etait pas le test rouge lui-meme mais sa cascade : vitest rend la
 * main au `afterEach`, qui `rm -rf` le `$AZIZ_HOME` PENDANT que le moteur
 * abandonne continue de ticker. On observait alors, en chaine, un `ENOENT` sur
 * `workflows/<nom>.yaml` depuis `reloadRegistry`, puis un
 * `DashboardAlreadyRunningError` au test suivant (le serveur abandonne tenait
 * encore le verrou du dashboard) et un `ENOTEMPTY` (le moteur abandonne
 * recreait des fichiers sous le repertoire en cours de suppression). Un seul
 * depassement en produisait trois. Le budget large n'affaiblit rien : aucun
 * test ne l'utilise en regime normal, il empeche seulement l'abandon.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-web-workflows-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Plumbing: real HTTP against a real server, nothing else.
// ---------------------------------------------------------------------------

function raw(
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function get(server: DashboardServer, path: string): Promise<{ status: number; body: string }> {
  const sep = path.includes('?') ? '&' : '?';
  return raw(server.port, `${path}${sep}token=${server.token}`, 'GET', {
    host: `127.0.0.1:${String(server.port)}`,
  });
}

async function getJson<T>(server: DashboardServer, path: string): Promise<T> {
  const { status, body } = await get(server, path);
  expect(status).toBe(200);
  return JSON.parse(body) as T;
}

function post(
  server: DashboardServer,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: string }> {
  const sep = path.includes('?') ? '&' : '?';
  return raw(
    server.port,
    `${path}${sep}token=${server.token}`,
    'POST',
    { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
    JSON.stringify(payload),
  );
}

/** The same request, as a NAMED user with their own token and their own role. */
function asUser(
  server: DashboardServer,
  token: string,
  method: string,
  path: string,
  payload?: unknown,
): Promise<{ status: number; body: string }> {
  return raw(
    server.port,
    path,
    method,
    {
      host: `127.0.0.1:${String(server.port)}`,
      'content-type': 'application/json',
      'x-aziz-token': token,
    },
    payload === undefined ? undefined : JSON.stringify(payload),
  );
}

async function makeUser(role: 'viewer' | 'operator' | 'admin'): Promise<string> {
  const created = await createDashboardUser(azizHome, {
    name: `wf4-${role}`,
    role,
    createdBy: 'root',
  });
  expect(created.ok).toBe(true);
  return created.token ?? '';
}

/** Everything `admin-audit.ndjson` currently holds, as raw text. */
async function auditText(): Promise<string> {
  return readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8').catch(() => '');
}

/** Ports are fixed per test so two tests never race for the same one. */
async function startServer(port: number): Promise<DashboardServer> {
  const server = new DashboardServer({ azizHome, port, admin: buildAdminActions(azizHome) });
  await server.start();
  return server;
}

// ---------------------------------------------------------------------------
// Fixtures: real definitions, written through the real file layout.
// ---------------------------------------------------------------------------

/**
 * A definition with a real DAG (three steps, two levels), a cron trigger in a
 * real timezone and a manual one — enough to exercise the graph, the next
 * passage and a manual run without any step needing a live agent host.
 */
function definitionYaml(
  name: string,
  options: { enabled?: boolean; version?: number; description?: string } = {},
): string {
  return [
    `name: ${name}`,
    `description: ${options.description ?? 'Workflow de test du lot 4'}`,
    `version: ${String(options.version ?? 1)}`,
    `enabled: ${String(options.enabled ?? true)}`,
    'timezone: Africa/Tunis',
    'triggers:',
    "  - cron: '0 17 * * 5'",
    '  - manual: true',
    'limits:',
    '  budget_usd: 2.5',
    'steps:',
    '  - id: cout',
    '    type: command',
    '    agent: leo',
    '    run: aziz cost --json',
    '  - id: etat',
    '    type: command',
    '    agent: leo',
    '    run: aziz status',
    '  - id: attente',
    '    type: wait',
    '    needs: [cout, etat]',
    '    duration: 1s',
    '',
  ].join('\n');
}

async function install(name: string, yamlText = definitionYaml(name)): Promise<void> {
  await mkdir(join(azizHome, 'workflows'), { recursive: true, mode: 0o700 });
  await writeFile(join(azizHome, 'workflows', `${name}.yaml`), yamlText, { mode: 0o600 });
}

/** Whether the `aziz` binary this repo builds is available to a `command` step. */
function cliBuilt(): boolean {
  try {
    execFileSync('node', [join(import.meta.dirname, '../../cli/dist/main.js'), '--version'], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Les statuts de `runs.status` (`packages/workflows/src/state.ts`) apres
 * lesquels un tick de plus ne peut plus rien changer.
 */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
]);

/**
 * Create a run and tick the REAL engine until it stops moving.
 *
 * The engine is the one `aziz watch` runs; ticking it here is exactly what
 * the supervisor does, minus the timer. The session is closed before the
 * assertions so the dashboard's own short-lived connections are the only
 * writers left on `workflows.sqlite`.
 *
 * `maxTicks` PLAFONNE les ticks, il ne les impose pas. La boucle s'arrete des
 * que le signal reel le dit : la ligne `runs` de `workflows.sqlite`, ecrite
 * par le moteur lui-meme, porte un statut terminal. C'est ce qui coutait le
 * plus cher ici — chaque tick superflu rechargeait le registre et `spawn`ait
 * un vrai `aziz` pour les etapes `command`, soit plusieurs secondes de
 * sous-processus apres que le run ait deja fini. Les appelants qui passent un
 * petit plafond (2, 4) veulent au contraire un run VOLONTAIREMENT inacheve :
 * ils ne verront jamais de statut terminal et gardent exactement le nombre de
 * ticks qu'ils demandent.
 */
async function runOnce(name: string, maxTicks = 8): Promise<string> {
  const session = await openWorkflowSession({ azizHome, owner: 'test', mode: 'engine' });
  try {
    const created = await session.engine.createManualRun(name, { vars: {}, actor: 'test' });
    // A refusal is an explicit outcome of `createManualRun` (concurrency), not
    // an exception — a test that read `.run` through it would report a
    // confusing `undefined` three assertions later.
    if (!created.created) throw new Error(`run refuse : ${created.reason}`);
    const runId: string = created.run.id;
    const deadline = Date.now() + 45_000;
    for (let i = 0; i < maxTicks; i += 1) {
      await session.engine.tick();
      if (TERMINAL_RUN_STATUSES.has(session.store.getRun(runId)?.status ?? '')) break;
      if (Date.now() >= deadline) break;
      // Une etape `wait` a une duree REELLE : re-ticker sans laisser passer de
      // temps d'horloge ne la fera jamais murir. 50 ms est l'intervalle du
      // sondage, pas une attente forfaitaire — la boucle sort au statut.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return runId;
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

describe('lot 4 — GET /api/workflows (la liste enrichie)', () => {
  it('rend les déclencheurs structurés, le nombre d’étapes, le coût 30 j et le dernier run', async () => {
    await install('demo-liste');
    const runId = await runOnce('demo-liste');
    const server = await startServer(39960);
    try {
      const body = await getJson<AdminWorkflowSummary[]>(server, '/api/workflows');
      expect(body).toHaveLength(1);
      const entry = body[0]!;
      expect(entry.name).toBe('demo-liste');
      expect(entry.stepCount).toBe(3);
      // The cron trigger carries its OWN next occurrence, computed in the
      // workflow's timezone — the list column shows one line per trigger.
      const cron = entry.triggerDetails?.find((trigger) => trigger.kind === 'cron');
      expect(cron?.cron).toBe('0 17 * * 5');
      expect(cron?.nextRunAt).not.toBeNull();
      expect(entry.triggerDetails?.some((trigger) => trigger.kind === 'manual')).toBe(true);
      expect(entry.lastRun?.id).toBe(runId);
      expect(typeof entry.cost30dUsd).toBe('number');
      // Enabled, so the circuit is closed whatever the runs did.
      expect(entry.circuitOpen).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('distingue « désactivé par un humain » de « disjoncté »', async () => {
    await install('demo-off', definitionYaml('demo-off', { enabled: false }));
    const server = await startServer(39961);
    try {
      const body = await getJson<AdminWorkflowSummary[]>(server, '/api/workflows');
      expect(body[0]?.enabled).toBe(false);
      // Disabled with no failed run behind it: a decision, not an incident.
      expect(body[0]?.circuitOpen).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('lot 4 — GET /api/workflows/<name> et son historique', () => {
  it('sert le YAML brut, sa forme parsée et sa validation', async () => {
    await install('demo-def');
    const server = await startServer(39962);
    try {
      const body = await getJson<AdminWorkflowDefinition>(server, '/api/workflows/demo-def');
      expect(body.yaml).toContain('name: demo-def');
      expect(body.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(body.validation.ok).toBe(true);
      const parsed = body.validation.parsed!;
      expect(parsed.steps.map((step) => step.id)).toEqual(['cout', 'etat', 'attente']);
      // Topological order, not declaration order: `attente` depends on both.
      expect(parsed.order[2]).toBe('attente');
      expect(parsed.steps.find((step) => step.id === 'attente')?.needs).toEqual(['cout', 'etat']);
      // A `command` step's summary IS its whitelisted command; an operator
      // checks exactly that line before enabling a workflow.
      expect(parsed.steps.find((step) => step.id === 'cout')?.summary).toBe('aziz cost --json');
      expect(parsed.budgetUsd).toBe(2.5);
      expect(parsed.timezone).toBe('Africa/Tunis');
      expect(body.versionCount).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it('reste lisible et modifiable quand la définition ne valide plus', async () => {
    // A file edited outside the dashboard into something the schema refuses.
    await install('demo-casse', 'name: demo-casse\ndescription: cassée\nversion: 1\n');
    const server = await startServer(39963);
    try {
      const body = await getJson<AdminWorkflowDefinition>(server, '/api/workflows/demo-casse');
      expect(body.validation.ok).toBe(false);
      expect(body.validation.issues.length).toBeGreaterThan(0);
      // The bytes are still served: the editor is the one place this can be
      // fixed from, and refusing to show it would be a dead end.
      expect(body.yaml).toContain('demo-casse');
    } finally {
      await server.stop();
    }
  });

  it('404 pour un workflow inconnu', async () => {
    const server = await startServer(39964);
    try {
      expect((await get(server, '/api/workflows/jamais-installe')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('lot 4 — GET /api/workflows/upcoming et /examples', () => {
  it('énumère les passages cron dans le fuseau du workflow, et ignore les désactivés', async () => {
    await install('demo-cron');
    await install('demo-eteint', definitionYaml('demo-eteint', { enabled: false }));
    const server = await startServer(39965);
    try {
      const week = await getJson<AdminWorkflowUpcoming[]>(
        server,
        '/api/workflows/upcoming?hours=168',
      );
      expect(week.some((entry) => entry.workflow === 'demo-cron')).toBe(true);
      // A disabled workflow is going to do nothing, so it is absent — this
      // card answers « what will the fleet do on its own ».
      expect(week.some((entry) => entry.workflow === 'demo-eteint')).toBe(false);
      // `0 17 * * 5` in Africa/Tunis: a Friday, at 17:00 LOCAL. Asserted
      // against the real zone rather than against UTC.
      for (const entry of week) {
        expect(entry.timezone).toBe('Africa/Tunis');
        const local = new Intl.DateTimeFormat('fr-FR', {
          timeZone: 'Africa/Tunis',
          weekday: 'long',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(entry.at));
        expect(local).toContain('vendredi');
        expect(local).toContain('17:00');
      }
      // A 168 h window holds one Friday 17:00, or two when it opens within a
      // minute of one — asserting "exactly one" would be a clock-dependent
      // flake for the sake of a stronger-looking number.
      expect(week.length).toBeGreaterThanOrEqual(1);
      expect(week.length).toBeLessThanOrEqual(2);

      // A wider window holds proportionally more of them.
      const month = await getJson<AdminWorkflowUpcoming[]>(
        server,
        '/api/workflows/upcoming?hours=720',
      );
      expect(month.length).toBeGreaterThan(week.length);
      // Sorted, soonest first — the card renders it as it comes.
      expect([...month].sort((a, b) => a.at.localeCompare(b.at))).toEqual(month);
    } finally {
      await server.stop();
    }
  });

  it('liste les exemples du dépôt, et dit lesquels sont déjà installés', async () => {
    await install('rapport-hebdo', definitionYaml('rapport-hebdo'));
    const server = await startServer(39966);
    try {
      const examples = await getJson<AdminWorkflowExample[]>(server, '/api/workflows/examples');
      // The repository really ships them (`workflows/examples/`), and every
      // one of them really validates (`examples.test.ts` is the gate).
      expect(examples.length).toBeGreaterThanOrEqual(6);
      for (const example of examples) {
        expect(example.file.endsWith('.yaml')).toBe(true);
        expect(example.stepCount).toBeGreaterThan(0);
        expect(example.yaml).toContain(`name: ${example.name}`);
      }
      expect(examples.find((example) => example.name === 'rapport-hebdo')?.installed).toBe(true);
      expect(examples.find((example) => example.name === 'triage-mail')?.installed).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('lot 4 — les runs paginés et le détail d’un run', () => {
  it('pagine, borne et dit honnêtement qu’il en reste', async () => {
    await install('demo-runs');
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await runOnce('demo-runs', 2));
    const server = await startServer(39967);
    try {
      const first = await getJson<AdminWorkflowRunsPage>(server, '/api/workflows/runs?limit=2');
      expect(first.runs).toHaveLength(2);
      expect(first.total).toBe(3);
      expect(first.truncated).toBe(true);

      const second = await getJson<AdminWorkflowRunsPage>(
        server,
        '/api/workflows/runs?limit=2&offset=2',
      );
      expect(second.runs).toHaveLength(1);
      expect(second.truncated).toBe(false);
      // The two pages together are the whole set, with nothing repeated.
      expect(new Set([...first.runs, ...second.runs].map((run) => run.id)).size).toBe(3);

      // A filter that matches nothing is an empty page, not an error.
      const none = await getJson<AdminWorkflowRunsPage>(
        server,
        '/api/workflows/runs?status=succeeded&name=inexistant',
      );
      expect(none.runs).toHaveLength(0);
      expect(none.total).toBe(0);

      // `since` in the future keeps nothing; a bad `since` is DROPPED rather
      // than turned into a bound that silently hides everything.
      const future = new Date(Date.now() + 3_600_000).toISOString();
      expect(
        (await getJson<AdminWorkflowRunsPage>(server, `/api/workflows/runs?since=${future}`)).total,
      ).toBe(0);
      expect(
        (await getJson<AdminWorkflowRunsPage>(server, '/api/workflows/runs?since=pas-une-date'))
          .total,
      ).toBe(3);
    } finally {
      await server.stop();
    }
  });

  it('rend les étapes avec leur type, leurs dépendances et leur sortie bornée', async () => {
    if (!cliBuilt()) {
      console.warn(
        'SKIP (loud) : `packages/cli/dist/main.js` est absent, une étape `command` ne peut ' +
          'pas s’exécuter. Aucun faux processus ne la remplace — lancez `npx tsc -b` d’abord.',
      );
      return;
    }
    await install('demo-detail');
    const runId = await runOnce('demo-detail', 10);
    const server = await startServer(39968);
    try {
      const detail = await getJson<AdminWorkflowRunDetail>(server, `/api/workflows/runs/${runId}`);
      expect(detail.id).toBe(runId);
      expect(detail.budgetUsd).toBe(2.5);
      expect(detail.currentVersion).toBe(1);
      expect(detail.stale).toBe(false);
      const byId = new Map(detail.steps.map((step) => [step.id, step]));
      expect([...byId.keys()].sort()).toEqual(['attente', 'cout', 'etat']);
      expect(byId.get('cout')?.type).toBe('command');
      expect(byId.get('cout')?.agent).toBe('leo');
      // The DAG's edges come back with the steps, which is what lets the run
      // view draw a graph without asking for the definition separately.
      expect(byId.get('attente')?.needs).toEqual(['cout', 'etat']);
      expect(byId.get('attente')?.type).toBe('wait');
      const cout = byId.get('cout')!;
      if (cout.output != null) {
        // A `command` step stores its structured output; the route
        // pretty-prints it and says whether it had to cut it.
        expect(cout.outputTruncated).toBe(false);
        expect(() => {
          JSON.parse(cout.output ?? '');
        }).not.toThrow();
      }
    } finally {
      await server.stop();
    }
  });

  it('signale qu’un run a été lancé avec une version que la définition n’a plus', async () => {
    await install('demo-stale');
    const runId = await runOnce('demo-stale', 2);
    const server = await startServer(39969);
    try {
      expect(
        (await getJson<AdminWorkflowRunDetail>(server, `/api/workflows/runs/${runId}`)).stale,
      ).toBe(false);

      // The operator edits the definition after the run started.
      const saved = await post(server, '/api/admin/workflows/save', {
        name: 'demo-stale',
        yaml: definitionYaml('demo-stale', { version: 2 }),
      });
      expect(saved.status).toBe(200);

      const after = await getJson<AdminWorkflowRunDetail>(server, `/api/workflows/runs/${runId}`);
      expect(after.version).toBe(1);
      expect(after.currentVersion).toBe(2);
      expect(after.stale).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('le journal du moteur, filtré sur un run, est borné et jamais une erreur', async () => {
    await install('demo-journal');
    const runId = await runOnce('demo-journal', 4);
    const server = await startServer(39970);
    try {
      const events = await getJson<AdminWorkflowRunEventsResult>(
        server,
        `/api/workflows/runs/${runId}/events?limit=50`,
      );
      // Every line it returns belongs to THIS run; there may be none at all
      // (`aziz workflow run` deliberately does not journal — the supervisor
      // does, when it picks the run up), and an empty list is an answer.
      for (const event of events.events) {
        expect(event.type.startsWith('workflow.')).toBe(true);
      }
      expect(typeof events.truncated).toBe('boolean');
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

describe('lot 4 — validation, enregistrement, versions, restauration, diff', () => {
  it('refuse une définition invalide avec des messages français situés', async () => {
    await install('demo-valide');
    const server = await startServer(39971);
    try {
      // `validate` writes nothing, and says exactly where it hurts.
      const checked = await post(server, '/api/admin/workflows/validate', {
        yaml: 'name: demo-valide\ndescription: sans étapes\nversion: 1\ntimezone: Africa/Tunis\n',
      });
      expect(checked.status).toBe(200);
      const validation = JSON.parse(checked.body) as AdminWorkflowValidation;
      expect(validation.ok).toBe(false);
      expect(validation.issues.length).toBeGreaterThan(0);
      for (const issue of validation.issues) {
        expect(issue.path.length).toBeGreaterThan(0);
        expect(issue.message.length).toBeGreaterThan(0);
      }
      // The two required blocks it is missing are both named.
      const paths = validation.issues.map((issue) => issue.path);
      expect(paths).toContain('triggers');
      expect(paths).toContain('steps');

      // A `command` outside the closed allowlist is refused BY THE ENGINE'S
      // OWN RULE, not by a second copy of it in the dashboard.
      const forbidden = JSON.parse(
        (
          await post(server, '/api/admin/workflows/validate', {
            yaml: definitionYaml('demo-valide').replace(
              'run: aziz cost --json',
              'run: aziz rm -rf /',
            ),
          })
        ).body,
      ) as AdminWorkflowValidation;
      expect(forbidden.ok).toBe(false);
      expect(JSON.stringify(forbidden.issues)).toContain('liste blanche');

      // And a save of the same source refuses, 400, with the issues attached.
      const refused = await post(server, '/api/admin/workflows/save', {
        name: 'demo-valide',
        yaml: 'name: demo-valide\ndescription: sans étapes\nversion: 1\ntimezone: Africa/Tunis\n',
      });
      expect(refused.status).toBe(400);
      expect((JSON.parse(refused.body) as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
      // Nothing was written: the stored file is still the valid one.
      expect(await readFile(join(azizHome, 'workflows', 'demo-valide.yaml'), 'utf8')).toContain(
        'steps:',
      );
      expect(await auditText()).toContain('admin.workflow.save.refused');
    } finally {
      await server.stop();
    }
  });

  it('refuse un enregistrement dont le nom déclaré ne correspond pas à la route', async () => {
    await install('demo-nom');
    const server = await startServer(39972);
    try {
      const refused = await post(server, '/api/admin/workflows/save', {
        name: 'demo-nom',
        yaml: definitionYaml('un-autre-nom'),
      });
      expect(refused.status).toBe(400);
      // A rename by accident would have written a SECOND file and left the
      // first one untouched, which is the failure this refusal exists for.
      expect((JSON.parse(refused.body) as { error: string }).error).toContain('un-autre-nom');
    } finally {
      await server.stop();
    }
  });

  it('enregistre, versionne, compare et restaure — un aller-retour complet', async () => {
    await install('demo-versions');
    const server = await startServer(39973);
    try {
      // Nothing archived yet: the definition has never been edited.
      expect(
        (await getJson<AdminWorkflowVersionsResult>(server, '/api/workflows/demo-versions/history'))
          .versions,
      ).toHaveLength(0);

      const saved = await post(server, '/api/admin/workflows/save', {
        name: 'demo-versions',
        yaml: definitionYaml('demo-versions', { version: 2, description: 'Deuxième version' }),
      });
      expect(saved.status).toBe(200);
      const result = JSON.parse(saved.body) as { version: number; hash: string };
      expect(result.version).toBe(2);
      expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
      // The audit carries the name, the version and the HASH — never the YAML.
      const audit = await auditText();
      expect(audit).toContain('admin.workflow.save');
      expect(audit).toContain(result.hash);
      expect(audit).not.toContain('budget_usd');

      // The previous content is now one archived version.
      const history = await getJson<AdminWorkflowVersionsResult>(
        server,
        '/api/workflows/demo-versions/history',
      );
      expect(history.versions).toHaveLength(1);
      expect(history.cap).toBeGreaterThan(0);
      const at = history.versions[0]!.at;
      expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      // That version, in full.
      const version = await getJson<{ yaml: string }>(
        server,
        `/api/workflows/demo-versions/history/${encodeURIComponent(at)}`,
      );
      expect(version.yaml).toContain('version: 1');

      // And the diff against the CURRENT file: what Restaurer would change.
      const diff = await getJson<AdminWorkflowDiffResult>(
        server,
        `/api/workflows/demo-versions/history/${encodeURIComponent(at)}/diff`,
      );
      expect(diff.to).toBe('current');
      expect(diff.yaml.tooLarge).toBe(false);
      expect(diff.yaml.added).toBeGreaterThan(0);
      expect(diff.yaml.removed).toBeGreaterThan(0);
      expect(diff.yaml.lines.some((line) => line.kind === 'add')).toBe(true);

      // Restoring is itself a SAVE: it archives the current content too, so
      // nothing is lost and the trail is never rewritten.
      const restored = await post(server, '/api/admin/workflows/restore', {
        name: 'demo-versions',
        at,
      });
      expect(restored.status).toBe(200);
      expect(await readFile(join(azizHome, 'workflows', 'demo-versions.yaml'), 'utf8')).toContain(
        'version: 1',
      );
      expect(
        (await getJson<AdminWorkflowVersionsResult>(server, '/api/workflows/demo-versions/history'))
          .versions,
      ).toHaveLength(2);
      expect(await auditText()).toContain('admin.workflow.restore');

      // A version that does not exist is a 404, not a 500.
      expect(
        (await get(server, '/api/workflows/demo-versions/history/2020-01-01T00%3A00%3A00.000Z'))
          .status,
      ).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('importe un exemple du dépôt, qui devient une vraie définition installée', async () => {
    const server = await startServer(39974);
    try {
      const imported = await post(server, '/api/admin/workflows/import-example', {
        file: 'cout-hebdo.yaml',
      });
      expect(imported.status).toBe(200);
      expect((JSON.parse(imported.body) as { name: string }).name).toBe('cout-hebdo');
      expect(await readFile(join(azizHome, 'workflows', 'cout-hebdo.yaml'), 'utf8')).toContain(
        'name: cout-hebdo',
      );
      expect((await getJson<AdminWorkflowSummary[]>(server, '/api/workflows'))[0]?.name).toBe(
        'cout-hebdo',
      );
      expect(await auditText()).toContain('admin.workflow.import');

      // The example list is a CLOSED, server-side list: a caller cannot name
      // a path of their own.
      const escape = await post(server, '/api/admin/workflows/import-example', {
        file: '../../etc/passwd',
      });
      expect(escape.status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('dry-run construit le plan sans rien créer', async () => {
    await install('demo-dry');
    const server = await startServer(39975);
    try {
      const planned = await post(server, '/api/admin/workflows/dry-run', {
        name: 'demo-dry',
        vars: {},
      });
      expect(planned.status).toBe(200);
      const plan = (JSON.parse(planned.body) as { plan: { steps: { id: string }[] } }).plan;
      expect(plan.steps.map((step) => step.id)).toEqual(['cout', 'etat', 'attente']);
      // Nothing was created: the runs table is still empty.
      expect((await getJson<AdminWorkflowRunsPage>(server, '/api/workflows/runs')).total).toBe(0);

      expect((await post(server, '/api/admin/workflows/dry-run', { name: 'inconnu' })).status).toBe(
        400,
      );
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

describe('lot 4 — les rôles, refusés par le serveur et journalisés', () => {
  it('lecture viewer+, run operator+, enregistrement admin', async () => {
    await install('demo-roles');
    const server = await startServer(39976);
    try {
      const viewer = await makeUser('viewer');
      const operator = await makeUser('operator');
      const admin = await makeUser('admin');
      const yaml = definitionYaml('demo-roles', { version: 3 });

      // READS: a viewer sees everything the page shows.
      for (const path of [
        '/api/workflows',
        '/api/workflows/demo-roles',
        '/api/workflows/demo-roles/history',
        '/api/workflows/runs',
        '/api/workflows/upcoming?hours=24',
        '/api/workflows/examples',
      ]) {
        expect((await asUser(server, viewer, 'GET', path)).status).toBe(200);
      }

      // RUN: refused to a viewer, granted to an operator.
      expect(
        (
          await asUser(server, viewer, 'POST', '/api/admin/workflows/run', {
            name: 'demo-roles',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await asUser(server, operator, 'POST', '/api/admin/workflows/run', {
            name: 'demo-roles',
          })
        ).status,
      ).toBe(200);

      // SAVE / ENABLE / RESTORE / IMPORT: admin only. An operator may run a
      // workflow; deciding what it DOES is a second pair of eyes.
      for (const [path, payload] of [
        ['/api/admin/workflows/save', { name: 'demo-roles', yaml }],
        ['/api/admin/workflows/disable', { name: 'demo-roles' }],
        ['/api/admin/workflows/import-example', { file: 'cout-hebdo.yaml' }],
        ['/api/admin/workflows/restore', { name: 'demo-roles', at: '2026-01-01T00:00:00.000Z' }],
      ] as const) {
        expect((await asUser(server, operator, 'POST', path, payload)).status).toBe(403);
      }
      // And the file on disk never moved.
      expect(await readFile(join(azizHome, 'workflows', 'demo-roles.yaml'), 'utf8')).toContain(
        'version: 1',
      );

      expect(
        (
          await asUser(server, admin, 'POST', '/api/admin/workflows/save', {
            name: 'demo-roles',
            yaml,
          })
        ).status,
      ).toBe(200);
      expect(await readFile(join(azizHome, 'workflows', 'demo-roles.yaml'), 'utf8')).toContain(
        'version: 3',
      );

      // Every refusal is in the trail, with the role that was required.
      const audit = await auditText();
      expect(audit).toContain('refused');
      expect(audit).toContain('admin.workflow.save');
    } finally {
      await server.stop();
    }
  });

  it('404 franc quand aucun AdminActions n’est injecté', async () => {
    await install('demo-sans-admin');
    const server = new DashboardServer({ azizHome, port: 39977 });
    await server.start();
    try {
      for (const path of [
        '/api/workflows/demo-sans-admin',
        '/api/workflows/demo-sans-admin/history',
        '/api/workflows/upcoming',
        '/api/workflows/examples',
      ]) {
        expect((await get(server, path)).status).toBe(404);
      }
      expect(
        (await post(server, '/api/admin/workflows/save', { name: 'x', yaml: 'y' })).status,
      ).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('refuse les corps incomplets et les méthodes incorrectes', async () => {
    await install('demo-garde');
    const server = await startServer(39978);
    try {
      expect((await post(server, '/api/admin/workflows/save', { name: 'x' })).status).toBe(400);
      expect((await post(server, '/api/admin/workflows/validate', {})).status).toBe(400);
      expect(
        (await post(server, '/api/admin/workflows/restore', { name: 'demo-garde' })).status,
      ).toBe(400);
      // A GET on a mutation route is a method error, not a route error.
      expect((await get(server, '/api/admin/workflows/save')).status).toBe(405);
      // And an unknown depth under `/api/workflows` is an honest 404.
      expect((await get(server, '/api/workflows/demo-garde/history/a/b/c')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
