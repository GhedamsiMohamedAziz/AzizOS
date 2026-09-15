/**
 * Host-side approval gate (phase 1, lot C).
 *
 * Approvals are out-of-band by design (ADR-0003 rev. 2): the CLI's
 * `--permission-prompt-tool` calls the MCP `aziz_approve` tool, which relays
 * over the host socket to {@link HostApprovalGate.request}. This class owns
 * the decision, never the transport: posting the Block Kit message is the
 * injected `notify` callback's job, and the human's click arrives later
 * through {@link HostApprovalGate.resolve}.
 *
 * Two rules from the frozen {@link ApprovalGate} contract are enforced here:
 * expiry MUST deny, and a click from a user outside the agent's allow list
 * MUST be ignored and journaled (the request stays pending).
 *
 * WHAT IS JOURNALED, and why it changed (lot « P2/P3 » §2). Until now this
 * recorded the tool name, the reason and the *keys* of the tool input, never a
 * value -- on the argument that approval inputs routinely carry command lines
 * and payloads, and the audit journal must never become a secret sink. That
 * argument was right about secrets and wrong about usefulness: the resulting
 * history said `Bash` and nothing else, which answers none of the questions an
 * operator asks it ("what did I approve at 3am?"). So a BOUNDED preview of the
 * input now travels too ({@link inputPreview}), under three rules that keep the
 * sink closed:
 *
 *  - values under a secret-shaped key (token, password, secret, key,
 *    authorization, credential) are replaced by `***`, never written;
 *  - the whole preview is truncated to {@link INPUT_PREVIEW_MAX_CHARS};
 *  - it is a PREVIEW, never the input: nothing reads it back to re-execute.
 */

import { randomUUID } from 'node:crypto';

import type { ApprovalGate, ApprovalOutcome, ApprovalRequest, EventJournal } from '@aziz/core';

export interface HostApprovalGateOptions {
  journal: EventJournal;
  /** Agent name recorded on every journal event. */
  agent: string;
  /** Posts the request to the human (Block Kit in Slack, in practice). */
  notify: (request: ApprovalRequest) => Promise<void>;
  /** Used when the caller does not supply a positive `timeoutMs`. */
  defaultTimeoutMs: number;
}

interface PendingEntry {
  request: ApprovalRequest;
  settle: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
}

/** Hard cap on the journaled input preview. */
export const INPUT_PREVIEW_MAX_CHARS = 500;

/** Keys whose VALUE is never journaled, matched case-insensitively as a substring. */
const SECRET_KEY_PATTERN = /token|password|secret|key|authorization|credential/i;

/**
 * A bounded, redacted rendering of an approval's tool input.
 *
 * Exported for direct testing: this is the one function standing between the
 * agent's tool arguments and an append-only file, so it is worth proving on
 * its own rather than only through a full approval round-trip.
 */
export function inputPreview(input: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (const key of Object.keys(input).sort()) {
    if (SECRET_KEY_PATTERN.test(key)) {
      parts.push(`${key}=***`);
      continue;
    }
    const value = input[key];
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    parts.push(`${key}=${text ?? 'null'}`);
  }
  const joined = parts.join(' ');
  return joined.length > INPUT_PREVIEW_MAX_CHARS
    ? `${joined.slice(0, INPUT_PREVIEW_MAX_CHARS)}…`
    : joined;
}

/**
 * Journal-safe projection of an approval: keys, plus a redacted, bounded
 * preview of the INPUT.
 *
 * It enumerates what it writes instead of spreading `request`, and that is
 * deliberate: `ApprovalRequest.preview` (threat model H5) carries the body of
 * an outgoing mail or a shared-memory note for the human's SCREEN, and must
 * never reach this file. A field added to `ApprovalRequest` tomorrow is
 * likewise absent from the journal until someone decides otherwise here.
 */
function safeData(request: ApprovalRequest): Record<string, unknown> {
  return {
    id: request.id,
    tool: request.tool,
    reason: request.reason,
    inputKeys: Object.keys(request.input).sort(),
    inputPreview: inputPreview(request.input),
    timeoutMs: request.timeoutMs,
  };
}

export class HostApprovalGate implements ApprovalGate {
  private readonly journal: EventJournal;
  private readonly agent: string;
  private readonly notify: (request: ApprovalRequest) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly entries = new Map<string, PendingEntry>();

  constructor(options: HostApprovalGateOptions) {
    this.journal = options.journal;
    this.agent = options.agent;
    this.notify = options.notify;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
  }

  async request(request: Omit<ApprovalRequest, 'id' | 'requestedAt'>): Promise<ApprovalOutcome> {
    const timeoutMs = request.timeoutMs > 0 ? request.timeoutMs : this.defaultTimeoutMs;
    const full: ApprovalRequest = {
      ...request,
      timeoutMs,
      id: randomUUID(),
      requestedAt: new Date().toISOString(),
    };

    await this.append('approval.requested', safeData(full));

    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        void this.expire(full.id).catch(() => undefined);
      }, timeoutMs);
      // An outstanding approval must not, by itself, keep the host alive.
      timer.unref?.();
      this.entries.set(full.id, { request: full, settle: resolve, timer });
    });

    try {
      await this.notify(full);
    } catch (error) {
      // Fail closed: if the human was never asked, the answer is no.
      const entry = this.entries.get(full.id);
      if (entry !== undefined) {
        this.entries.delete(full.id);
        clearTimeout(entry.timer);
        await this.append('approval.notify_failed', {
          ...safeData(full),
          error: error instanceof Error ? error.message : String(error),
        });
        entry.settle({
          status: 'denied',
          by: 'system',
          at: new Date().toISOString(),
          note: 'notification failed',
        });
      }
    }

    return outcome;
  }

  /**
   * Apply a human's decision.
   *
   * @param isAuthorized whether `by` is in the agent's allow list. When false
   * the click is journaled as `approval.unauthorized_click` and ignored — the
   * request stays pending until a legitimate answer or the timeout.
   * @returns true if the request was resolved by this call.
   */
  async resolve(
    id: string,
    approved: boolean,
    by: string,
    isAuthorized: boolean,
  ): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return false;
    }
    if (!isAuthorized) {
      await this.append('approval.unauthorized_click', {
        ...safeData(entry.request),
        by,
        approved,
      });
      return false;
    }

    this.entries.delete(id);
    clearTimeout(entry.timer);

    const at = new Date().toISOString();
    const outcome: ApprovalOutcome = approved
      ? { status: 'approved', by, at }
      : { status: 'denied', by, at };
    await this.append(approved ? 'approval.granted' : 'approval.denied', {
      ...safeData(entry.request),
      by,
    });
    entry.settle(outcome);
    return true;
  }

  pending(): Promise<ApprovalRequest[]> {
    return Promise.resolve([...this.entries.values()].map((entry) => entry.request));
  }

  /**
   * Synchronous check for "at least one approval is currently outstanding".
   *
   * Exists so {@link ClaudeCliBackend}'s run-timeout watchdog can be
   * consulted on every tick without awaiting {@link pending} (which would
   * itself require the watchdog's callback to be async) — a run must never be
   * killed while the human it is waiting on has not yet answered.
   */
  hasPending(): boolean {
    return this.entries.size > 0;
  }

  /**
   * Cancel every pending request and settle it as expired, without touching
   * the journal. For orderly shutdown — prevents late expiry timers from
   * writing to a journal whose backing directory is already gone.
   */
  dispose(): void {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.settle({ status: 'expired', at: new Date().toISOString() });
    }
    this.entries.clear();
  }

  private async expire(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(id);
    clearTimeout(entry.timer);
    try {
      await this.append('approval.expired', safeData(entry.request));
    } catch {
      // Expiry denies even if the journal write fails (e.g. the host is
      // shutting down and the state directory is gone): never leave the CLI
      // waiting on a timer that already fired, and never let this rejection
      // escape a fire-and-forget timer callback.
    } finally {
      entry.settle({ status: 'expired', at: new Date().toISOString() });
    }
  }

  private async append(type: string, data: Record<string, unknown>): Promise<void> {
    await this.journal.append({
      ts: new Date().toISOString(),
      agent: this.agent,
      type,
      data,
    });
  }
}
