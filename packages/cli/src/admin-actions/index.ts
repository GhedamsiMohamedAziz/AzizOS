/**
 * Real implementations of `@aziz/web`'s `AdminActions`, injected into the
 * dashboard server by `aziz dashboard` (`commands/dashboard.ts`). Every
 * method reuses the exact same on-disk path as its `aziz <command>` sibling
 * -- no separate, divergent create/connect/deploy/stop logic for the
 * dashboard (lot A contract, frozen for lot B).
 *
 * One file per domain (ADR-0019, plan M4), composed here.
 */

import type { AdminActions } from '@aziz/web';

import { agentsActions } from './agents.js';
import { policyActions } from './policy.js';
import { memoryActions } from './memory.js';
import { personaActions } from './persona.js';
import { companyActions } from './company.js';
import { skillsIntegrationsActions } from './skills-integrations.js';
import { budgetActions } from './budget.js';
import { systemActions } from './system.js';
import { usersActions } from './users.js';
import { workflowsActions } from './workflows.js';

export { governanceWeakenings, writeAgentConfig, type GovernanceWeakening } from './config.js';

/** Build the real {@link AdminActions} for `azizHome`. */
export function buildAdminActions(azizHome: string): AdminActions {
  return {
    ...agentsActions(azizHome),
    ...policyActions(azizHome),
    ...memoryActions(azizHome),
    ...personaActions(azizHome),
    ...companyActions(azizHome),
    ...skillsIntegrationsActions(azizHome),
    ...budgetActions(azizHome),
    ...systemActions(azizHome),
    ...usersActions(azizHome),
    ...workflowsActions(azizHome),
  };
}
