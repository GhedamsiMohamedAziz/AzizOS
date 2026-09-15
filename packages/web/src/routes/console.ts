/**
 * Domaine « console temps reel » (lot « Console temps reel »).
 *
 * ```
 * GET /api/agents/<agent>/console?limit&before&source   une page d'historique
 * GET /api/agents/<agent>/console/stream                le flux SSE vivant
 * GET /api/agents/<agent>/console/export                la meme fenetre, en texte
 * ```
 *
 * Les trois sont `operator+`, pas `viewer` : la console est la CHOSE
 * elle-meme (le texte brut de l'assistant, les entrees d'outil, la stderr de
 * l'hote), pas une projection. `requiredRole` l'applique avant le dispatch.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { join } from 'node:path';
import type { ServerResponse } from 'node:http';

import { webAgentPaths, type WebAgentPaths } from '../agents.js';
import {
  parseConsoleSource,
  parseCursor,
  readConsoleSince,
  readConsoleTail,
  renderConsoleText,
  serializeCursor,
  type ConsoleCursor,
  type ConsoleEntry,
  type ConsolePaths,
  type ConsoleSource,
} from '../console-source.js';
import { stringParam } from '../list-query.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { SECURITY_HEADERS } from '../server/csp.js';
import { pathExists } from '../server/disk-read.js';
import { writeJson } from '../server/http.js';

export const domain = 'console';

export const routes: readonly RouteSpec[] = [
  {
    method: 'GET',
    path: '/api/agents/<agent>/console',
    role: 'operator',
    handler: 'routeAgentConsole',
  },
  {
    method: 'GET',
    path: '/api/agents/<agent>/console/stream',
    role: 'operator',
    handler: 'streamAgentConsole',
  },
  {
    method: 'GET',
    path: '/api/agents/<agent>/console/export',
    role: 'operator',
    handler: 'routeAgentConsole',
  },
];

// ---------------------------------------------------------------------------
// Agent console (lot « Console temps réel »)
// ---------------------------------------------------------------------------

/** Lines replayed to a browser the moment it connects, so the pane is never blank. */
const CONSOLE_TAIL_ON_CONNECT = 200;

/** Default and maximum page size of `GET …/console`. */
const CONSOLE_PAGE_SIZE = 200;
const CONSOLE_MAX_PAGE_SIZE = 1000;

/** Hard bound on one export, and on the window `?before=` pages through. */
const CONSOLE_EXPORT_MAX_LINES = 5000;

/** SSE comment heartbeat. Also how a stream whose client vanished is detected. */
const CONSOLE_HEARTBEAT_MS = 15_000;

/** How often each open stream looks for newly appended lines. */
const CONSOLE_POLL_MS = 1000;

/**
 * Live console streams this server will hold open at once, across every
 * principal and agent. A stream costs a socket, two timers and a poller; ten
 * is far above what a human fleet needs and far below what would matter.
 */
const MAX_CONSOLE_STREAMS = 10;

/** `GET /api/agents/<name>/console` — one page of history. */
export interface AgentConsolePage {
  agent: string;
  entries: ConsoleEntry[];
  /** True when older lines exist above this page. */
  hasMore: boolean;
}

/**
 * One SSE event. `id:` carries the cursor, so the browser hands it back as
 * `Last-Event-ID` on reconnect and the stream resumes instead of replaying.
 *
 * The payload is JSON on a single `data:` line: `JSON.stringify` cannot emit a
 * raw newline inside a string, so one line per event is guaranteed and the
 * multi-line `data:` folding rule never comes into play.
 */
function writeConsoleEvent(res: ServerResponse, entry: ConsoleEntry, cursor: ConsoleCursor): void {
  res.write(`id: ${serializeCursor(cursor)}\ndata: ${JSON.stringify(entry)}\n\n`);
}

/* ---- Dispatch ---- */

export function matches(segments: readonly string[], method: string): boolean {
  return (
    method === 'GET' &&
    segments.length >= 4 &&
    segments[0] === 'api' &&
    segments[1] === 'agents' &&
    segments[3] === 'console'
  );
}

export function handle(ctx: RouteContext): Promise<void> {
  return routeAgentConsole(ctx, ctx.segments);
}

/**
 * The three console routes, all `GET` and all `operator+`:
 *
 *  - `…/console` — one page of history (`limit`, `before`, `source`).
 *  - `…/console/stream` — the live SSE feed.
 *  - `…/console/export` — the same window as plain text, as a download.
 */
async function routeAgentConsole(ctx: RouteContext, segments: string[]): Promise<void> {
  const { res, url } = ctx;
  const agent = segments[2] ?? '';
  let paths: WebAgentPaths;
  try {
    paths = webAgentPaths(ctx.azizHome, agent);
  } catch {
    writeJson(res, 400, { error: `nom d'agent invalide : ${agent}` });
    return;
  }
  if (!(await pathExists(paths.agentYaml))) {
    writeJson(res, 404, { error: `agent "${agent}" introuvable` });
    return;
  }

  const consolePaths: ConsolePaths = {
    hostLog: join(paths.stateDir, 'host.log'),
    journal: paths.journal,
    consoleDir: join(paths.stateDir, 'console'),
  };
  const source = parseConsoleSource(stringParam(url.searchParams, 'source'));
  const action = segments[4];

  if (action === 'stream' && segments.length === 5) {
    await streamAgentConsole(ctx, agent, consolePaths, source);
    return;
  }
  if (action === 'export' && segments.length === 5) {
    const { entries } = await readConsoleTail(consolePaths, CONSOLE_EXPORT_MAX_LINES, source);
    const body = entries.map(renderConsoleText).join('\n');
    const safeName = `console-${agent}`.replace(/[^A-Za-z0-9_.:-]/g, '_');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${safeName}.txt"`,
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    });
    res.end(body);
    return;
  }
  if (action !== undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }

  // History. `before` is an ISO-8601 upper bound rather than an offset: the
  // console is a tail that keeps growing, and an offset counted from the end
  // of a growing list shifts under the reader between two pages.
  const limit = Math.min(
    Math.max(Number.parseInt(url.searchParams.get('limit') ?? '', 10) || CONSOLE_PAGE_SIZE, 1),
    CONSOLE_MAX_PAGE_SIZE,
  );
  const before = stringParam(url.searchParams, 'before');
  const { entries } = await readConsoleTail(
    consolePaths,
    before === undefined ? limit : CONSOLE_EXPORT_MAX_LINES,
    source,
  );
  const windowed = before === undefined ? entries : entries.filter((e) => e.ts < before);
  const page = windowed.slice(-limit);
  const body: AgentConsolePage = {
    agent,
    entries: page,
    // "There is more above this page" -- what the UI needs to decide
    // whether to offer « Charger plus », and the only honest answer it can
    // give without counting a file it deliberately never reads whole.
    hasMore: windowed.length > page.length,
  };
  writeJson(res, 200, body);
}

/**
 * The live feed: `text/event-stream`, one SSE event per console line, a
 * comment heartbeat every {@link CONSOLE_HEARTBEAT_MS}, and an `id:` on
 * every event so a reconnecting browser resumes with `Last-Event-ID`.
 *
 * SSE rather than a WebSocket: this is one-way, it survives a proxy that
 * only speaks HTTP, it reconnects on its own, and `Last-Event-ID` is exactly
 * the resume primitive this needs — a WebSocket would mean writing all four
 * of those by hand (see ADR-0013).
 */
async function streamAgentConsole(
  ctx: RouteContext,
  agent: string,
  paths: ConsolePaths,
  source: ConsoleSource | undefined,
): Promise<void> {
  const { req, res, url, principal } = ctx;
  // Evict this caller's own previous stream for this agent BEFORE testing
  // the global cap: a reload replaces a stream rather than adding one, so it
  // must keep working even on a saturated server. Doing it the other way
  // round would make a busy dashboard refuse the one request guaranteed not
  // to cost it anything.
  const key = `${principal.id}|${agent}`;
  closeExistingConsoleStream(ctx, key);

  if (ctx.consoleStreams.size >= MAX_CONSOLE_STREAMS) {
    writeJson(res, 503, {
      error: `trop de consoles ouvertes (${String(MAX_CONSOLE_STREAMS)} au maximum)`,
    });
    return;
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': 'text/event-stream; charset=utf-8',
    connection: 'keep-alive',
    // Some proxies buffer a streamed response into uselessness; this is the
    // conventional opt-out and costs nothing when nothing is in the way.
    'x-accel-buffering': 'no',
  });

  // `Last-Event-ID` is the browser's own resume header; `?lastEventId=` is
  // the same value for a client that cannot set headers on a stream.
  const resumeFrom =
    parseCursor(
      typeof req.headers['last-event-id'] === 'string'
        ? req.headers['last-event-id']
        : (stringParam(url.searchParams, 'lastEventId') ?? undefined),
    ) ?? undefined;

  let cursor: ConsoleCursor;
  if (resumeFrom === undefined) {
    // A fresh connection opens on the tail, so a console is never blank on
    // arrival while an agent is plainly working.
    const tail = await readConsoleTail(paths, CONSOLE_TAIL_ON_CONNECT, source);
    cursor = tail.cursor;
    for (const entry of tail.entries) writeConsoleEvent(res, entry, cursor);
  } else {
    cursor = resumeFrom;
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearInterval(poll);
    ctx.consoleStreams.delete(key);
    res.end();
  };

  const heartbeat = setInterval(() => {
    // An SSE comment line: ignored by every client, and enough to keep the
    // socket (and any intermediary's idle timer) awake on an agent that has
    // had nothing to say for a while. The stream itself is collected by the
    // `close` handler below, not by this write.
    res.write(': ping\n\n');
  }, CONSOLE_HEARTBEAT_MS);
  heartbeat.unref?.();

  let polling = false;
  const poll = setInterval(() => {
    // Never overlap: a slow disk must not queue up readers on the same file.
    if (polling || closed) return;
    polling = true;
    void readConsoleSince(paths, cursor, source)
      .then(({ entries, cursor: next }) => {
        cursor = next;
        for (const entry of entries) writeConsoleEvent(res, entry, cursor);
      })
      .catch(() => undefined)
      .finally(() => {
        polling = false;
      });
  }, CONSOLE_POLL_MS);
  poll.unref?.();

  ctx.consoleStreams.set(key, close);
  req.on('close', close);
  res.on('error', close);
}

/** Evict this principal's previous stream for the same agent, so a reload replaces rather than stacks. */
function closeExistingConsoleStream(ctx: RouteContext, key: string): void {
  ctx.consoleStreams.get(key)?.();
  ctx.consoleStreams.delete(key);
}
