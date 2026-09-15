/**
 * DashboardServer: workflows, lots 2 and 3.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createDashboardUser,
  getWorkflowApproval,
  upsertWorkflowApproval,
  WORKFLOW_APPROVAL_AGENT,
  type WorkflowApproval,
} from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  auditText,
  azizHome,
  get,
  getJson,
  rawRequestWithBody,
  sendJson,
} from '../test/dashboard-harness.js';

setupDashboardHome();

async function installWorkflow(name: string, enabled = true): Promise<void> {
  await mkdir(join(azizHome, 'workflows'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(azizHome, 'workflows', `${name}.yaml`),
    [
      `name: ${name}`,
      'description: Workflow de test des routes',
      'version: 1',
      `enabled: ${String(enabled)}`,
      'timezone: Africa/Tunis',
      'triggers:',
      "  - cron: '0 17 * * 5'",
      '  - manual: true',
      'limits:',
      '  budget_usd: 1.0',
      'steps:',
      '  - id: cout',
      '    type: command',
      '    agent: leo',
      '    run: aziz cost --json',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
}

describe('DashboardServer: workflows (lot 2)', () => {
  it('GET /api/workflows liste les definitions installees, avec le prochain passage', async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({
      azizHome,
      port: 50931,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const body = await getJson<
        { name: string; enabled: boolean; triggers: string[]; nextRunAt: string | null }[]
      >(server, '/api/workflows');
      expect(body).toHaveLength(1);
      expect(body[0]?.name).toBe('demo-routes');
      expect(body[0]?.enabled).toBe(true);
      expect(body[0]?.triggers).toContain('cron 0 17 * * 5');
      expect(body[0]?.nextRunAt).not.toBeNull();
    } finally {
      await server.stop();
    }
  });

  it('POST /api/admin/workflows/run cree un vrai run, que GET /api/workflows/runs relit', async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({
      azizHome,
      port: 50932,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const created = await sendJson(server, 'POST', '/api/admin/workflows/run', {
        name: 'demo-routes',
      });
      expect(created.status).toBe(200);
      const runId = (JSON.parse(created.body) as { runId?: string }).runId;
      expect(runId).toBeTypeOf('string');

      // An ENVELOPE since lot 4 (`{ runs, total, truncated, … }`): a bare
      // array could not tell a « Charger plus » button whether more exist.
      const page = await getJson<{ runs: { id: string }[]; total: number; truncated: boolean }>(
        server,
        '/api/workflows/runs',
      );
      expect(page.runs.map((run) => run.id)).toContain(runId);
      expect(page.total).toBe(page.runs.length);
      expect(page.truncated).toBe(false);

      const detail = await getJson<{ id: string; steps: { id: string; status: string }[] }>(
        server,
        `/api/workflows/runs/${String(runId)}`,
      );
      expect(detail.id).toBe(runId);
      expect(detail.steps.map((step) => step.id)).toEqual(['cout']);

      // And the mutation is in `admin-audit.ndjson` with its actor.
      expect(await auditText()).toContain('admin.workflow.run');
    } finally {
      await server.stop();
    }
  });

  it('POST /api/admin/workflows/cancel annule le run', async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({
      azizHome,
      port: 50933,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const created = await sendJson(server, 'POST', '/api/admin/workflows/run', {
        name: 'demo-routes',
      });
      const runId = (JSON.parse(created.body) as { runId?: string }).runId ?? '';
      const cancelled = await sendJson(server, 'POST', '/api/admin/workflows/cancel', { runId });
      expect(cancelled.status).toBe(200);
      const detail = await getJson<{ status: string }>(server, `/api/workflows/runs/${runId}`);
      expect(detail.status).toBe('cancelled');
    } finally {
      await server.stop();
    }
  });

  it('POST /api/admin/workflows/disable ecrit vraiment "enabled: false" dans le fichier', async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({
      azizHome,
      port: 50934,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const off = await sendJson(server, 'POST', '/api/admin/workflows/disable', {
        name: 'demo-routes',
      });
      expect(off.status).toBe(200);
      expect(await readFile(join(azizHome, 'workflows', 'demo-routes.yaml'), 'utf8')).toContain(
        'enabled: false',
      );
      const listed = await getJson<{ enabled: boolean }[]>(server, '/api/workflows');
      expect(listed[0]?.enabled).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('refuse un corps incomplet, un run inconnu, et une methode incorrecte', async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({
      azizHome,
      port: 50935,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/workflows/run', {})).status).toBe(400);
      expect(
        (await sendJson(server, 'POST', '/api/admin/workflows/cancel', { runId: 'wfr_x' })).status,
      ).toBe(400);
      expect((await sendJson(server, 'GET', '/api/admin/workflows/run', {})).status).toBe(405);
      expect((await get(server, '/api/workflows/runs/wfr_inconnu')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("404 quand aucun AdminActions n'est injecte", async () => {
    await installWorkflow('demo-routes');
    const server = new DashboardServer({ azizHome, port: 50936 });
    await server.start();
    try {
      expect((await get(server, '/api/workflows')).status).toBe(404);
      expect((await sendJson(server, 'POST', '/api/admin/workflows/run', {})).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

/**
 * Lot 3 — les approbations de workflow dans la page Approbations existante.
 *
 * Rien n'est simulé : le fichier de flotte est le vrai
 * `workflows-approvals.json` écrit par `@aziz/core`, les utilisateurs sont de
 * vrais comptes du vrai `users.json`, et les décisions passent par la vraie
 * route `POST /api/admin/approvals` avec de vrais jetons.
 */
describe('DashboardServer: approbations de workflow (lot 3)', () => {
  /** Raise one real fleet approval, the way the engine's port does. */
  async function raise(
    id: string,
    to: string,
    extra: Partial<WorkflowApproval> = {},
  ): Promise<void> {
    await upsertWorkflowApproval(azizHome, {
      id,
      workflow: 'rapport-hebdo',
      runId: 'wfr_test000001',
      stepId: 'validation',
      attempt: 1,
      to,
      via: null,
      summary: 'Rapport de la semaine',
      body: 'Corps du rapport',
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      status: 'pending',
      by: null,
      at: null,
      notified: false,
      ...extra,
    });
  }

  async function makeUser(
    role: 'viewer' | 'operator' | 'admin',
    name = `wf-${role}`,
  ): Promise<{ id: string; token: string }> {
    const created = await createDashboardUser(azizHome, { name, role, createdBy: 'root' });
    expect(created.ok).toBe(true);
    return { id: created.user!.id, token: created.token! };
  }

  function asUser(
    server: DashboardServer,
    token: string,
    method: string,
    path: string,
    payload?: unknown,
  ): Promise<{ status: number; body: string }> {
    return rawRequestWithBody(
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

  it('GET /api/approvals rend les approbations de workflow sans casser la page', async () => {
    await raise('wfr_test000001/validation/1', 'operator');
    const server = new DashboardServer({
      azizHome,
      port: 50941,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const views = await getJson<
        { agent: string; status: string; pending: { id: string; tool: string; reason: string }[] }[]
      >(server, '/api/approvals');
      const fleet = views.find((view) => view.agent === WORKFLOW_APPROVAL_AGENT);
      expect(fleet?.status).toBe('ok');
      expect(fleet?.pending).toHaveLength(1);
      expect(fleet?.pending[0]?.tool).toBe('workflow');
      expect(fleet?.pending[0]?.reason).toContain('rapport-hebdo');
      expect(fleet?.pending[0]?.reason).toContain('validation');
    } finally {
      await server.stop();
    }
  });

  it("un 'operator' resout une approbation de role 'operator', un 'viewer' recoit 403", async () => {
    await raise('wfr_test000001/validation/1', 'operator');
    const server = new DashboardServer({
      azizHome,
      port: 50942,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const viewer = await makeUser('viewer');
      const refused = await asUser(server, viewer.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000001/validation/1',
        decision: 'allow',
      });
      expect(refused.status).toBe(403);
      expect((await getWorkflowApproval(azizHome, 'wfr_test000001/validation/1'))?.status).toBe(
        'pending',
      );

      const operator = await makeUser('operator');
      const ok = await asUser(server, operator.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000001/validation/1',
        decision: 'allow',
      });
      expect(ok.status).toBe(200);
      const stored = await getWorkflowApproval(azizHome, 'wfr_test000001/validation/1');
      expect(stored?.status).toBe('approved');
      expect(stored?.by).toBe('wf-operator');
      expect(await auditText()).toContain('admin.workflow.approval.resolved');
    } finally {
      await server.stop();
    }
  });

  it("une approbation 'to: admin' est refusee a un 'operator'", async () => {
    await raise('wfr_test000002/validation/1', 'admin');
    const server = new DashboardServer({
      azizHome,
      port: 50943,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const operator = await makeUser('operator', 'wf-op2');
      const refused = await asUser(server, operator.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000002/validation/1',
        decision: 'allow',
      });
      expect(refused.status).toBe(403);
      expect((JSON.parse(refused.body) as { error?: string }).error).toContain('admin');

      const admin = await makeUser('admin', 'wf-admin');
      const denied = await asUser(server, admin.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000002/validation/1',
        decision: 'deny',
      });
      expect(denied.status).toBe(200);
      expect((await getWorkflowApproval(azizHome, 'wfr_test000002/validation/1'))?.status).toBe(
        'rejected',
      );
    } finally {
      await server.stop();
    }
  });

  it('une approbation nominative refuse un autre utilisateur, et refuse deux decisions', async () => {
    const target = await makeUser('operator', 'wf-nomme');
    await raise('wfr_test000003/validation/1', `user:${target.id}`);
    const server = new DashboardServer({
      azizHome,
      port: 50944,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const other = await makeUser('admin', 'wf-autre');
      const refused = await asUser(server, other.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000003/validation/1',
        decision: 'allow',
      });
      expect(refused.status).toBe(403);

      const ok = await asUser(server, target.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000003/validation/1',
        decision: 'allow',
      });
      expect(ok.status).toBe(200);

      // Two clicks must not turn an approval into a rejection after the fact.
      const again = await asUser(server, target.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_test000003/validation/1',
        decision: 'deny',
      });
      expect(again.status).toBe(409);
      expect((await getWorkflowApproval(azizHome, 'wfr_test000003/validation/1'))?.status).toBe(
        'approved',
      );

      const unknown = await asUser(server, target.token, 'POST', '/api/admin/approvals', {
        agent: WORKFLOW_APPROVAL_AGENT,
        id: 'wfr_inconnu/validation/1',
        decision: 'allow',
      });
      expect(unknown.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
