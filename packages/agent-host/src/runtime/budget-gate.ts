/**
 * The budget gate every spawn clears, and the ledger every finished turn is
 * booked against (ADR-0019 §3, extracted from `AgentRuntime` without changing
 * a line of behaviour): the per-task cap handed to the CLI, the refusal a
 * human is told when the day, the month or the task is exhausted, the
 * structured `budget.exceeded` event, and the threshold alerts a turn's cost
 * crosses. The company ledger and the autonomy loop arrive from the runtime;
 * the loop as a function, since it exists only between `start()` and
 * `shutdown()`.
 */

import type { Company } from '@aziz/company';
import { isSqliteBusyError, type AgentConfig } from '@aziz/core';

import { journalBudgetThresholds } from '../alerts.js';
import type { AutonomyLoop } from '../autonomy.js';

/**
 * Start of the NEXT UTC calendar day after "now", ISO-8601 -- when a
 * `remaining.day <= 0` refusal resets. Mirrors `Company`'s own
 * `startOfUtcDay` (packages/company/src/company.ts), one day ahead.
 */
function nextUtcDayIso(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  ).toISOString();
}

/** Start of the NEXT UTC calendar month after "now", ISO-8601. */
function nextUtcMonthIso(now: Date = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0),
  ).toISOString();
}

/** What the runtime hands a {@link BudgetGate}. */
export interface BudgetGateDeps {
  readonly agent: string;
  readonly config: AgentConfig;
  readonly company: Company | null | undefined;
  readonly azizHome: string | undefined;
  readonly stateDir: string;
  /** The autonomy loop, which owns the spend ledger's attribution; `undefined` outside `start()`..`shutdown()`. */
  readonly autonomy: () => AutonomyLoop | undefined;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}

export class BudgetGate {
  private readonly deps: BudgetGateDeps;

  constructor(deps: BudgetGateDeps) {
    this.deps = deps;
  }

  /**
   * What this turn may spend, in US dollars: `agent.yaml`'s per-task cap,
   * further bounded by what the company budget leaves for today and this
   * month. Passed to the CLI as `--max-budget-usd`.
   *
   * Only ever called once {@link budgetRefusal} has returned `null`, so the
   * value is strictly positive: `--max-budget-usd 0` is not a refusal, it is a
   * run that starts and dies mid-thought, leaving a half-finished turn and a
   * confusing error where a clear "no budget left" belongs.
   */
  taskBudgetUsd(): number {
    const configured = this.deps.config.limits.budget_usd.per_task;
    const remaining = this.deps.company?.remaining(this.deps.agent) ?? null;
    return remaining === null ? configured : Math.min(configured, remaining.task);
  }

  /**
   * Whether the budget forbids spawning at all, and what to tell the human.
   *
   * The autonomy loop already refuses to *enqueue* when the day or month is
   * exhausted, but a human writing in Slack bypasses that path entirely: their
   * message goes straight into the inbox. Without this check the turn spawns
   * with `--max-budget-usd 0` and fails in a way that looks like a bug rather
   * than a policy. A budget that stops the agent must stop it the same way for
   * everyone — and say so.
   *
   * @returns The refusal message, or `null` when there is budget to run on.
   */
  private budgetRefusal(): string | null {
    const remaining = this.deps.company?.remaining(this.deps.agent) ?? null;
    if (remaining === null) {
      return null;
    }
    if (remaining.day <= 0 || remaining.month <= 0) {
      const which = remaining.day <= 0 ? 'du jour' : 'du mois';
      const resetsAt = remaining.day <= 0 ? nextUtcDayIso() : nextUtcMonthIso();
      return (
        `Budget ${which} epuise : je ne peux plus lancer de session. ` +
        `Reinitialisation a ${resetsAt} UTC. ` +
        `Relevez le plafond avec "aziz budget set ${this.deps.agent}" ou attendez la prochaine periode.`
      );
    }
    if (remaining.task <= 0) {
      return (
        'Budget par tache epuise : je ne peux plus lancer de session. ' +
        `Relevez le plafond avec "aziz budget set ${this.deps.agent}".`
      );
    }
    return null;
  }

  /**
   * The day/month window that just caused {@link budgetRefusal} to refuse,
   * with the raw cap/spend figures behind it -- `null` when the refusal (if
   * any) is the per-task cap alone. `remaining !== null` here implies a
   * `budgets` row exists ({@link Company.remaining} reads the cap from it
   * before computing anything), so `getBudget` below is never `null`.
   */
  private budgetWindowExceeded(): {
    window: 'day' | 'month';
    capUsd: number;
    spentUsd: number;
  } | null {
    const company = this.deps.company;
    if (company == null) {
      return null;
    }
    const remaining = company.remaining(this.deps.agent);
    if (remaining === null) {
      return null;
    }
    const budget = company.getBudget(this.deps.agent);
    if (budget === null) {
      return null;
    }
    if (remaining.day <= 0) {
      return {
        window: 'day',
        capUsd: budget.per_day_usd,
        spentUsd: company.spentToday(this.deps.agent),
      };
    }
    if (remaining.month <= 0) {
      return {
        window: 'month',
        capUsd: budget.per_month_usd,
        spentUsd: company.spentThisMonth(this.deps.agent),
      };
    }
    return null;
  }

  /**
   * The single budget gate every path that is about to spawn a real `claude`
   * session must clear BEFORE that spawn -- `runTurn`, `ambientTurn`
   * and the retro (`runtime/standup-retro.ts`) (phase 6 review fix: only `runTurn` used to check
   * the day/month/per-task ledger, so a contentious budget or 24/7
   * ambient/retro traffic kept spending past the cap through the other two).
   *
   * Same semantics as the original `runTurn` check: `{ allowed: true }` when
   * there is budget to run on. On refusal -- per-task cap, or a day/month
   * window, exactly what {@link budgetRefusal} already decides -- no session
   * is spawned, `refusal` carries the human-facing message (only `runTurn`
   * ever posts it), and, when a day/month window is the specific cause, a
   * structured `budget.exceeded {window, capUsd, spentUsd, kind}` event is
   * journaled here so every caller gets the same dashboard-friendly event
   * without duplicating the check. `kind` distinguishes which loop was
   * refused; a pure per-task-cap refusal (no window exhausted) is left to
   * each caller's own skip event, since there is no window to report.
   */
  async assertBudgetAllowsSpawn(
    kind: 'turn' | 'ambient' | 'retro',
    context: { messageId?: string; threadId?: string; channelId?: string; userId?: string } = {},
  ): Promise<{ allowed: true } | { allowed: false; refusal: string }> {
    const refusal = this.budgetRefusal();
    if (refusal === null) {
      return { allowed: true };
    }
    const windowExceeded = this.budgetWindowExceeded();
    if (windowExceeded !== null) {
      await this.deps.journal('budget.exceeded', {
        kind,
        messageId: context.messageId ?? null,
        threadId: context.threadId ?? null,
        channelId: context.channelId ?? null,
        userId: context.userId ?? null,
        window: windowExceeded.window,
        capUsd: windowExceeded.capUsd,
        spentUsd: windowExceeded.spentUsd,
      });
    }
    return { allowed: false, refusal };
  }

  /**
   * Announce the day/month budget thresholds this turn's cost just crossed.
   *
   * The whole decision lives in `alerts.ts`'s {@link journalBudgetThresholds}
   * (which is why it is testable against a real ledger without a runtime);
   * this method only supplies the runtime's four inputs -- the home, the
   * agent's state directory, the live ledger, and this agent's own journal
   * append. It never throws.
   */
  private async checkBudgetThresholds(spentBeforeUsd: {
    day: number;
    month: number;
  }): Promise<void> {
    const company = this.deps.company;
    const azizHome = this.deps.azizHome;
    if (company == null || azizHome === undefined) return;
    await journalBudgetThresholds({
      azizHome,
      stateDir: this.deps.stateDir,
      agent: this.deps.agent,
      ledger: company,
      spentBeforeUsd,
      append: (type, data) => this.deps.journal(type, data),
    });
  }

  /** Book the real cost of a finished turn against the company ledger. */
  async recordSpend(messageId: string, costUsd: number): Promise<void> {
    const autonomy = this.deps.autonomy();
    if (autonomy === undefined || !(costUsd > 0)) {
      return;
    }
    // Sampled BEFORE the write, so `checkBudgetThresholds` can tell "this
    // turn crossed 80 %" from "we were already past 80 % an hour ago".
    const company = this.deps.company;
    const spentBeforeUsd =
      company == null
        ? null
        : {
            day: company.spentToday(this.deps.agent),
            month: company.spentThisMonth(this.deps.agent),
          };
    try {
      await autonomy.recordTurnCost(messageId, costUsd);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        // Distinct from the generic failure below (incident 2026-09-07): a
        // busy `company.sqlite` is a transient collision with another host
        // or the dashboard, not a broken ledger, so it is journaled under its
        // own event type rather than lumped into `company.spend.failed`.
        await this.deps.journal('db.busy', { op: 'recordSpend', messageId });
        return;
      }
      await this.deps.journal('company.spend.failed', {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // OUTSIDE the try above on purpose: the spend is booked at this point,
    // and a threshold check that misbehaved must not be reported as a failed
    // ledger write. `checkBudgetThresholds` never throws on its own.
    if (spentBeforeUsd !== null) {
      await this.checkBudgetThresholds(spentBeforeUsd);
    }
  }
}
