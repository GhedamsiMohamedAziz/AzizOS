/**
 * Persona: read, write, preview, and the version history of voice.md.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type {
  AdminActions,
  AdminPersonaDiffResult,
  AdminPersonaHistoryResult,
  AdminPersonaResult,
  AdminPersonaVersionDetail,
  AdminPreviewPromptResult,
  AdminRestorePersonaParams,
  AdminRestorePersonaResult,
  AdminSetPersonaParams,
  AdminSetPersonaResult,
} from '@aziz/web';

import {
  diffPersonaVersion,
  getPersona,
  getPersonaVersion,
  listPersonaHistory,
  previewSystemPrompt,
  restorePersonaVersion,
  setPersona,
  writeVoiceMd,
} from '../commands/persona.js';

import { writeAgentConfig } from './config.js';

export function personaActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'getPersona'
  | 'setPersona'
  | 'previewSystemPrompt'
  | 'listPersonaHistory'
  | 'getPersonaVersion'
  | 'diffPersonaVersion'
  | 'restorePersonaVersion'
> {
  return {
    async getPersona(agent: string): Promise<AdminPersonaResult> {
      return getPersona(azizHome, agent);
    },

    async setPersona(agent: string, patch: AdminSetPersonaParams): Promise<AdminSetPersonaResult> {
      return setPersona(
        azizHome,
        agent,
        patch,
        (a, yaml) => writeAgentConfig(azizHome, a, yaml),
        (a, voiceMd) => writeVoiceMd(azizHome, a, voiceMd),
      );
    },

    async previewSystemPrompt(agent: string): Promise<AdminPreviewPromptResult> {
      return previewSystemPrompt(azizHome, agent);
    },

    async listPersonaHistory(agent: string): Promise<AdminPersonaHistoryResult> {
      return listPersonaHistory(azizHome, agent);
    },

    async getPersonaVersion(agent: string, id: string): Promise<AdminPersonaVersionDetail> {
      return getPersonaVersion(azizHome, agent, id);
    },

    async diffPersonaVersion(
      agent: string,
      id: string,
      to: string | undefined,
    ): Promise<AdminPersonaDiffResult> {
      return diffPersonaVersion(azizHome, agent, id, to);
    },

    /**
     * A restore is a NEW save, through the very same {@link setPersona} path
     * an ordinary edit takes -- so it validates `agent.yaml` the same way,
     * writes the same two files atomically as a pair, and produces its own
     * history entry. Nothing is ever removed from the record.
     */
    async restorePersonaVersion(
      params: AdminRestorePersonaParams,
    ): Promise<AdminRestorePersonaResult> {
      return restorePersonaVersion(
        azizHome,
        params.agent,
        params.id,
        (a, yaml) => writeAgentConfig(azizHome, a, yaml),
        (a, voiceMd) => writeVoiceMd(azizHome, a, voiceMd),
      );
    },
  };
}
