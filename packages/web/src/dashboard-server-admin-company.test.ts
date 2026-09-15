/**
 * DashboardServer: Company OS mutations.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  openTestCompany,
  azizHome,
  createAgent,
  get,
  getJson,
  sendJson,
  sshKeygenAvailable,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: /api/admin/company (Company OS mutations, lot G)', () => {
  it('walks goal -> project -> task -> ready -> in_progress -> review -> done through the routes, and audits every step', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41420,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const goalRes = await sendJson(server, 'POST', '/api/admin/company/goal', {
        title: 'Lancer AZIZ',
        why: 'phase 6',
      });
      expect(goalRes.status).toBe(200);
      const goal = JSON.parse(goalRes.body) as { ok: boolean; id: string };
      expect(goal.ok).toBe(true);

      const projectRes = await sendJson(server, 'POST', '/api/admin/company/project', {
        goalId: goal.id,
        title: 'Dashboard',
      });
      expect(projectRes.status).toBe(200);
      const project = JSON.parse(projectRes.body) as { ok: boolean; id: string };
      expect(project.ok).toBe(true);

      const taskRes = await sendJson(server, 'POST', '/api/admin/company/task', {
        projectId: project.id,
        title: 'Rendre Travail actionnable',
        priority: 7,
      });
      expect(taskRes.status).toBe(200);
      const task = JSON.parse(taskRes.body) as { ok: boolean; id: string };
      expect(task.ok).toBe(true);

      for (const status of ['ready', 'in_progress', 'review', 'done']) {
        const res = await sendJson(server, 'POST', '/api/admin/company/task-status', {
          taskId: task.id,
          status,
        });
        expect(res.status, status).toBe(200);
        const parsed = JSON.parse(res.body) as { ok: boolean; status: string };
        expect(parsed.ok).toBe(true);
        expect(parsed.status).toBe(status);
      }

      const detail = await getJson<{ task: { status: string }; notes: unknown[] }>(
        server,
        `/api/admin/company/task?id=${task.id}`,
      );
      expect(detail.task.status).toBe('done');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.goal.created');
      expect(auditRaw).toContain('admin.company.project.created');
      expect(auditRaw).toContain('admin.company.task.created');
      expect(auditRaw).toContain('admin.company.task.status');
    } finally {
      await server.stop();
    }
  });

  it('refuses an illegal transition without a 500, and returns the current status', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41421,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const res = await sendJson(server, 'POST', '/api/admin/company/task-status', {
        taskId: task.id,
        status: 'done',
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string; status: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.length).toBeGreaterThan(0);
      expect(parsed.status).toBe('backlog');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.task.status.refused');
    } finally {
      await server.stop();
    }
  });

  it('refuses assigning a task to an agent that does not exist on disk, and audits the refusal', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41422,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const res = await sendJson(server, 'POST', '/api/admin/company/task-assign', {
        taskId: task.id,
        agent: 'ghost',
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain('ghost');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.task.assigned.refused');
    } finally {
      await server.stop();
    }
  });

  it('assigns a task to a REAL agent created by the CLI', async () => {
    if (!sshKeygenAvailable) return;
    const server = new DashboardServer({
      azizHome,
      port: 41423,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const created = await createAgent('leo');
      if (!created) return;

      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const res = await sendJson(server, 'POST', '/api/admin/company/task-assign', {
        taskId: task.id,
        agent: 'leo',
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean };
      expect(parsed.ok).toBe(true);

      const detail = await getJson<{ task: { assignee: string | null } }>(
        server,
        `/api/admin/company/task?id=${task.id}`,
      );
      expect(detail.task.assignee).toBe('leo');
    } finally {
      await server.stop();
    }
  });

  it('sets priority and adds a note, both visible via GET task detail (audit note is truncated, never the full text)', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41424,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const priorityRes = await sendJson(server, 'POST', '/api/admin/company/task-priority', {
        taskId: task.id,
        priority: 77,
      });
      expect(priorityRes.status).toBe(200);

      const longNote = `x`.repeat(200);
      const noteRes = await sendJson(server, 'POST', '/api/admin/company/task-note', {
        taskId: task.id,
        note: longNote,
      });
      expect(noteRes.status).toBe(200);

      const detail = await getJson<{
        task: { priority: number };
        notes: Array<{ note: string; author: string }>;
      }>(server, `/api/admin/company/task?id=${task.id}`);
      expect(detail.task.priority).toBe(77);
      expect(detail.notes).toHaveLength(1);
      expect(detail.notes[0]?.note).toBe(longNote);
      expect(typeof detail.notes[0]?.author).toBe('string');
      expect(detail.notes[0]?.author.length).toBeGreaterThan(0);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).not.toContain(longNote);
    } finally {
      await server.stop();
    }
  });

  it('404s a GET task detail for an unknown task', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41425,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await get(server, '/api/admin/company/task?id=task_deadbeef0000');
      expect(res.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('edits a goal/project/task title (and goal.why, task.description) through the routes, and audits every step', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41470,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const goalRes = await sendJson(server, 'POST', '/api/admin/company/goal-update', {
        id: goal.id,
        title: 'G2',
        why: 'W2',
      });
      expect(goalRes.status).toBe(200);

      const projectRes = await sendJson(server, 'POST', '/api/admin/company/project-update', {
        id: project.id,
        title: 'P2',
      });
      expect(projectRes.status).toBe(200);

      const taskRes = await sendJson(server, 'POST', '/api/admin/company/task-update', {
        id: task.id,
        title: 'T2',
        description: 'D2',
      });
      expect(taskRes.status).toBe(200);

      const { company: reread } = openTestCompany(azizHome);
      expect(reread.getGoal(goal.id)?.title).toBe('G2');
      expect(reread.getGoal(goal.id)?.why).toBe('W2');
      expect(reread.getProject(project.id)?.title).toBe('P2');
      expect(reread.getTask(task.id)?.title).toBe('T2');
      expect(reread.getTask(task.id)?.description).toBe('D2');
      reread.close();

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.goal.updated');
      expect(auditRaw).toContain('admin.company.project.updated');
      expect(auditRaw).toContain('admin.company.task.updated');
    } finally {
      await server.stop();
    }
  });

  it('cancels and reopens a goal through the routes; /api/company excludes it by default and includes it with ?include=cancelled', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41471,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      company.close();

      const cancelRes = await sendJson(server, 'POST', '/api/admin/company/goal-cancel', {
        id: goal.id,
        reason: 'plus besoin',
      });
      expect(cancelRes.status).toBe(200);

      const overview = await getJson<{ goals: Array<{ id: string; status: string }> }>(
        server,
        '/api/company',
      );
      expect(overview.goals.find((g) => g.id === goal.id)).toBeUndefined();

      const withCancelled = await getJson<{ goals: Array<{ id: string; status: string }> }>(
        server,
        '/api/company?include=cancelled',
      );
      const found = withCancelled.goals.find((g) => g.id === goal.id);
      expect(found?.status).toBe('cancelled');

      const reopenRes = await sendJson(server, 'POST', '/api/admin/company/goal-reopen', {
        id: goal.id,
      });
      expect(reopenRes.status).toBe(200);

      const overviewAfter = await getJson<{ goals: Array<{ id: string; status: string }> }>(
        server,
        '/api/company',
      );
      expect(overviewAfter.goals.find((g) => g.id === goal.id)?.status).toBe('active');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.goal.cancelled');
      expect(auditRaw).toContain('admin.company.goal.reopened');
    } finally {
      await server.stop();
    }
  });

  it('cancelling a goal cascades to its open projects and tasks via the routes', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41472,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'Ship v2', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const cancelRes = await sendJson(server, 'POST', '/api/admin/company/goal-cancel', {
        id: goal.id,
      });
      expect(cancelRes.status).toBe(200);

      const { company: reread } = openTestCompany(azizHome);
      expect(reread.getProject(project.id)?.status).toBe('cancelled');
      expect(reread.getTask(task.id)?.status).toBe('cancelled');
      const notes = reread.listTaskNotes(task.id);
      expect(notes[0]?.note).toContain('Ship v2');
      reread.close();
    } finally {
      await server.stop();
    }
  });

  it('cancels and reopens a project directly through the routes, cascading to its open tasks', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41473,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const cancelRes = await sendJson(server, 'POST', '/api/admin/company/project-cancel', {
        id: project.id,
      });
      expect(cancelRes.status).toBe(200);

      const { company: afterCancel } = openTestCompany(azizHome);
      expect(afterCancel.getProject(project.id)?.status).toBe('cancelled');
      expect(afterCancel.getTask(task.id)?.status).toBe('cancelled');
      afterCancel.close();

      const reopenRes = await sendJson(server, 'POST', '/api/admin/company/project-reopen', {
        id: project.id,
      });
      expect(reopenRes.status).toBe(200);

      const { company: afterReopen } = openTestCompany(azizHome);
      expect(afterReopen.getProject(project.id)?.status).toBe('active');
      afterReopen.close();
    } finally {
      await server.stop();
    }
  });

  it('cancels and reopens a task through the routes; /api/company excludes it by default', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41474,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
      const task = await company.createTask(human, { projectId: project.id, title: 'T' });
      company.close();

      const cancelRes = await sendJson(server, 'POST', '/api/admin/company/task-cancel', {
        id: task.id,
        reason: 'obsolete',
      });
      expect(cancelRes.status).toBe(200);

      const overview = await getJson<{ tasks: Array<{ id: string }> }>(server, '/api/company');
      expect(overview.tasks.find((t) => t.id === task.id)).toBeUndefined();

      const withCancelled = await getJson<{ tasks: Array<{ id: string; status: string }> }>(
        server,
        '/api/company?include=cancelled',
      );
      expect(withCancelled.tasks.find((t) => t.id === task.id)?.status).toBe('cancelled');

      const reopenRes = await sendJson(server, 'POST', '/api/admin/company/task-reopen', {
        id: task.id,
      });
      expect(reopenRes.status).toBe(200);

      const { company: reread } = openTestCompany(azizHome);
      expect(reread.getTask(task.id)?.status).toBe('backlog');
      reread.close();

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.task.cancelled');
      expect(auditRaw).toContain('admin.company.task.reopened');
    } finally {
      await server.stop();
    }
  });

  it('refuses cancelling an already-terminal goal without a 500, and audits the refusal', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 41475,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { company, human } = openTestCompany(azizHome);
      const goal = await company.createGoal(human, { title: 'G', why: 'W' });
      await company.setGoalStatus(human, goal.id, 'done');
      company.close();

      const res = await sendJson(server, 'POST', '/api/admin/company/goal-cancel', {
        id: goal.id,
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.company.goal.cancelled.refused');
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Cycle de vie des agents (phase 8) : archive / archived / restore /
// duplicate / identity / avatar. Vrais agents, vraies cles, vraie
// company.sqlite, vrai journal admin. Aucun mock.
// ---------------------------------------------------------------------------
