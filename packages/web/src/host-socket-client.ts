/**
 * The dashboard's view of `@aziz/fleet`'s host socket client.
 *
 * The round-trip itself (connect, one frame, one line, timeout, stopped-host
 * detection) lives in `@aziz/fleet` since ADR-0019 §2; before that it was
 * re-implemented here because the dashboard could not import the CLI that
 * held it. This module keeps the dashboard's own signature (the agent name is
 * positional, the default timeout is the dashboard's 3 s) so its routes and
 * tests are untouched.
 */

import { sendHostFrame as sendFleetHostFrame } from '@aziz/fleet';

export { HostStoppedError } from '@aziz/fleet';

const DEFAULT_TIMEOUT_MS = 3_000;

/** Send `frame` (with `token`) to `socketPath`, resolving the first response line's `result`. */
export async function sendHostFrame(
  socketPath: string,
  frame: Record<string, unknown>,
  agent: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  return sendFleetHostFrame(socketPath, frame, { agent, timeoutMs });
}
