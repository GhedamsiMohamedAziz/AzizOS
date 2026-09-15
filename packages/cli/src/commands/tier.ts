/**
 * Shared implementation behind `POST /api/admin/tier`: the per-agent MODEL
 * choice, applied as an additive patch to one agent's top-level `tier` /
 * `tier_conversation` keys, validating the RESULT against the real
 * `@aziz/core` schema before writing anything.
 *
 * WHY A TIER AND NOT A MODEL ID. `agent.yaml` has always stored a tier, and
 * `@aziz/agent-host`'s `runtime.ts` resolves it to a real Claude model at
 * spawn time (`MODEL_BY_TIER`: high -> opus, standard -> sonnet, fast ->
 * haiku), which is then passed to the `claude` CLI as `--model`. Storing the
 * tier rather than a model id means a config can never pin a model name that
 * a `claude` CLI upgrade retires underneath it, and it keeps ONE place where
 * the tier -> model mapping lives.
 *
 * Same "patch, validate, then delegate the write" shape as `capabilities.ts`'s
 * `setAgentCapabilities` and `policy.ts`'s `patchAgentPolicy`: `writeConfig`
 * is injected (the caller's atomic-write-with-`.bak` `setAgentConfig`), so
 * there is exactly one place `agent.yaml` is ever persisted from.
 */

import { readFile } from 'node:fs/promises';

import { parseAgentConfig } from '@aziz/core';
import type { AdminSetTierResult, AdminTierPatch } from '@aziz/web';
import { parseDocument } from 'yaml';

import { agentPaths, pathExists } from '../home.js';

interface WriteConfigResult {
  ok: boolean;
  error?: string | undefined;
}

const PATCHABLE_KEYS = [
  'tier',
  'tier_conversation',
] as const satisfies readonly (keyof AdminTierPatch)[];

/** The only three values the schema accepts; checked here so a bad value never reaches the YAML document. */
const VALID_TIERS = new Set(['high', 'standard', 'fast']);

/**
 * Apply {@link AdminTierPatch} to `agent`'s tier keys. Only the keys actually
 * present on `patch` are changed -- an omitted field keeps its current value.
 */
export async function setAgentTier(
  azizHome: string,
  agent: string,
  patch: AdminTierPatch,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
): Promise<AdminSetTierResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable` };
  }

  for (const key of PATCHABLE_KEYS) {
    const value = patch[key];
    if (value !== undefined && !VALID_TIERS.has(value)) {
      return { ok: false, error: `${key} invalide : ${value}` };
    }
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
      doc.setIn([key], value);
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
