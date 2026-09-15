/**
 * Shared implementation behind `POST /api/admin/capabilities` (phase 8):
 * apply an additive patch to one agent's `capabilities:` block, validating
 * the RESULT against the real `@aziz/core` schema before writing anything.
 *
 * Same "patch, validate, then delegate the write" shape as
 * `policy.ts`'s `patchAgentPolicy`: `writeConfig` is injected (the caller's
 * atomic-write-with-`.bak` `setAgentConfig`), so there is exactly one place
 * `agent.yaml` is ever persisted from.
 */

import { readFile } from 'node:fs/promises';

import { parseAgentConfig } from '@aziz/core';
import type { AdminCapabilitiesPatch, AdminSetCapabilitiesResult } from '@aziz/web';
import { parseDocument } from 'yaml';

import { agentPaths, pathExists } from '../home.js';

interface WriteConfigResult {
  ok: boolean;
  error?: string | undefined;
}

const PATCHABLE_KEYS = [
  'code_exec',
  'subagents',
  'skill_acquisition',
  'self_improvement',
  'browser',
  'thinking',
] as const satisfies readonly (keyof AdminCapabilitiesPatch)[];

/**
 * Apply {@link AdminCapabilitiesPatch} to `agent`'s `capabilities` block.
 * Only the keys actually present on `patch` are changed -- an omitted field
 * keeps its current value, same "only what's provided changes" contract as
 * {@link import('./policy.js').patchAgentPolicy}.
 */
export async function setAgentCapabilities(
  azizHome: string,
  agent: string,
  patch: AdminCapabilitiesPatch,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
): Promise<AdminSetCapabilitiesResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable` };
  }

  const yamlText = await readFile(paths.agentYaml, 'utf8');
  try {
    parseAgentConfig(yamlText);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      error: `Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`,
    };
  }

  for (const key of PATCHABLE_KEYS) {
    const value = patch[key];
    if (value !== undefined) {
      doc.setIn(['capabilities', key], value);
    }
  }
  const updated = String(doc);

  try {
    parseAgentConfig(updated);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const written = await writeConfig(agent, updated);
  if (!written.ok) {
    return { ok: false, error: written.error };
  }
  return { ok: true };
}
