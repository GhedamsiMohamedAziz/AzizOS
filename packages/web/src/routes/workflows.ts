/**
 * Domaine « workflows » : les lectures du sous-systeme et ses mutations.
 *
 * ```
 * GET  /api/workflows                                la liste
 * GET  /api/workflows/upcoming?hours                 les prochains passages
 * GET  /api/workflows/examples                       les exemples du depot
 * GET  /api/workflows/runs?name&status&limit&offset&since
 * GET  /api/workflows/runs/<id>                      le run et ses etapes
 * GET  /api/workflows/runs/<id>/events?limit         le journal du moteur
 * GET  /api/workflows/<name>                         la definition
 * GET  /api/workflows/<name>/history[/<at>[/diff]]   les versions archivees
 * POST /api/admin/workflows/<action>                 run, cancel, retry, enable,
 *                                                    disable, validate, draft,
 *                                                    dry-run, save, import-example,
 *                                                    restore
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type {
  AdminWorkflowDefinition,
  AdminWorkflowDefinitionSummary,
  AdminWorkflowRunFilter,
} from '../admin-actions.js';
import { roleAllows } from '../server/auth.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { readJsonBody, stringMap, writeJson } from '../server/http.js';

export const domain = 'workflows';

/**
 * Widest « prochains passages » window one call may ask for, in hours
 * (30 days). The card asks for 168; the cap is what stops a client from
 * making the server enumerate a year of cron occurrences.
 */
const MAX_UPCOMING_HOURS = 24 * 30;

/** Most journal lines one run's timeline may carry. */
const MAX_RUN_EVENTS = 500;

/**
 * The only shape a workflow name may take in a URL (threat model H2).
 *
 * Spelled here rather than imported: `packages/web` deliberately does not
 * depend on `@aziz/workflows` (ADR-0010 §21), and this is the OUTER of two
 * independent checks — the registry re-validates the same shape before it
 * builds a path. A superset of the definition schema's own
 * `AGENT_NAME_PATTERN`, so no legal definition is unreachable.
 */
const WORKFLOW_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

/**
 * Strip a workflow definition down to what a `viewer` may see (threat model
 * M17): the DAG, the schedule and the identity of things — never a line
 * anybody wrote. See {@link AdminWorkflowDefinitionSummary}.
 */
function summariseDefinition(definition: AdminWorkflowDefinition): AdminWorkflowDefinitionSummary {
  const parsed = definition.validation.parsed;
  return {
    name: definition.name,
    hash: definition.hash,
    valid: definition.validation.ok,
    versionCount: definition.versionCount,
    description: parsed?.description ?? null,
    version: parsed?.version ?? null,
    enabled: parsed?.enabled ?? null,
    timezone: parsed?.timezone ?? null,
    budgetUsd: parsed?.budgetUsd ?? null,
    triggers: parsed?.triggers ?? [],
    steps: (parsed?.steps ?? []).map((step) => ({
      id: step.id,
      type: step.type,
      agent: step.agent,
      needs: step.needs,
    })),
    order: parsed?.order ?? [],
  };
}

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/workflows', role: 'viewer', handler: 'routeWorkflows' },
  { method: 'GET', path: '/api/workflows/upcoming', role: 'viewer', handler: 'routeWorkflows' },
  { method: 'GET', path: '/api/workflows/examples', role: 'viewer', handler: 'routeWorkflows' },
  { method: 'GET', path: '/api/workflows/runs', role: 'viewer', handler: 'routeWorkflows' },
  { method: 'GET', path: '/api/workflows/runs/<id>', role: 'viewer', handler: 'routeWorkflows' },
  {
    method: 'GET',
    path: '/api/workflows/runs/<id>/events',
    role: 'viewer',
    handler: 'routeWorkflows',
  },
  { method: 'GET', path: '/api/workflows/<name>', role: 'viewer', handler: 'routeWorkflows' },
  {
    method: 'GET',
    path: '/api/workflows/<name>/history',
    role: 'viewer',
    handler: 'routeWorkflows',
  },
  {
    method: 'GET',
    path: '/api/workflows/<name>/history/<at>',
    role: 'viewer',
    handler: 'routeWorkflows',
  },
  {
    method: 'GET',
    path: '/api/workflows/<name>/history/<at>/diff',
    role: 'viewer',
    handler: 'routeWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/run',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/cancel',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/retry',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/validate',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/draft',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/dry-run',
    role: 'operator',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/enable',
    role: 'admin',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/disable',
    role: 'admin',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/save',
    role: 'admin',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/import-example',
    role: 'admin',
    handler: 'routeAdminWorkflows',
  },
  {
    method: 'POST',
    path: '/api/admin/workflows/restore',
    role: 'admin',
    handler: 'routeAdminWorkflows',
  },
];

/* ---- Dispatch ---- */

function isRead(s: readonly string[]): boolean {
  return s[0] === 'api' && s[1] === 'workflows';
}

function isAdmin(s: readonly string[]): boolean {
  return s.length === 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'workflows';
}

export function matches(segments: readonly string[]): boolean {
  return isRead(segments) || isAdmin(segments);
}

export function handle(ctx: RouteContext): Promise<void> {
  // Workflows (lot 2). Reads are `viewer+` through `requiredRole`; the
  // mutations live under `/api/admin/workflows/*`.
  if (isRead(ctx.segments)) return routeWorkflows(ctx, ctx.segments);
  return routeAdminWorkflows(ctx, ctx.segments[3] ?? '');
}

/**
 * Every READ of the workflow subsystem, `viewer+`:
 *
 * ```
 * /api/workflows                              la liste
 * /api/workflows/upcoming?hours=              les prochains passages
 * /api/workflows/examples                     les exemples du dépôt
 * /api/workflows/runs?name&status&limit&offset&since
 * /api/workflows/runs/<id>                    le run et ses étapes
 * /api/workflows/runs/<id>/events?limit=      le journal du moteur, filtré
 * /api/workflows/<name>                       la définition (YAML + parsée)
 * /api/workflows/<name>/history               les versions archivées
 * /api/workflows/<name>/history/<instant>     une version
 * /api/workflows/<name>/history/<instant>/diff  contre la version courante
 * ```
 *
 * `upcoming`, `examples` and `runs` are matched BEFORE `<name>`: they are
 * reserved words in this namespace, and a workflow cannot be called any of
 * them without shadowing a route (`AGENT_NAME_PATTERN` would allow it, so
 * the order here is what actually decides).
 *
 * A step's outcome, its cost and — since lot 4 — its structured OUTPUT are
 * served; its prompt and a task's description are not. That is the same
 * line the engine's own journal draws (plan lot 2, point 6).
 *
 * TWO THINGS CHANGED ON 2026-09-09 (threat model H2 and M17):
 *
 * - **The name is validated at the edge.** It used to be percent-decoded
 *   AFTER the path was split and then concatenated into a file path, so
 *   `GET /api/workflows/..%2Fagents%2Fleo%2Fagent` — with a `viewer` token —
 *   read any `.yaml` the process could open, `agent.yaml` included (policy,
 *   `allow_users`, `allow_senders`, channel ids). The registry now refuses
 *   such a name too; this check is the outer of the two, and it answers
 *   `400` rather than letting a filesystem error decide the status code.
 * - **`viewer` no longer receives the raw YAML.** ADR-0010 §21 says reads
 *   serve "ids, statuts, coûts et durées — jamais le texte d'une étape", and
 *   a definition carries prompts, notify addresses, channel ids and approval
 *   targets. `viewer` gets a summary; the source needs `operator+` — the
 *   same role that may already *run* the thing, and the lowest role for
 *   which reading what it triggers is not extra privilege.
 */
async function routeWorkflows(ctx: RouteContext, segments: string[]): Promise<void> {
  const { req, res, url, principal } = ctx;
  const admin = ctx.admin;
  if (admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (req.method !== 'GET') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  /** A method the injected implementation predates: a 404, never a crash. */
  const unavailable = (): void => {
    writeJson(res, 404, { error: 'workflows indisponibles' });
  };
  /** One path segment, percent-decoded (a version id carries `:` and `.`). */
  const segment = (index: number): string => {
    try {
      return decodeURIComponent(segments[index] ?? '');
    } catch {
      return segments[index] ?? '';
    }
  };

  if (segments.length === 2) {
    if (admin.listWorkflows === undefined) return unavailable();
    writeJson(res, 200, await admin.listWorkflows());
    return;
  }

  if (segments.length === 3 && segments[2] === 'upcoming') {
    if (admin.upcomingWorkflowRuns === undefined) return unavailable();
    const hours = Number.parseInt(url.searchParams.get('hours') ?? '', 10);
    writeJson(
      res,
      200,
      await admin.upcomingWorkflowRuns(
        Number.isFinite(hours) && hours > 0 ? Math.min(hours, MAX_UPCOMING_HOURS) : 168,
      ),
    );
    return;
  }

  if (segments.length === 3 && segments[2] === 'examples') {
    if (admin.listWorkflowExamples === undefined) return unavailable();
    writeJson(res, 200, await admin.listWorkflowExamples());
    return;
  }

  if (segments.length === 3 && segments[2] === 'runs') {
    if (admin.listWorkflowRuns === undefined) return unavailable();
    const filter: AdminWorkflowRunFilter = {};
    const name = url.searchParams.get('name');
    const status = url.searchParams.get('status');
    const since = url.searchParams.get('since');
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    const offset = Number.parseInt(url.searchParams.get('offset') ?? '', 10);
    if (name !== null && name !== '') filter.name = name;
    if (status !== null && status !== '') filter.status = status;
    // A `since` that does not parse is DROPPED, not passed through: a typo
    // would otherwise become a lexical bound that silently hides everything,
    // which an operator reads as "there are no runs".
    if (since !== null && since !== '' && Number.isFinite(Date.parse(since))) {
      filter.since = since;
    }
    if (Number.isFinite(limit) && limit > 0) filter.limit = Math.min(limit, 200);
    if (Number.isFinite(offset) && offset >= 0) filter.offset = offset;
    writeJson(res, 200, await admin.listWorkflowRuns(filter));
    return;
  }

  if (segments.length === 4 && segments[2] === 'runs') {
    if (admin.getWorkflowRun === undefined) return unavailable();
    const detail = await admin.getWorkflowRun(segment(3));
    if (detail === null) {
      writeJson(res, 404, { error: 'run inconnu' });
      return;
    }
    writeJson(res, 200, detail);
    return;
  }

  if (segments.length === 5 && segments[2] === 'runs' && segments[4] === 'events') {
    if (admin.listWorkflowRunEvents === undefined) return unavailable();
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    writeJson(
      res,
      200,
      await admin.listWorkflowRunEvents(
        segment(3),
        Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_RUN_EVENTS) : 200,
      ),
    );
    return;
  }

  // Everything below addresses ONE definition by name. H2: validate it HERE,
  // before it is handed to anything that turns it into a path.
  const name = segment(2);
  if (!WORKFLOW_NAME_PATTERN.test(name)) {
    writeJson(res, 400, { error: 'nom de workflow invalide' });
    return;
  }

  if (segments.length === 3) {
    if (admin.getWorkflowDefinition === undefined) return unavailable();
    const definition = await admin.getWorkflowDefinition(name);
    if (definition === null) {
      writeJson(res, 404, { error: `workflow inconnu : ${name}` });
      return;
    }
    writeJson(
      res,
      200,
      roleAllows(principal.role, 'operator') ? definition : summariseDefinition(definition),
    );
    return;
  }

  if (segments.length === 4 && segments[3] === 'history') {
    if (admin.listWorkflowVersions === undefined) return unavailable();
    writeJson(res, 200, await admin.listWorkflowVersions(name));
    return;
  }

  if (segments.length === 5 && segments[3] === 'history') {
    if (admin.getWorkflowVersion === undefined) return unavailable();
    // M17: an archived version IS the source, so it follows the same rule as
    // the current one — `operator+`, never `viewer`.
    if (!roleAllows(principal.role, 'operator')) {
      writeJson(res, 403, { error: 'role insuffisant' });
      return;
    }
    const version = await admin.getWorkflowVersion(name, segment(4));
    if (version === null) {
      writeJson(res, 404, { error: 'version inconnue' });
      return;
    }
    writeJson(res, 200, version);
    return;
  }

  if (segments.length === 6 && segments[3] === 'history' && segments[5] === 'diff') {
    if (admin.diffWorkflowVersion === undefined) return unavailable();
    // A diff is made of source lines: same rule as the source itself.
    if (!roleAllows(principal.role, 'operator')) {
      writeJson(res, 403, { error: 'role insuffisant' });
      return;
    }
    const diff = await admin.diffWorkflowVersion(name, segment(4));
    if (diff === null) {
      writeJson(res, 404, { error: 'version inconnue' });
      return;
    }
    writeJson(res, 200, diff);
    return;
  }

  writeJson(res, 404, { error: 'route inconnue' });
}

/**
 * `POST /api/admin/workflows/{run,cancel,retry,enable,disable,validate,
 * dry-run,draft,save,import-example,restore}`.
 *
 * `run`/`cancel`/`retry`, and the three non-mutating helpers `validate`,
 * `dry-run` and `draft`, are `operator+`; everything that CHANGES a definition —
 * `enable`, `disable`, `save`, `import-example`, `restore` — is `admin`
 * through {@link ADMIN_ONLY_PATHS}. The role is already enforced before
 * dispatch — this method only validates the body and audits the outcome.
 *
 * WHAT THE AUDIT RECORDS OF A SAVE: the name, the resulting version and the
 * SHA-256 of the bytes written. Never the YAML itself (plan lot 4, point 1):
 * `admin-audit.ndjson` is read by anyone who may read the audit, a
 * definition carries prompts and mail addresses, and a hash answers "is
 * this the version I reviewed?" without reproducing any of it.
 */
async function routeAdminWorkflows(ctx: RouteContext, action: string): Promise<void> {
  const { req, res, principal } = ctx;
  const admin = ctx.admin;
  if (admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof b[key] === 'string' && b[key].trim() !== '' ? b[key].trim() : undefined;

  const refuse = async (reason: string): Promise<void> => {
    await ctx.auditRefused(
      `workflow.${action}`,
      text('name') ?? text('runId') ?? 'inconnu',
      reason,
    );
    writeJson(res, 400, { error: reason });
  };

  try {
    switch (action) {
      case 'run': {
        const name = text('name');
        if (name === undefined) return await refuse('name requis');
        if (admin.runWorkflow === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.runWorkflow({
          name,
          vars: stringMap(b['vars']),
          actor: principal.name,
        });
        if (!result.ok) return await refuse(result.error ?? 'echec');
        await ctx.auditAdmin('admin.workflow.run', name, { run: result.runId ?? null });
        writeJson(res, 200, result);
        return;
      }
      case 'cancel': {
        const runId = text('runId');
        if (runId === undefined) return await refuse('runId requis');
        if (admin.cancelWorkflowRun === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.cancelWorkflowRun(runId, principal.name);
        if (!result.ok) return await refuse(result.error ?? 'echec');
        await ctx.auditAdmin('admin.workflow.cancel', runId, {});
        writeJson(res, 200, result);
        return;
      }
      case 'retry': {
        const runId = text('runId');
        const stepId = text('stepId');
        if (runId === undefined || stepId === undefined) {
          return await refuse('runId et stepId requis');
        }
        if (admin.retryWorkflowStep === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.retryWorkflowStep({
          runId,
          stepId,
          force: b['force'] === true,
        });
        if (!result.ok) return await refuse(result.error ?? 'echec');
        await ctx.auditAdmin('admin.workflow.retry', runId, { step: stepId });
        writeJson(res, 200, result);
        return;
      }
      case 'enable':
      case 'disable': {
        const name = text('name');
        if (name === undefined) return await refuse('name requis');
        if (admin.setWorkflowEnabled === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.setWorkflowEnabled(name, action === 'enable');
        if (!result.ok) return await refuse(result.error ?? 'echec');
        await ctx.auditAdmin(`admin.workflow.${action}`, name, {});
        writeJson(res, 200, result);
        return;
      }

      /* ---- Lot 4 ---- */

      case 'validate': {
        // Not a mutation and deliberately NOT audited: it writes nothing,
        // and the editor calls it on every keystroke (debounced). An audit
        // line per keystroke would drown the trail that matters.
        const yaml = typeof b['yaml'] === 'string' ? b['yaml'] : undefined;
        if (yaml === undefined) return await refuse('yaml requis');
        if (admin.validateWorkflowYaml === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        writeJson(res, 200, await admin.validateWorkflowYaml(yaml));
        return;
      }
      case 'draft': {
        // `operator+`: describing a workflow creates nothing. Installing the
        // result is `save`, which is admin.
        //
        // WHAT THE AUDIT KEEPS: the agent, the LENGTH of the description and
        // whether it worked — never the description itself. An operator's
        // sentence carries names, addresses and intentions, and
        // `admin-audit.ndjson` is readable by anyone who may read the audit.
        const prompt = typeof b['prompt'] === 'string' ? b['prompt'] : undefined;
        if (prompt === undefined || prompt.trim() === '') {
          return await refuse('prompt requis');
        }
        if (admin.draftWorkflow === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const asked = text('agent');
        const result = await admin.draftWorkflow({
          prompt,
          ...(asked === undefined ? {} : { agent: asked }),
          ...(typeof b['previousYaml'] === 'string' ? { previousYaml: b['previousYaml'] } : {}),
          ...(typeof b['complement'] === 'string' ? { complement: b['complement'] } : {}),
        });
        await ctx.auditAdmin('admin.workflows.draft', result.agent ?? asked ?? 'auto', {
          promptLength: prompt.length,
          ok: result.ok,
          valid: result.validation?.ok ?? null,
          retried: result.retried ?? false,
        });
        if (!result.ok) {
          const status =
            result.reason === 'indisponible' ? 503 : result.reason === 'delai' ? 504 : 400;
          writeJson(res, status, { error: result.error ?? 'echec', ...result });
          return;
        }
        writeJson(res, 200, result);
        return;
      }
      case 'dry-run': {
        const name = text('name');
        if (name === undefined) return await refuse('name requis');
        if (admin.dryRunWorkflow === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.dryRunWorkflow(name, stringMap(b['vars']));
        if (!result.ok) return await refuse(result.error ?? 'echec');
        writeJson(res, 200, result);
        return;
      }
      case 'save': {
        const name = text('name');
        const yaml = typeof b['yaml'] === 'string' ? b['yaml'] : undefined;
        if (name === undefined || yaml === undefined) {
          return await refuse('name et yaml requis');
        }
        if (admin.saveWorkflow === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.saveWorkflow({ name, yaml });
        if (!result.ok) {
          await ctx.auditRefused('workflow.save', name, result.error ?? 'definition invalide');
          // 400 WITH the per-field issues: the editor lists them next to the
          // path they belong to, which is the whole point of `WorkflowIssue`.
          writeJson(res, 400, {
            error: result.error ?? 'definition invalide',
            issues: result.issues ?? [],
          });
          return;
        }
        await ctx.auditAdmin('admin.workflow.save', name, {
          version: result.version ?? null,
          hash: result.hash ?? null,
        });
        writeJson(res, 200, result);
        return;
      }
      case 'import-example': {
        const file = text('file');
        if (file === undefined) return await refuse('file requis');
        if (admin.importWorkflowExample === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.importWorkflowExample(file);
        if (!result.ok) return await refuse(result.error ?? 'echec');
        await ctx.auditAdmin('admin.workflow.import', result.name ?? file, {
          example: file,
          version: result.version ?? null,
          hash: result.hash ?? null,
        });
        writeJson(res, 200, result);
        return;
      }
      case 'restore': {
        const name = text('name');
        const at = text('at');
        if (name === undefined || at === undefined) return await refuse('name et at requis');
        if (admin.restoreWorkflowVersion === undefined) {
          writeJson(res, 404, { error: 'workflows indisponibles' });
          return;
        }
        const result = await admin.restoreWorkflowVersion(name, at);
        if (!result.ok) return await refuse(result.error ?? 'echec');
        // Its own action, not an `admin.workflow.save`: "the operator went
        // back to Tuesday's version" is a different fact from "the operator
        // edited the definition", and an incident review looks for the first.
        await ctx.auditAdmin('admin.workflow.restore', name, {
          version: at,
          hash: result.hash ?? null,
        });
        writeJson(res, 200, result);
        return;
      }
      default:
        writeJson(res, 404, { error: 'route inconnue' });
        return;
    }
  } catch (error) {
    await refuse(error instanceof Error ? error.message : String(error));
  }
}
