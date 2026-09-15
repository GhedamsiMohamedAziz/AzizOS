import type { MemoryScope } from '@aziz/core';

/**
 * Internal contracts for agent-host (phase 1). Frozen before fan-out.
 *
 * The MCP stdio server (spawned by the `claude` CLI via --mcp-config) talks
 * back to the host process over a Unix domain socket using newline-delimited
 * JSON frames. The socket path is passed in the AZIZ_HOST_SOCKET env var and
 * MUST be created 0600 inside the agent's private state directory.
 *
 * CONTRACT EXTENSION (phase 3, lot D) — this file was frozen before the phase-1
 * fan-out; four frame kinds are added here, and the addition is deliberate:
 *
 * - `memory_note` — the `aziz` MCP server's write path into the agent's own
 *   SQLite memory (phase 3, decision 4). It belongs to the existing `aziz`
 *   namespace because writing a note is not a governance mutation.
 * - `task_update` / `task_note` — the `azizco` MCP server (a SEPARATE stdio
 *   server, see mcp/company-server-main.ts). They mutate the company, so they
 *   live in their own namespace and are NOT auto-allowed by the generated CLI
 *   settings (revision 2 §1): they follow the agent's ordinary policy. The
 *   host relays them to `Company` with an `{ kind: 'agent' }` actor, so
 *   `Company`'s own access control — not this transport — decides whether an
 *   agent may touch a given task (revision 2 §2).
 * - `skill_acquire` (phase 4, revision 2 §1) — the `azizsk` MCP server's one
 *   tool. A THIRD stdio server, and a third namespace, for the same reason
 *   `azizco` exists: acquiring a capability is not a governance mutation but it
 *   is not an approval-bridge call either, so `mcp__azizsk__*` must be
 *   expressible as its own permission pattern and is deliberately NOT
 *   auto-allowed by the generated settings.
 * - `account_request` (phase 4, decision 3) — the `azizsk` server's second
 *   tool. It shares `azizsk`'s namespace with `skill_acquire` because it is
 *   the same kind of act: asking the HOST to widen what the agent can reach,
 *   under human approval, rather than doing it. It is likewise NOT
 *   auto-allowed by the generated settings.
 * - `approvals_list` / `approvals_resolve` — the CLI approval surface
 *   (revision 2 §6), used by `aziz approvals list|approve|deny`. Slack is not
 *   available yet, so the local operator answers `ask` decisions from a
 *   terminal. Authentication is the session token, which the host writes to
 *   `state/host.token` (0600) inside its own 0700 state directory: holding it
 *   means having read access to the agent's private state, which is exactly
 *   the local operator's privilege level.
 * - `audit_note` — comment un OUTIL local (aujourd'hui le helper
 *   `aziz git-credential`, invoqué par `git` au milieu d'un tour) fait
 *   inscrire un fait dans la chaîne d'audit de l'agent sans y écrire
 *   lui-même. La chaîne HMAC n'a qu'UN écrivain, l'hôte vivant ; un second
 *   processus qui y ajoute une ligne fait repartir la tête et la ligne
 *   suivante embarque un `prevHash` périmé, ce qui casse `journal.verify()`
 *   (constaté sur la suite token-fd, 2026-09-10). La trame renverse donc la
 *   responsabilité : l'outil DÉCRIT, l'hôte ÉCRIT. Elle est réservée à
 *   l'opérateur — un modèle qui pourrait l'émettre écrirait des faits
 *   arbitraires dans sa propre piste d'audit.
 */

/**
 * Memory scope as it travels on the wire. Spelled out rather than imported
 * from `@aziz/core` so this frozen transport contract cannot silently widen
 * the day a scope is added there: adding one here is a deliberate edit, and
 * `host-server.ts`'s `MEMORY_SCOPES` is checked against it.
 */
export type MemoryScopeFrame = MemoryScope;

/** One NDJSON frame from a socket client (MCP server, or the CLI) to the host. */
export type HostRequest =
  | {
      id: string;
      kind: 'slack_reply';
      channelId: string;
      threadId?: string | undefined;
      text: string;
    }
  | { id: string; kind: 'slack_react'; channelId: string; messageId: string; emoji: string }
  /**
   * CONTRACT EXTENSION (phase 9, canal mail) — the `aziz` MCP server's
   * `mail_send` tool, the mail channel's equivalent of `slack_reply`.
   *
   * It lives in the `aziz` namespace, alongside `slack_reply`, because it is
   * the same kind of act: the agent SPEAKING on a channel it owns. What makes
   * it different is where the decision sits — a mail can leave the
   * organization entirely, so the host applies `mail.send_policy`
   * (`ask`/`auto` + `auto_send_domains`) and a persisted daily cap before
   * anything reaches SMTP. Neither gate is expressible in this transport, and
   * neither is the MCP server's business.
   */
  | {
      id: string;
      kind: 'mail_send';
      to: string;
      subject: string;
      body: string;
      /** `Message-ID` being answered; the host defaults it to the current mail thread. */
      inReplyTo?: string | undefined;
    }
  | { id: string; kind: 'slack_status'; text: string; emoji?: string | undefined }
  | {
      id: string;
      kind: 'approve';
      tool: string;
      input: Record<string, unknown>;
      reason: string;
    }
  | {
      id: string;
      kind: 'memory_note';
      scope: MemoryScopeFrame;
      key: string;
      content: string;
    }
  /**
   * CONTRACT EXTENSION (mémoire v2, ADR-0008) — `memory_recall` /
   * `memory_forget`, the read and delete halves of what was until now a
   * write-only memory. They share `memory_note`'s `aziz` namespace for the
   * same reason it does: looking something up in one's own notes is not a
   * governance mutation.
   *
   * The host, not this transport, is what makes them safe: a recall never
   * returns another agent's memory, and a forget is refused on a pinned entry
   * (only a human unpins) and on the shared `team` scope entirely.
   */
  | {
      id: string;
      kind: 'memory_recall';
      /** Free text from the model; 1..200 chars, validated host-side. */
      query: string;
      /** One scope, or every scope when absent. */
      scope?: MemoryScopeFrame | undefined;
      /** At most 10; the host clamps. */
      limit?: number | undefined;
    }
  | { id: string; kind: 'memory_forget'; scope: MemoryScopeFrame; key: string }
  | {
      id: string;
      kind: 'task_update';
      taskId: string;
      status: string;
      note?: string | undefined;
    }
  | { id: string; kind: 'task_note'; taskId: string; note: string }
  | {
      id: string;
      kind: 'skill_acquire';
      /** What the model needs, in free text, or an exact catalogue name. */
      need: string;
      /**
       * Optional catalogue `repo` to disambiguate. It can only SELECT an
       * existing catalogue entry: a repository absent from the curated
       * catalogue is refused, never cloned. Letting the model name its own git
       * URL would be a general-purpose code download channel.
       */
      source?: string | undefined;
    }
  | {
      id: string;
      kind: 'account_request';
      /**
       * The third-party application the agent wants an account for, e.g.
       * `"linear"`. Free text from the model, so the host validates its shape
       * before it ever becomes a vault key or reaches a human's screen.
       */
      app: string;
    }
  /**
   * CONTRACT EXTENSION (workflows, lot 3) — the three frames that let the
   * SUPERVISOR's workflow engine use an agent without knowing anything about
   * its internals, and let the agent answer.
   *
   * `workflow_ask` and `workflow_approval` come from `aziz watch`, which
   * authenticates exactly like `aziz approvals` does: it holds the session
   * token because it can read `state/host.token`, i.e. it already has read
   * access to the agent's private state. They are deliberately NOT MCP tools —
   * no model ever sends them.
   *
   * `workflow_reply` is the other direction and IS a model-facing tool
   * (`mcp__aziz__workflow_reply`). It lives in the `aziz` namespace next to
   * `slack_reply`, because it is the same kind of act — the agent answering
   * on a channel the host owns — and it mutates nothing but a file in the
   * agent's own state directory.
   *
   * WHY A FILE, and not the socket. The engine polls for an answer that can
   * legitimately arrive minutes later, across a restart of either process. A
   * socket round-trip would mean the supervisor holding a connection open for
   * the whole turn (and losing the answer if either side bounced); a file in
   * `state/workflow-replies/` is written once, 0600, and is still there after
   * both processes have been restarted. Same reasoning for the outcome of a
   * `workflow_approval`, written to `state/workflow-approvals/`.
   */
  | { id: string; kind: 'workflow_ask'; correlationId: string; prompt: string }
  | {
      id: string;
      kind: 'workflow_reply';
      correlationId: string;
      /** The agent's structured answer; the engine validates it against the step's schema. */
      response: Record<string, unknown>;
    }
  | {
      id: string;
      kind: 'workflow_approval';
      approvalId: string;
      summary: string;
      body: string;
      /** How long the host's own gate keeps the request in front of a human. */
      timeoutMs?: number | undefined;
    }
  | { id: string; kind: 'approvals_list' }
  | {
      id: string;
      kind: 'approvals_resolve';
      /**
       * The approval's id. Named `approvalId` rather than `id` because every
       * frame already carries an `id`: the request/response correlation key,
       * which the client mints and the host echoes back.
       */
      approvalId: string;
      approved: boolean;
      by: string;
    }
  | {
      id: string;
      kind: 'audit_note';
      /** Le type d'événement à journaliser, p. ex. `'git.credential.served'`. */
      type: string;
      /** Sa charge utile. Jamais un secret : l'hôte la passe telle quelle au journal, qui la filtre. */
      data: Record<string, unknown>;
    };

/** One NDJSON frame back from the host. Correlated by `id`. */
export type HostResponse =
  { id: string; ok: true; result?: unknown } | { id: string; ok: false; error: string };

/** Row shape of the persistent inbox (SQLite table `messages`). */
export interface InboxRow {
  id: string;
  channel_id: string;
  thread_id: string | null;
  user_id: string;
  text: string;
  /** See {@link InboundMessage.kind} (`@aziz/core`) for `'ambient'`'s and `'mail'`'s contracts. */
  kind: 'mention' | 'dm' | 'thread_reply' | 'action' | 'ambient' | 'mail';
  /**
   * `queued -> processing -> done | failed`, plus `deferred` (phase 3, plan
   * rev. 2 §13): proactive work held outside `active_hours` or beyond
   * `max_proactive_per_hour`, which `Inbox.releaseDeferred` returns to
   * `queued` once `deferred_until` has passed.
   */
  state: 'queued' | 'processing' | 'done' | 'failed' | 'deferred';
  /** ISO-8601 instant a `deferred` message becomes eligible again. */
  deferred_until?: string | null;
  /**
   * JSON array of the user ids mentioned in the RAW channel text, in order
   * (phase 5, volet CTO §2). `null` for a row written before the column
   * existed, or by an adapter that reports no mentions — read it through
   * `Inbox.getMentions`, never by parsing it at the call site.
   */
  mentions?: string | null;
  created_at: string;
  updated_at: string;
}

/** Row shape of the thread -> Claude session router (SQLite table `sessions`). */
export interface SessionRow {
  /** Slack thread_ts (or synthetic id for `aziz chat`). */
  thread_id: string;
  channel_id: string;
  /** Claude Code session UUID (passed to --session-id / --resume). */
  session_id: string;
  created_at: string;
  last_active_at: string;
}
