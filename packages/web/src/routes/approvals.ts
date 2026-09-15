/**
 * Domaine « approbations » : ce que les hotes vivants attendent, ce que le
 * journal en a garde, et la seule route qui tranche.
 *
 * ```
 * GET  /api/approvals                                 les demandes en attente, par agent
 * GET  /api/approvals/history?agent&status&…[&format] l'historique, pagine ou exporte
 * POST /api/admin/approvals                           relaie une decision humaine
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { readFile } from 'node:fs/promises';

import {
  decideWorkflowApproval,
  getWorkflowApproval,
  listPendingWorkflowApprovals,
  lockLiveness,
  requiredRoleFor,
  ROOT_USER_ID,
  targetUserId,
  WORKFLOW_APPROVAL_AGENT,
  type ApprovalRequest,
  type WorkflowApproval,
} from '@aziz/core';

import { agentRoot, listAgentNames, webAgentPaths, type WebAgentPaths } from '../agents.js';
import { HostStoppedError, sendHostFrame } from '../host-socket-client.js';
import {
  parseExportFormat,
  parseListQuery,
  stringParam,
  withinRange,
  type ListQuery,
} from '../list-query.js';
import { principalStore, roleAllows } from '../server/auth.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { pathExists, readJournalLinesFromDisk } from '../server/disk-read.js';
import { readJsonBody, truncateText, writeExport, writeJson } from '../server/http.js';
import { DEFAULT_JOURNAL_LIMIT, MAX_JOURNAL_LIMIT } from './journal.js';

export const domain = 'approvals';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/approvals', role: 'viewer', handler: 'buildApprovals' },
  {
    method: 'GET',
    path: '/api/approvals/history',
    role: 'viewer',
    handler: 'buildApprovalsHistory',
  },
  {
    method: 'POST',
    path: '/api/admin/approvals',
    role: 'operator',
    handler: 'handleResolveApproval',
  },
];

export interface ApprovalHostView {
  agent: string;
  status: 'ok' | 'stopped' | 'error';
  pending: Array<ApprovalRequest & { ttlMs: number }>;
  error?: string;
}

/**
 * The OPERATOR token (threat model C2), the only one that opens
 * `approvals_list`. `state/host.token` is the model's half and would now be
 * refused with `forbidden`.
 */
async function readHostToken(paths: WebAgentPaths): Promise<string | null> {
  try {
    const token = (await readFile(paths.operatorToken, 'utf8')).trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * The workflow engine's pending approvals, rendered as one more
 * {@link ApprovalHostView} (plan lot 3, point 2).
 *
 * They are NOT an agent's approvals: they live in `workflows-approvals.json`,
 * the fleet file the supervisor owns, and they survive both a host restart and
 * a supervisor restart. Projecting them into the same shape is deliberate —
 * the existing Approbations page renders them with no change, marked by their
 * `tool` (`workflow`) and by a `reason` that names the run and the step. A
 * dedicated view is lot 4.
 */
/** The TTL shown for a workflow approval that declared no `expire:`. */
const NO_EXPIRY_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export async function buildWorkflowApprovals(
  azizHome: string,
  now: number,
): Promise<ApprovalHostView | null> {
  let pending: WorkflowApproval[];
  try {
    pending = await listPendingWorkflowApprovals(azizHome);
  } catch (error) {
    return {
      agent: WORKFLOW_APPROVAL_AGENT,
      status: 'error',
      pending: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (pending.length === 0) {
    return null;
  }
  return {
    agent: WORKFLOW_APPROVAL_AGENT,
    status: 'ok',
    pending: pending.map((entry) => {
      const requestedMs = new Date(entry.requestedAt).getTime();
      const expiresMs = entry.expiresAt === null ? null : new Date(entry.expiresAt).getTime();
      return {
        id: entry.id,
        agent: WORKFLOW_APPROVAL_AGENT,
        tool: 'workflow',
        input: {
          workflow: entry.workflow,
          run: entry.runId,
          etape: entry.stepId,
          destinataire: entry.to,
          description: entry.summary,
        },
        reason: `workflow ${entry.workflow} — étape ${entry.stepId} (run ${entry.runId})`,
        requestedAt: entry.requestedAt,
        // No `expire:` means "no deadline". The page renders a countdown and
        // a date, so a sentinel like MAX_SAFE_INTEGER would print "Invalid
        // Date": a year is a real instant, far enough away to read as "this
        // one is not going to expire on its own".
        timeoutMs: expiresMs === null ? NO_EXPIRY_TTL_MS : Math.max(0, expiresMs - requestedMs),
        ttlMs:
          expiresMs === null
            ? Math.max(0, requestedMs + NO_EXPIRY_TTL_MS - now)
            : Math.max(0, expiresMs - now),
      };
    }),
  };
}

export async function buildApprovals(azizHome: string, now: number): Promise<ApprovalHostView[]> {
  const names = await listAgentNames(azizHome);
  const results: ApprovalHostView[] = [];
  const workflows = await buildWorkflowApprovals(azizHome, now);
  if (workflows !== null) {
    results.push(workflows);
  }
  for (const name of names) {
    const paths = webAgentPaths(azizHome, name);
    if (!(await pathExists(paths.stateDir))) continue;
    const alive = await lockLiveness(paths.hostPid);
    if (!alive.alive || !(await pathExists(paths.socket))) {
      results.push({ agent: name, status: 'stopped', pending: [] });
      continue;
    }
    const token = await readHostToken(paths);
    if (token === null) {
      results.push({ agent: name, status: 'stopped', pending: [] });
      continue;
    }
    try {
      const value = await sendHostFrame(paths.socket, { kind: 'approvals_list', token }, name);
      const pending = Array.isArray(value) ? (value as ApprovalRequest[]) : [];
      results.push({
        agent: name,
        status: 'ok',
        pending: pending.map((p) => ({
          ...p,
          ttlMs: Math.max(0, new Date(p.requestedAt).getTime() + p.timeoutMs - now),
        })),
      });
    } catch (error) {
      if (error instanceof HostStoppedError) {
        results.push({ agent: name, status: 'stopped', pending: [] });
      } else {
        results.push({
          agent: name,
          status: 'error',
          pending: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return results;
}

/**
 * `GET /api/approvals/history` -- one entry per approval ever journaled for
 * an agent, joining its `approval.requested` event to whichever of
 * `approval.granted` / `approval.denied` / `approval.expired` (if any)
 * followed it, by the approval's own `id` (present in every one of the four
 * events' journaled data, see `HostApprovalGate`'s `safeData`). An id seen
 * only as `requested` (no resolving event yet) is `'pending'`.
 */
export interface ApprovalHistoryEntry {
  id: string;
  agent: string;
  tool: string;
  requestedAt: string;
  outcome: 'granted' | 'denied' | 'expired' | 'pending';
  resolvedAt?: string;
  /** Only for `outcome: 'pending'`: milliseconds left before the request auto-expires. */
  ttlMs?: number;
  /**
   * Why the agent asked, as it told the human. Additive (lot « P2/P3 » §2):
   * absent on a line journaled before this shipped.
   */
  reason?: string;
  /**
   * The COMMAND (or arguments) the approval was actually about -- `Bash` alone
   * answers none of the questions this table is asked. Bounded and redacted at
   * the source (`@aziz/agent-host`'s `inputPreview`), so an approval carrying a
   * token never turns the journal into a secret sink. Absent on a line
   * journaled before this shipped.
   */
  command?: string;
}

/** How much of `command` survives into an EXPORT, whatever the UI shows. */
const APPROVAL_EXPORT_COMMAND_MAX_CHARS = 200;

/** Paged answer for `GET /api/approvals/history`. */
export interface ApprovalsHistoryApiResponse {
  entries: ApprovalHistoryEntry[];
  /** Matching approvals across every agent read, before paging. */
  total: number;
  offset: number;
  limit: number;
  /** `true` when the page cut the list short. */
  truncated: boolean;
}

const APPROVAL_HISTORY_OUTCOME_TYPES: Record<string, 'granted' | 'denied' | 'expired'> = {
  'approval.granted': 'granted',
  'approval.denied': 'denied',
  'approval.expired': 'expired',
};

/**
 * One agent's approval history, straight off its own journal file (same
 * bounded-then-filtered read `buildJournalEvents` uses: {@link
 * readJournalLinesFromDisk} reads the file, this function bounds only what
 * it RETURNS). Never touches the live host -- history includes approvals the
 * host has long since forgotten.
 */
export async function buildApprovalHistoryForAgent(
  azizHome: string,
  agent: string,
  now: number,
): Promise<ApprovalHistoryEntry[]> {
  const paths = webAgentPaths(azizHome, agent);
  const lines = await readJournalLinesFromDisk(paths.journal);
  // An `approval.requested` with no resolving event is only REALLY pending
  // while the host that asked is still running. When that host is gone, the
  // in-memory timer that would have journaled `approval.expired` died with
  // it, so the request is orphaned: nobody can ever grant or deny it. It is
  // reported `expired` -- a read-time deduction, never a retroactive write
  // into the HMAC-chained journal (which would break its verification).
  const alive = (await lockLiveness(paths.hostPid)).alive;

  const byId = new Map<string, ApprovalHistoryEntry & { timeoutMs?: number }>();
  const order: string[] = [];
  for (const line of lines) {
    const id = typeof line.data['id'] === 'string' ? line.data['id'] : undefined;
    if (id === undefined) continue;

    if (line.type === 'approval.requested') {
      const tool = typeof line.data['tool'] === 'string' ? line.data['tool'] : '';
      const timeoutMsRaw = line.data['timeoutMs'];
      const reason = line.data['reason'];
      const command = line.data['inputPreview'];
      byId.set(id, {
        id,
        agent,
        tool,
        requestedAt: line.ts,
        outcome: 'pending',
        ...(typeof reason === 'string' && reason !== '' ? { reason } : {}),
        ...(typeof command === 'string' && command !== '' ? { command } : {}),
        ...(typeof timeoutMsRaw === 'number' ? { timeoutMs: timeoutMsRaw } : {}),
      });
      order.push(id);
      continue;
    }

    const outcome = APPROVAL_HISTORY_OUTCOME_TYPES[line.type];
    if (outcome === undefined) continue;
    const entry = byId.get(id);
    if (entry === undefined) continue; // resolving event with no matching request in this window.
    entry.outcome = outcome;
    entry.resolvedAt = line.ts;
  }

  return order.map((id) => {
    const { timeoutMs, ...entry } = byId.get(id)!;
    if (entry.outcome === 'pending' && !alive) {
      return { ...entry, outcome: 'expired' as const };
    }
    if (entry.outcome === 'pending' && timeoutMs !== undefined) {
      return {
        ...entry,
        ttlMs: Math.max(0, new Date(entry.requestedAt).getTime() + timeoutMs - now),
      };
    }
    return entry;
  });
}

/**
 * Aggregated approval history: one agent (`agentFilter`) or every agent,
 * newest request first, filtered by time window and outcome, then paged.
 *
 * Returns BOTH the page and the full filtered set: the page is what the table
 * renders, the full set is what an export must contain -- exporting whatever
 * the table happened to have paged in is the mistake this shape prevents.
 */
export async function buildApprovalsHistory(
  azizHome: string,
  now: number,
  agentFilter: string | undefined,
  query: ListQuery,
  status: string | undefined,
): Promise<{ response: ApprovalsHistoryApiResponse; all: ApprovalHistoryEntry[] }> {
  const names = agentFilter !== undefined ? [agentFilter] : await listAgentNames(azizHome);
  const all: ApprovalHistoryEntry[] = [];
  for (const name of names) {
    all.push(...(await buildApprovalHistoryForAgent(azizHome, name, now)));
  }
  const matching = all
    .filter(
      (entry) =>
        withinRange(entry.requestedAt, query) && (status === undefined || entry.outcome === status),
    )
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  const page = matching.slice(query.offset, query.offset + query.limit);
  return {
    all: matching,
    response: {
      entries: page,
      total: matching.length,
      offset: query.offset,
      limit: query.limit,
      truncated: query.offset + page.length < matching.length,
    },
  };
}

/* ---- Dispatch ---- */

function isApprovals(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'approvals';
}

function isApprovalsHistory(s: readonly string[], m: string): boolean {
  return (
    m === 'GET' && s.length === 3 && s[0] === 'api' && s[1] === 'approvals' && s[2] === 'history'
  );
}

function isAdminApprovals(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'approvals';
}

export function matches(segments: readonly string[], method: string): boolean {
  return (
    isApprovals(segments, method) ||
    isApprovalsHistory(segments, method) ||
    isAdminApprovals(segments)
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, url, segments, method } = ctx;

  if (isApprovals(segments, method)) {
    writeJson(res, 200, await buildApprovals(ctx.azizHome, ctx.now));
    return;
  }

  if (isApprovalsHistory(segments, method)) {
    const agentParam = url.searchParams.get('agent');
    let agentFilter: string | undefined;
    if (agentParam !== null && agentParam.trim() !== '') {
      try {
        agentRoot(ctx.azizHome, agentParam);
      } catch {
        writeJson(res, 400, { error: `nom d'agent invalide : ${agentParam}` });
        return;
      }
      agentFilter = agentParam;
    }
    const listQuery = parseListQuery(url.searchParams, {
      limit: DEFAULT_JOURNAL_LIMIT,
      maxLimit: MAX_JOURNAL_LIMIT,
    });
    const status = stringParam(url.searchParams, 'status');
    const { response, all } = await buildApprovalsHistory(
      ctx.azizHome,
      ctx.now,
      agentFilter,
      listQuery,
      status,
    );
    const format = parseExportFormat(url.searchParams);
    if (format !== undefined) {
      // The command is the ONE field an export must not carry in full: a
      // file leaving the dashboard is copied, mailed and pasted, and 200
      // characters is enough to recognize a command without shipping a
      // payload with it.
      const rows = all.map((entry) => ({
        ...entry,
        ...(entry.command !== undefined
          ? { command: truncateText(entry.command, APPROVAL_EXPORT_COMMAND_MAX_CHARS) }
          : {}),
        ...(entry.reason !== undefined
          ? { reason: truncateText(entry.reason, APPROVAL_EXPORT_COMMAND_MAX_CHARS) }
          : {}),
      }));
      writeExport(res, format, 'approbations', rows, [
        'requestedAt',
        'agent',
        'tool',
        'command',
        'reason',
        'outcome',
        'resolvedAt',
        'id',
      ]);
      return;
    }
    writeJson(res, 200, response);
    return;
  }

  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await handleResolveApproval(ctx, ctx.admin);
}

/**
 * `POST /api/admin/approvals` -- relay one human decision to the agent's
 * live host. The audit entry carries the approval's ID and the decision
 * ONLY: an approval's `input` routinely holds command lines and payloads,
 * and `admin-audit.ndjson` must never become a secret sink (same rule
 * `HostApprovalGate`'s own journal projection enforces).
 */
async function handleResolveApproval(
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
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  const id = typeof b['id'] === 'string' ? b['id'] : undefined;
  const decision = b['decision'];
  if (agent === undefined || agent.trim() === '' || id === undefined || id.trim() === '') {
    await ctx.auditRefused('approval.resolved', agent ?? 'inconnu', 'agent et id requis');
    writeJson(res, 400, { error: 'agent et id requis' });
    return;
  }
  if (decision !== 'allow' && decision !== 'deny') {
    await ctx.auditRefused('approval.resolved', agent, "decision doit valoir 'allow' ou 'deny'");
    writeJson(res, 400, { error: "decision doit valoir 'allow' ou 'deny'" });
    return;
  }
  if (agent === WORKFLOW_APPROVAL_AGENT) {
    await resolveWorkflowApproval(ctx, id, decision);
    return;
  }
  try {
    // The DASHBOARD user decides, not the OS account the server runs under
    // (threat model C2): the host refuses a free-form `by`, and the audit
    // line must name the identity the dashboard actually authenticated.
    const actor = principalStore.getStore()?.id ?? ROOT_USER_ID;
    const result = await admin.resolveApproval({
      agent,
      id,
      decision,
      by: `dashboard:${actor.replace(/[^A-Za-z0-9._@+-]/g, '').slice(0, 64)}`,
    });
    if (result.ok) {
      await ctx.auditAdmin('admin.approval.resolved', agent, { id, decision });
    } else {
      // "hote arrete" (or transport failure) is the ONLY refusal shape
      // `resolveApproval` returns here -- see `admin-actions.ts`.
      await ctx.auditRefused('approval.resolved', agent, result.error ?? 'echec');
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('approval.resolved', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * The workflow half of `POST /api/admin/approvals` (plan lot 3, point 2).
 *
 * Nothing here goes to a host: the decision is written into the fleet file
 * the supervisor polls. What IS enforced here is WHO may decide, and it is
 * stricter than the route's own `operator` gate:
 *
 * - `to: admin` demands an `admin` principal — a workflow that says "an
 *   admin signs this off" must not be signable by an operator, even though
 *   every other `/api/admin/*` mutation is;
 * - `to: user:<id>` demands that exact user, whatever their role;
 * - `to: slack:…` / `to: mail:…` are carried by an agent to a named human,
 *   so the dashboard is the fallback door: `operator` (the route's own
 *   minimum) is enough.
 */
async function resolveWorkflowApproval(
  ctx: RouteContext,
  id: string,
  decision: 'allow' | 'deny',
): Promise<void> {
  const { res } = ctx;
  const principal = principalStore.getStore();
  if (principal === undefined) {
    writeJson(res, 401, { error: 'authentification requise' });
    return;
  }
  const approval = await getWorkflowApproval(ctx.azizHome, id);
  if (approval === null) {
    await ctx.auditRefused('workflow.approval.resolved', id, 'approbation inconnue');
    writeJson(res, 404, { error: 'approbation inconnue' });
    return;
  }
  const required = requiredRoleFor(approval.to);
  if (required !== null && !roleAllows(principal.role, required)) {
    await ctx.auditRefused('workflow.approval.resolved', id, `role ${required} requis`);
    writeJson(res, 403, { error: `role ${required} requis pour cette approbation` });
    return;
  }
  const wanted = targetUserId(approval.to);
  if (wanted !== null && wanted !== principal.id) {
    await ctx.auditRefused('workflow.approval.resolved', id, 'approbation nominative');
    writeJson(res, 403, { error: `cette approbation est adressée à l'utilisateur ${wanted}` });
    return;
  }
  const result = await decideWorkflowApproval(
    ctx.azizHome,
    id,
    decision === 'allow' ? 'approved' : 'rejected',
    principal.name,
  );
  if (!result.ok) {
    const error = result.reason === 'unknown' ? 'approbation inconnue' : 'approbation deja decidee';
    await ctx.auditRefused('workflow.approval.resolved', id, error);
    writeJson(res, result.reason === 'unknown' ? 404 : 409, { error });
    return;
  }
  await ctx.auditAdmin('admin.workflow.approval.resolved', approval.workflow, {
    id,
    decision,
    run: approval.runId,
    step: approval.stepId,
  });
  writeJson(res, 200, { ok: true, status: result.approval.status });
}
