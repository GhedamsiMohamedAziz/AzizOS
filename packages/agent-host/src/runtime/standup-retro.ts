/**
 * The daily standup and the nightly retro, as one collaborator of
 * `AgentRuntime` (ADR-0019 §3).
 *
 * The standup is pure: it aggregates the immutable journal into
 * `state/standup.md` and journals what it found. The retro is the one
 * session of the day the host starts on its own: it reads that standup and
 * records one to three lessons through `mcp__aziz__memory_note`. What the
 * retro needs from the host -- the budget gate, the session itself with the
 * agent's real policy, plugins and console, the drain flag that keeps a
 * heartbeat tick from enqueuing on top of it -- arrives as functions, so the
 * spawn machinery keeps a single owner.
 *
 * Extracted with one deliberate change of ordering, and no other: the retro
 * used to clear the turn context and the drain flag together in its
 * `finally`; the context is now cleared by the runtime as soon as the session
 * ends (before consolidation, which does not read it), the flag still last.
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AgentConfig, EventJournal } from '@aziz/core';

import { buildRetroPrompt, retroDayKey } from '../retro.js';
import { buildStandup, type StandupSummary } from '../standup.js';
import type { MemoryCoordinator } from './memory-coordinator.js';

/** What the runtime hands a {@link StandupRetro}. */
export interface StandupRetroDeps {
  readonly config: AgentConfig;
  readonly stateDir: string;
  /** The agent's own audit journal, read by the standup. */
  readonly journal: EventJournal;
  readonly memory: MemoryCoordinator;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly append: (type: string, data: Record<string, unknown>) => Promise<void>;
  /** Flags a drain for the duration, so a heartbeat tick neither enqueues on top nor starts a second one. */
  readonly setDraining: (draining: boolean) => void;
  /** The same budget gate `runTurn` clears before a spawn; journals `budget.exceeded` itself. */
  readonly budgetAllowsRetro: (threadId: string) => Promise<boolean>;
  /**
   * Run the retro's `fast`-tier session with the agent's real policy. `onCost`
   * fires as soon as the session reports its cost, so a failure after that
   * point still journals the money spent.
   */
  readonly runRetroSession: (
    threadId: string,
    prompt: string,
    onCost: (usd: number) => void,
  ) => Promise<void>;
}

export class StandupRetro {
  private readonly deps: StandupRetroDeps;

  constructor(deps: StandupRetroDeps) {
    this.deps = deps;
  }

  /** Path of the generated standup file. */
  path(): string {
    return join(this.deps.stateDir, 'standup.md');
  }

  async standup(since?: Date): Promise<StandupSummary> {
    this.deps.setDraining(true);
    try {
      const from = since ?? new Date(Date.now() - 24 * 3_600_000);
      const summary = await buildStandup(this.deps.journal, from);
      await writeFile(this.path(), `${summary.text}\n`, { mode: 0o600 });
      await this.deps.append('standup.generated', {
        since: summary.since,
        until: summary.until,
        tasksDone: summary.tasksDone.length,
        tasksBlocked: summary.tasksBlocked.length,
        prs: summary.prs.length,
        costUsd: summary.totalCostUsd,
        path: this.path(),
      });
      return summary;
    } finally {
      this.deps.setDraining(false);
    }
  }

  async retro(now: Date): Promise<{ lessons: number; costUsd: number }> {
    if (!this.deps.memory.hasOwn()) {
      await this.deps.append('retro.skipped', { reason: 'no builtin-sqlite memory' });
      return { lessons: 0, costUsd: 0 };
    }
    const day = retroDayKey(now, this.deps.config.identity.timezone);
    // Review fix (phase 6): the night retro spawns a real `claude` session
    // just like `runTurn`, so it must clear the same budget gate BEFORE that
    // spawn -- a contentious day/month cap must stop this loop too, not only
    // the one a human can see. `retro.skipped_budget` is retro's own "I did
    // not run" signal (mirrors `retro.skipped` above for the no-memory case);
    // `assertBudgetAllowsSpawn` separately journals the structured
    // `budget.exceeded` event when a day/month window is the cause.
    if (!(await this.deps.budgetAllowsRetro(`retro:${day}`))) {
      await this.deps.append('retro.skipped_budget', { day });
      return { lessons: 0, costUsd: 0 };
    }
    this.deps.setDraining(true);
    const before = this.deps.memory.noteCount();
    let costUsd = 0;
    try {
      // The standup comes first and is written to disk: the retro reads the
      // same artefact a human would, and the file is the evidence of what the
      // session was actually shown.
      const summary = await this.standup(new Date(now.getTime() - 24 * 3_600_000));
      this.deps.setDraining(true);

      await this.deps.runRetroSession(
        `retro:${day}`,
        buildRetroPrompt(summary.text, day),
        (usd) => {
          costUsd = usd;
        },
      );
      const lessons = this.deps.memory.noteCount() - before;
      await this.deps.append('retro.done', { day, lessons, costUsd });
      // Mémoire v2 §6: the retro is the one moment of the day the memory is
      // guaranteed to have just grown, so it is where it is pruned. Purely
      // deterministic (duplicates, then the per-scope cap) — no model, no
      // cost, and a failure here must not turn a successful retro into a
      // failed one, hence the swallow-and-journal.
      try {
        await this.deps.memory.consolidate();
      } catch (error) {
        await this.deps.append('memory.consolidate.failed', {
          day,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { lessons, costUsd };
    } catch (error) {
      await this.deps.append('retro.failed', {
        day,
        error: error instanceof Error ? error.message : String(error),
      });
      return { lessons: this.deps.memory.noteCount() - before, costUsd };
    } finally {
      this.deps.setDraining(false);
    }
  }
}
