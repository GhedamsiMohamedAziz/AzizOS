/**
 * Approvals and policy: resolve a pending approval on a live host, patch and test the policy.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type {
  AdminActions,
  AdminPatchPolicyResult,
  AdminPolicyPatch,
  AdminTestPolicyResult,
} from '@aziz/web';

import { cliPrincipal, resolveApprovalViaHost } from '../commands/approvals.js';
import { patchAgentPolicy, testAgentPolicy } from '../commands/policy.js';

import { writeAgentConfig } from './config.js';

export function policyActions(
  azizHome: string,
): Pick<AdminActions, 'resolveApproval' | 'patchPolicy' | 'testPolicy'> {
  return {
    /**
     * Exactly the path `aziz approvals approve|deny` takes -- the shared
     * {@link resolveApprovalViaHost}, same `approvals_resolve` frame, same
     * OPERATOR token. The only differences are the reporting — a short
     * machine-readable `error` instead of the CLI's printed explanation, and
     * never a throw — and the actor: the dashboard names the authenticated
     * dashboard user (`dashboard:<id>`), not the OS account the server runs
     * under (threat model C2).
     */
    async resolveApproval(params) {
      const result = await resolveApprovalViaHost(
        azizHome,
        params.agent,
        params.id,
        params.decision === 'allow',
        params.by ?? cliPrincipal(),
      );
      if (result.ok) return { ok: true };
      // A missing socket, a missing/empty session token and a refused
      // connection all mean the same thing to a dashboard viewer: there is no
      // live host to answer. Only "the host answered, but refused" deserves
      // its own wording.
      if (result.reason === 'unsupported') {
        return { ok: false, error: 'hote trop ancien : approbations non supportees' };
      }
      if (result.reason === 'transport') {
        return { ok: false, error: result.error };
      }
      return { ok: false, error: 'hote arrete' };
    },

    async patchPolicy(agent: string, patch: AdminPolicyPatch): Promise<AdminPatchPolicyResult> {
      return patchAgentPolicy(azizHome, agent, patch, (a, yaml) =>
        writeAgentConfig(azizHome, a, yaml),
      );
    },

    async testPolicy(
      agent: string,
      tool: string,
      input: string | undefined,
    ): Promise<AdminTestPolicyResult> {
      return testAgentPolicy(azizHome, agent, tool, input);
    },
  };
}
