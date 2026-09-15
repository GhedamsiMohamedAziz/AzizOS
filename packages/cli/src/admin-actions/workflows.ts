/**
 * Workflows: definitions, versions, runs, steps, validation, drafting.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import {
  listDefinitions as listWorkflowDefinitions,
  setEnabled as setWorkflowDefinitionEnabled,
  type WorkflowDefinition,
} from '@aziz/workflows';

import type {
  AdminActions,
  AdminRetryWorkflowParams,
  AdminRunWorkflowParams,
  AdminSaveWorkflowParams,
  AdminWorkflowDefinition,
  AdminWorkflowDiffResult,
  AdminWorkflowDraftParams,
  AdminWorkflowDraftResult,
  AdminWorkflowDryRunResult,
  AdminWorkflowExample,
  AdminWorkflowMutationResult,
  AdminWorkflowRunDetail,
  AdminWorkflowRunEventsResult,
  AdminWorkflowRunFilter,
  AdminWorkflowRunsPage,
  AdminWorkflowSaveResult,
  AdminWorkflowSummary,
  AdminWorkflowUpcoming,
  AdminWorkflowValidation,
  AdminWorkflowVersionDetail,
  AdminWorkflowVersionsResult,
} from '@aziz/web';

import { openWorkflowSession } from '../workflows/engine.js';
import * as workflowAdmin from '../workflows/admin.js';
import { draftWorkflow } from '../workflows/draft.js';

export function workflowsActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'listWorkflows'
  | 'listWorkflowRuns'
  | 'getWorkflowRun'
  | 'runWorkflow'
  | 'cancelWorkflowRun'
  | 'retryWorkflowStep'
  | 'setWorkflowEnabled'
  | 'getWorkflowDefinition'
  | 'listWorkflowVersions'
  | 'getWorkflowVersion'
  | 'diffWorkflowVersion'
  | 'upcomingWorkflowRuns'
  | 'listWorkflowExamples'
  | 'listWorkflowRunEvents'
  | 'validateWorkflowYaml'
  | 'saveWorkflow'
  | 'importWorkflowExample'
  | 'restoreWorkflowVersion'
  | 'dryRunWorkflow'
  | 'draftWorkflow'
> {
  return {
    listWorkflows(): Promise<AdminWorkflowSummary[]> {
      return workflowAdmin.listWorkflows(azizHome);
    },

    listWorkflowRuns(filter: AdminWorkflowRunFilter): Promise<AdminWorkflowRunsPage> {
      return workflowAdmin.listWorkflowRuns(azizHome, filter);
    },

    getWorkflowRun(runId: string): Promise<AdminWorkflowRunDetail | null> {
      return workflowAdmin.getWorkflowRun(azizHome, runId);
    },

    async runWorkflow(params: AdminRunWorkflowParams): Promise<AdminWorkflowMutationResult> {
      const session = await openWorkflowSession({ azizHome });
      try {
        const result = await session.engine.createManualRun(params.name, {
          vars: params.vars ?? {},
          actor: params.actor,
        });
        return result.created
          ? { ok: true, runId: result.run.id }
          : { ok: false, error: 'concurrence atteinte ("on_concurrent: skip")' };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await session.close();
      }
    },

    async cancelWorkflowRun(runId: string, actor: string): Promise<AdminWorkflowMutationResult> {
      const session = await openWorkflowSession({ azizHome });
      try {
        const run = await session.engine.cancelRun(runId, `annule par ${actor}`);
        return { ok: true, runId: run.id };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await session.close();
      }
    },

    async retryWorkflowStep(
      params: AdminRetryWorkflowParams,
    ): Promise<AdminWorkflowMutationResult> {
      const session = await openWorkflowSession({ azizHome });
      try {
        const run = session.store.getRun(params.runId);
        if (run === null) {
          return { ok: false, error: `run inconnu : ${params.runId}` };
        }
        const definition = session.engine
          .loaded()
          .find((entry) => entry.definition.name === run.workflow)?.definition;
        const step = definition?.steps.find((candidate) => candidate.id === params.stepId);
        if (step !== undefined && step.on_failure !== 'retry' && params.force !== true) {
          return {
            ok: false,
            error: `l'etape "${params.stepId}" declare "on_failure: ${step.on_failure}" : forcez la relance`,
          };
        }
        session.store.retryStep(params.runId, params.stepId);
        return { ok: true, runId: params.runId };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await session.close();
      }
    },

    async setWorkflowEnabled(name: string, enabled: boolean): Promise<AdminWorkflowMutationResult> {
      try {
        await setWorkflowDefinitionEnabled(azizHome, name, enabled);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },

    // ---- Lot 4 : la page Workflows. All of it lives in `workflows/admin.ts`;
    // this table only says which method reaches which function. ----

    getWorkflowDefinition(name: string): Promise<AdminWorkflowDefinition | null> {
      return workflowAdmin.getWorkflowDefinition(azizHome, name);
    },

    listWorkflowVersions(name: string): Promise<AdminWorkflowVersionsResult> {
      return workflowAdmin.listWorkflowVersions(azizHome, name);
    },

    getWorkflowVersion(name: string, at: string): Promise<AdminWorkflowVersionDetail | null> {
      return workflowAdmin.getWorkflowVersion(azizHome, name, at);
    },

    diffWorkflowVersion(name: string, at: string): Promise<AdminWorkflowDiffResult | null> {
      return workflowAdmin.diffWorkflowVersion(azizHome, name, at);
    },

    upcomingWorkflowRuns(hours: number): Promise<AdminWorkflowUpcoming[]> {
      return workflowAdmin.upcomingWorkflowRuns(azizHome, hours);
    },

    listWorkflowExamples(): Promise<AdminWorkflowExample[]> {
      return workflowAdmin.listWorkflowExamples(azizHome);
    },

    listWorkflowRunEvents(runId: string, limit: number): Promise<AdminWorkflowRunEventsResult> {
      return workflowAdmin.listWorkflowRunEvents(azizHome, runId, limit);
    },

    async validateWorkflowYaml(yamlText: string): Promise<AdminWorkflowValidation> {
      // The registry is loaded so the mutual `workflow.failed` check has
      // something to compare against (threat model M6). A registry that
      // cannot be read is not a reason to refuse to validate a document: the
      // single-document checks still run, minus the cycle warning.
      let others: WorkflowDefinition[];
      try {
        others = (await listWorkflowDefinitions(azizHome)).map((stored) => stored.definition);
      } catch {
        others = [];
      }
      return workflowAdmin.validateYaml(yamlText, new Date(), others);
    },

    saveWorkflow(params: AdminSaveWorkflowParams): Promise<AdminWorkflowSaveResult> {
      return workflowAdmin.saveWorkflow(azizHome, params.name, params.yaml);
    },

    importWorkflowExample(file: string): Promise<AdminWorkflowSaveResult> {
      return workflowAdmin.importWorkflowExample(azizHome, file);
    },

    restoreWorkflowVersion(name: string, at: string): Promise<AdminWorkflowSaveResult> {
      return workflowAdmin.restoreWorkflowVersion(azizHome, name, at);
    },

    dryRunWorkflow(name: string, vars: Record<string, string>): Promise<AdminWorkflowDryRunResult> {
      return workflowAdmin.dryRunWorkflow(azizHome, name, vars);
    },

    /**
     * « Décrire un workflow » : the drafting turn happens in a REAL agent, on
     * that agent's own host socket. Nothing is written to the registry here.
     */
    draftWorkflow(params: AdminWorkflowDraftParams): Promise<AdminWorkflowDraftResult> {
      return draftWorkflow(azizHome, params);
    },
  };
}
