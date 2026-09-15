/**
 * The memory tools: recall, forget, note (own, and team behind the gate).
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import { isSqliteBusyError, type MemoryBackend } from '@aziz/core';
import {
  renderMemoryRecall,
  type MemoryRef,
  type MemorySearchResult,
  type SqliteMemoryBackend,
} from '@aziz/memory';

import type { HostRequest } from '../../protocol.js';
import { approvalPreview, type HostRequestHandlersDeps } from './shared.js';

/** Scope whose rows live in the shared team database rather than the agent's own. */
const TEAM_SCOPE = 'team';

/**
 * How much of a shared-memory note a human is shown. Team notes are capped at
 * 2000 characters upstream, so this is a summary of a short text, not an
 * excerpt of a document.
 */
const TEAM_NOTE_PREVIEW_CHARS = 400;

export class MemoryHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * `mcp__aziz__memory_recall` (mémoire v2 §2): an EXPLICIT lookup across the
   * agent's own memory and the team's.
   *
   * Unlike the automatic per-turn recall, this one counts: every returned row
   * gets its `recall_count` bumped and its `last_recalled_at` stamped, which
   * is precisely the signal the ranking is built on — a note an agent went
   * looking for is worth more than one that merely matched some words.
   *
   * The result is FENCED before it reaches the model (same framing as the
   * digest): a note may quote text somebody else wrote, and the tool result
   * lands in the transcript exactly where an injection would want to be.
   */
  async onMemoryRecall(
    request: Extract<HostRequest, { kind: 'memory_recall' }>,
  ): Promise<{ ok: true; count: number; text: string }> {
    if (!this.deps.memory.hasAny()) {
      throw new Error("cet agent n'a pas de mémoire builtin-sqlite activée");
    }
    const limit = Math.min(10, Math.max(1, request.limit ?? 5));
    let hits: Array<{ backend: SqliteMemoryBackend; hit: MemorySearchResult }>;
    try {
      hits = this.deps.memory.search(request.query, request.scope, limit);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        await this.deps.journal('db.busy', { op: 'memory_recall' });
      }
      throw error;
    }
    // Attribute each hit back to the database it came from: own and team rows
    // are counted in their own file, never in each other's.
    const byBackend = new Map<SqliteMemoryBackend, MemoryRef[]>();
    for (const { backend, hit } of hits) {
      const refs = byBackend.get(backend);
      const ref: MemoryRef = { scope: hit.scope, key: hit.key };
      if (refs === undefined) {
        byBackend.set(backend, [ref]);
      } else {
        refs.push(ref);
      }
    }
    for (const [backend, refs] of byBackend) {
      await backend.markRecalled(refs);
    }
    const block = renderMemoryRecall(
      hits.map(({ hit }) => hit),
      this.deps.config.memory.context_recall.max_tokens,
    );
    await this.deps.journal('memory.recall', {
      scope: request.scope ?? null,
      queryLength: request.query.length,
      count: hits.length,
    });
    return { ok: true, count: hits.length, text: block.text };
  }

  /**
   * `mcp__aziz__memory_forget` (mémoire v2 §3).
   *
   * Two things an agent may never do, both refused here rather than in the
   * transport: forget a PINNED note (a human pinned it precisely so it would
   * survive the agent's own judgement — only `aziz memory unpin` reopens
   * that), and forget anything in the shared `team` scope (deleting the
   * company's memory is not a decision one agent takes alone).
   */
  async onMemoryForget(
    request: Extract<HostRequest, { kind: 'memory_forget' }>,
  ): Promise<{ ok: true }> {
    const memory = this.deps.memory.own;
    if (memory === undefined) {
      throw new Error("cet agent n'a pas de mémoire builtin-sqlite activée");
    }
    if (request.scope === TEAM_SCOPE) {
      await this.deps.journal('memory.forget.refused', { scope: request.scope, key: request.key });
      throw new Error(
        "la mémoire d'équipe ne s'oublie pas depuis un agent : demande à un humain (aziz memory team forget)",
      );
    }
    let result: { ok: boolean; reason?: string };
    try {
      result = await memory.forget(request.scope, request.key);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        await this.deps.journal('db.busy', { op: 'memory_forget' });
      }
      throw error;
    }
    if (!result.ok) {
      await this.deps.journal('memory.forget.refused', {
        scope: request.scope,
        key: request.key,
        reason: result.reason ?? 'inconnu',
      });
      throw new Error(
        result.reason === 'entree epinglee'
          ? `note "${request.key}" épinglée par un humain : seul un humain peut la désépingler`
          : `note "${request.key}" introuvable dans le scope "${request.scope}"`,
      );
    }
    await this.deps.journal('memory.forget', { scope: request.scope, key: request.key });
    return { ok: true };
  }

  /** Write one note into the agent's own memory (phase 3, decision 4). */

  async onMemoryNote(
    request: Extract<HostRequest, { kind: 'memory_note' }>,
  ): Promise<{ ok: true }> {
    if (request.scope === TEAM_SCOPE) {
      return this.onTeamMemoryNote(request);
    }
    const memory: MemoryBackend | undefined = this.deps.memory.own;
    if (memory === undefined) {
      throw new Error("cet agent n'a pas de mémoire builtin-sqlite activée");
    }
    // The backend caps the content at 2000 characters (rev. 2, §10). A
    // SQLITE_BUSY here is a transient collision with another opener of
    // `memory.sqlite` (the CLI's `aziz memory` viewer, most often), never a
    // reason to fail this call silently into the generic branch below: it is
    // journaled distinctly (`db.busy`) so an operator can tell "the note
    // never landed, retry" from "the memory backend is actually broken"
    // (incident 2026-09-07 — this path, along with `recordSpend` and
    // presence recording, must never take the whole host down with it; the
    // socket server already isolates one request's throw from the process,
    // so what changes here is observability, not survival).
    try {
      await memory.note(request.scope, request.key, request.content);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        await this.deps.journal('db.busy', { op: 'memory_note' });
      }
      throw error;
    }
    this.deps.memory.countNote();
    await this.deps.journal('memory.note', {
      scope: request.scope,
      key: request.key,
      contentLength: request.content.length,
    });
    return { ok: true };
  }

  /**
   * `memory_note scope=team` — a write into the COMPANY's memory, behind the
   * approval gate (mémoire v2 §7), exactly like {@link onMailSend}.
   *
   * The reason is the same one that puts `mail_send` there: the act leaves the
   * agent's own boundary. A note in `team` is read by every colleague at the
   * start of every session, so one agent's mistaken conclusion would become
   * the whole company's premise. Fail-closed without a gate — no host, no
   * write — and the KEY, never the content, is what a human is asked about.
   */
  async onTeamMemoryNote(
    request: Extract<HostRequest, { kind: 'memory_note' }>,
  ): Promise<{ ok: true }> {
    const memory = this.deps.memory.team;
    if (memory === undefined) {
      throw new Error("la mémoire d'équipe n'est pas disponible sur cet hôte");
    }
    const gate = this.deps.gate();
    if (gate === undefined) {
      await this.deps.journal('memory.team.blocked', {
        key: request.key,
        reason: 'hôte non démarré : approbation impossible',
      });
      throw new Error('hôte non démarré : approbation impossible');
    }
    const outcome = await gate.request({
      agent: this.deps.agent,
      tool: 'memory_note',
      input: { scope: TEAM_SCOPE, key: request.key },
      // Threat model H5: the KEY said nothing about the payload, and a note in
      // `team` is read by every colleague at the start of every session — an
      // anodyne key was all it took to plant an injection the whole company
      // then treats as its own premise. The content is shown; the journal
      // keeps its length, as before.
      preview: approvalPreview(request.content, TEAM_NOTE_PREVIEW_CHARS),
      reason: `écriture dans la mémoire d'équipe (clé « ${request.key} »)`,
      timeoutMs: this.deps.askTimeoutMs,
    });
    if (outcome.status !== 'approved') {
      await this.deps.journal('memory.team.denied', { key: request.key, status: outcome.status });
      throw new Error(outcome.status === 'expired' ? 'approbation expirée' : 'approbation refusée');
    }
    try {
      await memory.note(TEAM_SCOPE, request.key, request.content);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        await this.deps.journal('db.busy', { op: 'memory_note.team' });
      }
      throw error;
    }
    this.deps.memory.countNote();
    await this.deps.journal('memory.note', {
      scope: TEAM_SCOPE,
      key: request.key,
      contentLength: request.content.length,
    });
    return { ok: true };
  }
}
