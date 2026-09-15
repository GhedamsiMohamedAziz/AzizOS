/**
 * Budgets: set, sync, unset.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type { AdminActions, AdminBudgetMutationResult, AdminSetBudgetParams } from '@aziz/web';

import { setAgentBudget, syncAgentBudget, unsetAgentBudget } from '../commands/budget.js';

export function budgetActions(
  azizHome: string,
): Pick<AdminActions, 'setBudget' | 'syncBudget' | 'unsetBudget'> {
  return {
    async setBudget(params: AdminSetBudgetParams): Promise<AdminBudgetMutationResult> {
      return setAgentBudget(azizHome, params.agent, {
        perTaskUsd: params.perTaskUsd,
        perDayUsd: params.perDayUsd,
        perMonthUsd: params.perMonthUsd,
      });
    },

    /** Exactly `aziz budget sync <agent>`'s path. */

    async syncBudget(agent: string): Promise<AdminBudgetMutationResult> {
      return syncAgentBudget(azizHome, agent);
    },

    /** Exactly `aziz budget unset`'s path. */

    async unsetBudget(agent: string): Promise<AdminBudgetMutationResult> {
      return unsetAgentBudget(azizHome, agent);
    },
  };
}
