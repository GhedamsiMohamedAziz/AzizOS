/**
 * One NDJSON round-trip to an agent's `state/host.sock`: connect, write one
 * frame, read one line, close. Times out rather than hanging on an
 * unresponsive host, and reports a STOPPED host (`ENOENT`, `ECONNREFUSED`)
 * as its own error type rather than as a generic failure.
 *
 * This used to exist twice (`@aziz/cli`'s `defaultSendHostFrame` and
 * `@aziz/web`'s `sendHostFrame`), the second a copy of the first because the
 * dashboard could not import the CLI. Both now delegate here.
 */

import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';

/** Default ceiling on one round-trip. */
export const HOST_FRAME_TIMEOUT_MS = 5_000;

/**
 * A stopped host: the socket file is gone (`ENOENT`), or nothing is listening
 * on it (`ECONNREFUSED` -- a host killed with SIGKILL leaves its socket file
 * behind). The message names the host when the caller said which one, and
 * always the errno and the path, because the two cases have different
 * remedies (redeploy vs. remove the stale socket); the original error is kept
 * as `cause`.
 */
export class HostStoppedError extends Error {
  /** The underlying `ENOENT` / `ECONNREFUSED`, for callers that classify by code. */
  readonly code: string;

  constructor(code: string, socketPath: string, agent: string | undefined, cause: unknown) {
    const who = agent === undefined ? 'hôte arrêté' : `hôte arrêté pour "${agent}"`;
    super(`${who} (${code} : ${socketPath})`, { cause });
    this.name = 'HostStoppedError';
    this.code = code;
  }
}

export interface SendHostFrameOptions {
  /** Names the host in error messages. */
  agent?: string | undefined;
  timeoutMs?: number | undefined;
}

type HostResponse =
  { id: string; ok: true; result?: unknown } | { id: string; ok: false; error: string };

/**
 * Send `frame` to `socketPath` and resolve the first response line's `result`.
 *
 * Every host frame carries `id`, the correlation key the client mints and the
 * host echoes back; a frame without one is refused as "invalid frame" before
 * it is even parsed (`host-server.ts`). Callers pass only the payload, so it
 * is minted here.
 *
 * @throws {HostStoppedError} when the socket is absent or refuses the connection.
 */
export async function sendHostFrame(
  socketPath: string,
  frame: Record<string, unknown>,
  options: SendHostFrameOptions = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? HOST_FRAME_TIMEOUT_MS;
  const who = options.agent === undefined ? "l'hote" : `l'hote de "${options.agent}"`;
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new Error(`delai depasse (${String(timeoutMs)} ms) en attendant la reponse de ${who}`),
      );
    }, timeoutMs);
    timer.unref();

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ id: randomUUID(), ...frame })}\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      const line = buffer.slice(0, idx);
      finish(() => {
        try {
          const response = JSON.parse(line) as HostResponse;
          if (response.ok) {
            resolve(response.result);
          } else {
            reject(new Error(response.error));
          }
        } catch (error) {
          reject(new Error(`reponse illisible de ${who} : ${String(error)}`));
        }
      });
    });
    socket.once('error', (error) => {
      finish(() => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED') {
          reject(new HostStoppedError(code, socketPath, options.agent, error));
        } else {
          reject(error);
        }
      });
    });
  });
}
