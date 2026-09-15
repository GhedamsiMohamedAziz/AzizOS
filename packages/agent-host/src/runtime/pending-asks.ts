/**
 * The `workflow_ask` questions in flight, and where their answers and the
 * carried approvals land (ADR-0019 §3, extracted from `AgentRuntime`).
 *
 * Threat model M4: an answer only exists for a question this host was really
 * asked, and only once. Recorded on disk rather than in memory because a host
 * restart between the question and the answer is ordinary -- the engine polls
 * for minutes -- and an in-memory registry would turn every restart into "no
 * such question".
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * How many in-flight `workflow_ask` correlation ids are remembered (threat
 * model M4). Far above the engine's own `concurrency` ceiling of 5 and its
 * `fan_out` ceiling of 25, so a legitimate question is never evicted before
 * it is answered.
 */
export const MAX_PENDING_ASKS = 200;

export class PendingAskStore {
  private readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  private get path(): string {
    return join(this.stateDir, 'workflow-asks.json');
  }

  /**
   * The in-flight `workflow_ask` correlation ids, newest last.
   *
   * A plain list, capped: the engine's ids are minted from
   * `run.step.attempt`, so they are PREDICTABLE (threat model B5) — which is
   * exactly why the answer has to be matched against something the host
   * itself recorded rather than merely parsed.
   */
  async read(): Promise<string[]> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      const ids = (raw as { ids?: unknown }).ids;
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  private async write(ids: readonly string[]): Promise<void> {
    await writeFile(this.path, `${JSON.stringify({ ids })}\n`, { mode: 0o600 });
  }

  /**
   * Record one question as answerable.
   *
   * Bounded at {@link MAX_PENDING_ASKS}: the supervisor re-sends the same
   * question after a restart (the correlation id IS the dedupe key), and an
   * unbounded list would grow for the life of the agent. Dropping the OLDEST
   * entry is the right eviction: an id that old belongs to a run the engine
   * has long since failed on its own timeout.
   */
  async remember(correlationId: string): Promise<void> {
    const ids = (await this.read()).filter((id) => id !== correlationId);
    ids.push(correlationId);
    await this.write(ids.slice(-MAX_PENDING_ASKS));
  }

  /**
   * Consume one question, ONCE.
   *
   * Returns `false` when the id was never asked, or was already answered —
   * both refused (threat model M4). Before this, any holder of the model
   * token could write `state/workflow-replies/<anything>.json` for a
   * predictable id and have the engine consume it as the agent's answer,
   * including for a question that had not been asked yet.
   */
  async consume(correlationId: string): Promise<boolean> {
    const ids = await this.read();
    if (!ids.includes(correlationId)) return false;
    await this.write(ids.filter((id) => id !== correlationId));
    return true;
  }

  /** `state/workflow-replies/` — one JSON file per answered question. */
  get repliesDir(): string {
    return join(this.stateDir, 'workflow-replies');
  }

  /** `state/workflow-approvals/` — one JSON file per decision this host carried. */
  get approvalsDir(): string {
    return join(this.stateDir, 'workflow-approvals');
  }
}
