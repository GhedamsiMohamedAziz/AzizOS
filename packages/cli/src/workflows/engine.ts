/**
 * Wiring: one {@link WorkflowEngine} on top of a real `workflows.sqlite`, a
 * real `company.sqlite`, the real journals and the real registry.
 *
 * Two entry points, and the difference between them matters:
 *
 * - {@link startWorkflowEngine} is what `aziz watch` calls. It ticks, it
 *   dispatches, it journals — it is the single writer of
 *   `workflow-audit.ndjson`.
 * - {@link openWorkflowSession} is what a one-shot CLI command calls
 *   (`aziz workflow run`, `runs`, `show-run`, `cancel`, `retry`). It opens the
 *   same databases, does its one piece of work, and closes. It never ticks and
 *   never journals: the supervisor is the writer, and a run created here is
 *   picked up (and journaled) on the supervisor's next tick.
 */

import { join } from 'node:path';

import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { WorkflowEngine, WorkflowStore } from '@aziz/workflows';

import {
  COMPANY_JOURNAL_FILE,
  COMPANY_SQLITE_FILE,
  ensureCompanyHmacKey,
} from '../company-store.js';
import { ensureAzizHome } from '../home.js';
import { WorkflowEventBus } from './event-bus.js';
import { createCliPorts, workflowsInstalled } from './ports.js';

/** `$AZIZ_HOME/workflows.sqlite`. */
export const WORKFLOWS_SQLITE_FILE = 'workflows.sqlite';

/** Everything one engine holds open, and the way to give it all back. */
export interface WorkflowSession {
  readonly engine: WorkflowEngine;
  readonly store: WorkflowStore;
  readonly company: Company;
  close(): Promise<void>;
}

export interface OpenWorkflowSessionOptions {
  readonly azizHome: string;
  /** Identifies this process in `step_runs.owner`. */
  readonly owner?: string;
  readonly tickIntervalMs?: number;
  readonly now?: () => Date;
  /**
   * `'engine'` for the ONE process that runs ticks (the supervisor, or a test
   * standing in for it): it owns `workflow-audit.ndjson`. `'passive'` (the
   * default) for every other opener -- CLI listings, the dashboard's admin
   * actions -- which read and enqueue but never journal: a hash-chained
   * journal has exactly one writer, and a dashboard request that logged
   * `workflow.registry.loaded` on every poll was a second one (incident
   * 2026-09-09: 80 such lines in ten minutes).
   */
  readonly mode?: 'engine' | 'passive';
}

/**
 * Open the databases and build the engine, without starting anything.
 *
 * The registry is primed (so `dryRun`, `createManualRun` and the CLI's
 * listings see the installed definitions) and the event cursors are set to
 * the tail of each journal the first time this `$AZIZ_HOME` runs — a workflow
 * installed today must not fire once per event since March.
 */
export async function openWorkflowSession(
  options: OpenWorkflowSessionOptions,
): Promise<WorkflowSession> {
  const { azizHome } = options;
  await ensureAzizHome(azizHome);
  const store = new WorkflowStore({
    dbPath: join(azizHome, WORKFLOWS_SQLITE_FILE),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const company = new Company({
    dbPath: join(azizHome, COMPANY_SQLITE_FILE),
    journal: FileEventJournal.create({
      filePath: join(azizHome, COMPANY_JOURNAL_FILE),
      hmacKey: await ensureCompanyHmacKey(azizHome),
    }),
  });
  const bus = new WorkflowEventBus({ azizHome, store });
  const ports = createCliPorts({
    azizHome,
    store,
    company,
    bus,
    journal: options.mode === 'engine',
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const engine = new WorkflowEngine({
    store,
    ports,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.owner === undefined ? {} : { owner: options.owner }),
    ...(options.tickIntervalMs === undefined ? {} : { tickIntervalMs: options.tickIntervalMs }),
  });
  await bus.primeCursors();
  await engine.prime();
  return {
    engine,
    store,
    company,
    async close(): Promise<void> {
      await engine.stop();
      store.close();
      company.close();
    },
  };
}

/**
 * Start the engine inside the supervisor, or report why it did not.
 *
 * Disabled automatically when `$AZIZ_HOME/workflows/` does not exist (plan
 * lot 2, point 1): a fleet that has never imported a definition must not pay
 * for a database, a Company connection and a journal it will never use.
 */
export async function startWorkflowEngine(options: {
  azizHome: string;
  tickIntervalMs: number;
}): Promise<WorkflowSession | null> {
  if (!(await workflowsInstalled(options.azizHome))) {
    return null;
  }
  const session = await openWorkflowSession({
    azizHome: options.azizHome,
    owner: `watch:${String(process.pid)}`,
    tickIntervalMs: options.tickIntervalMs,
    mode: 'engine',
  });
  session.engine.start();
  return session;
}
