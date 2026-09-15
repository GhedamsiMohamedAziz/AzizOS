/**
 * Phase 8 -- LOGS & DECISIONS: thread/iteration/timeline/search views over an
 * agent's own audit journal (current file + rotated archives), all read-only
 * and all boundedly.
 *
 * Pure aggregation lives here so it is directly testable against fixture
 * lines and reusable from both `@aziz/web`'s dashboard routes and
 * `@aziz/cli`'s `aziz journal thread` / `aziz journal search` (the CLI
 * already depends on `@aziz/web`, never the reverse -- see `agents.ts`'s own
 * doc comment for why).
 *
 * "Thread" here means: `threadId` when a line's `data.threadId` is a
 * non-empty string, else `data.messageId` (a Slack DM/mention with no thread
 * of its own, or an autonomy/retro turn whose `messageId` doubles as its
 * thread key -- see `runtime.ts`'s `session.start`). Events that carry
 * neither (an autonomy loop's own `task.circuit_opened`, a host lifecycle
 * event, ...) attach to whichever thread's turn was open when they were
 * journaled (tracked positionally, in journal order) and otherwise stand
 * alone in the timeline/search views.
 */

import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { pathExists } from '@aziz/core';

import { parseJournalLines, type JournalLine } from './journal-verify.js';

/** Mirrors `@aziz/agent-host`'s `AgentDirLayout` fields this module actually reads. */
export interface JournalPaths {
  journal: string;
  stateDir: string;
}

/**
 * Every journal file for this agent, oldest first: archives (`state/archive/
 * audit-*.ndjson`, sorted by name -- an ISO slug, so lexical order is
 * `journalFilesInOrder` (`commands/cost.ts`) exactly, re-derived here rather
 * than imported (`@aziz/web` must not depend on `@aziz/cli`).
 */
export async function journalFilesInOrder(paths: JournalPaths): Promise<string[]> {
  const archiveDir = join(paths.stateDir, 'archive');
  const files: string[] = [];
  if (await pathExists(archiveDir)) {
    const entries = await readdir(archiveDir);
    const archived = entries.filter((entry) => entry.endsWith('.ndjson')).sort();
    files.push(...archived.map((entry) => join(archiveDir, entry)));
  }
  if (await pathExists(paths.journal)) {
    files.push(paths.journal);
  }
  return files;
}

export interface BoundedJournalRead {
  /** Every parsed line found within the byte budget, in ascending (chronological) order. */
  lines: JournalLine[];
  /** `true` when the byte budget was hit before every file could be read in full. */
  truncated: boolean;
}

/**
 * Read up to `maxBytes` total across `files` (oldest-to-newest order, same
 * shape {@link journalFilesInOrder} returns), scanning from the NEWEST file
 * backwards so a bounded read always keeps the most recent history. A file
 * that doesn't fit in the remaining budget contributes only its trailing
 * `remaining` bytes (a leading partial line inside that window is dropped,
 * same strategy as `dashboard-server.ts`'s `readJournalTailWindow`), and
 * every earlier file is skipped entirely -- `truncated` is then `true`.
 */
export async function readJournalBounded(
  files: readonly string[],
  maxBytes: number,
): Promise<BoundedJournalRead> {
  const perFile: JournalLine[][] = [];
  let remaining = maxBytes;
  let truncated = false;

  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i]!;
    const handle = await open(file, 'r').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (handle === null) continue;
    try {
      const { size } = await handle.stat();
      if (size === 0) continue;

      if (size <= remaining) {
        const buffer = Buffer.alloc(size);
        await handle.read(buffer, 0, size, 0);
        perFile.unshift(parseJournalLines(buffer.toString('utf8')));
        remaining -= size;
        if (remaining <= 0 && i > 0) {
          truncated = true;
          break;
        }
      } else {
        const start = size - remaining;
        const buffer = Buffer.alloc(remaining);
        await handle.read(buffer, 0, remaining, start);
        let text = buffer.toString('utf8');
        const firstNewline = text.indexOf('\n');
        text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
        perFile.unshift(parseJournalLines(text));
        truncated = true;
        break;
      }
    } finally {
      await handle.close();
    }
  }

  return { lines: perFile.flat(), truncated };
}

// ---------------------------------------------------------------------------
// Thread aggregation
// ---------------------------------------------------------------------------

export type ThreadKind = 'slack' | 'task' | 'ambient' | 'retro' | 'other';

export interface ThreadApprovalCounts {
  requested: number;
  granted: number;
  denied: number;
  expired: number;
}

export type ThreadOutcome = 'done' | 'failed' | 'rate_limited' | 'running';

export interface ThreadSummary {
  threadId: string;
  kind: ThreadKind;
  channelId?: string;
  firstAt: string;
  lastAt: string;
  turns: number;
  toolCalls: number;
  approvals: ThreadApprovalCounts;
  costUsd: number;
  lastOutcome: ThreadOutcome;
  title: string;
}

const TITLE_MAX_CHARS = 120;
const OUTCOME_TYPES: Record<string, ThreadOutcome> = {
  'session.done': 'done',
  'session.failed': 'failed',
  'session.rate_limited': 'rate_limited',
};
const APPROVAL_TYPES: Record<string, keyof ThreadApprovalCounts> = {
  'approval.requested': 'requested',
  'approval.granted': 'granted',
  'approval.denied': 'denied',
  'approval.expired': 'expired',
};

interface ThreadAcc {
  threadId: string;
  channelId?: string;
  firstAt: string;
  lastAt: string;
  turns: number;
  toolCalls: number;
  approvals: ThreadApprovalCounts;
  costUsd: number;
  lastOutcome: ThreadOutcome;
  title?: string;
  sawAmbient: boolean;
}

function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

function classifyKind(threadId: string, acc: ThreadAcc): ThreadKind {
  if (threadId.startsWith('task:')) return 'task';
  if (threadId.startsWith('retro:')) return 'retro';
  if (acc.sawAmbient) return 'ambient';
  if (acc.channelId !== undefined) return 'slack';
  return 'other';
}

function finalizeSummary(acc: ThreadAcc): ThreadSummary {
  return {
    threadId: acc.threadId,
    kind: classifyKind(acc.threadId, acc),
    ...(acc.channelId !== undefined ? { channelId: acc.channelId } : {}),
    firstAt: acc.firstAt,
    lastAt: acc.lastAt,
    turns: acc.turns,
    toolCalls: acc.toolCalls,
    approvals: acc.approvals,
    costUsd: acc.costUsd,
    lastOutcome: acc.lastOutcome,
    title: acc.title ?? `Fil ${shortId(acc.threadId)}`,
  };
}

/** `threadId` when non-empty, else `messageId` -- the thread aggregation key throughout this module. */
function keyOf(threadId: unknown, messageId: string): string {
  return typeof threadId === 'string' && threadId.length > 0 ? threadId : messageId;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Build one {@link ThreadSummary} per thread found in `lines` (already
 * agent-scoped, ascending seq order). `tool.call`/`tool.result`/
 * `session.usage`/approval events carry only a `messageId` (or nothing at
 * all): they are attributed to the thread of the turn currently open
 * (the most recent unmatched `session.start`), which is exactly right since
 * a single agent host runs one turn at a time and journals strictly in
 * order.
 */
export function buildThreadSummaries(lines: readonly JournalLine[]): ThreadSummary[] {
  const threads = new Map<string, ThreadAcc>();
  const messageIdToThread = new Map<string, string>();
  let currentThreadId: string | null = null;
  let currentMessageId: string | null = null;

  function touch(threadId: string, ts: string): ThreadAcc {
    let acc = threads.get(threadId);
    if (acc === undefined) {
      acc = {
        threadId,
        firstAt: ts,
        lastAt: ts,
        turns: 0,
        toolCalls: 0,
        approvals: { requested: 0, granted: 0, denied: 0, expired: 0 },
        costUsd: 0,
        lastOutcome: 'running',
        sawAmbient: false,
      };
      threads.set(threadId, acc);
    } else if (ts < acc.firstAt) {
      acc.firstAt = ts;
    }
    if (ts > acc.lastAt) acc.lastAt = ts;
    return acc;
  }

  for (const line of lines) {
    const data = line.data;
    const text = asString(data['text']);

    switch (line.type) {
      case 'message.in': {
        const messageId = asString(data['messageId']);
        if (messageId === undefined) break;
        const threadId = keyOf(data['threadId'], messageId);
        messageIdToThread.set(messageId, threadId);
        const acc = touch(threadId, line.ts);
        const channelId = asString(data['channelId']);
        if (channelId !== undefined) acc.channelId = channelId;
        if (asString(data['kind']) === 'ambient') acc.sawAmbient = true;
        break;
      }
      case 'session.start': {
        const messageId = asString(data['messageId']);
        if (messageId === undefined) break;
        const threadId = keyOf(data['threadId'], messageId);
        messageIdToThread.set(messageId, threadId);
        currentThreadId = threadId;
        currentMessageId = messageId;
        const acc = touch(threadId, line.ts);
        acc.turns += 1;
        break;
      }
      case 'tool.call': {
        const messageId = asString(data['messageId']);
        const threadId =
          (messageId !== undefined ? messageIdToThread.get(messageId) : undefined) ??
          currentThreadId ??
          undefined;
        if (threadId === undefined) break;
        touch(threadId, line.ts).toolCalls += 1;
        break;
      }
      case 'session.usage': {
        const messageId = asString(data['messageId']);
        const threadId =
          (messageId !== undefined ? messageIdToThread.get(messageId) : undefined) ??
          currentThreadId ??
          undefined;
        if (threadId === undefined) break;
        const cost = asNumber(data['costUsd']);
        if (cost !== undefined) touch(threadId, line.ts).costUsd += cost;
        else touch(threadId, line.ts);
        break;
      }
      case 'session.done':
      case 'session.failed':
      case 'session.rate_limited': {
        const messageId = asString(data['messageId']);
        const threadId = keyOf(data['threadId'], messageId ?? currentMessageId ?? line.ts);
        const acc = touch(threadId, line.ts);
        acc.lastOutcome = OUTCOME_TYPES[line.type]!;
        if (currentMessageId !== null && messageId === currentMessageId) {
          currentThreadId = null;
          currentMessageId = null;
        }
        break;
      }
      default: {
        const bucket = APPROVAL_TYPES[line.type];
        if (bucket !== undefined) {
          if (currentThreadId !== null) {
            touch(currentThreadId, line.ts).approvals[bucket] += 1;
          }
          break;
        }
        if (line.type === 'slack.message.out') {
          const threadId = asString(data['threadId']) ?? currentThreadId ?? undefined;
          if (threadId !== undefined) {
            const acc = touch(threadId, line.ts);
            const channelId = asString(data['channelId']);
            if (channelId !== undefined) acc.channelId = channelId;
          }
        } else if (currentThreadId !== null) {
          touch(currentThreadId, line.ts);
        }
      }
    }

    if (text !== undefined) {
      const messageId = asString(data['messageId']);
      const threadId =
        asString(data['threadId']) ??
        (messageId !== undefined ? messageIdToThread.get(messageId) : undefined) ??
        currentThreadId ??
        undefined;
      if (threadId !== undefined) {
        const acc = threads.get(threadId);
        if (acc !== undefined && acc.title === undefined) {
          acc.title = text.length > TITLE_MAX_CHARS ? `${text.slice(0, TITLE_MAX_CHARS)}…` : text;
        }
      }
    }
  }

  return [...threads.values()]
    .map(finalizeSummary)
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

// ---------------------------------------------------------------------------
// Thread detail (the "iteration viewer")
// ---------------------------------------------------------------------------

export interface ThreadDetailEvent {
  seq: number;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ThreadIteration {
  sessionId: string | null;
  startedAt: string;
  endedAt?: string;
  outcome: ThreadOutcome;
  costUsd: number;
  toolCalls: number;
  /** Indices into the detail's `events` array. */
  events: number[];
}

export interface ThreadDetail {
  threadId: string;
  events: ThreadDetailEvent[];
  iterations: ThreadIteration[];
  totals: {
    turns: number;
    toolCalls: number;
    approvals: ThreadApprovalCounts;
    costUsd: number;
  };
}

/**
 * Every RAW journal line belonging to `threadId`, in order -- the selection
 * pass shared by {@link buildThreadDetail} and the export route (which needs
 * exact, unmodified lines, `hash`/`hmac` included, for a byte-faithful
 * NDJSON). An event is attributed to `threadId` under the exact same rules
 * {@link buildThreadSummaries} uses (`threadId`/`messageId` directly, else
 * the currently open turn, tracked over the FULL line set so an orphan event
 * belonging to another thread never leaks in): a `tool.call` with only a
 * `messageId` lands here iff that `messageId` resolves to `threadId`.
 */
export function selectThreadLines(lines: readonly JournalLine[], threadId: string): JournalLine[] {
  const selected: JournalLine[] = [];
  const messageIdToThread = new Map<string, string>();
  let currentThreadId: string | null = null;
  let currentMessageId: string | null = null;

  for (const line of lines) {
    const data = line.data;
    let belongsHere = false;

    switch (line.type) {
      case 'message.in': {
        const messageId = asString(data['messageId']);
        if (messageId === undefined) break;
        const key = keyOf(data['threadId'], messageId);
        messageIdToThread.set(messageId, key);
        belongsHere = key === threadId;
        break;
      }
      case 'session.start': {
        const messageId = asString(data['messageId']);
        if (messageId === undefined) break;
        const key = keyOf(data['threadId'], messageId);
        messageIdToThread.set(messageId, key);
        currentThreadId = key;
        currentMessageId = messageId;
        belongsHere = key === threadId;
        break;
      }
      case 'tool.call':
      case 'tool.result':
      case 'session.usage':
      case 'session.text':
      case 'session.error': {
        const messageId = asString(data['messageId']);
        const key =
          (messageId !== undefined ? messageIdToThread.get(messageId) : undefined) ??
          currentThreadId ??
          undefined;
        belongsHere = key === threadId;
        break;
      }
      case 'session.done':
      case 'session.failed':
      case 'session.rate_limited': {
        const messageId = asString(data['messageId']);
        const key = keyOf(data['threadId'], messageId ?? currentMessageId ?? line.ts);
        belongsHere = key === threadId;
        if (currentMessageId !== null && messageId === currentMessageId) {
          currentThreadId = null;
          currentMessageId = null;
        }
        break;
      }
      case 'slack.message.out': {
        const key = asString(data['threadId']) ?? currentThreadId ?? undefined;
        belongsHere = key === threadId;
        break;
      }
      default: {
        belongsHere = currentThreadId === threadId;
      }
    }

    if (belongsHere) selected.push(line);
  }

  return selected;
}

/**
 * Every journaled event belonging to `threadId` (via {@link
 * selectThreadLines}), in order, plus the same events re-grouped into
 * iterations (one per `session.start`...`session.done`/`failed`/
 * `rate_limited` span -- every remaining line here already belongs to this
 * one thread, so grouping is a simple local scan).
 */
export function buildThreadDetail(lines: readonly JournalLine[], threadId: string): ThreadDetail {
  const selected = selectThreadLines(lines, threadId);
  const events: ThreadDetailEvent[] = selected.map((line) => ({
    seq: line.seq,
    ts: line.ts,
    type: line.type,
    data: line.data,
  }));
  const iterations: ThreadIteration[] = [];
  let openIteration: ThreadIteration | null = null;

  const totals = {
    turns: 0,
    toolCalls: 0,
    approvals: { requested: 0, granted: 0, denied: 0, expired: 0 } satisfies ThreadApprovalCounts,
    costUsd: 0,
  };

  selected.forEach((line, index) => {
    const data = line.data;
    if (line.type === 'session.start') {
      totals.turns += 1;
      openIteration = {
        sessionId: asString(data['sessionId']) ?? null,
        startedAt: line.ts,
        outcome: 'running',
        costUsd: 0,
        toolCalls: 0,
        events: [index],
      };
      iterations.push(openIteration);
      return;
    }

    if (line.type === 'tool.call') {
      totals.toolCalls += 1;
      if (openIteration !== null) openIteration.toolCalls += 1;
    } else if (line.type === 'session.usage') {
      const cost = asNumber(data['costUsd']);
      if (cost !== undefined) {
        totals.costUsd += cost;
        if (openIteration !== null) openIteration.costUsd += cost;
      }
      const sessionId = asString(data['sessionId']);
      if (sessionId !== undefined && openIteration !== null) openIteration.sessionId = sessionId;
    } else if (
      line.type === 'session.done' ||
      line.type === 'session.failed' ||
      line.type === 'session.rate_limited'
    ) {
      if (openIteration !== null) {
        openIteration.outcome = OUTCOME_TYPES[line.type]!;
        openIteration.endedAt = line.ts;
      }
    } else {
      const bucket = APPROVAL_TYPES[line.type];
      if (bucket !== undefined) totals.approvals[bucket] += 1;
    }

    if (openIteration !== null) {
      openIteration.events.push(index);
      if (
        line.type === 'session.done' ||
        line.type === 'session.failed' ||
        line.type === 'session.rate_limited'
      ) {
        openIteration = null;
      }
    }
  });

  return { threadId, events, iterations, totals };
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export const TIMELINE_MARKER_TYPES: readonly string[] = [
  'session.start',
  'session.done',
  'session.failed',
  'session.rate_limited',
  'approval.requested',
  'approval.granted',
  'approval.denied',
  'approval.expired',
  'budget.exceeded',
  'task.circuit_opened',
  'agent.suspended',
  'agent.resumed',
  'company.task.status',
  'skill.acquired',
  'policy.violation.detected',
  'journal.rotated',
  'host.started',
  'host.stopped',
];

const TIMELINE_MARKER_SET = new Set(TIMELINE_MARKER_TYPES);

export interface TimelineEvent {
  seq: number;
  ts: string;
  type: string;
  agent: string;
  data: Record<string, unknown>;
}

/**
 * Marker-only events (see {@link TIMELINE_MARKER_TYPES}), optionally
 * narrowed to `types`, newest first, capped at `limit`.
 */
export function buildTimeline(
  lines: readonly JournalLine[],
  options: { types?: readonly string[]; limit: number },
): TimelineEvent[] {
  const allowed =
    options.types !== undefined
      ? new Set(options.types.filter((t) => TIMELINE_MARKER_SET.has(t)))
      : TIMELINE_MARKER_SET;
  const matched: TimelineEvent[] = [];
  for (const line of lines) {
    if (!allowed.has(line.type)) continue;
    matched.push({
      seq: line.seq,
      ts: line.ts,
      type: line.type,
      agent: line.agent,
      data: line.data,
    });
  }
  matched.sort((a, b) => b.seq - a.seq);
  return matched.slice(0, options.limit);
}

// ---------------------------------------------------------------------------
// Full-text search
// ---------------------------------------------------------------------------

export interface JournalSearchHit {
  seq: number;
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
}

/**
 * Every line (already possibly multi-agent, when the caller concatenated
 * several agents' bounded reads) whose `type` OR JSON-serialized `data`
 * contains `query`, case-insensitively. No index -- an honest bounded scan,
 * the bound enforced by the caller via {@link readJournalBounded}.
 */
export function searchJournalLines(
  lines: readonly JournalLine[],
  query: string,
): JournalSearchHit[] {
  const needle = query.toLowerCase();
  const hits: JournalSearchHit[] = [];
  for (const line of lines) {
    const haystack = `${line.type}\u0000${JSON.stringify(line.data)}`.toLowerCase();
    if (haystack.includes(needle)) {
      hits.push({
        seq: line.seq,
        ts: line.ts,
        agent: line.agent,
        type: line.type,
        data: line.data,
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Exact NDJSON for `threadId` (via {@link selectThreadLines}) -- the same
 * bytes that appear in the source journal(s), reconstructed via
 * `JSON.stringify` over the parsed RAW lines (`hash`/`hmac` included, never
 * the trimmed {@link ThreadDetailEvent} view). Safe because
 * {@link JournalLine}'s field order (`seq, ts, agent, type, data, prevHash,
 * hash, hmac`) and every nested object's key order are exactly what
 * `JSON.parse` preserved from the original `JSON.stringify`d line --
 * re-serializing reproduces the original bytes.
 */
export function exportThreadNdjson(lines: readonly JournalLine[], threadId: string): string {
  const selected = selectThreadLines(lines, threadId);
  return (
    selected.map((line) => JSON.stringify(line)).join('\n') + (selected.length > 0 ? '\n' : '')
  );
}

/** Read every journal file for `paths`, oldest-file-first, unbounded (used by exact-thread export/detail, which must never silently drop older iterations). */
export async function readAllJournalLines(paths: JournalPaths): Promise<JournalLine[]> {
  const files = await journalFilesInOrder(paths);
  const all: JournalLine[] = [];
  for (const file of files) {
    try {
      const raw = await readFile(file, 'utf8');
      all.push(...parseJournalLines(raw));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return all;
}
