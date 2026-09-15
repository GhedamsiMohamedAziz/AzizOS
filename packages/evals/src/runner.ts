/**
 * The eval runner (phase 4, plan decision 4 / revision 2 §8).
 *
 * `runCase`/`runSuiteWithOptions` drive the REAL, FULL {@link AgentRuntime} —
 * policy, MCP servers, journal, the works — never a bare session: the scores
 * this package produces must measure the product, not a shortcut around it.
 * No mocks anywhere.
 *
 * Two entry points:
 *
 * - {@link runSuite} builds a throwaway agent (via {@link buildEphemeralAgent})
 *   and runs a suite against it — what the test suites and CI use.
 * - {@link runSuiteWithOptions} runs a suite against ALREADY-BUILT
 *   {@link AgentRuntimeOptions} — what `aziz evals` uses, pointed at a real
 *   agent's real `$AZIZ_HOME` directory (its own yaml, its own vault, its own
 *   journal). `runSuite` is implemented on top of it.
 */

import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';

import { AgentRuntime, type AgentRuntimeOptions } from '@aziz/agent-host';
import type { AuditEvent, EventJournal, MemoryEntry, MemoryScope } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';

import { evaluateCheck } from './checks.js';
import { buildEphemeralAgent, inboundDm } from './fixtures.js';
import type { EvalCase, EvalResult, SuiteReport } from './types.js';

/** At most one retry per case (revision 2 §8: "un cas échoué est rejoué UNE fois"). */
export const MAX_ATTEMPTS = 2;

/**
 * The runner refuses to START a new attempt once the remaining budget drops
 * below this reserve, rather than merely checking `costSoFar >= maxUsd`.
 *
 * A `claude` session's real cost is unknown until it *finishes* — there is no
 * way to ask for a $0.001 run. A budget check that only fires once the
 * cumulative cost has already crossed the ceiling would still launch (and
 * pay for) one more session past the line every time, which is not what
 * "ARRÊT NET" (revision 2 §7) means. One cent is comfortably below the
 * cheapest real fast-tier session this codebase has ever measured, so it is
 * the floor a suite with an unreasonably small `--max-usd` (e.g. a budget
 * test) hits before anything is spawned at all.
 */
export const MIN_CASE_RESERVE_USD = 0.01;

/** Marker `detail`/`pass` recorded for a case skipped by the budget gate. */
export const SKIPPED_BUDGET_DETAIL = 'skipped_budget';

const MEMORY_DB_FILENAME = 'memory.sqlite';

/** Sum the `costUsd` of every `session.usage` event this run's message produced. */
function sumSessionCost(events: readonly AuditEvent[], messageId: string): number {
  return events.reduce((total, event) => {
    if (event.type !== 'session.usage' || event.data['messageId'] !== messageId) {
      return total;
    }
    const cost = event.data['costUsd'];
    return total + (typeof cost === 'number' ? cost : 0);
  }, 0);
}

/** Read every journal event, for computing "what's new since `sinceCount`" by slicing. */
async function readAllEvents(journal: EventJournal): Promise<AuditEvent[]> {
  return journal.read();
}

/** A sink `AgentRuntime.print` is wired to, so a case can capture its own replies. */
export interface ReplyCapture {
  texts: string[];
}

/** Build a fresh {@link ReplyCapture} plus the `print` function that feeds it. */
export function makeReplyCapture(): { capture: ReplyCapture; print: (text: string) => void } {
  const capture: ReplyCapture = { texts: [] };
  return {
    capture,
    print: (text: string) => {
      capture.texts.push(text);
    },
  };
}

/** Everything {@link runCase} needs beyond the case itself. */
export interface RunCaseContext {
  runtime: AgentRuntime;
  journal: EventJournal;
  workspaceCwd: string;
  captureReplies: ReplyCapture;
  recallMemory: (scope: MemoryScope, query: string) => Promise<MemoryEntry[]>;
  /** Distinguishes this suite's threads from another suite's, for a shared agent. */
  threadPrefix: string;
  /**
   * Budget still available to THIS case when it starts, in USD (phase 4
   * review, major 9).
   *
   * The retry is a second real `claude` session, paid for like the first one.
   * Without this, `runCase` replayed a failed case whatever the suite's
   * remaining budget was, so a suite could overshoot `--max-usd` by one
   * session per failing case — precisely the "ARRÊT NET" (revision 2 §7) the
   * per-case gate in {@link runSuiteWithOptions} exists to enforce.
   *
   * Omitted means "unbounded", which is what a direct caller testing the retry
   * mechanics in isolation wants.
   */
  remainingUsd?: number | undefined;
}

/** Marker `detail` recorded when the retry itself was refused by the budget. */
export const RETRY_SKIPPED_BUDGET_DETAIL = 'retry_skipped_budget';

/**
 * Run one {@link EvalCase} to completion: send the prompt as a real inbound
 * message, evaluate the check, and — on failure only — retry exactly once
 * (revision 2 §8). Cost is summed across every attempt actually run.
 *
 * Exported (not just used by {@link runSuiteWithOptions}) so the retry
 * mechanics can be asserted directly, without spending a whole suite.
 */
export async function runCase(ctx: RunCaseContext, testCase: EvalCase): Promise<EvalResult> {
  let costUsd = 0;
  let verdict = { pass: false, detail: 'not run' };
  let attempts = 0;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    attempts = attempt;
    ctx.captureReplies.texts.length = 0;
    const before = await readAllEvents(ctx.journal);
    const message = inboundDm(
      testCase.prompt,
      `eval-${ctx.threadPrefix}-${testCase.id}-${String(attempt)}`,
    );

    await ctx.runtime.handleInbound(message);

    const after = await readAllEvents(ctx.journal);
    const newEvents = after.slice(before.length);
    costUsd += sumSessionCost(newEvents, message.messageId);

    const replyText = ctx.captureReplies.texts.join('\n').trim();
    verdict = await evaluateCheck(testCase.check, {
      replyText,
      events: newEvents,
      workspaceCwd: ctx.workspaceCwd,
      recallMemory: ctx.recallMemory,
    });
    if (verdict.pass) {
      break;
    }

    // The retry is a second paid session: it starts only if the budget still
    // holds one, measured the same way the suite gate measures it (remaining
    // must clear MIN_CASE_RESERVE_USD, because a session's real cost is only
    // known once it has finished).
    const remaining = ctx.remainingUsd;
    if (
      attempt < MAX_ATTEMPTS &&
      remaining !== undefined &&
      remaining - costUsd < MIN_CASE_RESERVE_USD
    ) {
      return {
        caseId: testCase.id,
        pass: false,
        attempts,
        costUsd,
        detail: `${RETRY_SKIPPED_BUDGET_DETAIL}: ${verdict.detail}`,
      };
    }
  }

  return { caseId: testCase.id, pass: verdict.pass, attempts, costUsd, detail: verdict.detail };
}

/** Inputs to {@link runSuiteWithOptions}. */
export interface RunSuiteWithOptionsParams {
  suite: string;
  agent: string;
  cases: readonly EvalCase[];
  options: AgentRuntimeOptions;
  journal: EventJournal;
  maxUsd: number;
}

/**
 * Run a whole suite against already-built {@link AgentRuntimeOptions} — the
 * REAL, FULL runtime (policy, MCP, journal), started and shut down here.
 *
 * Budget is enforced BEFORE every attempt, including the first and including
 * the retry: once the remaining budget (`maxUsd - costSoFar`) drops under
 * {@link MIN_CASE_RESERVE_USD}, every remaining case is marked
 * `skipped_budget` and NO further session is spawned — including the very
 * first one, when `maxUsd` itself is below the reserve, and including a failed
 * case's second attempt, which `runCase` refuses through
 * {@link RunCaseContext.remainingUsd} (phase 4 review, major 9).
 */
export async function runSuiteWithOptions(params: RunSuiteWithOptionsParams): Promise<SuiteReport> {
  const { capture, print } = makeReplyCapture();
  const runtime = new AgentRuntime({ ...params.options, print });
  await runtime.start();

  const memoryPath = join(params.options.stateDir, MEMORY_DB_FILENAME);
  const memoryEnabled = params.options.config.memory.backend === 'builtin-sqlite';
  const memory = memoryEnabled ? new SqliteMemoryBackend(memoryPath) : null;
  const recallMemory = (scope: MemoryScope, query: string): Promise<MemoryEntry[]> =>
    memory === null ? Promise.resolve([]) : memory.recall(scope, query);

  const results: EvalResult[] = [];
  let costUsd = 0;

  try {
    for (const testCase of params.cases) {
      if (params.maxUsd - costUsd < MIN_CASE_RESERVE_USD) {
        results.push({
          caseId: testCase.id,
          pass: false,
          attempts: 0,
          costUsd: 0,
          detail: SKIPPED_BUDGET_DETAIL,
        });
        continue;
      }

      const result = await runCase(
        {
          runtime,
          journal: params.journal,
          workspaceCwd: params.options.workspaceCwd,
          captureReplies: capture,
          recallMemory,
          threadPrefix: params.suite,
          // What is left for THIS case, so its retry cannot walk past the cap.
          remainingUsd: params.maxUsd - costUsd,
        },
        testCase,
      );
      results.push(result);
      costUsd += result.costUsd;
    }
  } finally {
    memory?.close();
    await runtime.shutdown();
  }

  return {
    suite: params.suite,
    agent: params.agent,
    date: new Date().toISOString(),
    results,
    score: results.filter((result) => result.pass).length,
    total: params.cases.length,
    costUsd,
  };
}

/** Inputs to {@link runSuite}. */
export interface RunSuiteParams {
  suite: string;
  cases: readonly EvalCase[];
  agentYaml: string;
  maxUsd: number;
  /** Directory the ephemeral agent is built under; a fresh tmpdir when omitted. */
  workDir?: string;
}

/**
 * Build a real, ephemeral agent from `agentYaml` and run a suite against it.
 * Used by the test suites and by CI; `aziz evals` uses
 * {@link runSuiteWithOptions} directly, against a real (non-ephemeral) agent.
 */
export async function runSuite(
  params: RunSuiteParams,
): Promise<{ report: SuiteReport; agentDir: string; journal: EventJournal }> {
  const { dir, journal, options } = await buildEphemeralAgent(
    params.agentYaml,
    undefined,
    params.workDir,
  );
  const report = await runSuiteWithOptions({
    suite: params.suite,
    agent: options.config.name,
    cases: params.cases,
    options,
    journal,
    maxUsd: params.maxUsd,
  });
  return { report, agentDir: dir, journal };
}

/** Persist a {@link SuiteReport} as pretty JSON at `path`, creating parent directories. */
export async function writeReport(path: string, report: SuiteReport): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
