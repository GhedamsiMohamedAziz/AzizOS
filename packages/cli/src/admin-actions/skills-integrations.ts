/**
 * Skills and integrations: catalogue, acquire/remove, GitHub and mail connections.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type {
  AdminAcquireSkillParams,
  AdminAcquireSkillResult,
  AdminActions,
  AdminCheckIntegrationParams,
  AdminConnectMailParams,
  AdminCheckIntegrationResult,
  AdminConnectGithubParams,
  AdminConnectGithubResult,
  AdminDisconnectIntegrationParams,
  AdminListCatalogResult,
  AdminListIntegrationsResult,
  AdminListSkillsResult,
  AdminOkResult,
  AdminRemoveSkillParams,
  AdminRemoveSkillResult,
} from '@aziz/web';

import {
  checkIntegration,
  connectMail,
  connectGitHub,
  disconnectIntegration,
  listIntegrations,
} from '../commands/integrations.js';
import {
  acquireAgentSkill,
  listAgentSkills,
  listSkillCatalog,
  removeAgentSkill,
} from '../commands/skills.js';

export function skillsIntegrationsActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'listSkills'
  | 'listSkillCatalog'
  | 'acquireSkill'
  | 'removeSkill'
  | 'listIntegrations'
  | 'connectGitHub'
  | 'connectMail'
  | 'disconnectIntegration'
  | 'checkIntegration'
> {
  return {
    async listSkills(agent: string): Promise<AdminListSkillsResult> {
      return listAgentSkills(azizHome, agent);
    },

    async listSkillCatalog(): Promise<AdminListCatalogResult> {
      return listSkillCatalog();
    },

    async acquireSkill(params: AdminAcquireSkillParams): Promise<AdminAcquireSkillResult> {
      return acquireAgentSkill(azizHome, params.agent, params.name);
    },

    async removeSkill(params: AdminRemoveSkillParams): Promise<AdminRemoveSkillResult> {
      return removeAgentSkill(azizHome, params.agent, params.name);
    },

    async listIntegrations(agent: string): Promise<AdminListIntegrationsResult> {
      return listIntegrations(azizHome, agent);
    },

    async connectGitHub(params: AdminConnectGithubParams): Promise<AdminConnectGithubResult> {
      return connectGitHub(azizHome, params.agent, params.pat);
    },

    /** Exactly `aziz connect mail`'s path. The password never comes back out. */

    async connectMail(params: AdminConnectMailParams): Promise<AdminConnectGithubResult> {
      return connectMail(azizHome, params.agent, {
        provider: params.provider,
        address: params.address,
        appPassword: params.appPassword,
        ...(params.allowSenders === undefined ? {} : { allowSenders: params.allowSenders }),
      });
    },

    async disconnectIntegration(params: AdminDisconnectIntegrationParams): Promise<AdminOkResult> {
      return disconnectIntegration(azizHome, params.agent, params.kind);
    },

    async checkIntegration(
      params: AdminCheckIntegrationParams,
    ): Promise<AdminCheckIntegrationResult> {
      return checkIntegration(azizHome, params.agent, params.kind);
    },
  };
}
