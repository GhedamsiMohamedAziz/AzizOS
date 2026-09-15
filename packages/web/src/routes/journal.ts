/**
 * Domaine « journal, fils et chronologie » : tout ce qui se lit dans les
 * NDJSON des agents.
 *
 * ```
 * GET /api/journal/search?agent&q&type&since&until&offset&limit[&format]
 * GET /api/threads?agent&type&status&since&until&offset&limit[&format]
 * GET /api/threads/detail?agent&thread
 * GET /api/threads/export?agent&thread
 * GET /api/timeline?agent&limit&types
 * GET /api/journal/<agent>?type&since&until&offset&limit[&format]
 * ```
 *
 * `search` est teste AVANT `/api/journal/<agent>` : les deux repondent a
 * `segments.length === 3 && segments[1] === 'journal'`, et `search` serait
 * sinon lu comme un nom d'agent. L'ordre est preserve dans {@link handle}.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { ServerResponse } from 'node:http';

import { agentRoot, listAgentNames, webAgentPaths } from '../agents.js';
import {
  buildThreadDetail,
  buildThreadSummaries,
  buildTimeline,
  exportThreadNdjson,
  journalFilesInOrder,
  readJournalBounded,
  searchJournalLines,
  type JournalSearchHit,
  type ThreadDetail,
  type ThreadSummary,
  type TimelineEvent,
} from '../journal-threads.js';
import { toJournalEventView, type JournalEventView, type JournalLine } from '../journal-verify.js';
import {
  parseExportFormat,
  parseListQuery,
  stringParam,
  withinRange,
  type ListQuery,
} from '../list-query.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { SECURITY_HEADERS } from '../server/csp.js';
import { writeExport, writeJson } from '../server/http.js';

export const domain = 'journal';

/** `?tail=`/journal default, and dashboard-side cap so a client can't force an unbounded read. */
export const DEFAULT_JOURNAL_LIMIT = 50;
export const MAX_JOURNAL_LIMIT = 1000;

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/journal/search', role: 'viewer', handler: 'buildJournalSearch' },
  { method: 'GET', path: '/api/threads', role: 'viewer', handler: 'buildThreadsApi' },
  { method: 'GET', path: '/api/threads/detail', role: 'viewer', handler: 'buildThreadDetailApi' },
  { method: 'GET', path: '/api/threads/export', role: 'viewer', handler: 'buildThreadExport' },
  { method: 'GET', path: '/api/timeline', role: 'viewer', handler: 'buildTimelineApi' },
  { method: 'GET', path: '/api/journal/<agent>', role: 'viewer', handler: 'buildJournalPage' },
];

export interface JournalApiResponse {
  events: JournalEventView[];
}

/**
 * `GET /api/journal/<agent>` (lot « P2/P3 » §2) -- one PAGE of an agent's
 * journal, newest first.
 *
 * The route used to answer a bare array of the last 50 entries of the LIVE
 * file only. It now reads the same bounded window over the current journal
 * AND its archives that every other list route reads
 * ({@link readJournalBounded}), so an operator paging back through
 * `offset` eventually reaches rotated history instead of hitting a wall at
 * the start of the live file with no indication that anything preceded it.
 */
export interface JournalPageApiResponse {
  events: JournalEventView[];
  /** Matching entries in the window read -- what `offset`/`limit` page through. */
  total: number;
  offset: number;
  limit: number;
  /** `true` when the byte budget stopped the read, OR when the page cut the list short. */
  truncated: boolean;
}

/** The lines of `agent`'s journal that pass the type filter and the time window, newest first. */
export async function readFilteredJournalLines(
  azizHome: string,
  name: string,
  query: ListQuery,
  type: string | undefined,
): Promise<{ lines: JournalLine[]; truncated: boolean }> {
  const paths = webAgentPaths(azizHome, name);
  const files = await journalFilesInOrder(paths);
  const { lines, truncated } = await readJournalBounded(files, THREADS_SCAN_MAX_BYTES);
  const matching = lines.filter(
    (line) => (type === undefined || line.type === type) && withinRange(line.ts, query),
  );
  matching.sort((a, b) => b.ts.localeCompare(a.ts) || b.seq - a.seq);
  return { lines: matching, truncated };
}

export async function buildJournalPage(
  azizHome: string,
  name: string,
  query: ListQuery,
  type: string | undefined,
): Promise<JournalPageApiResponse> {
  const { lines, truncated } = await readFilteredJournalLines(azizHome, name, query, type);
  const page = lines.slice(query.offset, query.offset + query.limit);
  return {
    events: page.map(toJournalEventView),
    total: lines.length,
    offset: query.offset,
    limit: query.limit,
    truncated: truncated || query.offset + page.length < lines.length,
  };
}

/**
 * Phase 8 -- LOGS & DECISIONS: bound for the /api/threads, /api/timeline and
 * /api/journal/search reads (per agent scanned). 5 MiB of trailing NDJSON is
 * generous for a single agent's recent activity while staying an honest,
 * O(1)-memory scan regardless of how many rotated archives exist -- see
 * `journal-threads.ts`'s `readJournalBounded` for the exact windowing
 * strategy (newest file first, a partial trailing file's leading fragment
 * dropped, earlier files skipped once the budget is spent).
 */
const THREADS_SCAN_MAX_BYTES = 5 * 1024 * 1024;

const THREADS_DEFAULT_LIMIT = 30;
const THREADS_MAX_LIMIT = 500;
const TIMELINE_DEFAULT_LIMIT = 200;
const TIMELINE_MAX_LIMIT = 1000;
const SEARCH_DEFAULT_LIMIT = 100;
const SEARCH_MAX_LIMIT = 1000;

export interface ThreadsApiResponse {
  threads: ThreadSummary[];
  truncated: boolean;
  /** Matching threads in the window read, before paging. Additive (lot « P2/P3 » §2). */
  total?: number;
  offset?: number;
  limit?: number;
}

/** `?kind=`/`?status=` filters for {@link buildThreadsApi}, both optional. */
interface ThreadsFilters {
  kind?: string | undefined;
  status?: string | undefined;
}

/**
 * `GET /api/threads?agent=X&offset=&limit=&since=&until=&kind=&status=` --
 * one row per thread, newest last-activity first.
 *
 * The time window is matched on a thread's LAST activity, not its first: an
 * operator filtering "today" is asking what moved today, and a week-old
 * thread that got a reply an hour ago did.
 */
export async function buildThreadsApi(
  azizHome: string,
  agent: string,
  query: ListQuery,
  filters: ThreadsFilters,
): Promise<{ response: ThreadsApiResponse; all: ThreadSummary[] }> {
  const paths = webAgentPaths(azizHome, agent);
  const files = await journalFilesInOrder(paths);
  const { lines, truncated } = await readJournalBounded(files, THREADS_SCAN_MAX_BYTES);
  const all = buildThreadSummaries(lines).filter(
    (thread) =>
      withinRange(thread.lastAt, query) &&
      (filters.kind === undefined || thread.kind === filters.kind) &&
      (filters.status === undefined || thread.lastOutcome === filters.status),
  );
  const page = all.slice(query.offset, query.offset + query.limit);
  // `truncated` must mean "you are not seeing everything", whatever the cause.
  // The byte cap alone is close to unreachable on a real journal, so before
  // this the flag was effectively always false even when `limit` dropped rows.
  return {
    all,
    response: {
      threads: page,
      truncated: truncated || query.offset + page.length < all.length,
      total: all.length,
      offset: query.offset,
      limit: query.limit,
    },
  };
}

/**
 * Byte budget for the two per-thread routes (threat model H11).
 *
 * They used to read the current journal AND every archive in full, on the
 * argument that a thread a human explicitly opened must never be silently
 * truncated. That argument was right about the user need and wrong about the
 * cost: both routes are scored `viewer`, so a few concurrent GETs forced as
 * many full in-memory copies of a journal that nothing rotated. The budget is
 * ten times the list view's — a whole thread comfortably fits — and it reads
 * from the NEWEST file backwards, so what a truncated read keeps is the most
 * recent history rather than an arbitrary slice.
 */
const THREAD_DETAIL_SCAN_MAX_BYTES = 50 * 1024 * 1024;

/**
 * `GET /api/threads/detail?agent=X&thread=ID` -- the sequence of events for
 * one thread (current journal + archives), read within
 * {@link THREAD_DETAIL_SCAN_MAX_BYTES}.
 */
export async function buildThreadDetailApi(
  azizHome: string,
  agent: string,
  threadId: string,
): Promise<ThreadDetail> {
  const paths = webAgentPaths(azizHome, agent);
  const files = await journalFilesInOrder(paths);
  const { lines } = await readJournalBounded(files, THREAD_DETAIL_SCAN_MAX_BYTES);
  return buildThreadDetail(lines, threadId);
}

/** `GET /api/threads/export?agent=X&thread=ID` -- exact NDJSON, bounded like the detail route. */
export async function buildThreadExport(
  azizHome: string,
  agent: string,
  threadId: string,
): Promise<string> {
  const paths = webAgentPaths(azizHome, agent);
  const files = await journalFilesInOrder(paths);
  const { lines } = await readJournalBounded(files, THREAD_DETAIL_SCAN_MAX_BYTES);
  return exportThreadNdjson(lines, threadId);
}

export interface TimelineApiResponse {
  events: TimelineEvent[];
  truncated: boolean;
}

/** `GET /api/timeline?agent=X&limit=N&types=a,b` -- marker events only, newest first. */
export async function buildTimelineApi(
  azizHome: string,
  agent: string,
  limit: number,
  types: readonly string[] | undefined,
): Promise<TimelineApiResponse> {
  const paths = webAgentPaths(azizHome, agent);
  const files = await journalFilesInOrder(paths);
  const { lines, truncated } = await readJournalBounded(files, THREADS_SCAN_MAX_BYTES);
  // Ask for one more than requested: if it comes back, at least one event was
  // dropped by `limit` and the caller must be told (same rationale as
  // {@link buildThreadsApi}). The extra row is never returned.
  const events = buildTimeline(lines, {
    limit: limit + 1,
    ...(types !== undefined ? { types } : {}),
  });
  return {
    events: events.slice(0, limit),
    truncated: truncated || events.length > limit,
  };
}

export interface JournalSearchApiResponse {
  hits: JournalSearchHit[];
  truncated: boolean;
  /** Matching hits in the window read, before paging. Additive (lot « P2/P3 » §2). */
  total?: number;
  offset?: number;
  limit?: number;
}

/**
 * `GET /api/journal/search?agent=X&q=…&offset=&limit=&since=&until=&type=` --
 * `agent` absent scans every agent (each still bounded to
 * {@link THREADS_SCAN_MAX_BYTES}, so the total read grows with the number of
 * agents, not unbounded per agent).
 */
export async function buildJournalSearch(
  azizHome: string,
  agentFilter: string | undefined,
  text: string,
  query: ListQuery,
  type: string | undefined,
): Promise<{ response: JournalSearchApiResponse; all: JournalSearchHit[] }> {
  const names = agentFilter !== undefined ? [agentFilter] : await listAgentNames(azizHome);
  let truncated = false;
  const allLines: JournalLine[] = [];
  for (const name of names) {
    const paths = webAgentPaths(azizHome, name);
    const files = await journalFilesInOrder(paths);
    const result = await readJournalBounded(files, THREADS_SCAN_MAX_BYTES);
    if (result.truncated) truncated = true;
    // Filtering BEFORE the search (rather than after) is what keeps a narrow
    // window cheap: `searchJournalLines` walks every line it is handed.
    allLines.push(
      ...result.lines.filter(
        (line) => (type === undefined || line.type === type) && withinRange(line.ts, query),
      ),
    );
  }
  allLines.sort((a, b) => b.ts.localeCompare(a.ts) || b.seq - a.seq);
  const all = searchJournalLines(allLines, text);
  const page = all.slice(query.offset, query.offset + query.limit);
  return {
    all,
    response: {
      hits: page,
      truncated: truncated || query.offset + page.length < all.length,
      total: all.length,
      offset: query.offset,
      limit: query.limit,
    },
  };
}

/* ---- Dispatch ---- */

function isJournalSearch(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 3 && s[0] === 'api' && s[1] === 'journal' && s[2] === 'search';
}

function isThreadsList(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'threads';
}

function isThreadDetail(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 3 && s[0] === 'api' && s[1] === 'threads' && s[2] === 'detail';
}

function isThreadExport(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 3 && s[0] === 'api' && s[1] === 'threads' && s[2] === 'export';
}

function isTimeline(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'timeline';
}

function isJournalPage(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 3 && s[0] === 'api' && s[1] === 'journal';
}

export function matches(segments: readonly string[], method: string): boolean {
  return (
    isJournalSearch(segments, method) ||
    isThreadsList(segments, method) ||
    isThreadDetail(segments, method) ||
    isThreadExport(segments, method) ||
    isTimeline(segments, method) ||
    isJournalPage(segments, method)
  );
}

/** `nom d'agent invalide` -- the 400 every route here shares. */
function rejectAgent(res: ServerResponse, agent: string): void {
  writeJson(res, 400, { error: `nom d'agent invalide : ${agent}` });
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, url, segments, method } = ctx;
  const azizHome = ctx.azizHome;

  // Must be checked BEFORE the generic `/api/journal/<name>` route below --
  // both match `segments.length === 3 && segments[1] === 'journal'`, and
  // `search` would otherwise be parsed as an agent name.
  if (isJournalSearch(segments, method)) {
    const q = url.searchParams.get('q');
    if (q === null || q.trim() === '') {
      writeJson(res, 400, { error: 'q requis' });
      return;
    }
    const agentParam = url.searchParams.get('agent');
    let agentFilter: string | undefined;
    if (agentParam !== null && agentParam.trim() !== '') {
      try {
        agentRoot(azizHome, agentParam);
      } catch {
        rejectAgent(res, agentParam);
        return;
      }
      agentFilter = agentParam;
    }
    const listQuery = parseListQuery(url.searchParams, {
      limit: SEARCH_DEFAULT_LIMIT,
      maxLimit: SEARCH_MAX_LIMIT,
    });
    const type = stringParam(url.searchParams, 'type');
    const { response, all } = await buildJournalSearch(azizHome, agentFilter, q, listQuery, type);
    const format = parseExportFormat(url.searchParams);
    if (format !== undefined) {
      writeExport(res, format, `journal-search-${agentFilter ?? 'tous'}`, all, [
        'seq',
        'ts',
        'agent',
        'type',
        'data',
      ]);
      return;
    }
    writeJson(res, 200, response);
    return;
  }

  if (isThreadsList(segments, method)) {
    const agent = url.searchParams.get('agent');
    if (agent === null || agent.trim() === '') {
      writeJson(res, 400, { error: 'agent requis' });
      return;
    }
    try {
      agentRoot(azizHome, agent);
    } catch {
      rejectAgent(res, agent);
      return;
    }
    const listQuery = parseListQuery(url.searchParams, {
      limit: THREADS_DEFAULT_LIMIT,
      maxLimit: THREADS_MAX_LIMIT,
    });
    const { response, all } = await buildThreadsApi(azizHome, agent, listQuery, {
      kind: stringParam(url.searchParams, 'type'),
      status: stringParam(url.searchParams, 'status'),
    });
    const format = parseExportFormat(url.searchParams);
    if (format !== undefined) {
      writeExport(res, format, `fils-${agent}`, all, [
        'threadId',
        'kind',
        'title',
        'turns',
        'toolCalls',
        'costUsd',
        'lastOutcome',
        'firstAt',
        'lastAt',
      ]);
      return;
    }
    writeJson(res, 200, response);
    return;
  }

  if (isThreadDetail(segments, method)) {
    const agent = url.searchParams.get('agent');
    const thread = url.searchParams.get('thread');
    if (agent === null || agent.trim() === '' || thread === null || thread.trim() === '') {
      writeJson(res, 400, { error: 'agent et thread requis' });
      return;
    }
    try {
      agentRoot(azizHome, agent);
    } catch {
      rejectAgent(res, agent);
      return;
    }
    const detail = await buildThreadDetailApi(azizHome, agent, thread);
    // A thread id that matches no event at all does not exist. Answering 200
    // with an empty shell made a typo in the URL indistinguishable from a
    // real but silent thread.
    if (detail.events.length === 0) {
      writeJson(res, 404, { error: `fil introuvable : ${thread}` });
      return;
    }
    writeJson(res, 200, detail);
    return;
  }

  if (isThreadExport(segments, method)) {
    const agent = url.searchParams.get('agent');
    const thread = url.searchParams.get('thread');
    if (agent === null || agent.trim() === '' || thread === null || thread.trim() === '') {
      writeJson(res, 400, { error: 'agent et thread requis' });
      return;
    }
    try {
      agentRoot(azizHome, agent);
    } catch {
      rejectAgent(res, agent);
      return;
    }
    const ndjson = await buildThreadExport(azizHome, agent, thread);
    const safeFilename = `${agent}-${thread}`.replace(/[^A-Za-z0-9_.:-]/g, '_');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'application/x-ndjson',
      'content-disposition': `attachment; filename="${safeFilename}.ndjson"`,
    });
    res.end(ndjson);
    return;
  }

  if (isTimeline(segments, method)) {
    const agent = url.searchParams.get('agent');
    if (agent === null || agent.trim() === '') {
      writeJson(res, 400, { error: 'agent requis' });
      return;
    }
    try {
      agentRoot(azizHome, agent);
    } catch {
      rejectAgent(res, agent);
      return;
    }
    const limitRaw = url.searchParams.get('limit');
    let limit = TIMELINE_DEFAULT_LIMIT;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      limit =
        Number.isFinite(parsed) && parsed > 0
          ? Math.min(parsed, TIMELINE_MAX_LIMIT)
          : TIMELINE_DEFAULT_LIMIT;
    }
    const typesRaw = url.searchParams.get('types');
    const types =
      typesRaw !== null && typesRaw.trim() !== ''
        ? typesRaw
            .split(',')
            .map((t) => t.trim())
            .filter((t) => t.length > 0)
        : undefined;
    writeJson(res, 200, await buildTimelineApi(azizHome, agent, limit, types));
    return;
  }

  const name = segments[2]!;
  try {
    agentRoot(azizHome, name);
  } catch {
    rejectAgent(res, name);
    return;
  }
  const listQuery = parseListQuery(url.searchParams, {
    limit: DEFAULT_JOURNAL_LIMIT,
    maxLimit: MAX_JOURNAL_LIMIT,
  });
  const type = stringParam(url.searchParams, 'type');
  const format = parseExportFormat(url.searchParams);
  if (format !== undefined) {
    const { lines } = await readFilteredJournalLines(azizHome, name, listQuery, type);
    writeExport(res, format, `journal-${name}`, lines, ['seq', 'ts', 'agent', 'type', 'data']);
    return;
  }
  writeJson(res, 200, await buildJournalPage(azizHome, name, listQuery, type));
}
