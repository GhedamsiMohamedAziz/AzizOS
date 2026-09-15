/**
 * What every domain of the host socket protocol shares: the runtime state the
 * handlers receive as functions, and the preview a human is shown before
 * approving content (threat model H5).
 */

import type { Company } from '@aziz/company';
import {
  redactSecretMaterial,
  type AgentConfig,
  type ApprovalRequest,
  type ChannelPort,
  type PolicyRules,
  type Vault,
} from '@aziz/core';

import type { HostApprovalGate } from '../../approval-gate.js';
import type { MailChannelPort } from '../../mail/mail-port.js';
import type { MailSendQuota } from '../../mail/send-quota.js';
import type { SkillAcquirer } from '../../skills/acquirer.js';
import type { AccountRequestWindow } from '../account-requests.js';
import type { MemoryCoordinator } from '../memory-coordinator.js';
import type { PendingAskStore } from '../pending-asks.js';

/**
 * The EPHEMERAL rendering of what an approval is about: secret-masked,
 * truncated with an explicit marker, and flattened just enough that it cannot
 * forge the surrounding Block Kit / mail body it is inserted into.
 *
 * It never reaches the journal (see `ApprovalRequest.preview`), so the goal
 * here is legibility for the human plus the two things a screen still owes:
 * no live credential, and no unbounded blob.
 */
export function approvalPreview(text: string, maxChars: number): string {
  const masked = redactSecretMaterial(text).replace(/\r\n?/g, '\n');
  return masked.length > maxChars
    ? `${masked.slice(0, maxChars)}\n… (tronqué, ${String(masked.length)} caractères au total)`
    : masked;
}

/** What the runtime hands a {@link HostRequestHandlers}. */
export interface HostRequestHandlersDeps {
  readonly agent: string;
  readonly config: AgentConfig;
  readonly vault: Vault;
  readonly company: Company | null | undefined;
  readonly channel: ChannelPort | null;
  readonly mailPort: MailChannelPort | null;
  readonly mailQuota: MailSendQuota | null;
  readonly memory: MemoryCoordinator;
  readonly pendingAsks: PendingAskStore;
  readonly accountRequests: AccountRequestWindow;
  readonly askTimeoutMs: number;
  readonly askTimeoutOverrides: ReadonlyArray<{ match: string; timeoutMs: number }>;
  /** The approval gate, `undefined` before `start()` and after `shutdown()`. */
  readonly gate: () => HostApprovalGate | undefined;
  /** The skill acquirer, present only when acquisition is enabled and a catalogue was configured. */
  readonly skills: () => SkillAcquirer | undefined;
  /** The policy the host enforces right now, protected paths included. */
  readonly policy: () => PolicyRules;
  /** Channel/thread of the turn currently running, or `null` between turns. */
  readonly currentContext: () => { channelId: string; threadId: string } | null;
  /** Marks the running turn as having produced an outbound reply. */
  readonly markReplied: () => void;
  readonly pendingApprovals: () => Promise<ApprovalRequest[]>;
  /** `AgentRuntime.enqueueSystem`: self-assigned work, deduplicated on its key. */
  readonly enqueueSystem: (dedupeKey: string, text: string) => Promise<boolean>;
  /** Outbound reply through the voice lint. */
  readonly emitReply: (
    channelId: string,
    threadId: string,
    text: string,
    fallback: boolean,
  ) => Promise<void>;
  /** A message the HOST wrote, delivered without voice lint. */
  readonly emitHostNotice: (channelId: string, threadId: string, text: string) => Promise<void>;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}
