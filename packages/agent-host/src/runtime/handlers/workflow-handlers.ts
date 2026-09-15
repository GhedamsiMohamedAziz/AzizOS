/**
 * The supervisor's workflow engine, seen from an agent: ask, reply, carried approval.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { HostRequest } from '../../protocol.js';
import { type HostRequestHandlersDeps } from './shared.js';

export class WorkflowHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * `workflow_ask` — the supervisor asks this agent a question.
   *
   * It is exactly {@link enqueueSystem}, and nothing more: the message lands
   * in the ordinary inbox as self-assigned work, so the agent's presence
   * gating, its policy, its budget and its rhythm apply to a workflow
   * question the same way they apply to an autonomy candidate. The
   * correlation id IS the dedupe key, which is what makes a supervisor
   * restart re-send the same question without producing a second turn.
   */
  async onWorkflowAsk(
    request: Extract<HostRequest, { kind: 'workflow_ask' }>,
  ): Promise<{ ok: true; queued: boolean }> {
    const queued = await this.deps.enqueueSystem(
      `workflow:${request.correlationId}`,
      request.prompt,
    );
    // Threat model M4: the question is now IN FLIGHT, and only a question in
    // flight can be answered. Recorded on disk rather than in memory because
    // a host restart between the question and the answer is ordinary — the
    // engine polls for minutes — and an in-memory registry would turn every
    // restart into "no such question".
    await this.deps.pendingAsks.remember(request.correlationId);
    await this.deps.journal('workflow.ask.received', {
      correlationId: request.correlationId,
      queued,
      length: request.prompt.length,
    });
    return { ok: true, queued };
  }

  /**
   * `mcp__aziz__workflow_reply` — the agent's structured answer.
   *
   * Written to a file rather than answered on the socket, because the reader
   * is another process that polls on its own schedule and must still find the
   * answer after either side restarted. The file is 0600 inside the agent's
   * already-0700 state directory, and the correlation id's shape was enforced
   * on the transport (`host-server.ts`), so it can only ever name a file
   * inside that directory.
   *
   * The journal records the SIZE of the answer, never its content: an answer
   * is a business payload, and `audit.ndjson` is not where it belongs.
   */
  async onWorkflowReply(
    request: Extract<HostRequest, { kind: 'workflow_reply' }>,
  ): Promise<{ ok: true; correlationId: string }> {
    // Threat model M4: an answer only exists for a question this host was
    // really asked, and only once.
    if (!(await this.deps.pendingAsks.consume(request.correlationId))) {
      await this.deps.journal('workflow.reply.rejected', {
        correlationId: request.correlationId,
        reason: 'aucune question en vol pour cet identifiant',
      });
      throw new Error(
        `aucune question de workflow en attente pour « ${request.correlationId} » : ` +
          "une réponse ne peut être donnée qu'une fois, et seulement à une question posée",
      );
    }
    const dir = this.deps.pendingAsks.repliesDir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({
      correlationId: request.correlationId,
      agent: this.deps.agent,
      at: new Date().toISOString(),
      response: request.response,
    });
    await writeFile(join(dir, `${request.correlationId}.json`), `${payload}\n`, { mode: 0o600 });
    await this.deps.journal('workflow.reply', {
      correlationId: request.correlationId,
      ok: true,
      size: payload.length,
    });
    return { ok: true, correlationId: request.correlationId };
  }

  /**
   * `workflow_approval` — carry one workflow approval to a human on THIS
   * agent's channels.
   *
   * The decision itself belongs to the fleet file the supervisor owns; what
   * an agent adds is the way to reach someone: the same
   * {@link HostApprovalGate} that already backs `mail_send`, so the Block Kit
   * buttons, the DM fallback and the mail fallback all work here unchanged.
   *
   * The frame returns as soon as the human has been NOTIFIED — waiting for
   * the click would hold a supervisor socket open for hours. The outcome is
   * written to `state/workflow-approvals/<id>.json` when it lands, and the
   * supervisor polls it. If this host restarts before anyone clicks, nothing
   * is lost: the fleet request is still pending and still resolvable from the
   * dashboard.
   */
  async onWorkflowApproval(
    request: Extract<HostRequest, { kind: 'workflow_approval' }>,
  ): Promise<{ ok: true; notified: true }> {
    const gate = this.deps.gate();
    if (gate === undefined) {
      throw new Error('hôte non démarré : approbation impossible');
    }
    const timeoutMs =
      request.timeoutMs !== undefined && request.timeoutMs > 0
        ? request.timeoutMs
        : this.deps.askTimeoutMs;
    const fileName = `${request.approvalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
    await this.deps.journal('workflow.approval.notified', {
      approvalId: request.approvalId,
      timeoutMs,
    });
    // Deliberately not awaited: the gate resolves when a HUMAN answers, which
    // is minutes to hours away. The supervisor gets its answer from the file.
    void gate
      .request({
        agent: this.deps.agent,
        tool: 'workflow_approval',
        input: { approbation: request.summary, detail: request.body.slice(0, 500) },
        reason: `approbation demandée par un workflow (${request.approvalId})`,
        timeoutMs,
      })
      .then(async (outcome) => {
        const dir = this.deps.pendingAsks.approvalsDir;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(
          join(dir, fileName),
          `${JSON.stringify({
            approvalId: request.approvalId,
            status: outcome.status,
            by: outcome.status === 'expired' ? null : (outcome.by ?? null),
            at: outcome.at,
          })}\n`,
          { mode: 0o600 },
        );
        await this.deps.journal('workflow.approval.decided', {
          approvalId: request.approvalId,
          status: outcome.status,
        });
      })
      .catch((error: unknown) => {
        void this.deps
          .journal('workflow.approval.failed', {
            approvalId: request.approvalId,
            error: error instanceof Error ? error.message : String(error),
          })
          .catch(() => undefined);
      });
    return { ok: true, notified: true };
  }
}
