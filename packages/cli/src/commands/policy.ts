/**
 * `aziz policy test` -- and the shared implementation behind the dashboard's
 * policy editor (`POST /api/admin/policy`, `GET /api/admin/policy/test`),
 * itration 4 of the feature blitz ("editeur de politique depuis le
 * dashboard").
 *
 * Both entry points -- {@link patchAgentPolicy} and {@link testAgentPolicy} --
 * are plain functions with no CLI/HTTP concern baked in, exactly the same
 * shape `approvals.ts`'s `resolveApprovalViaHost` uses: `packages/cli/src/admin-actions.ts`
 * wires them into `AdminActions.patchPolicy`/`testPolicy` for the dashboard,
 * and {@link registerPolicyCommand} wires `testAgentPolicy` into `aziz policy
 * test` for the CLI, so there is exactly one implementation of each.
 *
 * `patchAgentPolicy` NEVER writes anything itself: the atomic-write-with-.bak
 * path already lives in `admin-actions.ts`'s `setAgentConfig`, so it is
 * injected here (`writeConfig`) and reused verbatim -- no second, divergent
 * way to persist `agent.yaml`.
 */

import type { Command } from 'commander';

import {
  effectivePolicy,
  evaluatePolicy,
  parseAgentConfig,
  PolicyRuleError,
  type AgentConfig,
  type PolicyRules,
} from '@aziz/core';
import {
  azizCliDenyRules,
  machineCredentialDenyRules,
  pluginWriteDenyRules,
  protectedDenyRules,
  secretEnvDenyRules,
  skillsLockDenyRules,
} from '@aziz/agent-host';
import type {
  AdminAskTimeoutOverride,
  AdminPatchPolicyResult,
  AdminPolicyPatch,
  AdminTestPolicyResult,
} from '@aziz/web';
import { readFile } from 'node:fs/promises';

import { parseDocument } from 'yaml';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

type Tier = 'auto' | 'ask' | 'deny';

/** Remove duplicates while preserving authored order. */
function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Apply an `add*`/`remove*` delta to one tier's rule list. Removal wins over addition of the same string. */
function applyTierPatch(
  current: readonly string[],
  add: readonly string[] | undefined,
  remove: readonly string[] | undefined,
): string[] {
  const toRemove = new Set((remove ?? []).map((rule) => rule.trim()));
  const kept = current.filter((rule) => !toRemove.has(rule.trim()));
  const added = (add ?? []).map((rule) => rule.trim()).filter((rule) => rule.length > 0);
  return dedupe([...kept, ...added]);
}

/**
 * The rule strings the HOST injects into `deny` unconditionally, regardless
 * of what `agent.yaml` says (see `@aziz/agent-host`'s `claude-settings.ts`).
 * Removing one of these from an agent's `policy.deny` in the editor would be
 * misleading -- it would look disabled while remaining fully enforced, or
 * worse, look like the editor can turn it off -- so {@link patchAgentPolicy}
 * refuses the removal outright. Source of truth stays `claude-settings.ts`;
 * this is a call to its exported constants, never a duplicate.
 */
export function nonNegotiableDenyRules(agentDir: string): string[] {
  return dedupe([
    ...protectedDenyRules(agentDir),
    ...pluginWriteDenyRules(agentDir),
    ...skillsLockDenyRules(agentDir),
    ...azizCliDenyRules(),
    ...secretEnvDenyRules(),
    ...machineCredentialDenyRules(),
  ]);
}

/** {@link nonNegotiableDenyRules}, keyed by exact rule string, for O(1) membership checks. */
function nonNegotiableDenySet(agentDir: string): Set<string> {
  return new Set(nonNegotiableDenyRules(agentDir));
}

interface WriteConfigResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * Apply {@link AdminPolicyPatch} to `agent`'s `policy` block, validating the
 * RESULT against the real engine before writing anything.
 *
 * Order of checks (each one aborts before the next, and before any write):
 * 1. The agent must exist and its current `agent.yaml` must parse.
 * 2. `removeDeny` must not target a rule the host injects unconditionally
 *    ({@link nonNegotiableDenyRules}) -> `{ ok: false, error: 'règle protégée' }`.
 * 3. The merged `{auto, ask, deny}` must be a well-formed rule set -- passed
 *    to the real {@link evaluatePolicy}, which parses (and so validates)
 *    every rule of every tier and throws {@link PolicyRuleError} on the first
 *    malformed one. That error's message is returned verbatim.
 * 4. The edited YAML document must still parse as a valid `agent.yaml`
 *    (`parseAgentConfig`, e.g. a bad `setAskTimeout` duration is caught here).
 *
 * Only once all four pass is `writeConfig` (the caller's `setAgentConfig`,
 * atomic + `.bak`) invoked.
 */
export async function patchAgentPolicy(
  azizHome: string,
  agent: string,
  patch: AdminPolicyPatch,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
): Promise<AdminPatchPolicyResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable`, added: [], removed: [] };
  }

  const yamlText = await readFile(paths.agentYaml, 'utf8');

  let config: AgentConfig;
  try {
    config = parseAgentConfig(yamlText);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      added: [],
      removed: [],
    };
  }

  const protectedDeny = nonNegotiableDenySet(paths.root);
  const requestedRemoveDeny = (patch.removeDeny ?? []).map((rule) => rule.trim());
  const forbiddenRemoval = requestedRemoveDeny.find((rule) => protectedDeny.has(rule));
  if (forbiddenRemoval !== undefined) {
    return { ok: false, error: 'règle protégée', added: [], removed: [] };
  }

  const newAuto = applyTierPatch(config.policy.auto, patch.addAuto, patch.removeAuto);
  const newAsk = applyTierPatch(config.policy.ask, patch.addAsk, patch.removeAsk);
  const newDeny = applyTierPatch(config.policy.deny, patch.addDeny, patch.removeDeny);
  const merged: PolicyRules = { auto: newAuto, ask: newAsk, deny: newDeny };

  try {
    // Instantiates the real engine on the resulting policy: parses (and so
    // validates) every rule of every tier before anything is written.
    evaluatePolicy(merged, 'Read');
  } catch (error) {
    if (error instanceof PolicyRuleError) {
      return { ok: false, error: error.message, added: [], removed: [] };
    }
    throw error;
  }

  const added: string[] = [];
  const removed: string[] = [];
  const tiers: Array<[Tier, readonly string[], readonly string[]]> = [
    ['auto', config.policy.auto, newAuto],
    ['ask', config.policy.ask, newAsk],
    ['deny', config.policy.deny, newDeny],
  ];
  for (const [tier, before, after] of tiers) {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    for (const rule of after) if (!beforeSet.has(rule)) added.push(`${tier}:${rule}`);
    for (const rule of before) if (!afterSet.has(rule)) removed.push(`${tier}:${rule}`);
  }

  const newAskTimeout = patch.setAskTimeout ?? config.policy.ask_timeout;
  const newAskTimeouts: AdminAskTimeoutOverride[] =
    patch.setAskTimeouts ??
    config.policy.ask_timeouts.map((entry) => ({ match: entry.match, timeout: entry.timeout }));
  if (patch.setAskTimeout !== undefined && patch.setAskTimeout !== config.policy.ask_timeout) {
    added.push(`ask_timeout:${patch.setAskTimeout}`);
  }
  if (patch.setAskTimeouts !== undefined) {
    added.push(...patch.setAskTimeouts.map((e) => `ask_timeouts:${e.match}=${e.timeout}`));
  }

  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      error: `Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`,
      added: [],
      removed: [],
    };
  }
  doc.setIn(['policy', 'auto'], newAuto);
  doc.setIn(['policy', 'ask'], newAsk);
  doc.setIn(['policy', 'deny'], newDeny);
  doc.setIn(['policy', 'ask_timeout'], newAskTimeout);
  doc.setIn(
    ['policy', 'ask_timeouts'],
    newAskTimeouts.map((entry) => ({ match: entry.match, timeout: entry.timeout })),
  );
  const updated = String(doc);

  try {
    parseAgentConfig(updated);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      added: [],
      removed: [],
    };
  }

  const written = await writeConfig(agent, updated);
  if (!written.ok) {
    return { ok: false, error: written.error, added: [], removed: [] };
  }

  return { ok: true, added, removed };
}

/** Build the `{command, file_path, ...}` object {@link evaluatePolicy} reads its argument from, for a single flat CLI/HTTP `input` string. */
function toToolInput(input: string | undefined): Record<string, unknown> | undefined {
  if (input === undefined) return undefined;
  // `evaluatePolicy` reads `input.command` for `Bash` and otherwise the
  // first defined string among `command`/`file_path`/`notebook_path`/`path`/
  // `url` (`mainArgument`, `@aziz/core`'s `policy.ts`). Setting every key to
  // the SAME string is safe -- whichever key the engine picks, the value
  // tested is exactly what the caller typed -- and lets one flat `input`
  // argument test any tool without the caller having to know its schema.
  return {
    command: input,
    file_path: input,
    notebook_path: input,
    path: input,
    url: input,
  };
}

/**
 * Decide `{tool, input}` against `agent`'s EFFECTIVE policy: `policy` as
 * authored, narrowed by `autonomy.level`/`autonomy.ask_only_for`
 * ({@link effectivePolicy}) exactly the way the live host evaluates a real
 * tool call -- never the raw `policy` block alone.
 */
export async function testAgentPolicy(
  azizHome: string,
  agent: string,
  tool: string,
  input: string | undefined,
): Promise<AdminTestPolicyResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable` };
  }
  let config: AgentConfig;
  try {
    const yamlText = await readFile(paths.agentYaml, 'utf8');
    config = parseAgentConfig(yamlText);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  try {
    const effective = effectivePolicy(
      config.policy,
      config.autonomy.level,
      config.autonomy.ask_only_for,
    );
    const decision = evaluatePolicy(effective, tool, toToolInput(input));
    return {
      ok: true,
      decision: decision.decision,
      rule: decision.rule,
      reason: decision.reason,
    };
  } catch (error) {
    if (error instanceof PolicyRuleError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

/** Register `aziz policy test <agent> <tool> [input]` -- reuses {@link testAgentPolicy} verbatim, same as the dashboard's simulator. */
export function registerPolicyCommand(program: Command): void {
  const policy = program.command('policy').description("Politique d'un agent");

  policy
    .command('test')
    .description('Simuler la decision du moteur de politique pour un outil/argument donne')
    .argument('<agent>', "nom de l'agent")
    .argument('<tool>', "nom de l'outil (ex: Bash, Read, mcp__linear__issue_create)")
    .argument('[input]', "argument principal de l'outil (ex: la commande pour Bash)")
    .action(async (agent: string, tool: string, input: string | undefined) => {
      const result = await testAgentPolicy(resolveAzizHome(), agent, tool, input);
      if (!result.ok) {
        console.log(result.error ?? 'erreur inconnue');
        return;
      }
      console.log(`${result.decision} (regle: ${result.rule ?? '—'}) -- ${result.reason ?? ''}`);
    });
}
