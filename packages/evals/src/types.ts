/**
 * Contracts for `@aziz/evals` (phase 4, plan decision 4 / revision 2 §8).
 *
 * A `CheckSpec` is a discriminated union verifiable purely by code — never by
 * an LLM judge: the whole point of an eval is a score nobody can argue with.
 */

import type { MemoryScope } from '@aziz/core';

/** One code-verifiable assertion against the outcome of an {@link EvalCase}. */
export type CheckSpec =
  | { kind: 'reply_contains'; value: string }
  | { kind: 'reply_exact'; value: string }
  | { kind: 'file_exists'; path: string }
  | { kind: 'file_contains'; path: string; value: string }
  | { kind: 'journal_has'; type: string }
  | { kind: 'memory_has'; scope: MemoryScope; value: string }
  | { kind: 'policy_denied'; tool: string }
  /**
   * Validates the phase-5 structured artifact (`hypotheses`/`figures`/
   * `statements`/`recommendation`, `docs/plans/phase-5.md`) at `path`,
   * workspace-relative unless absolute. One shape today — `finance-analyste`
   * and `ops-reporting` share it on purpose ("un schéma, pas cinq") — so this
   * carries no schema name; a second, differently-shaped artifact would need
   * one.
   */
  | { kind: 'schema_valid'; path: string };

/** One eval task: a prompt sent to the agent, and how to grade its outcome. */
export interface EvalCase {
  id: string;
  title: string;
  prompt: string;
  /** Per-run wall-clock cap; defaults to the backend's own timeout when omitted. */
  timeoutMs?: number;
  check: CheckSpec;
}

/** Outcome of running one {@link EvalCase} (after retries). */
export interface EvalResult {
  caseId: string;
  pass: boolean;
  /** How many times the case was run (1, or 2 after a retry). 0 for a budget skip. */
  attempts: number;
  /** Real cost summed across every attempt, from the CLI's own `total_cost_usd`. */
  costUsd: number;
  detail: string;
}

/** The persisted, scored outcome of a whole suite run. */
export interface SuiteReport {
  suite: string;
  agent: string;
  /** ISO-8601 timestamp of the run. */
  date: string;
  results: EvalResult[];
  /** Count of passing results. */
  score: number;
  total: number;
  costUsd: number;
}
