/**
 * Les 16 mutations de `POST /api/admin/company/*`, servies par
 * `routes/company.ts`.
 *
 * Elles vivent dans leur propre fichier pour la meme raison que le lot les a
 * sorties de `dashboard-server.ts` : ensemble avec la lecture du tableau,
 * elles depassaient les 900 lignes qu'un module de `routes/` s'autorise
 * (ADR-0017, garde-fou verifie par `routes-size.test.ts`).
 *
 * Chacune relaie exactement le chemin de la commande `aziz` correspondante et
 * journalise l'issue : un refus metier est un `ok:false` en 400, jamais un
 * 500, et la piste d'audit porte la gouvernance, jamais le contenu.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { RouteContext } from '../server/context.js';
import { readJsonBody, writeJson } from '../server/http.js';

// ---------------------------------------------------------------------
// Company OS mutations (lot G, "Travail" page).
// ---------------------------------------------------------------------

/** `POST /api/admin/company/goal` -- exactly `aziz goal add`'s path. */
export async function handleCreateGoal(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  const why = typeof b['why'] === 'string' ? b['why'] : undefined;
  if (title === undefined || title.trim() === '') {
    await ctx.auditRefused('company.goal.created', 'inconnu', 'title requis');
    writeJson(res, 400, { error: 'title requis' });
    return;
  }
  try {
    const result = await admin.createGoal({ title, why });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.goal.created', result.id ?? 'inconnu', { title });
    } else {
      await ctx.auditRefused('company.goal.created', title, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.goal.created', title, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/project` -- exactly `aziz project add`'s path. */
export async function handleCreateProject(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const goalId = typeof b['goalId'] === 'string' ? b['goalId'] : undefined;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  if (goalId === undefined || goalId.trim() === '' || title === undefined || title.trim() === '') {
    await ctx.auditRefused('company.project.created', 'inconnu', 'goalId et title requis');
    writeJson(res, 400, { error: 'goalId et title requis' });
    return;
  }
  try {
    const result = await admin.createProject({ goalId, title });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.project.created', result.id ?? 'inconnu', {
        goalId,
        title,
      });
    } else {
      await ctx.auditRefused('company.project.created', title, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.project.created', title, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/task` -- exactly `aziz task add`'s path. */
export async function handleCreateTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const projectId = typeof b['projectId'] === 'string' ? b['projectId'] : undefined;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  if (
    projectId === undefined ||
    projectId.trim() === '' ||
    title === undefined ||
    title.trim() === ''
  ) {
    await ctx.auditRefused('company.task.created', 'inconnu', 'projectId et title requis');
    writeJson(res, 400, { error: 'projectId et title requis' });
    return;
  }
  const assignee = typeof b['assignee'] === 'string' ? b['assignee'] : undefined;
  const priority = typeof b['priority'] === 'number' ? b['priority'] : undefined;
  // Lot « Tâches ++ » §1: optional, and validated by `Company` itself -- an
  // unparseable date comes back as the engine's own refusal, not a 500.
  const dueAt = typeof b['dueAt'] === 'string' && b['dueAt'] !== '' ? b['dueAt'] : undefined;
  try {
    const result = await admin.createTask({ projectId, title, assignee, priority, dueAt });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.created', result.id ?? 'inconnu', {
        projectId,
        title,
        assignee: assignee ?? null,
        priority: priority ?? null,
        dueAt: dueAt ?? null,
      });
    } else {
      await ctx.auditRefused('company.task.created', title, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.created', title, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/company/task-status` -- exactly `aziz task status`'s
 * transition, CAS-guarded by `Company.updateTaskStatus`. A refused
 * transition (illegal move, or a `CompanyConflictError` racing a
 * concurrent one) is a clean `ok:false` with the task's current status,
 * never a 500.
 */
export async function handleSetTaskStatus(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const taskId = typeof b['taskId'] === 'string' ? b['taskId'] : undefined;
  const status = typeof b['status'] === 'string' ? b['status'] : undefined;
  if (taskId === undefined || taskId.trim() === '' || status === undefined) {
    await ctx.auditRefused('company.task.status', 'inconnu', 'taskId et status requis');
    writeJson(res, 400, { error: 'taskId et status requis' });
    return;
  }
  try {
    const result = await admin.setTaskStatus({ taskId, status });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.status', taskId, { status: result.status });
    } else {
      await ctx.auditRefused('company.task.status', taskId, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.status', taskId, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/company/task-assign` -- exactly `aziz task assign`'s
 * path. `admin.assignTask` itself refuses an `agent` that does not exist
 * under `$AZIZ_HOME/agents`.
 */
export async function handleAssignTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const taskId = typeof b['taskId'] === 'string' ? b['taskId'] : undefined;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (taskId === undefined || taskId.trim() === '' || agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('company.task.assigned', 'inconnu', 'taskId et agent requis');
    writeJson(res, 400, { error: 'taskId et agent requis' });
    return;
  }
  try {
    const result = await admin.assignTask({ taskId, agent });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.assigned', taskId, { agent });
    } else {
      await ctx.auditRefused('company.task.assigned', taskId, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.assigned', taskId, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/task-priority` -- `Company.setTaskPriority`. */
export async function handleSetTaskPriority(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const taskId = typeof b['taskId'] === 'string' ? b['taskId'] : undefined;
  const priority = typeof b['priority'] === 'number' ? b['priority'] : undefined;
  if (taskId === undefined || taskId.trim() === '' || priority === undefined) {
    await ctx.auditRefused('company.task.priority', 'inconnu', 'taskId et priority requis');
    writeJson(res, 400, { error: 'taskId et priority requis' });
    return;
  }
  try {
    const result = await admin.setTaskPriority({ taskId, priority });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.priority', taskId, { priority });
    } else {
      await ctx.auditRefused('company.task.priority', taskId, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.priority', taskId, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/company/task-note` -- exactly `Company.addTaskNote`.
 * The audit entry NEVER carries the full note text (M3's "governance
 * metadata only" rule): truncated to 120 chars, same cap the plan calls
 * for.
 */
export async function handleAddTaskNote(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const taskId = typeof b['taskId'] === 'string' ? b['taskId'] : undefined;
  const note = typeof b['note'] === 'string' ? b['note'] : undefined;
  if (taskId === undefined || taskId.trim() === '' || note === undefined || note.trim() === '') {
    await ctx.auditRefused('company.task.note', 'inconnu', 'taskId et note requis');
    writeJson(res, 400, { error: 'taskId et note requis' });
    return;
  }
  const preview = note.length > 120 ? `${note.slice(0, 120)}...` : note;
  try {
    const result = await admin.addTaskNote({ taskId, note });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.note', taskId, { note: preview });
    } else {
      await ctx.auditRefused('company.task.note', taskId, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.note', taskId, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/goal-update` -- exactly `aziz goal edit`'s path. */
export async function handleUpdateGoal(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  const why = typeof b['why'] === 'string' ? b['why'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.goal.updated', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.updateGoal({ id, title, why });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.goal.updated', id, { title, why });
    } else {
      await ctx.auditRefused('company.goal.updated', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.goal.updated', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/project-update` -- exactly `aziz project edit`'s path. */
export async function handleUpdateProject(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.project.updated', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.updateProject({ id, title });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.project.updated', id, { title });
    } else {
      await ctx.auditRefused('company.project.updated', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.project.updated', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/task-update` -- exactly `aziz task edit`'s path. */
export async function handleUpdateTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const title = typeof b['title'] === 'string' ? b['title'] : undefined;
  const description = typeof b['description'] === 'string' ? b['description'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.task.updated', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.updateTask({ id, title, description });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.updated', id, { title, description });
    } else {
      await ctx.auditRefused('company.task.updated', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.updated', id, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/company/goal-cancel` -- exactly `aziz goal cancel`'s
 * path: the product's only "delete" for a goal. Cascades to its open
 * projects and tasks server-side (`Company.cancelGoal`); this handler only
 * relays the outcome and audits it.
 */
export async function handleCancelGoal(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const reason = typeof b['reason'] === 'string' ? b['reason'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.goal.cancelled', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.cancelGoal({ id, reason });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.goal.cancelled', id, { reason: reason ?? null });
    } else {
      await ctx.auditRefused('company.goal.cancelled', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.goal.cancelled', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/project-cancel` -- exactly `aziz project cancel`'s path. */
export async function handleCancelProject(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const reason = typeof b['reason'] === 'string' ? b['reason'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.project.cancelled', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.cancelProject({ id, reason });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.project.cancelled', id, { reason: reason ?? null });
    } else {
      await ctx.auditRefused('company.project.cancelled', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.project.cancelled', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/task-cancel` -- exactly `aziz task cancel`'s path. */
export async function handleCancelTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const reason = typeof b['reason'] === 'string' ? b['reason'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.task.cancelled', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.cancelTask({ id, reason });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.cancelled', id, { reason: reason ?? null });
    } else {
      await ctx.auditRefused('company.task.cancelled', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.cancelled', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/goal-reopen` -- exactly `aziz goal reopen`'s path. */
export async function handleReopenGoal(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.goal.reopened', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.reopenGoal({ id });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.goal.reopened', id, {});
    } else {
      await ctx.auditRefused('company.goal.reopened', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.goal.reopened', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/project-reopen` -- exactly `aziz project reopen`'s path. */
export async function handleReopenProject(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.project.reopened', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.reopenProject({ id });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.project.reopened', id, {});
    } else {
      await ctx.auditRefused('company.project.reopened', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.project.reopened', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/company/task-reopen` -- exactly `aziz task reopen`'s path. */
export async function handleReopenTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  if (id === undefined || id.trim() === '') {
    await ctx.auditRefused('company.task.reopened', 'inconnu', 'id requis');
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.reopenTask({ id });
    if (result.ok) {
      await ctx.auditAdmin('admin.company.task.reopened', id, {});
    } else {
      await ctx.auditRefused('company.task.reopened', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('company.task.reopened', id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `GET /api/admin/company/task?id=` -- exactly `aziz task show`'s path. Never journaled: a read. */
export async function handleGetTask(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { url, res } = ctx;
  const id = url.searchParams.get('id');
  if (id === null || id.trim() === '') {
    writeJson(res, 400, { error: 'id requis' });
    return;
  }
  try {
    const result = await admin.getTask(id);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}
