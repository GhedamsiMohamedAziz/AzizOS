/**
 * The three sources behind an agent's Console tab, and the cursor that lets a
 * dropped SSE connection resume where it left off (lot « Console temps réel »).
 *
 * WHY THREE SOURCES. "What is this agent doing right now?" is answered by
 * three different files, none of which is sufficient alone:
 *
 *  - `host` -- `state/host.log`: everything the agent-host process itself
 *    writes to stdout/stderr. This is where a crash, a socket error or a
 *    pong-timeout appears, and it is the only source that exists when the
 *    agent is failing to run sessions at all.
 *  - `session` -- `state/console/<sessionId>.ndjson`: the readable half of the
 *    `claude` child's stream-json output (tools, their redacted inputs, their
 *    truncated results, the assistant's text). Written by
 *    `ClaudeCliBackend`; see `@aziz/core`'s `console-log.ts`.
 *  - `journal` -- `state/audit.ndjson`, filtered to the families an operator
 *    watching a session cares about (`session.*`, `tool.*`, `message.*`,
 *    `approval.*`, `mail.*`, `workflow.*`). This is the structured spine: it
 *    says a turn started, what it cost and whether an approval is pending,
 *    which the other two never state outright.
 *
 * MASKING. `host.log` is raw process output and the journal is
 * operator-visible either way, but neither is guaranteed clean: a stack trace
 * can carry a URL with a token in it, and a misconfigured child can echo its
 * environment. So every line leaving here goes through `maskSecretLine`
 * (`@aziz/core`), the same gate the session writer already applies at write
 * time. Applying it again on READ is deliberate belt-and-braces: it also
 * covers the two sources nobody masks on the way in, and it covers session
 * files written by an older host.
 *
 * CURSORS. A byte offset per file, plus the journal's own `seq` -- not a line
 * number. These files are append-only, so an offset is stable, cheap to
 * resume from (no re-read of what was already sent) and self-correcting: an
 * offset past the end of a file means the file was rotated or truncated, and
 * the reader restarts it from zero rather than silently emitting nothing
 * forever.
 */

import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { maskSecretLine, readTailLines, type ConsoleLine } from '@aziz/core';

/** Which file a console line came from. The UI filters on this. */
export type ConsoleSource = 'host' | 'journal' | 'session';

/** `?source=` accepts these; anything else means "all three". */
export function parseConsoleSource(raw: string | undefined): ConsoleSource | undefined {
  return raw === 'host' || raw === 'journal' || raw === 'session' ? raw : undefined;
}

/** One line as the dashboard receives it. */
export interface ConsoleEntry {
  source: ConsoleSource;
  /** ISO-8601. The producer's own timestamp when it has one, else read time. */
  ts: string;
  /** `tool_use` / `tool_result` / `text` / `error` / `notice` / a journal event type. */
  kind: string;
  text: string;
  tool?: string;
  ok?: boolean;
  /** The session file this came from, for the `session` source. */
  sessionId?: string;
}

/**
 * Where a reader has got to in each source. Serialized into the SSE `id:`
 * field, so a reconnecting browser hands it straight back as `Last-Event-ID`.
 */
export interface ConsoleCursor {
  /** Byte offset into `state/host.log`. */
  host: number;
  /** Last `seq` already sent from `state/audit.ndjson`. */
  journal: number;
  /** Basename of the session console file being followed, `''` for none. */
  sessionFile: string;
  /** Byte offset into that session file. */
  session: number;
}

export const EMPTY_CURSOR: ConsoleCursor = { host: 0, journal: 0, sessionFile: '', session: 0 };

/** How many bytes one poll may pull from one file -- a burst must not become an unbounded read. */
const MAX_READ_BYTES = 256 * 1024;

/** Journal event families the console shows. Everything else is noise for this surface. */
const JOURNAL_PREFIXES = ['session.', 'tool.', 'message.', 'approval.', 'mail.', 'workflow.'];

/** Whether a journal event type belongs on the console. */
export function isConsoleJournalType(type: string): boolean {
  return JOURNAL_PREFIXES.some((prefix) => type.startsWith(prefix));
}

/**
 * `h|j|f|s` -- four fields, one line, no JSON. The value travels through an
 * SSE `id:` field, which is newline-delimited by protocol, so a format that
 * cannot contain a newline is the one that cannot corrupt the stream.
 */
export function serializeCursor(cursor: ConsoleCursor): string {
  return [
    String(cursor.host),
    String(cursor.journal),
    encodeURIComponent(cursor.sessionFile),
    String(cursor.session),
  ].join('|');
}

/** Parse a `Last-Event-ID`. Anything malformed reads as {@link EMPTY_CURSOR} -- a resume that cannot be trusted replays from the tail instead of guessing. */
export function parseCursor(raw: string | undefined): ConsoleCursor | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split('|');
  if (parts.length !== 4) return undefined;
  const host = Number.parseInt(parts[0] ?? '', 10);
  const journal = Number.parseInt(parts[1] ?? '', 10);
  const session = Number.parseInt(parts[3] ?? '', 10);
  if (!Number.isFinite(host) || !Number.isFinite(journal) || !Number.isFinite(session)) {
    return undefined;
  }
  if (host < 0 || journal < 0 || session < 0) return undefined;
  let sessionFile: string;
  try {
    sessionFile = decodeURIComponent(parts[2] ?? '');
  } catch {
    return undefined;
  }
  // The cursor is attacker-influenced (a client sends it back), and it becomes
  // a path segment below. Only the shape the writer actually produces passes.
  if (sessionFile !== '' && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.ndjson$/.test(sessionFile)) {
    return undefined;
  }
  return { host, journal, sessionFile, session };
}

/** Complete lines appended to `path` after `offset`, plus the offset to resume from. */
async function readAppended(
  path: string,
  offset: number,
): Promise<{ lines: string[]; offset: number }> {
  const size = await stat(path)
    .then((s) => s.size)
    .catch(() => -1);
  if (size < 0) return { lines: [], offset: 0 };
  // A file shorter than where we were is a file that was rotated or
  // truncated: start it over rather than reading from a meaningless offset.
  const from = size < offset ? 0 : offset;
  if (size === from) return { lines: [], offset: from };

  const start = Math.max(from, size - MAX_READ_BYTES);
  const handle = await open(path, 'r').catch(() => null);
  if (handle === null) return { lines: [], offset: from };
  try {
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    // `start > from` means the burst was bigger than one read window, so the
    // window opens MID-LINE: that leading fragment is the tail of a line whose
    // head we skipped, and emitting it would show the operator half a line as
    // if it were whole. Drop it, and count its bytes into the offset.
    let dropped = 0;
    if (start > from) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline === -1) return { lines: [], offset: size };
      dropped = Buffer.byteLength(text.slice(0, firstNewline + 1), 'utf8');
      text = text.slice(firstNewline + 1);
    }
    // Keep a trailing partial line for the next poll: a writer mid-append
    // must not be shown as a truncated line that never gets completed.
    const lastNewline = text.lastIndexOf('\n');
    // No newline in the window at all: nothing is complete yet. Do not advance
    // past `start`, or the line being written would be skipped once it lands.
    if (lastNewline === -1) return { lines: [], offset: start + dropped };
    const complete = text.slice(0, lastNewline);
    return {
      lines: complete.split('\n').filter((line) => line.length > 0),
      offset: start + dropped + Buffer.byteLength(complete, 'utf8') + 1,
    };
  } finally {
    await handle.close();
  }
}

/** The most recently written `*.ndjson` in `consoleDir`, or `''`. */
async function newestSessionFile(consoleDir: string): Promise<string> {
  const entries = await readdir(consoleDir, { withFileTypes: true }).catch(() => []);
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ndjson'))
    .map((entry) => entry.name);
  let best = '';
  let bestMtime = -1;
  for (const name of files) {
    const mtimeMs = await stat(join(consoleDir, name))
      .then((s) => s.mtimeMs)
      .catch(() => -1);
    if (mtimeMs > bestMtime) {
      bestMtime = mtimeMs;
      best = name;
    }
  }
  return best;
}

/** A `host.log` line: no structure at all, so it is timestamped on read. */
function hostEntry(line: string, now: string): ConsoleEntry {
  return { source: 'host', ts: now, kind: 'log', text: maskSecretLine(line) };
}

/** One stored {@link ConsoleLine} as an entry, re-masked on the way out. */
function sessionEntry(line: string, sessionId: string, now: string): ConsoleEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Partial<ConsoleLine>;
  if (typeof record.text !== 'string' || typeof record.kind !== 'string') return null;
  return {
    source: 'session',
    ts: typeof record.ts === 'string' ? record.ts : now,
    kind: record.kind,
    text: maskSecretLine(record.text),
    sessionId,
    ...(typeof record.tool === 'string' ? { tool: record.tool } : {}),
    ...(typeof record.ok === 'boolean' ? { ok: record.ok } : {}),
  };
}

/**
 * One journal line as an entry. The payload is rendered compactly rather than
 * described: the UI owns the French wording (`describe-event.ts`), and this
 * text is the fallback the export and a copy-paste rely on.
 */
function journalEntry(line: string, now: string): { entry: ConsoleEntry; seq: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as { seq?: unknown; ts?: unknown; type?: unknown; data?: unknown };
  if (typeof record.type !== 'string' || typeof record.seq !== 'number') return null;
  if (!isConsoleJournalType(record.type)) return null;
  const payload = record.data === undefined ? '' : JSON.stringify(record.data);
  return {
    seq: record.seq,
    entry: {
      source: 'journal',
      ts: typeof record.ts === 'string' ? record.ts : now,
      kind: record.type,
      text: maskSecretLine(payload),
    },
  };
}

/** The three files a console reads for one agent. */
export interface ConsolePaths {
  hostLog: string;
  journal: string;
  consoleDir: string;
}

/**
 * Everything appended since `cursor`, oldest first, plus the new cursor.
 *
 * Sources are read independently and then merged by timestamp, so a slow
 * source cannot hold up a fast one and a poll that finds nothing costs three
 * `stat` calls.
 */
export async function readConsoleSince(
  paths: ConsolePaths,
  cursor: ConsoleCursor,
  filter?: ConsoleSource,
): Promise<{ entries: ConsoleEntry[]; cursor: ConsoleCursor }> {
  const now = new Date().toISOString();
  const next: ConsoleCursor = { ...cursor };
  const entries: ConsoleEntry[] = [];

  if (filter === undefined || filter === 'host') {
    const { lines, offset } = await readAppended(paths.hostLog, cursor.host);
    next.host = offset;
    for (const line of lines) entries.push(hostEntry(line, now));
  }

  if (filter === undefined || filter === 'journal') {
    // The journal is read by TAIL rather than by offset: its lines are long
    // (a full hash-chained record) and most of them are filtered out here, so
    // a byte offset would be a poor predictor of how much is new. `seq` is
    // the authoritative order anyway, and it is monotonic.
    const lines = await readTailLines(paths.journal, 400).catch(() => []);
    let maxSeq = cursor.journal;
    for (const line of lines) {
      const parsed = journalEntry(line, now);
      if (parsed === null || parsed.seq <= cursor.journal) continue;
      entries.push(parsed.entry);
      if (parsed.seq > maxSeq) maxSeq = parsed.seq;
    }
    next.journal = maxSeq;
  }

  if (filter === undefined || filter === 'session') {
    const newest = await newestSessionFile(paths.consoleDir);
    if (newest !== '') {
      // A new session file means a new session: follow it from its start,
      // never from the previous file's offset.
      const restarted = newest !== cursor.sessionFile;
      const from = restarted ? 0 : cursor.session;
      const { lines, offset } = await readAppended(join(paths.consoleDir, newest), from);
      next.sessionFile = newest;
      next.session = offset;
      const sessionId = newest.replace(/\.ndjson$/, '');
      for (const line of lines) {
        const entry = sessionEntry(line, sessionId, now);
        if (entry !== null) entries.push(entry);
      }
    }
  }

  entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { entries, cursor: next };
}

/**
 * The last `limit` entries across the sources, and the cursor that follows
 * them -- what a browser gets on connect, and what the paginated history
 * route answers with.
 *
 * Reading a tail is a different problem from reading a delta (there is no
 * offset to start from), so it reads the last N lines of each file and merges,
 * rather than reusing {@link readConsoleSince} with a zero cursor -- which on
 * a 200 MB `host.log` would read the whole thing.
 */
export async function readConsoleTail(
  paths: ConsolePaths,
  limit: number,
  filter?: ConsoleSource,
): Promise<{ entries: ConsoleEntry[]; cursor: ConsoleCursor }> {
  const now = new Date().toISOString();
  const entries: ConsoleEntry[] = [];
  const cursor: ConsoleCursor = { ...EMPTY_CURSOR };

  if (filter === undefined || filter === 'host') {
    for (const line of await readTailLines(paths.hostLog, limit).catch(() => [])) {
      entries.push(hostEntry(line, now));
    }
    cursor.host = await stat(paths.hostLog)
      .then((s) => s.size)
      .catch(() => 0);
  }

  if (filter === undefined || filter === 'journal') {
    for (const line of await readTailLines(paths.journal, limit * 4).catch(() => [])) {
      const parsed = journalEntry(line, now);
      if (parsed === null) continue;
      entries.push(parsed.entry);
      if (parsed.seq > cursor.journal) cursor.journal = parsed.seq;
    }
  }

  if (filter === undefined || filter === 'session') {
    const newest = await newestSessionFile(paths.consoleDir);
    if (newest !== '') {
      const path = join(paths.consoleDir, newest);
      const sessionId = newest.replace(/\.ndjson$/, '');
      for (const line of await readTailLines(path, limit).catch(() => [])) {
        const entry = sessionEntry(line, sessionId, now);
        if (entry !== null) entries.push(entry);
      }
      cursor.sessionFile = newest;
      cursor.session = await stat(path)
        .then((s) => s.size)
        .catch(() => 0);
    }
  }

  entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { entries: entries.slice(-limit), cursor };
}

/** One entry as a line of the plain-text export. */
export function renderConsoleText(entry: ConsoleEntry): string {
  const tool = entry.tool === undefined ? '' : ` ${entry.tool}`;
  return `${entry.ts} [${entry.source}] ${entry.kind}${tool} ${entry.text}`;
}
