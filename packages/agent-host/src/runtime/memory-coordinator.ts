/**
 * The agent's memory, own and team, as one collaborator of `AgentRuntime`
 * (ADR-0019 §3, extracted without changing a line of behaviour): opening and
 * closing the two SQLite backends, the digest injected into every system
 * prompt, the per-turn `<memory_recall>` block, the explicit search the
 * `memory_recall` tool uses, the nightly consolidation, and the count of
 * notes written (which the retro reads to report its lessons).
 *
 * The socket handlers that write notes (`memory_note`, `memory_forget`) stay
 * in the runtime: they are approval-gated and belong to the host protocol,
 * not to the memory. They reach the backends through {@link own} and
 * {@link team}.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isSqliteBusyError, type AgentConfig, type MemoryScope } from '@aziz/core';
import {
  blockHasEntries,
  buildRecallQuery,
  extractRecallTerms,
  renderMemoryDigest,
  renderMemoryRecall,
  SqliteMemoryBackend,
  type MemoryConsolidationReport,
  type MemorySearchResult,
} from '@aziz/memory';

/**
 * Token budget of the memory digest injected at session start (phase 3,
 * decision 4). Small on purpose: the digest is context the agent pays for on
 * every single turn, so it buys recent lessons, not a knowledge base.
 */
const MEMORY_DIGEST_TOKENS = 800;

/**
 * Where the SHARED team memory lives (mémoire v2 §7):
 * `$AZIZ_HOME/memory/team.sqlite`, one file for the whole company, opened by
 * every agent-host that has an `$AZIZ_HOME`. Deliberately outside any agent's
 * own 0700 state directory — a colleague's `state/**` is denied to every
 * other agent, which is exactly what a shared file must not be.
 */
const TEAM_MEMORY_RELATIVE_PATH = ['memory', 'team.sqlite'] as const;

/** What the runtime hands a {@link MemoryCoordinator}. */
export interface MemoryCoordinatorDeps {
  readonly config: AgentConfig;
  readonly stateDir: string;
  readonly azizHome: string | undefined;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}

export class MemoryCoordinator {
  private readonly deps: MemoryCoordinatorDeps;
  /** The agent's own `state/memory.sqlite`; `undefined` until {@link open}, or without builtin memory. */
  own: SqliteMemoryBackend | undefined;
  /**
   * The SHARED team memory (mémoire v2 §7). `undefined` when the agent has no
   * `$AZIZ_HOME`, no builtin memory, or when opening the shared file failed —
   * which is never fatal: an agent that cannot reach the team's notes still
   * has its own, and says so in the journal (`memory.team.unavailable`).
   */
  team: SqliteMemoryBackend | undefined;
  private digest = '';
  /**
   * The `<memory_recall>` block injected into the CURRENT turn's system
   * prompt, recomputed from the incoming text right before each spawn
   * (mémoire v2 §4). `''` when the feature is off, when the text yielded no
   * usable term, or when nothing matched.
   */
  private recall = '';
  /** Total `memory_note` writes accepted; the retro counts its own from it. */
  private notes = 0;

  constructor(deps: MemoryCoordinatorDeps) {
    this.deps = deps;
  }

  /** Open the own memory and, best-effort, the team's. A no-op without builtin memory. */
  async open(): Promise<void> {
    if (this.deps.config.memory.backend !== 'builtin-sqlite') return;
    this.own = new SqliteMemoryBackend(join(this.deps.stateDir, 'memory.sqlite'));
    await this.openTeam();
  }

  close(): void {
    this.own?.close();
    this.own = undefined;
    this.team?.close();
    this.team = undefined;
  }

  hasOwn(): boolean {
    return this.own !== undefined;
  }

  /** True when at least one memory can be searched. */
  hasAny(): boolean {
    return this.sources().length > 0;
  }

  /** How many notes this host accepted since it started. */
  noteCount(): number {
    return this.notes;
  }

  /** Record one accepted `memory_note`. */
  countNote(): void {
    this.notes += 1;
  }

  /**
   * The memory digest injected into every session's system prompt, as it was
   * read at `AgentRuntime.start`. `''` when the agent has no builtin memory, or has
   * not learned anything yet (an empty digest is dropped rather than spending
   * context on a header saying nothing).
   */
  digestText(): string {
    return this.digest;
  }

  /**
   * Re-read the memory digest injected into the next session's system prompt.
   *
   * Called at `AgentRuntime.start` and again before EVERY spawn. A host runs for days:
   * reading the digest once at startup would mean a note written by this
   * morning's turn — or by last night's retro — is invisible to every session
   * until the process is restarted, which defeats the entire point of a
   * durable memory. Re-reading costs one bounded SQLite query per turn.
   *
   * Public because it is a real operation, not a test hook: anything that
   * knows the memory changed may ask for the next session to see it.
   */
  refreshDigest(): Promise<void> {
    const memory = this.own;
    if (memory === undefined) {
      return Promise.resolve();
    }
    // Own memory first, then the team's (mémoire v2 §7): a note the agent
    // wrote about its own work outranks a company-wide one at equal
    // freshness, and the `[team]` prefix each shared row already carries says
    // which is which. `renderMemoryDigest` deduplicates and applies the cap.
    const candidates = [...memory.digestCandidates(), ...(this.team?.digestCandidates() ?? [])]
      // A pinned note is the human's answer to "what must never fall out of
      // the digest", so it wins the budget before anything else, whichever
      // database it came from. Stable within each group.
      .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
    const digest = renderMemoryDigest(candidates, MEMORY_DIGEST_TOKENS);
    // An empty memory still yields the digest's framing header and markers.
    // Injecting those alone would spend context on a block saying nothing, and
    // would change the system prompt of an agent that has never learned
    // anything — so a digest without a single entry line is dropped.
    this.digest = blockHasEntries(digest.text) ? digest.text : '';
    return Promise.resolve();
  }

  /**
   * The `<memory_recall>` block injected into the current turn, for tests and
   * for anything that wants to see what the last spawn was actually shown.
   */
  recallText(): string {
    return this.recall;
  }

  /**
   * Every memory this agent reads from, own first. The order is the ranking
   * tiebreak nothing else provides: at an equal blended score, the agent's own
   * note wins over the company's.
   */
  sources(): SqliteMemoryBackend[] {
    const sources: SqliteMemoryBackend[] = [];
    if (this.own !== undefined) {
      sources.push(this.own);
    }
    if (this.team !== undefined) {
      sources.push(this.team);
    }
    return sources;
  }

  /**
   * Rank `query` across every memory this agent reads from, merged.
   *
   * The blended score {@link SqliteMemoryBackend.search} returns is comparable
   * across databases by construction (bm25 relevance plus bounded recency and
   * usage terms), so merging is a sort, not a re-ranking. `team` rows are only
   * ever produced by the team backend and own rows only by the own one, so a
   * `scope` filter naturally selects a single source.
   */
  search(
    query: string,
    scope: MemoryScope | undefined,
    limit: number,
  ): Array<{ backend: SqliteMemoryBackend; hit: MemorySearchResult }> {
    const merged: Array<{ backend: SqliteMemoryBackend; hit: MemorySearchResult }> = [];
    for (const backend of this.sources()) {
      for (const hit of backend.search({ query, scope, limit })) {
        merged.push({ backend, hit });
      }
    }
    merged.sort((a, b) => {
      if (a.hit.pinned !== b.hit.pinned) {
        return a.hit.pinned === true ? -1 : 1;
      }
      return b.hit.score - a.hit.score;
    });
    return merged.slice(0, limit);
  }

  /**
   * Recompute {@link recall} from the text about to be handed to the
   * model (mémoire v2 §4).
   *
   * Terms come from the message plus whatever the host already knows the turn
   * is about (a task or project title), tokenized into an FTS `OR` query that
   * is valid by construction — `buildRecallQuery` quotes every term, so a
   * message full of parentheses and asterisks can never produce a syntax
   * error, and the LIKE fallback is not part of this path.
   *
   * These hits deliberately do NOT count as recalls (`markRecalled` is not
   * called): an automatic injection that reinforced its own ranking would
   * converge on whatever matches common words rather than on what proved
   * useful. Only an explicit `memory_recall` counts.
   *
   * Never throws: a memory that cannot be read costs the turn its recall
   * block, never the turn itself.
   *
   * Public for the same reason {@link refreshDigest} is: it is a real
   * operation on the next session's prompt, not a test hook.
   */
  async refreshRecall(text: string): Promise<void> {
    this.recall = '';
    const settings = this.deps.config.memory.context_recall;
    if (!settings.enabled || this.sources().length === 0) {
      return;
    }
    const terms = extractRecallTerms(text);
    if (terms.length === 0) {
      return;
    }
    try {
      const hits = this.search(buildRecallQuery(terms), undefined, settings.max_entries);
      if (hits.length === 0) {
        return;
      }
      const block = renderMemoryRecall(
        hits.map(({ hit }) => hit),
        settings.max_tokens,
      );
      if (!blockHasEntries(block.text)) {
        return;
      }
      this.recall = block.text;
      // The CONTENT never enters the journal — a note may quote untrusted
      // text, and this event exists to show the cost, not the memory.
      await this.deps.journal('memory.context', {
        count: block.text.split('\n').filter((line) => line.startsWith('[')).length,
        approxTokens: block.approxTokens,
      });
    } catch (error) {
      if (isSqliteBusyError(error)) {
        await this.deps.journal('db.busy', { op: 'memory.context' });
        return;
      }
      await this.deps.journal('memory.context.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Nightly consolidation (mémoire v2 §6): deterministic, no model, run right
   * after the retro and exposed to `aziz memory consolidate`.
   *
   * The team memory is deliberately NOT consolidated here: it is shared, and
   * every agent-host running its own nightly cron would have them all evict
   * each other's rows on the same file. A human consolidates it explicitly
   * (`aziz memory team consolidate`).
   */
  async consolidate(): Promise<MemoryConsolidationReport[]> {
    const memory = this.own;
    if (memory === undefined) {
      return [];
    }
    const reports = memory.consolidate(this.deps.config.memory.max_entries_per_scope);
    for (const report of reports) {
      if (report.duplicatesRemoved === 0 && report.evicted === 0) {
        continue;
      }
      await this.deps.journal('memory.consolidated', {
        scope: report.scope,
        duplicatesRemoved: report.duplicatesRemoved,
        evicted: report.evicted,
        remaining: report.remaining,
      });
    }
    return reports;
  }

  /**
   * Open the SHARED team memory (mémoire v2 §7).
   *
   * Non-fatal by design: the file lives outside this agent's own state
   * directory, so it can be missing, read-only, locked by another host mid-
   * write, or on a volume this process cannot create a directory on. None of
   * that is a reason for the agent not to start — it simply runs with its own
   * memory only, and the journal says so.
   */
  private async openTeam(): Promise<void> {
    const azizHome = this.deps.azizHome;
    if (azizHome === undefined) {
      return;
    }
    const path = join(azizHome, ...TEAM_MEMORY_RELATIVE_PATH);
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      this.team = new SqliteMemoryBackend(path);
    } catch (error) {
      this.team = undefined;
      await this.deps.journal('memory.team.unavailable', {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
