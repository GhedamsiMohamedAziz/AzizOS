/**
 * Reading back `admin-audit.ndjson` -- the dashboard's OWN audit trail.
 *
 * Until this module existed the trail had no read route at all, on the
 * argument that "exposing the audit trail through the very surface it audits
 * would make it forgeable from the inside". That argument was wrong in one
 * direction and right in another, and this module splits the two:
 *
 *  - WRONG about reading. A trail nobody can read is a trail nobody checks;
 *    the operator ended up tailing an NDJSON file by hand to answer "who
 *    deployed this agent an hour ago". Reading is not forging.
 *  - RIGHT about writing. So this module is READ-ONLY, in the same sense
 *    `journal-verify.ts` is: it never constructs a `FileEventJournal` over
 *    the file (that class's `init()` can REWRITE a torn tail), never appends,
 *    and never repairs. And every line it hands back is checked against the
 *    journal's HMAC key, so a row that was edited on disk is reported as such
 *    (`chainOk: false`) instead of being served as if it were genuine.
 *
 * ARCHIVES: `admin-audit.ndjson` has no rotation today, but `aziz journal
 * rotate` establishes the convention for agent journals (an `archive/`
 * directory beside the live file), so this reads `$AZIZ_HOME/archive/
 * admin-audit-*.ndjson` in sorted order ahead of the live file if any exist.
 * A home with no archives simply reads one file, exactly as before.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJournalLines, type JournalLine } from './journal-verify.js';

const ZERO_HASH = '0'.repeat(64);

/** The live admin trail, relative to `$AZIZ_HOME`. */
export const ADMIN_AUDIT_FILE = 'admin-audit.ndjson';

/** Where a rotated admin trail would land, following `aziz journal rotate`'s convention. */
const ADMIN_AUDIT_ARCHIVE_DIR = 'archive';
const ADMIN_AUDIT_ARCHIVE_PREFIX = 'admin-audit-';

/** How much of the trail one request may read. Beyond it the answer is marked `truncated`. */
export const ADMIN_AUDIT_MAX_BYTES = 4 * 1024 * 1024;

/** Default and hard cap for one page of the trail. */
export const ADMIN_AUDIT_DEFAULT_LIMIT = 50;
export const ADMIN_AUDIT_MAX_LIMIT = 1000;

/** How much of an entry's payload travels with it. The full payload stays in the file. */
const EXCERPT_MAX_CHARS = 300;

/**
 * One admin action, flattened for display.
 *
 * `action` is the event type with its `admin.` prefix and its `.refused`
 * suffix stripped, so an accepted `admin.deploy` and a refused
 * `admin.deploy.refused` share one filterable `action` (`"deploy"`) and are
 * told apart by `refused` -- which is exactly the question an operator asks
 * ("did this go through?"), rather than two unrelated strings.
 */
export interface AdminAuditEntry {
  seq: number;
  ts: string;
  /** Who wrote the line: always the dashboard's journal identity (`dashboard-admin`). */
  actor: string;
  /**
   * WHICH HUMAN asked for it (lot « Utilisateurs & rôles »): the
   * `DashboardPrincipal` id -- `root` for the shared token file, a
   * `users.json` id otherwise, `inconnu` on a 401 that named nobody.
   *
   * Absent on every line written before per-user tokens existed, which is why
   * it is optional rather than defaulted: an old line honestly does not know
   * who acted, and inventing `root` for it would be a lie in an audit trail.
   */
  principal?: string;
  action: string;
  /** The agent (or company object id) the action targeted; `"inconnu"` when the request never named one. */
  agent: string;
  refused: boolean;
  /** Present only on a refusal: the reason the implementation already produced. */
  reason?: string;
  /** Truncated `JSON.stringify` of the payload minus `agent`/`reason` -- never rendered as HTML. */
  excerpt: string;
}

export interface AdminAuditQuery {
  limit?: number | undefined;
  offset?: number | undefined;
  actor?: string | undefined;
  action?: string | undefined;
  agent?: string | undefined;
  /** ISO-8601 lower bound, compared lexically against `ts` (both are ISO-8601 UTC). */
  since?: string | undefined;
}

export interface AdminAuditResult {
  entries: AdminAuditEntry[];
  /** Matching entries in the window read -- what `offset`/`limit` page through. */
  total: number;
  /** `true` when the byte budget stopped the read before the start of the trail. */
  truncated: boolean;
  /**
   * Whether every line in the window verified: its own hash, its HMAC, and
   * its link to the line before it. `false` means a row was edited or removed
   * on disk -- the entries are still returned (hiding them would hide the
   * incident), flagged by `chainBrokenAtSeq`.
   */
  chainOk: boolean;
  chainBrokenAtSeq?: number;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const input = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) sorted[key] = canonicalize(input[key]);
    return sorted;
  }
  return value;
}

function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function hexDigestsEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Verify a WINDOW of the trail, not necessarily the whole chain.
 *
 * `verifyJournalLines` (used for agent journals) anchors on `ZERO_HASH` and
 * therefore only works on a complete file. A bounded read of a long trail
 * legitimately starts mid-chain, so the `ZERO_HASH` anchor is only asserted
 * when the window actually begins at `seq 1`; every other check -- per-line
 * hash, per-line HMAC, and the `prevHash` link between consecutive lines --
 * is applied unconditionally. That is still a real tamper check: editing any
 * field of any line in the window breaks that line's hash and HMAC.
 */
export function verifyAdminAuditWindow(
  lines: readonly JournalLine[],
  hmacKey: Buffer,
): { chainOk: boolean; brokenAtSeq?: number } {
  let expectedPrev: string | null = lines[0]?.seq === 1 ? ZERO_HASH : null;
  for (const line of lines) {
    if (expectedPrev !== null && line.prevHash !== expectedPrev) {
      return { chainOk: false, brokenAtSeq: line.seq };
    }
    const base = {
      seq: line.seq,
      ts: line.ts,
      agent: line.agent,
      type: line.type,
      data: line.data,
      prevHash: line.prevHash,
    };
    if (createHash('sha256').update(canonicalStringify(base)).digest('hex') !== line.hash) {
      return { chainOk: false, brokenAtSeq: line.seq };
    }
    const expectedHmac = createHmac('sha256', hmacKey)
      .update(canonicalStringify({ ...base, hash: line.hash }))
      .digest('hex');
    if (!hexDigestsEqual(expectedHmac, line.hmac)) {
      return { chainOk: false, brokenAtSeq: line.seq };
    }
    expectedPrev = line.hash;
  }
  return { chainOk: true };
}

/** `admin.deploy.refused` -> `{ action: 'deploy', refused: true }`. */
export function parseAuditAction(type: string): { action: string; refused: boolean } {
  const withoutPrefix = type.startsWith('admin.') ? type.slice('admin.'.length) : type;
  return withoutPrefix.endsWith('.refused')
    ? { action: withoutPrefix.slice(0, -'.refused'.length), refused: true }
    : { action: withoutPrefix, refused: false };
}

/** One journal line, flattened. Never throws: an odd payload degrades, it does not fail the page. */
export function toAuditEntry(line: JournalLine): AdminAuditEntry {
  const { action, refused } = parseAuditAction(line.type);
  const data = line.data;
  const agent = typeof data['agent'] === 'string' ? data['agent'] : 'inconnu';
  const reason = typeof data['reason'] === 'string' ? data['reason'] : undefined;
  const principal = typeof data['actor'] === 'string' ? data['actor'] : undefined;
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(data)) {
    // `actor` is promoted to its own column, exactly like `agent` and
    // `reason` -- keeping it in the excerpt too would repeat it on every row.
    if (key === 'agent' || key === 'reason' || key === 'actor') continue;
    rest[key] = data[key];
  }
  const serialized = JSON.stringify(rest);
  return {
    seq: line.seq,
    ts: line.ts,
    actor: line.agent,
    action,
    agent,
    refused,
    ...(principal !== undefined ? { principal } : {}),
    ...(reason !== undefined ? { reason } : {}),
    excerpt:
      serialized.length > EXCERPT_MAX_CHARS
        ? `${serialized.slice(0, EXCERPT_MAX_CHARS)}…`
        : serialized,
  };
}

/** The trail's files, oldest first: archives (sorted) then the live file. */
export async function adminAuditFilesInOrder(azizHome: string): Promise<string[]> {
  const files: string[] = [];
  try {
    const entries = await readdir(join(azizHome, ADMIN_AUDIT_ARCHIVE_DIR));
    files.push(
      ...entries
        .filter(
          (entry) => entry.startsWith(ADMIN_AUDIT_ARCHIVE_PREFIX) && entry.endsWith('.ndjson'),
        )
        .sort()
        .map((entry) => join(azizHome, ADMIN_AUDIT_ARCHIVE_DIR, entry)),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  files.push(join(azizHome, ADMIN_AUDIT_FILE));
  return files;
}

/** Apply the query's filters to already-parsed entries, newest first. */
export function filterAuditEntries(
  entries: readonly AdminAuditEntry[],
  query: AdminAuditQuery,
): AdminAuditEntry[] {
  const actor = query.actor?.trim();
  const action = query.action?.trim();
  const agent = query.agent?.trim();
  const since = query.since?.trim();
  return entries.filter((entry) => {
    if (actor !== undefined && actor !== '' && entry.actor !== actor) return false;
    if (action !== undefined && action !== '' && entry.action !== action) return false;
    if (agent !== undefined && agent !== '' && entry.agent !== agent) return false;
    if (since !== undefined && since !== '' && entry.ts < since) return false;
    return true;
  });
}

/**
 * Read the trail (archives + live file, bounded), verify the window, filter,
 * and page. `hmacKey` is the admin journal's own key -- the caller reads it,
 * because minting one is a write and this module never writes.
 */
export async function readAdminAudit(
  azizHome: string,
  query: AdminAuditQuery,
  hmacKey: Buffer,
  readBounded: (
    files: readonly string[],
    maxBytes: number,
  ) => Promise<{ lines: JournalLine[]; truncated: boolean }>,
): Promise<AdminAuditResult> {
  const files = await adminAuditFilesInOrder(azizHome);
  const { lines, truncated } = await readBounded(files, ADMIN_AUDIT_MAX_BYTES);
  const verdict = verifyAdminAuditWindow(lines, hmacKey);

  // Newest first: the operator reads an audit trail from the incident
  // backwards, never from the day the home was created forwards.
  const all = filterAuditEntries(lines.map(toAuditEntry), query).reverse();

  const limit = Math.min(
    Math.max(1, query.limit ?? ADMIN_AUDIT_DEFAULT_LIMIT),
    ADMIN_AUDIT_MAX_LIMIT,
  );
  const offset = Math.max(0, query.offset ?? 0);

  return {
    entries: all.slice(offset, offset + limit),
    total: all.length,
    truncated,
    chainOk: verdict.chainOk,
    ...(verdict.brokenAtSeq !== undefined ? { chainBrokenAtSeq: verdict.brokenAtSeq } : {}),
  };
}

/** Every matching entry (no paging), for the NDJSON export. */
export async function readAdminAuditAll(
  azizHome: string,
  query: AdminAuditQuery,
  readBounded: (
    files: readonly string[],
    maxBytes: number,
  ) => Promise<{ lines: JournalLine[]; truncated: boolean }>,
): Promise<AdminAuditEntry[]> {
  const files = await adminAuditFilesInOrder(azizHome);
  const { lines } = await readBounded(files, ADMIN_AUDIT_MAX_BYTES);
  return filterAuditEntries(lines.map(toAuditEntry), query).reverse();
}

/** `parseJournalLines`, re-exported so a caller reading one file by hand shares this module's parser. */
export { parseJournalLines };
