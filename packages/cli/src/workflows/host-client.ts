/**
 * One NDJSON round-trip from the SUPERVISOR to an agent's `state/host.sock`
 * (plan lot 3: « ask → socket hôte de l'agent », « notify → socket hôte »).
 *
 * This is the same dance `aziz approvals` does, and it authenticates the same
 * way: the OPERATOR token lives in `state/operator.token` (0600) inside the
 * agent's 0700 state directory, so being able to read it *is* the
 * local-operator privilege. `aziz watch` runs as that operator. `workflow_ask`
 * and `workflow_approval` are operator frames precisely because they come from
 * the supervisor's engine and never from a model (threat model C2).
 *
 * It reuses {@link defaultSendHostFrame} rather than re-implementing the
 * socket, and reports every failure as a VALUE: a workflow step must be able
 * to say "the host of `leo` is stopped" and retry on the next tick, never
 * crash the supervisor's tick loop.
 */

import { readFile } from 'node:fs/promises';

import { defaultSendHostFrame } from '../commands/approvals.js';
import { agentPaths, pathExists } from '../home.js';

/** What one frame produced, or why it could not be sent. */
export type AgentFrameResult =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/**
 * Default ceiling for a frame the host answers immediately (`workflow_ask`,
 * `workflow_approval`, `slack_reply`). Generous compared to the CLI's 5 s
 * because `slack_reply` may cost the host two voice-lint reformulation passes
 * before it answers (see `socket-client.ts`).
 */
export const AGENT_FRAME_TIMEOUT_MS = 180_000;

/** Send one authenticated frame to `agent`'s live host. */
export async function sendAgentFrame(
  azizHome: string,
  agent: string,
  frame: Record<string, unknown>,
  timeoutMs: number = AGENT_FRAME_TIMEOUT_MS,
): Promise<AgentFrameResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.socket))) {
    return { ok: false, error: `hôte de "${agent}" arrêté (${paths.socket} absent)` };
  }
  if (!(await pathExists(paths.operatorToken))) {
    return {
      ok: false,
      error: `hôte de "${agent}" non initialisé (${paths.operatorToken} absent)`,
    };
  }
  let token: string;
  try {
    token = (await readFile(paths.operatorToken, 'utf8')).trim();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (token.length === 0) {
    return { ok: false, error: `jeton opérateur vide pour "${agent}"` };
  }
  try {
    const value = await defaultSendHostFrame(paths.socket, { ...frame, token }, timeoutMs);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
