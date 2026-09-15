/**
 * Agents: creation, Slack connection, agent.yaml, deploy/stop/restart, lifecycle, identity, capabilities and tier.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import { readFile } from 'node:fs/promises';

import type {
  AdminActions,
  AdminArchiveAgentParams,
  AdminArchiveAgentResult,
  AdminArchivedAgentEntry,
  AdminCapabilitiesPatch,
  AdminSetTierResult,
  AdminTierPatch,
  AdminDuplicateAgentParams,
  AdminDuplicateAgentResult,
  AdminIdentityPatch,
  AdminRegenerateAvatarResult,
  AdminRestartResult,
  AdminRestoreAgentResult,
  AdminSetCapabilitiesResult,
  AdminUpdateIdentityResult,
} from '@aziz/web';

import { createAgentOnDisk } from '../commands/agent-create.js';
import {
  archiveAgent,
  duplicateAgent,
  listArchived,
  regenerateAvatar,
  restoreAgent,
  updateIdentity,
} from '../commands/agent-lifecycle.js';
import { setAgentCapabilities } from '../commands/capabilities.js';
import { setAgentTier } from '../commands/tier.js';
import { connectSlackTokens } from '../commands/connect.js';
import { deployLocal, stopAgentHost } from '../commands/deploy.js';
import { restartAgent } from '../commands/restart.js';
import { agentPaths, pathExists } from '../home.js';

import { writeAgentConfig } from './config.js';

export function agentsActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'createAgent'
  | 'connectSlack'
  | 'getAgentConfig'
  | 'setAgentConfig'
  | 'deployAgent'
  | 'stopAgent'
  | 'restartAgent'
  | 'archiveAgent'
  | 'listArchived'
  | 'restoreAgent'
  | 'duplicateAgent'
  | 'updateIdentity'
  | 'regenerateAvatar'
  | 'setCapabilities'
  | 'setTier'
> {
  return {
    async createAgent(params) {
      if (params.firstName === undefined || params.firstName.trim() === '') {
        return { ok: false, messages: ['--first-name requis'] };
      }
      if (params.email === undefined || params.email.trim() === '') {
        return { ok: false, messages: ['--email requis'] };
      }
      if (params.template === undefined && params.role === undefined) {
        return { ok: false, messages: ['template ou role requis'] };
      }
      try {
        const created = await createAgentOnDisk({
          azizHome,
          name: params.name,
          firstName: params.firstName,
          email: params.email,
          timezone: 'Europe/Paris',
          template: params.template,
          role: params.role,
        });
        return { ok: true, messages: [`Agent "${params.name}" cree dans ${created.paths.root}`] };
      } catch (error) {
        return { ok: false, messages: [error instanceof Error ? error.message : String(error)] };
      }
    },

    async connectSlack(params) {
      await connectSlackTokens(azizHome, params.agent, params.botToken, params.appToken);
      return { ok: true };
    },

    async getAgentConfig(agent) {
      const paths = agentPaths(azizHome, agent);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
      }
      return { yaml: await readFile(paths.agentYaml, 'utf8') };
    },

    async setAgentConfig(agent, yaml, role) {
      // `role` decides whether the governance gate applies (H1). The dashboard
      // always passes it; the CLI does not, and runs as the human who owns the
      // machine.
      return writeAgentConfig(azizHome, agent, yaml, role);
    },

    async deployAgent(agent) {
      const { pid } = await deployLocal(azizHome, agent);
      return { ok: true, pid };
    },

    async stopAgent(agent) {
      const result = await stopAgentHost(azizHome, agent);
      return { ok: result.ok };
    },

    /**
     * Exactly `aziz restart`'s own path ({@link restartAgent} in
     * `commands/restart.ts`) -- stop, wait bounded for death, redeploy. Never
     * caught here: `dashboard-server.ts`'s handler turns a throw (old host
     * didn't die in time) into a `400 { error }`, same pattern `deployAgent`
     * and `stopAgent` already use.
     */
    async restartAgent(agent: string): Promise<AdminRestartResult> {
      const { newPid } = await restartAgent(azizHome, agent);
      return { ok: true, pid: newPid };
    },

    /**
     * Exactly `aziz agent archive`'s path. Il n'y a deliberement PAS de
     * suppression definitive dans ce contrat : archiver deplace le dossier
     * sous `$AZIZ_HOME/archived/`, et l'effacement reel reste un `rm -rf`
     * manuel fait par un humain, hors produit.
     */
    async archiveAgent(
      agent: string,
      params: AdminArchiveAgentParams,
    ): Promise<AdminArchiveAgentResult> {
      return archiveAgent(azizHome, agent, params);
    },

    async listArchived(): Promise<AdminArchivedAgentEntry[]> {
      return listArchived(azizHome);
    },

    async restoreAgent(dir: string): Promise<AdminRestoreAgentResult> {
      return restoreAgent(azizHome, dir);
    },

    async duplicateAgent(
      source: string,
      params: AdminDuplicateAgentParams,
    ): Promise<AdminDuplicateAgentResult> {
      return duplicateAgent(azizHome, source, params);
    },

    /** Meme chemin d'ecriture que tout le reste : {@link writeAgentConfig}. */

    async updateIdentity(
      agent: string,
      patch: AdminIdentityPatch,
    ): Promise<AdminUpdateIdentityResult> {
      return updateIdentity(azizHome, agent, patch, (a, yaml) =>
        writeAgentConfig(azizHome, a, yaml),
      );
    },

    async regenerateAvatar(agent: string): Promise<AdminRegenerateAvatarResult> {
      return regenerateAvatar(azizHome, agent);
    },

    // -- Lot « P1 produit » --------------------------------------------------

    /** Exactly `aziz memory note`'s path, as a human (`source: 'system'`). */

    async setCapabilities(
      agent: string,
      patch: AdminCapabilitiesPatch,
    ): Promise<AdminSetCapabilitiesResult> {
      return setAgentCapabilities(azizHome, agent, patch, (a, yaml) =>
        writeAgentConfig(azizHome, a, yaml),
      );
    },

    async setTier(agent: string, patch: AdminTierPatch): Promise<AdminSetTierResult> {
      return setAgentTier(azizHome, agent, patch, (a, yaml) => writeAgentConfig(azizHome, a, yaml));
    },
  };
}
