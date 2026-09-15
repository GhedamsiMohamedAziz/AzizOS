/**
 * The routes lot « Tâches ++ » adds to the dashboard: deadlines, dependencies,
 * and the per-project timeline.
 *
 * They live in their own module rather than in `dashboard-server.ts` for the
 * ordinary reason: that file is already ~8 800 lines and several lots edit it
 * at once. {@link routeCompanyPlus} is called from the router with the
 * segments it already computed, returns `true` when it handled the request and
 * `false` when it did not, and touches nothing else -- authentication,
 * authorization (`requiredRole` scores `GET` as `viewer` and the three `POST`s
 * as `operator`) and the audit trail all still happen in the server, before
 * and around it.
 *
 * `GET /api/company/timeline` reads `company.sqlite` exactly the way
 * `buildCompanyOverview` does -- read-only connection, `PRAGMA query_only`, a
 * bad read collapsing to an empty-but-`available` payload -- because it is the
 * same file, read by the same process, under the same "the dashboard never
 * writes to a database it does not own" rule.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  AdminActions,
  AdminSetTaskDueParams,
  AdminTaskDependencyParams,
} from './admin-actions.js';
import { readJsonBody, writeJson } from './server/http.js';
import {
  isReadOverloadError,
  type DepRow,
  type ProjectRow,
  type ReadStore,
  type TimelineTaskRow,
} from './server/read-store.js';

/** One task on the timeline, in the wire shape the SVG view consumes. */
export interface CompanyTimelineTask {
  id: string;
  projectId: string;
  title: string;
  status: string;
  assignee: string | null;
  priority: number;
  /** Left edge of the bar. */
  createdAt: string;
  /** Deadline, or `null` when the task has none. */
  dueAt: string | null;
  /**
   * Right edge of the bar for a FINISHED task (`updated_at` at the moment it
   * settled). `null` while the task is still open -- the view then draws to
   * the deadline, or to today.
   */
  endedAt: string | null;
}

/** One `blocked_by` edge, drawn as an arrow between two bars. */
export interface CompanyTimelineDependency {
  taskId: string;
  blockedBy: string;
}

/** `GET /api/company/timeline[?project=]`. */
export interface CompanyTimelineApiResponse {
  /** `false` when `$AZIZ_HOME` has no `company.sqlite` at all. */
  available: boolean;
  /** The project this payload covers, or `null` for every project. */
  project: string | null;
  projects: Array<{ id: string; title: string; goalId: string }>;
  tasks: CompanyTimelineTask[];
  dependencies: CompanyTimelineDependency[];
  /** The server's "now", so the today marker does not depend on the browser's clock. */
  now: string;
}

/**
 * How many tasks one timeline payload carries.
 *
 * A timeline is a picture, and a picture of two thousand bars is not one. The
 * cap is applied by `created_at DESC` and then re-sorted ascending, so what a
 * project shows is its most recent work -- the part an operator is looking at
 * a timeline to reason about.
 */
export const COMPANY_TIMELINE_TASK_LIMIT = 300;

/** Statuses a task is finished in -- its bar stops at `updated_at`. */
const SETTLED = new Set(['done', 'cancelled']);

/**
 * Build the timeline payload for `project` (or the whole company when it is
 * `null`). Exported so the suite can drive it against a real `company.sqlite`
 * with no HTTP in the way.
 */
export async function buildCompanyTimeline(
  reads: ReadStore,
  project: string | null,
  now: Date,
): Promise<CompanyTimelineApiResponse> {
  const empty: CompanyTimelineApiResponse = {
    available: false,
    project,
    projects: [],
    tasks: [],
    dependencies: [],
    now: now.toISOString(),
  };

  let projectRows: ProjectRow[];
  let taskRows: TimelineTaskRow[];
  let depRows: DepRow[];
  try {
    const read = await reads.companyTimeline({ project, limit: COMPANY_TIMELINE_TASK_LIMIT });
    if (!read.available) return empty;
    projectRows = read.projects;
    taskRows = read.tasks;
    // Seulement les arêtes ENTRE les barres réellement dessinées : une flèche
    // vers une tâche que la charge utile ne porte pas serait une flèche vers
    // nulle part. Le filtre reste ici parce qu'il dépend de ce que la frise a
    // décidé de dessiner, pas de ce que la base contient.
    const drawn = new Set(taskRows.map((row) => row.id));
    depRows = read.deps.filter((row) => drawn.has(row.task_id) && drawn.has(row.blocked_by));
  } catch (error) {
    // `buildCompanyTimeline` avalait TOUTE erreur, « occupee » comprise, et
    // rendait « disponible mais vide » : sur une base tenue par un ecrivain,
    // la frise affichait donc une compagnie vide au lieu de laisser l'UI
    // reessayer. C'est la seule des cinq lectures qui divergeait ; elle rejoint
    // les quatre autres.
    if (isReadOverloadError(error)) throw error;
    return { ...empty, available: true };
  }

  return {
    available: true,
    project,
    projects: projectRows.map((row) => ({ id: row.id, goalId: row.goal_id, title: row.title })),
    tasks: taskRows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      status: row.status,
      assignee: row.assignee,
      priority: row.priority,
      createdAt: row.created_at,
      dueAt: row.due_at ?? null,
      endedAt: SETTLED.has(row.status) ? row.updated_at : null,
    })),
    dependencies: depRows.map((row) => ({ taskId: row.task_id, blockedBy: row.blocked_by })),
    now: now.toISOString(),
  };
}

/** What the server hands this module so a handler can audit like every other one. */
export interface CompanyPlusContext {
  azizHome: string;
  /** Les lectures `company.sqlite`, hors de la boucle d'événements (`server/read-store.ts`). */
  reads: ReadStore;
  /** `undefined` when the dashboard runs without admin actions -- the mutations then 404. */
  admin: AdminActions | undefined;
  auditAdmin: (action: string, target: string, details: Record<string, unknown>) => Promise<void>;
  auditRefused: (action: string, target: string, reason: string) => Promise<void>;
  now: () => Date;
}

/** The three mutations this module owns, by their last path segment. */
const MUTATION_ACTIONS = new Set(['task-due', 'task-block', 'task-unblock']);

/**
 * Whether `segments` addresses one of this lot's routes -- SYNCHRONOUS, and
 * the only thing the server's router calls on the hot path.
 *
 * WHY IT IS NOT SIMPLY `await routeCompanyPlus(...)`: awaiting an async
 * function for EVERY request inserts a microtask hop before every other
 * handler in `dashboard-server.ts`, and that file documents (with a "found
 * live" note on `auditRefused`) that a `GET`/`DELETE` carrying a body plus a
 * slow handler trips Node's own bad-request handling on the underlying
 * socket. It does: adding the unconditional await turned three `405`s into
 * `400`s in `dashboard-server.test.ts`. A synchronous match costs nothing and
 * keeps every route this module does not own on exactly the timing it had.
 */
export function matchesCompanyPlus(segments: readonly string[], method: string): boolean {
  if (segments[0] !== 'api') return false;
  if (
    method === 'GET' &&
    segments.length === 3 &&
    segments[1] === 'company' &&
    (segments[2] === 'timeline' || segments[2] === 'report-weekly')
  ) {
    return true;
  }
  return (
    segments.length === 4 &&
    segments[1] === 'admin' &&
    segments[2] === 'company' &&
    MUTATION_ACTIONS.has(segments[3] ?? '')
  );
}

/** `body[key]` when it is a non-empty string, else `undefined`. */
function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * Dispatch the lot's routes. Returns `false` -- having written nothing -- when
 * the request is not one of them, so the caller carries on with its own table.
 */
export async function routeCompanyPlus(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  segments: readonly string[],
  ctx: CompanyPlusContext,
): Promise<boolean> {
  if (
    req.method === 'GET' &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'company' &&
    segments[2] === 'timeline'
  ) {
    const project = url.searchParams.get('project');
    writeJson(
      res,
      200,
      await buildCompanyTimeline(
        ctx.reads,
        project === null || project === '' ? null : project,
        ctx.now(),
      ),
    );
    return true;
  }

  // `GET /api/company/report-weekly` -- the week, read-only, scored `viewer`
  // by `requiredRole` like every other GET. It goes through `admin` only
  // because the aggregation lives in `@aziz/cli` (which imports this package,
  // so the arrow cannot be reversed), not because it is privileged.
  if (
    req.method === 'GET' &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'company' &&
    segments[2] === 'report-weekly'
  ) {
    if (ctx.admin === undefined) {
      writeJson(res, 404, { error: 'route inconnue' });
      return true;
    }
    try {
      writeJson(res, 200, await ctx.admin.weeklyReport());
    } catch (error) {
      writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (
    segments.length !== 4 ||
    segments[0] !== 'api' ||
    segments[1] !== 'admin' ||
    segments[2] !== 'company'
  ) {
    return false;
  }
  const action = segments[3] ?? '';
  if (action !== 'task-due' && action !== 'task-block' && action !== 'task-unblock') {
    return false;
  }
  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return true;
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return true;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return true;
  }
  const b = body as Record<string, unknown>;
  const taskId = stringField(b, 'taskId');
  if (taskId === undefined) {
    await ctx.auditRefused(`company.${action}`, 'inconnu', 'taskId requis');
    writeJson(res, 400, { error: 'taskId requis' });
    return true;
  }

  if (action === 'task-due') {
    // `dueAt: null` is the documented way to CLEAR a deadline, so an explicit
    // null is valid input and only a missing/mistyped field is a 400.
    const raw = b['dueAt'];
    if (raw !== null && typeof raw !== 'string') {
      await ctx.auditRefused('company.task.due', taskId, 'dueAt doit etre une chaine ou null');
      writeJson(res, 400, { error: 'dueAt doit etre une chaine ISO-8601 ou null' });
      return true;
    }
    const params: AdminSetTaskDueParams = { taskId, dueAt: raw };
    await runMutation(res, ctx, 'company.task.due', taskId, { dueAt: raw }, () =>
      (ctx.admin as AdminActions).setTaskDueAt(params),
    );
    return true;
  }

  const blockedBy = stringField(b, 'blockedBy');
  if (blockedBy === undefined) {
    await ctx.auditRefused(`company.${action}`, taskId, 'blockedBy requis');
    writeJson(res, 400, { error: 'blockedBy requis' });
    return true;
  }
  const params: AdminTaskDependencyParams = { taskId, blockedBy };
  const admin = ctx.admin;
  await runMutation(
    res,
    ctx,
    action === 'task-block' ? 'company.task.blocked_by' : 'company.task.unblocked_by',
    taskId,
    { blockedBy },
    () => (action === 'task-block' ? admin.blockTask(params) : admin.unblockTask(params)),
  );
  return true;
}

/**
 * The audit-and-answer shape every company mutation in `dashboard-server.ts`
 * already has: journal the success, journal the refusal with the reason the
 * engine produced, answer 400 on either a business refusal or a throw.
 */
async function runMutation(
  res: ServerResponse,
  ctx: CompanyPlusContext,
  auditAction: string,
  taskId: string,
  details: Record<string, unknown>,
  run: () => Promise<{ ok: boolean; error?: string | undefined }>,
): Promise<void> {
  try {
    const result = await run();
    if (result.ok) {
      await ctx.auditAdmin(`admin.${auditAction}`, taskId, details);
    } else {
      await ctx.auditRefused(auditAction, taskId, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused(auditAction, taskId, message);
    writeJson(res, 400, { error: message });
  }
}
