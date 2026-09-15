/**
 * Memory: read, forget, pin, consolidate, and write a note.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type {
  AdminActions,
  AdminMemoryMutationResult,
  AdminUpsertMemoryNoteParams,
} from '@aziz/web';

import {
  consolidateMemory,
  forgetMemoryEntry,
  readMemory,
  setMemoryEntryPinned,
  upsertMemoryEntry,
} from '../commands/memory.js';

export function memoryActions(
  azizHome: string,
): Pick<
  AdminActions,
  'getMemory' | 'forgetMemory' | 'setMemoryPinned' | 'consolidateMemory' | 'upsertMemoryNote'
> {
  return {
    async getMemory(agent, query) {
      return readMemory(azizHome, agent, query);
    },

    async forgetMemory(params) {
      return forgetMemoryEntry(azizHome, params);
    },

    async setMemoryPinned(params) {
      return setMemoryEntryPinned(azizHome, params);
    },

    async consolidateMemory(agent) {
      return consolidateMemory(azizHome, agent);
    },

    async upsertMemoryNote(
      params: AdminUpsertMemoryNoteParams,
    ): Promise<AdminMemoryMutationResult> {
      return upsertMemoryEntry(azizHome, params);
    },

    /** Exactly `aziz budget set`'s path -- the ENFORCED `budgets` row. */
  };
}
