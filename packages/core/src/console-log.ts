/**
 * The per-session agent console (lot « Console temps réel »).
 *
 * WHY THIS FILE EXISTS AT ALL. The audit journal deliberately records only
 * SHAPES of a session, never its content: `session.text` carries a
 * `textLength` and not a word of the text, `tool.call` carries the tool name
 * and its input KEYS and not one value (see `runtime.ts`'s
 * `journalExecutionEvent`, and the long note in `approval-gate.ts` about the
 * journal never becoming a secret sink). That is the right call for an
 * append-only, hash-chained, permanently retained file -- and it means the
 * journal cannot answer the question an operator actually asks while an agent
 * is working: *what is it doing right now?*
 *
 * So the readable half of a session goes somewhere else, with a different
 * retention contract: `state/console/<sessionId>.ndjson`, bounded
 * ({@link CONSOLE_MAX_FILE_BYTES} per session, {@link CONSOLE_MAX_FILES}
 * sessions kept), rotated, and never hash-chained -- it is a terminal
 * scrollback, not evidence.
 *
 * WHAT IS WRITTEN, and what is not:
 *  - `tool_use`: the tool name plus a REDACTED, bounded preview of its input.
 *    The redaction is `inputPreview`'s (`@aziz/agent-host`), the exact
 *    function that already stands between an agent's tool arguments and the
 *    journal -- not a second, weaker copy of the same idea.
 *  - `tool_result`: whether it succeeded, and the first
 *    {@link CONSOLE_MAX_RESULT_CHARS} of its text.
 *  - `text`: what the assistant said.
 *  - `error`: what went wrong.
 *
 * And, over all of it, a last gate: a line whose rendered content looks like
 * credential material ({@link looksLikeSecretMaterial}) is never stored -- the
 * whole line becomes {@link CONSOLE_MASKED_LINE}. Tool output is unstructured
 * (a `cat` of a file, a `git remote -v`, an `env`), so there is no key to
 * redact by name the way `inputPreview` can; the only available granularity is
 * the line, and the safe answer at that granularity is to drop it.
 */

import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { looksLikeSecretMaterial } from './events.js';

/** Hard cap on ONE session's console file. Past it, the session stops recording. */
export const CONSOLE_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** How many session files a `console/` directory keeps; the oldest are removed. */
export const CONSOLE_MAX_FILES = 50;

/** A `tool_result` is cut to this many characters -- a scrollback, not an archive. */
export const CONSOLE_MAX_RESULT_CHARS = 2048;

/** What replaces a line that looks like it carries credential material. */
export const CONSOLE_MASKED_LINE = '[ligne masquée : matériel secret]';

/** The kinds of line a session console holds. */
export type ConsoleLineKind = 'tool_use' | 'tool_result' | 'text' | 'error' | 'notice';

/** One line of an agent's console, as stored in `state/console/<sessionId>.ndjson`. */
export interface ConsoleLine {
  /** ISO-8601, when the line was produced. */
  ts: string;
  kind: ConsoleLineKind;
  /** Rendered content, already redacted and bounded. */
  text: string;
  /** Tool name, for `tool_use` / `tool_result`. */
  tool?: string;
  /** Whether a `tool_result` reported success. */
  ok?: boolean;
}

/**
 * Apply the last-gate secret check to one already-rendered line.
 *
 * Exported and tested directly: this is the single function standing between a
 * `claude` child's raw output and a file an operator streams to a browser, so
 * it is worth proving on its own rather than only through a full session.
 */
export function maskSecretLine(text: string): string {
  return looksLikeSecretMaterial(text) ? CONSOLE_MASKED_LINE : text;
}

/** `text`, cut to `max` characters with an ellipsis. */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Build a storable {@link ConsoleLine}: truncate, then mask. In that order --
 * masking first and truncating after could cut a masked marker in half, and
 * truncating a secret does not stop it being a secret (a bearer token's first
 * 2 KB is still the token).
 */
export function buildConsoleLine(
  kind: ConsoleLineKind,
  text: string,
  extra: { tool?: string | undefined; ok?: boolean | undefined } = {},
  now: Date = new Date(),
): ConsoleLine {
  const bounded = kind === 'tool_result' ? truncate(text, CONSOLE_MAX_RESULT_CHARS) : text;
  return {
    ts: now.toISOString(),
    kind,
    text: maskSecretLine(bounded),
    ...(extra.tool !== undefined ? { tool: extra.tool } : {}),
    ...(extra.ok !== undefined ? { ok: extra.ok } : {}),
  };
}

/**
 * Append-only writer for ONE session's console file.
 *
 * Failure policy: every write is best-effort and swallowed. This is
 * observability for a session that is otherwise running fine, and a full disk
 * or a `chmod`'d state directory must not be able to kill a turn a human is
 * waiting on. What it must never do is grow without bound, hence the byte
 * budget checked before every append.
 */
export class SessionConsoleWriter {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private written = 0;
  private stopped = false;
  /** Serializes appends: `run` streams events faster than a write completes. */
  private tail: Promise<void> = Promise.resolve();

  private constructor(filePath: string, maxBytes: number) {
    this.filePath = filePath;
    this.maxBytes = maxBytes;
  }

  /**
   * Open (creating it) the console file for `sessionId` under `consoleDir`,
   * pruning the directory down to {@link CONSOLE_MAX_FILES} first.
   *
   * Returns `null` when the directory could not be prepared -- the caller then
   * simply runs without a console, which is the correct degradation.
   */
  static async open(
    consoleDir: string,
    sessionId: string,
    options: { maxBytes?: number; maxFiles?: number } = {},
  ): Promise<SessionConsoleWriter | null> {
    // `sessionId` reaches this from `randomUUID()` or from a resumed session
    // id the CLI minted, but it becomes a PATH here, so it is validated rather
    // than trusted: no separator, no `..`, nothing but the UUID shape the CLI
    // actually produces.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(sessionId)) return null;
    try {
      await mkdir(consoleDir, { recursive: true, mode: 0o700 });
      await pruneConsoleDir(consoleDir, options.maxFiles ?? CONSOLE_MAX_FILES);
    } catch {
      return null;
    }
    return new SessionConsoleWriter(
      join(consoleDir, `${sessionId}.ndjson`),
      options.maxBytes ?? CONSOLE_MAX_FILE_BYTES,
    );
  }

  /** Queue one line for append. Never rejects; never blocks the caller's stream. */
  append(line: ConsoleLine): void {
    this.tail = this.tail.then(() => this.write(line)).catch(() => undefined);
  }

  /** Resolve once every queued append has settled. */
  async flush(): Promise<void> {
    await this.tail.catch(() => undefined);
  }

  private async write(line: ConsoleLine): Promise<void> {
    if (this.stopped) return;
    const payload = `${JSON.stringify(line)}\n`;
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (this.written + bytes > this.maxBytes) {
      // Say so, once, inside the file itself: a scrollback that just stops is
      // indistinguishable from an agent that went quiet.
      this.stopped = true;
      const notice = `${JSON.stringify(
        buildConsoleLine(
          'notice',
          `console tronquée : limite de ${String(this.maxBytes)} octets atteinte pour cette session`,
        ),
      )}\n`;
      await this.appendRaw(notice).catch(() => undefined);
      return;
    }
    await this.appendRaw(payload);
    this.written += bytes;
  }

  private async appendRaw(payload: string): Promise<void> {
    const handle = await open(this.filePath, 'a', 0o600);
    try {
      await handle.write(payload);
    } finally {
      await handle.close();
    }
  }
}

/**
 * Keep at most `maxFiles` console files in `consoleDir`, removing the oldest
 * by modification time. Rotation is per SESSION, not per byte: a session's
 * scrollback is only useful whole, so a file is either kept entire or dropped
 * entire -- never head-truncated into a transcript that starts mid-sentence.
 */
export async function pruneConsoleDir(consoleDir: string, maxFiles: number): Promise<void> {
  const entries = await readdir(consoleDir, { withFileTypes: true }).catch(() => []);
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ndjson'))
    .map((entry) => entry.name);
  if (files.length <= maxFiles) return;

  const dated = await Promise.all(
    files.map(async (name) => {
      const mtimeMs = await stat(join(consoleDir, name))
        .then((s) => s.mtimeMs)
        .catch(() => 0);
      return { name, mtimeMs };
    }),
  );
  dated.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const { name } of dated.slice(0, dated.length - maxFiles)) {
    await rm(join(consoleDir, name), { force: true }).catch(() => undefined);
  }
}
