/**
 * The operational log of a process (ARCHITECTURE.md [R-18], plan M8): one
 * line per event on stderr, prefixed by the process name and an explicit
 * level, never a secret.
 *
 * Three streams exist and this is the third: the audit journal records
 * shapes (never content, hash-chained, kept for ever); the session console
 * records redacted content (rotated); THIS records what a process itself has
 * to say to whoever tails `state/host.log` or a systemd journal -- a
 * heartbeat that could not be written, a tick that failed, a fatal start.
 * `<process>: fatal: <message>` is the shape every process shell has always
 * printed; it is kept exactly.
 */

import { redactSecretMaterial } from './events.js';

export type OplogLevel = 'info' | 'warn' | 'error' | 'fatal';

/** Extra context for one line. `error` is rendered as its message (or the value's string form). */
export interface OplogFields {
  readonly error?: unknown;
  readonly [key: string]: unknown;
}

export interface Oplog {
  info(message: string, fields?: OplogFields): void;
  warn(message: string, fields?: OplogFields): void;
  error(message: string, fields?: OplogFields): void;
  /** A failure the process does not survive; the caller exits after it. */
  fatal(message: string, fields?: OplogFields): void;
}

/** `error instanceof Error ? error.message : String(error)`, spelled once. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A field value as text; never throws (a circular structure or a BigInt inside a catch block must not escalate). */
function fieldText(key: string, value: unknown): string {
  if (key === 'error') return errorText(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * One rendered line, without its trailing newline -- plus, for `error` and
 * `fatal` when the `error` field is an `Error`, its stack on indented lines
 * below (a daemon 500 without a stack is not diagnosable). Exported for
 * tests and custom sinks.
 */
export function formatOplogLine(
  processName: string,
  level: OplogLevel,
  message: string,
  fields?: OplogFields,
): string {
  const parts: string[] = [];
  let stack = '';
  if (fields !== undefined) {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      parts.push(`${key}=${fieldText(key, value)}`);
      if (key === 'error' && (level === 'error' || level === 'fatal') && value instanceof Error) {
        const lines = (value.stack ?? '').split('\n').slice(1);
        if (lines.length > 0) stack = `\n${lines.map((line) => `    ${line.trim()}`).join('\n')}`;
      }
    }
  }
  const suffix = parts.length === 0 ? '' : ` (${parts.join(', ')})`;
  return redactSecretMaterial(`${processName}: ${level}: ${message}${suffix}${stack}`);
}

/**
 * An {@link Oplog} for `processName`. The default sink writes to
 * `process.stderr`; tests pass their own.
 */
export function createOplog(
  processName: string,
  sink: (line: string) => void = (line) => {
    process.stderr.write(`${line}\n`);
  },
): Oplog {
  const emit = (level: OplogLevel, message: string, fields?: OplogFields): void => {
    sink(formatOplogLine(processName, level, message, fields));
  };
  return {
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    fatal: (message, fields) => emit('fatal', message, fields),
  };
}
