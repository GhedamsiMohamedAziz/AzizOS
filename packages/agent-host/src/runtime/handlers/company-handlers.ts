/**
 * The company tools: task status and notes, acting as an AGENT actor.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import type { Company, Task } from '@aziz/company';

import type { HostRequest } from '../../protocol.js';
import { type HostRequestHandlersDeps } from './shared.js';

export class CompanyHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * Company mutation from the agent (`mcp__azizco__task_update`).
   *
   * The actor is `{ kind: 'agent' }` deliberately: `Company` — not this
   * handler — is the access control point (rev. 2, §2). It lets an agent move
   * only tasks assigned to itself, and journals `company.access.denied`
   * before refusing, so an agent probing the boundary leaves evidence behind.
   */
  async onTaskUpdate(
    request: Extract<HostRequest, { kind: 'task_update' }>,
  ): Promise<{ ok: true; task: string; status: string }> {
    const company = this.requireCompany();
    const task = await company.updateTaskStatus(
      { name: this.deps.agent, kind: 'agent' },
      request.taskId,
      request.status as Parameters<Company['updateTaskStatus']>[2],
      request.note,
    );
    await this.deps.journal('company.task.updated', {
      task: task.id,
      status: task.status,
      note: request.note !== undefined,
    });
    await this.notifyTaskStatus(task, request.note);
    return { ok: true, task: task.id, status: task.status };
  }

  /**
   * Phase 5, lot C: `task.assign` stays human-only (rev. 2 §2, "Écarté et
   * pourquoi" in the phase-5 plan) — the handoff between roles goes through a
   * human at every step. Nothing observed a `review`/`done` transition before
   * this, so the human had no way to know a step ended short of polling
   * `aziz task list`. Best-effort and silent on failure: the task mutation
   * already succeeded in Company, and a Slack outage must not turn into an
   * MCP tool error for the agent.
   *
   * Deliberately ignores {@link currentContext}: an autonomy-driven turn runs
   * on the virtual `AUTONOMY_CHANNEL` ('autonomy', autonomy.ts), which is not
   * a real Slack channel id — posting there would either no-op or error. A
   * status notice always targets the agent's configured default channel.
   */
  private async notifyTaskStatus(task: Task, note: string | undefined): Promise<void> {
    if (task.status !== 'review' && task.status !== 'done') return;
    const channelId = this.deps.config.slack.channels[0] ?? '';
    if (channelId === '') return;
    const text =
      `Tâche « ${task.title} » → ${task.status}.` +
      (note !== undefined ? ` Note : ${note}` : '') +
      ` \`aziz task show ${task.id}\` pour le détail.`;
    try {
      await this.deps.emitHostNotice(channelId, '', text);
    } catch (error) {
      await this.deps.journal('company.task.notify_failed', {
        task: task.id,
        status: task.status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async onTaskNote(
    request: Extract<HostRequest, { kind: 'task_note' }>,
  ): Promise<{ ok: true; note: number }> {
    const company = this.requireCompany();
    const note = await company.addTaskNote(
      { name: this.deps.agent, kind: 'agent' },
      request.taskId,
      request.note,
    );
    await this.deps.journal('company.task.noted', { task: request.taskId, note: note.id });
    return { ok: true, note: note.id };
  }

  private requireCompany(): Company {
    const company = this.deps.company;
    if (company === undefined || company === null) {
      throw new Error("cet agent n'est pas relié à une company");
    }
    return company;
  }
}
