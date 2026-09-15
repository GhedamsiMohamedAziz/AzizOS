/**
 * What the engine lends its collaborators (ADR-0019, plan M6): the store and
 * the ports it was built with, the definitions it loaded, and the three
 * operations every step ends in. The collaborators never reach into the
 * engine's own state beyond this.
 */

import type { Oplog } from '@aziz/core';

import type { WorkflowDefinition, WorkflowStep } from './schema.js';
import type { WorkflowRun, WorkflowStore } from './store.js';
import type { TemplateContext } from './template.js';
import type { LoadedWorkflow, WorkflowEnginePorts } from './engine-ports.js';

export interface EngineInternals {
  readonly store: WorkflowStore;
  readonly ports: WorkflowEnginePorts;
  readonly owner: string;
  readonly now: () => Date;
  /** The supervisor's operational log (`aziz watch`). */
  readonly log: Oplog;
  /** Name -> definition, as of the last successful registry load (live). */
  readonly registry: Map<string, LoadedWorkflow>;
  definitionFor(run: WorkflowRun): WorkflowDefinition | undefined;
  contextFor(run: WorkflowRun, definition: WorkflowDefinition): TemplateContext;
  finishStep(
    runId: string,
    stepId: string,
    status: 'succeeded' | 'failed',
    output: unknown,
    now: Date,
    error?: string,
  ): Promise<void>;
  failOrRetry(
    run: WorkflowRun,
    step: WorkflowStep,
    attempt: number,
    detail: string,
    now: Date,
  ): Promise<string>;
  failRun(run: WorkflowRun, reason: string, now: Date): Promise<void>;
}
