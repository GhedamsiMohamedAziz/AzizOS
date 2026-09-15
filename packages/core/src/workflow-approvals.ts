/**
 * `$AZIZ_HOME/workflows-approvals.json` — the fleet approval gate of a
 * workflow `approval` step (plan lot 3, point 2).
 *
 * Why a file, and why here:
 *
 * - **Persistent, not in memory.** `HostApprovalGate` lives inside one agent
 *   host and dies with it; a workflow approval routinely waits 24 h across a
 *   supervisor restart and a host redeploy. A row that only lived in RAM would
 *   silently become "expired" every time launchd bounced something.
 * - **`@aziz/core`, not `@aziz/workflows`.** Three packages read it: the
 *   engine's adapters (`packages/cli`), the dashboard (`packages/web`, which
 *   deliberately does not depend on `@aziz/workflows`, see plan écart 18) and
 *   the CLI. Core is the only place all three already share.
 *
 * The file is the SOURCE OF TRUTH for the decision. A Slack button or a mail
 * notice delivered by the agent host is a convenience on top of it: whatever
 * the channel, the decision is written here, and a human can always resolve a
 * request from the dashboard's Approbations page instead.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** File name under `$AZIZ_HOME`. */
export const WORKFLOW_APPROVALS_FILE = 'workflows-approvals.json';

/**
 * The pseudo-agent workflow approvals are listed under in `/api/approvals`.
 *
 * It is deliberately NOT a valid agent name (agent names never contain a
 * `:`), so it can never collide with a real host and a reader can tell at a
 * glance that this row belongs to the fleet, not to one agent.
 */
export const WORKFLOW_APPROVAL_AGENT = 'workflows:fleet';

/** Where a workflow approval stands. */
export type WorkflowApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

/** One approval request raised by an `approval` step. */
export interface WorkflowApproval {
  /** Stable id: `<runId>/<stepId>/<attempt>`, so a retry asks again and a restart does not. */
  id: string;
  workflow: string;
  runId: string;
  stepId: string;
  attempt: number;
  /** The step's `to:` — `admin`, `operator`, `user:<id>`, `slack:<U…>` or `mail:<adresse>`. */
  to: string;
  /** The agent that carries a `slack:`/`mail:` request, or `null` for a dashboard role. */
  via: string | null;
  summary: string;
  body: string;
  requestedAt: string;
  /** ISO-8601 instant the request expires, or `null` when the step declared no `expire`. */
  expiresAt: string | null;
  status: WorkflowApprovalStatus;
  /** Who decided, once someone did. */
  by: string | null;
  /** When the decision was recorded. */
  at: string | null;
  /** Whether the carrying agent's host was successfully asked to notify a human. */
  notified: boolean;
}

/** The whole file. */
export interface WorkflowApprovalsFile {
  version: 1;
  approvals: WorkflowApproval[];
}

const EMPTY: WorkflowApprovalsFile = { version: 1, approvals: [] };

/** Requests older than this are dropped once decided, so the file stays small. */
const KEEP_DECIDED_MS = 30 * 24 * 60 * 60 * 1000;

function filePath(azizHome: string): string {
  return join(azizHome, WORKFLOW_APPROVALS_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function toApproval(value: unknown): WorkflowApproval | null {
  if (!isRecord(value)) return null;
  const id = readString(value, 'id');
  const runId = readString(value, 'runId');
  const stepId = readString(value, 'stepId');
  const status = readString(value, 'status');
  if (id === null || runId === null || stepId === null || status === null) return null;
  if (!['pending', 'approved', 'rejected', 'expired'].includes(status)) return null;
  const attempt = value['attempt'];
  return {
    id,
    workflow: readString(value, 'workflow') ?? '',
    runId,
    stepId,
    attempt: typeof attempt === 'number' && Number.isFinite(attempt) ? attempt : 1,
    to: readString(value, 'to') ?? 'admin',
    via: readString(value, 'via'),
    summary: readString(value, 'summary') ?? '',
    body: readString(value, 'body') ?? '',
    requestedAt: readString(value, 'requestedAt') ?? new Date(0).toISOString(),
    expiresAt: readString(value, 'expiresAt'),
    status: status as WorkflowApprovalStatus,
    by: readString(value, 'by'),
    at: readString(value, 'at'),
    notified: value['notified'] === true,
  };
}

/**
 * Read the file. A home that never raised a workflow approval reads as empty,
 * and so does a file that was corrupted: unlike `users.json`, this one gates
 * nothing on read — a lost row means "nobody was asked", which the engine
 * turns into an expiry, never into an unattended approval.
 */
export async function readWorkflowApprovals(azizHome: string): Promise<WorkflowApprovalsFile> {
  let raw: string;
  try {
    raw = await readFile(filePath(azizHome), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...EMPTY, approvals: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...EMPTY, approvals: [] };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['approvals'])) {
    return { ...EMPTY, approvals: [] };
  }
  const approvals: WorkflowApproval[] = [];
  for (const entry of parsed['approvals']) {
    const approval = toApproval(entry);
    if (approval !== null) approvals.push(approval);
  }
  return { version: 1, approvals };
}

/** Write the file atomically (temp file + `rename`), `0600`. */
export async function writeWorkflowApprovals(
  azizHome: string,
  file: WorkflowApprovalsFile,
): Promise<void> {
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const target = filePath(azizHome);
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

/**
 * Serialize read-modify-write pairs inside this process, exactly as
 * `users.json` does: `rename` makes one write atomic, it does not make a
 * read-modify-write atomic. The supervisor is the only writer in practice
 * (the dashboard writes only decisions), so the residual cross-process race
 * costs one re-click.
 */
let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Raise a request, idempotently: called again with the same `id` (a
 * supervisor restart re-dispatching the same attempt) it returns the row that
 * already exists rather than asking a second human.
 */
export async function upsertWorkflowApproval(
  azizHome: string,
  approval: WorkflowApproval,
): Promise<WorkflowApproval> {
  return serialize(async () => {
    const file = await readWorkflowApprovals(azizHome);
    const existing = file.approvals.find((entry) => entry.id === approval.id);
    if (existing !== undefined) return existing;
    file.approvals.push(approval);
    await writeWorkflowApprovals(azizHome, prune(file, Date.now()));
    return approval;
  });
}

/** One request, or `null`. */
export async function getWorkflowApproval(
  azizHome: string,
  id: string,
): Promise<WorkflowApproval | null> {
  const file = await readWorkflowApprovals(azizHome);
  return file.approvals.find((entry) => entry.id === id) ?? null;
}

/** Every request still waiting on a human. */
export async function listPendingWorkflowApprovals(azizHome: string): Promise<WorkflowApproval[]> {
  const file = await readWorkflowApprovals(azizHome);
  return file.approvals.filter((entry) => entry.status === 'pending');
}

/** Why a decision could not be applied. */
export type WorkflowApprovalRefusal = 'unknown' | 'already_decided';

/**
 * Record a human decision. Refuses rather than overwrites when the request is
 * already decided: two people clicking at once must not turn an approval into
 * a rejection after the fact.
 */
export async function decideWorkflowApproval(
  azizHome: string,
  id: string,
  decision: 'approved' | 'rejected' | 'expired',
  by: string,
  at: string = new Date().toISOString(),
): Promise<
  { ok: true; approval: WorkflowApproval } | { ok: false; reason: WorkflowApprovalRefusal }
> {
  return serialize(async () => {
    const file = await readWorkflowApprovals(azizHome);
    const entry = file.approvals.find((candidate) => candidate.id === id);
    if (entry === undefined) return { ok: false as const, reason: 'unknown' as const };
    if (entry.status !== 'pending') {
      return { ok: false as const, reason: 'already_decided' as const };
    }
    entry.status = decision;
    entry.by = by;
    entry.at = at;
    await writeWorkflowApprovals(azizHome, file);
    return { ok: true as const, approval: entry };
  });
}

/** Remember that a human was actually reached through the carrying agent. */
export async function markWorkflowApprovalNotified(azizHome: string, id: string): Promise<void> {
  await serialize(async () => {
    const file = await readWorkflowApprovals(azizHome);
    const entry = file.approvals.find((candidate) => candidate.id === id);
    if (entry === undefined || entry.notified) return;
    entry.notified = true;
    await writeWorkflowApprovals(azizHome, file);
  });
}

/** Drop decided requests older than {@link KEEP_DECIDED_MS}. Pending rows are never dropped. */
function prune(file: WorkflowApprovalsFile, nowMs: number): WorkflowApprovalsFile {
  return {
    version: 1,
    approvals: file.approvals.filter((entry) => {
      if (entry.status === 'pending') return true;
      const decidedAt = entry.at === null ? 0 : new Date(entry.at).getTime();
      return nowMs - decidedAt < KEEP_DECIDED_MS;
    }),
  };
}

/**
 * The dashboard role a `to:` demands, or `null` when the request is not a
 * role request at all (a `slack:`/`mail:`/`user:` target).
 *
 * `operator` for `operator`, `admin` for `admin`: a workflow that says "an
 * admin must sign this off" must not be signable by an operator, even though
 * every other `/api/admin/*` mutation is open to one.
 */
export function requiredRoleFor(to: string): 'admin' | 'operator' | null {
  if (to === 'admin') return 'admin';
  if (to === 'operator') return 'operator';
  return null;
}

/** The dashboard user id a `user:<id>` target names, or `null`. */
export function targetUserId(to: string): string | null {
  return to.startsWith('user:') ? to.slice('user:'.length) : null;
}
