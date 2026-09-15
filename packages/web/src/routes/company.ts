/**
 * Domaine « compagnie » : le tableau (objectifs, projets, taches) et toutes
 * ses mutations.
 *
 * ```
 * GET  /api/company?include=cancelled,done   le tableau, lu dans company.sqlite
 * GET  /api/admin/company/task?id            le detail d'une tache
 * POST /api/admin/company/<action>           les 16 mutations de `aziz goal|project|task`
 * ```
 *
 * Les trois routes du lot « Taches ++ » (echeances, dependances, timeline)
 * vivent dans `routes-company-plus.ts` et sont deleguees ici : le predicat
 * `matchesCompanyPlus` est SYNCHRONE et l'`await` est a l'interieur de la
 * branche, exactement comme avant le decoupage.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { matchesCompanyPlus, routeCompanyPlus } from '../routes-company-plus.js';
import {
  handleAddTaskNote,
  handleAssignTask,
  handleCancelGoal,
  handleCancelProject,
  handleCancelTask,
  handleCreateGoal,
  handleCreateProject,
  handleCreateTask,
  handleGetTask,
  handleReopenGoal,
  handleReopenProject,
  handleReopenTask,
  handleSetTaskPriority,
  handleSetTaskStatus,
  handleUpdateGoal,
  handleUpdateProject,
  handleUpdateTask,
} from './company-mutations.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { writeJson } from '../server/http.js';
import {
  isReadOverloadError,
  type GoalRow,
  type ProjectRow,
  type ReadStore,
  type TaskRow,
} from '../server/read-store.js';

export const domain = 'company';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/company', role: 'viewer', handler: 'buildCompanyOverview' },
  {
    method: 'GET',
    path: '/api/company/timeline',
    role: 'viewer',
    handler: 'routeCompanyPlus',
  },
  {
    method: 'GET',
    path: '/api/company/report-weekly',
    role: 'viewer',
    handler: 'routeCompanyPlus',
  },
  {
    method: 'GET',
    path: '/api/admin/company/task',
    role: 'viewer',
    handler: 'handleGetTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task',
    role: 'operator',
    handler: 'handleCreateTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/goal',
    role: 'operator',
    handler: 'handleCreateGoal',
  },
  {
    method: 'POST',
    path: '/api/admin/company/project',
    role: 'operator',
    handler: 'handleCreateProject',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-status',
    role: 'operator',
    handler: 'handleSetTaskStatus',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-assign',
    role: 'operator',
    handler: 'handleAssignTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-priority',
    role: 'operator',
    handler: 'handleSetTaskPriority',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-note',
    role: 'operator',
    handler: 'handleAddTaskNote',
  },
  {
    method: 'POST',
    path: '/api/admin/company/goal-update',
    role: 'operator',
    handler: 'handleUpdateGoal',
  },
  {
    method: 'POST',
    path: '/api/admin/company/project-update',
    role: 'operator',
    handler: 'handleUpdateProject',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-update',
    role: 'operator',
    handler: 'handleUpdateTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/goal-cancel',
    role: 'operator',
    handler: 'handleCancelGoal',
  },
  {
    method: 'POST',
    path: '/api/admin/company/project-cancel',
    role: 'operator',
    handler: 'handleCancelProject',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-cancel',
    role: 'operator',
    handler: 'handleCancelTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/goal-reopen',
    role: 'operator',
    handler: 'handleReopenGoal',
  },
  {
    method: 'POST',
    path: '/api/admin/company/project-reopen',
    role: 'operator',
    handler: 'handleReopenProject',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-reopen',
    role: 'operator',
    handler: 'handleReopenTask',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-due',
    role: 'operator',
    handler: 'routeCompanyPlus',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-block',
    role: 'operator',
    handler: 'routeCompanyPlus',
  },
  {
    method: 'POST',
    path: '/api/admin/company/task-unblock',
    role: 'operator',
    handler: 'routeCompanyPlus',
  },
];

export interface CompanyApiResponse {
  available: boolean;
  /** `why` travels here too (not just via `getTask`'s ancestry) so a goal is editable without opening a task. */
  goals: Array<{ id: string; title: string; why: string; status: string }>;
  projects: Array<{ id: string; title: string; goalId: string; status: string }>;
  tasks: Array<{
    id: string;
    projectId: string;
    title: string;
    status: string;
    assignee: string | null;
    /** Scheduling weight, as stored by `Company` -- shown on the board's cards. */
    priority: number;
    updatedAt: string;
    /**
     * Deadline, ISO-8601, or `null` (lot « Tâches ++ » §1). The board reads it
     * for the « en retard » / « échéance dans 2 j » badge and for the
     * per-column ordering, so it travels with the board rather than behind the
     * admin detail route -- a viewer must see a late task without the right to
     * open an admin route.
     */
    dueAt: string | null;
    /**
     * The ids of the tasks this one is still waiting on (lot « Tâches ++ » §2),
     * empty when nothing blocks it. Same reasoning as `dueAt`: « bloquée par …
     * » belongs on the card, and the card is fed by this route.
     */
    blockedBy: string[];
  }>;
}

/** Statuses that count as "not finished" for the dashboard's task list. */
const OPEN_TASK_STATUSES = ['backlog', 'ready', 'in_progress', 'review', 'blocked'] as const;

/**
 * How many finished tasks `?include=done` returns, newest first.
 *
 * "Terminée" is unbounded over a company's lifetime, so it is the one column
 * that must never be fetched whole: the board shows the most recent 50, which
 * is what an operator scanning "what just landed" actually reads.
 */
const DONE_TASKS_LIMIT = 50;

/**
 * Reads `company.sqlite` the same way {@link buildCosts} does (read-only,
 * immutable connection URI, `PRAGMA query_only`, no `-wal`/`-shm`, a bad
 * read collapses to an empty-but-`available` result). Active goals, every
 * NON-CANCELLED project (so a task's project is always resolvable even if
 * its goal is no longer active), and every not-yet-finished task.
 *
 * `includeCancelled` is `?include=cancelled` on `GET /api/company` (lot
 * "modifier/annuler/rouvrir"): cancelled goals/projects/tasks are governance
 * clutter by default -- a cancelled item never shows on the live board -- but
 * the "Annulés" section in "Travail" needs to see them to offer a Reopen, so
 * it asks for this explicitly rather than the board silently growing a
 * "cancelled" column.
 */
export async function buildCompanyOverview(
  reads: ReadStore,
  includeCancelled: boolean,
  includeDone = false,
): Promise<CompanyApiResponse> {
  /** task id -> ids of the tasks still blocking it (lot « Tâches ++ » §2). */
  const blockedBy = new Map<string, string[]>();
  let goalRows: GoalRow[];
  let projectRows: ProjectRow[];
  let taskRows: TaskRow[];
  try {
    // Les quatre lectures partent en UNE opération nommée, donc sur une seule
    // connexion dans le worker : objectifs, projets, tâches et dépendances
    // viennent du même instantané, au lieu de pouvoir tomber de part et
    // d'autre d'une écriture concurrente.
    const read = await reads.companyOverview({
      openStatuses: OPEN_TASK_STATUSES,
      includeCancelled,
      includeDone,
      doneLimit: DONE_TASKS_LIMIT,
    });
    if (!read.available) return { available: false, goals: [], projects: [], tasks: [] };
    goalRows = read.goals;
    projectRows = read.projects;
    taskRows = read.tasks;
    for (const row of read.deps) {
      const current = blockedBy.get(row.task_id);
      if (current === undefined) blockedBy.set(row.task_id, [row.blocked_by]);
      else current.push(row.blocked_by);
    }
  } catch (error) {
    // Idem : une base occupee a des objectifs et des taches, une compagnie
    // vide n'en a pas. Le 503 laisse l'UI reessayer au lieu de mentir.
    if (isReadOverloadError(error)) throw error;
    return { available: true, goals: [], projects: [], tasks: [] };
  }
  return {
    available: true,
    goals: goalRows.map((g) => ({ id: g.id, title: g.title, why: g.why, status: g.status })),
    projects: projectRows.map((p) => ({
      id: p.id,
      goalId: p.goal_id,
      title: p.title,
      status: p.status,
    })),
    tasks: taskRows.map((t) => ({
      id: t.id,
      projectId: t.project_id,
      title: t.title,
      status: t.status,
      assignee: t.assignee,
      priority: t.priority,
      updatedAt: t.updated_at,
      // `?? null`: the column may not exist on an unmigrated database, and
      // `undefined` would drop the field from the JSON entirely.
      dueAt: t.due_at ?? null,
      blockedBy: blockedBy.get(t.id) ?? [],
    })),
  };
}

/**
 * `GET /api/setup-status` -- onboarding checklist for a fresh dashboard

/* ---- Dispatch ---- */

/** Les 16 mutations que ce module sert lui-meme, par leur dernier segment. */
const COMPANY_ACTIONS: readonly string[] = [
  'goal',
  'project',
  'task',
  'task-status',
  'task-assign',
  'task-priority',
  'task-note',
  'goal-update',
  'project-update',
  'task-update',
  'goal-cancel',
  'project-cancel',
  'task-cancel',
  'goal-reopen',
  'project-reopen',
  'task-reopen',
];

function isCompanyOverview(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'company';
}

function isAdminCompany(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'company' &&
    COMPANY_ACTIONS.includes(s[3] ?? '')
  );
}

export function matches(segments: readonly string[], method: string): boolean {
  return (
    isCompanyOverview(segments, method) ||
    matchesCompanyPlus(segments, method) ||
    isAdminCompany(segments)
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { req, res, url, segments, method } = ctx;

  if (isCompanyOverview(segments, method)) {
    // `?include=` takes a comma-separated set (`cancelled`, `done`), so the
    // "Annulés" section and the "Terminées" column can each ask for exactly
    // the extra rows they render without pulling the other's.
    const include = new Set((url.searchParams.get('include') ?? '').split(','));
    writeJson(
      res,
      200,
      await buildCompanyOverview(ctx.reads, include.has('cancelled'), include.has('done')),
    );
    return;
  }

  // Lot « Tâches ++ » : échéances, dépendances et timeline. Their handlers
  // live in `routes-company-plus.ts`; everything around them --
  // authentication, `requiredRole`, the audit trail -- is unchanged and still
  // happens before this module is reached.
  if (matchesCompanyPlus(segments, method)) {
    await routeCompanyPlus(req, res, url, segments, {
      azizHome: ctx.azizHome,
      reads: ctx.reads,
      admin: ctx.admin,
      auditAdmin: (action, target, details) => ctx.auditAdmin(action, target, details),
      auditRefused: (action, target, reason) => ctx.auditRefused(action, target, reason),
      now: () => new Date(),
    });
    return;
  }

  // ---- Admin routes: Company OS mutations (lot G, "Travail" page). ----
  const action = segments[3] ?? '';
  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }

  // `task` is the one action that answers a GET too: `aziz task show`.
  if (action === 'task') {
    if (method === 'GET') {
      await handleGetTask(ctx, ctx.admin);
      return;
    }
    if (method === 'POST') {
      await handleCreateTask(ctx, ctx.admin);
      return;
    }
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }

  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await COMPANY_HANDLERS[action]!(ctx, ctx.admin);
}

/** L'action du chemin -> son gestionnaire. Meme table que l'ancienne chaine de `if`. */
const COMPANY_HANDLERS: Record<
  string,
  (ctx: RouteContext, admin: NonNullable<RouteContext['admin']>) => Promise<void>
> = {
  goal: handleCreateGoal,
  project: handleCreateProject,
  'task-status': handleSetTaskStatus,
  'task-assign': handleAssignTask,
  'task-priority': handleSetTaskPriority,
  'task-note': handleAddTaskNote,
  'goal-update': handleUpdateGoal,
  'project-update': handleUpdateProject,
  'task-update': handleUpdateTask,
  'goal-cancel': handleCancelGoal,
  'project-cancel': handleCancelProject,
  'task-cancel': handleCancelTask,
  'goal-reopen': handleReopenGoal,
  'project-reopen': handleReopenProject,
  'task-reopen': handleReopenTask,
};
