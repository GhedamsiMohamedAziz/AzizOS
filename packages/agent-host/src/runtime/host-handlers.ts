/**
 * The host socket protocol, seen from the agent's tools (ADR-0019 §3): one
 * domain module per family of frames under `handlers/`, wired into the
 * `HostSocketHandlers` table by {@link HostRequestHandlers.build}. Every
 * domain receives the same {@link HostRequestHandlersDeps}: what the running
 * host lends the protocol (the gate, the skills, the enforced policy, the
 * turn context, the outbound delivery with its voice lint), as functions.
 */

import type { HostSocketHandlers } from '../host-server.js';
import { ApprovalHandlers } from './handlers/approval-handlers.js';
import { ChannelHandlers } from './handlers/channel-handlers.js';
import { CompanyHandlers } from './handlers/company-handlers.js';
import { MailHandlers } from './handlers/mail-handlers.js';
import { MemoryHandlers } from './handlers/memory-handlers.js';
import type { HostRequestHandlersDeps } from './handlers/shared.js';
import { SkillsHandlers } from './handlers/skills-handlers.js';
import { WorkflowHandlers } from './handlers/workflow-handlers.js';

export { isReplyChannelAllowed } from './handlers/channel-handlers.js';
export type { HostRequestHandlersDeps } from './handlers/shared.js';

export class HostRequestHandlers {
  private readonly approvals: ApprovalHandlers;
  private readonly channel: ChannelHandlers;
  private readonly company: CompanyHandlers;
  private readonly mail: MailHandlers;
  private readonly memory: MemoryHandlers;
  private readonly skills: SkillsHandlers;
  private readonly workflows: WorkflowHandlers;

  constructor(deps: HostRequestHandlersDeps) {
    this.approvals = new ApprovalHandlers(deps);
    this.channel = new ChannelHandlers(deps);
    this.company = new CompanyHandlers(deps);
    this.mail = new MailHandlers(deps);
    this.memory = new MemoryHandlers(deps);
    this.skills = new SkillsHandlers(deps);
    this.workflows = new WorkflowHandlers(deps);
  }

  build(): HostSocketHandlers {
    return {
      onApprove: (request) => this.approvals.onApprove(request),
      onSlackReply: (request) => this.channel.onSlackReply(request),
      onSlackReact: (request) => this.channel.onSlackReact(request),
      onSlackStatus: (request) => this.channel.onSlackStatus(request),
      onMailSend: (request) => this.mail.onMailSend(request),
      onMemoryNote: (request) => this.memory.onMemoryNote(request),
      onMemoryRecall: (request) => this.memory.onMemoryRecall(request),
      onMemoryForget: (request) => this.memory.onMemoryForget(request),
      onTaskUpdate: (request) => this.company.onTaskUpdate(request),
      onTaskNote: (request) => this.company.onTaskNote(request),
      onSkillAcquire: (request) => this.skills.onSkillAcquire(request),
      onAccountRequest: (request) => this.skills.onAccountRequest(request),
      onWorkflowAsk: (request) => this.workflows.onWorkflowAsk(request),
      onWorkflowReply: (request) => this.workflows.onWorkflowReply(request),
      onWorkflowApproval: (request) => this.workflows.onWorkflowApproval(request),
      onApprovalsList: () => this.approvals.onApprovalsList(),
      onApprovalsResolve: (request) => this.approvals.onApprovalsResolve(request),
      onAuditNote: (request) => this.approvals.onAuditNote(request),
    };
  }
}
