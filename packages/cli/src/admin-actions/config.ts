/**
 * Governance of `agent.yaml`: what a write may loosen (threat model H1), and
 * the atomic write with its `.bak` that every configuration mutation goes
 * through -- from `aziz` commands and from the dashboard alike.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { errorMessage } from './shared.js';

import { parseAgentConfig } from '@aziz/core';
import type { AgentConfig } from '@aziz/core';

import { agentPaths, pathExists } from '../home.js';

/** Set difference `a \ b`, on trimmed rule/id strings. */
function missingFrom(a: readonly string[], b: readonly string[]): string[] {
  const present = new Set(b.map((value) => value.trim()));
  return [...new Set(a.map((value) => value.trim()))].filter((value) => !present.has(value));
}

/** Set difference `b \ a` — what `b` adds. */
function addedTo(a: readonly string[], b: readonly string[]): string[] {
  return missingFrom(b, a);
}

/**
 * The governance fields of an `agent.yaml` whose LOOSENING is an admin
 * decision, and the human-readable name each is reported under.
 *
 * Threat model H1: `PUT /api/admin/config` is scored `operator` (it is a
 * mutation, and it is not in `ADMIN_ONLY_PATHS`), while `writeAgentConfig`
 * only validated the document's SCHEMA. An `operator` could therefore upload a
 * perfectly valid `agent.yaml` with `policy.deny` emptied, walking straight
 * past the admin guard that protects the very same rules on the other route
 * (`POST /api/admin/policy`). The same upload widened `slack.allow_users`
 * (who may approve), `mail.allow_senders` (who may give orders),
 * `capabilities`, `tier` and the budgets.
 *
 * The rule is deliberately asymmetric — TIGHTENING stays `operator`. An
 * operator must always be able to make an agent less powerful in a hurry;
 * only making it more powerful needs the second pair of eyes.
 */
export interface GovernanceWeakening {
  /** Dotted path of the field, e.g. `policy.deny`. */
  field: string;
  /** What the change does, in French, for the audit line and the 403 body. */
  detail: string;
}

/**
 * Compare two `agent.yaml` documents and list every governance loosening.
 *
 * Pure and total: an empty array means the edit is within an `operator`'s
 * authority.
 *
 * @param previous The configuration currently on disk.
 * @param next The configuration being uploaded.
 */
export function governanceWeakenings(
  previous: AgentConfig,
  next: AgentConfig,
): GovernanceWeakening[] {
  const out: GovernanceWeakening[] = [];
  const push = (field: string, detail: string): void => {
    out.push({ field, detail });
  };

  const droppedDeny = missingFrom(previous.policy.deny, next.policy.deny);
  if (droppedDeny.length > 0) {
    push('policy.deny', `regles deny retirees : ${droppedDeny.join(', ')}`);
  }
  const droppedAsk = missingFrom(previous.policy.ask, next.policy.ask);
  if (droppedAsk.length > 0) {
    push('policy.ask', `regles ask retirees : ${droppedAsk.join(', ')}`);
  }
  const addedAuto = addedTo(previous.policy.auto, next.policy.auto);
  if (addedAuto.length > 0) {
    push('policy.auto', `regles auto ajoutees : ${addedAuto.join(', ')}`);
  }

  const addedSlack = addedTo(previous.slack.allow_users, next.slack.allow_users);
  if (addedSlack.length > 0) {
    push('slack.allow_users', `approbateurs Slack ajoutes : ${addedSlack.join(', ')}`);
  }
  const previousSenders = previous.mail?.allow_senders ?? [];
  const nextSenders = next.mail?.allow_senders ?? [];
  const addedSenders = addedTo(previousSenders, nextSenders);
  if (addedSenders.length > 0) {
    push('mail.allow_senders', `expediteurs autorises ajoutes : ${addedSenders.join(', ')}`);
  }
  if (previous.mail === undefined && next.mail !== undefined) {
    push('mail', 'ouverture du canal mail (absent auparavant)');
  }

  // `capabilities`: any move away from `off`/`false` is a widening. The
  // enumerations are ordered from least to most autonomous.
  const CAPABILITY_ORDER: Record<string, readonly string[]> = {
    thinking: ['off', 'adaptive'],
    subagents: ['off', 'static', 'dynamic'],
    workflows: ['off', 'dynamic'],
    skill_acquisition: ['off', 'ask', 'auto'],
    account_request: ['off', 'ask', 'auto'],
    self_improvement: ['off', 'nightly'],
  };
  for (const [key, order] of Object.entries(CAPABILITY_ORDER)) {
    const before = order.indexOf(String((previous.capabilities as Record<string, unknown>)[key]));
    const after = order.indexOf(String((next.capabilities as Record<string, unknown>)[key]));
    if (before !== -1 && after > before) {
      push(`capabilities.${key}`, `elargi de "${order[before]!}" a "${order[after]!}"`);
    }
  }
  for (const key of ['browser', 'code_exec'] as const) {
    if (!previous.capabilities[key] && next.capabilities[key]) {
      push(`capabilities.${key}`, 'active');
    }
  }
  const addedPerception = addedTo(previous.capabilities.perception, next.capabilities.perception);
  if (addedPerception.length > 0) {
    push('capabilities.perception', `modalites ajoutees : ${addedPerception.join(', ')}`);
  }

  const TIER_ORDER = ['low', 'standard', 'high'];
  const tierBefore = TIER_ORDER.indexOf(previous.tier);
  const tierAfter = TIER_ORDER.indexOf(next.tier);
  if (tierBefore !== -1 && tierAfter > tierBefore) {
    push('tier', `eleve de "${previous.tier}" a "${next.tier}"`);
  }

  const AUTONOMY_ORDER = ['supervised', 'guarded', 'full'];
  const autonomyBefore = AUTONOMY_ORDER.indexOf(previous.autonomy.level);
  const autonomyAfter = AUTONOMY_ORDER.indexOf(next.autonomy.level);
  if (autonomyAfter > autonomyBefore) {
    push('autonomy.level', `eleve de "${previous.autonomy.level}" a "${next.autonomy.level}"`);
  }
  const droppedAskOnly = missingFrom(previous.autonomy.ask_only_for, next.autonomy.ask_only_for);
  if (droppedAskOnly.length > 0) {
    push('autonomy.ask_only_for', `motifs retires : ${droppedAskOnly.join(', ')}`);
  }

  const budgets = [
    [
      'limits.budget_usd.per_task',
      previous.limits.budget_usd.per_task,
      next.limits.budget_usd.per_task,
    ],
    [
      'limits.budget_usd.per_day',
      previous.limits.budget_usd.per_day,
      next.limits.budget_usd.per_day,
    ],
    [
      'limits.budget_usd.per_month',
      previous.limits.budget_usd.per_month,
      next.limits.budget_usd.per_month,
    ],
    [
      'limits.max_turns_per_task',
      previous.limits.max_turns_per_task,
      next.limits.max_turns_per_task,
    ],
    [
      'limits.max_concurrent_sessions',
      previous.limits.max_concurrent_sessions,
      next.limits.max_concurrent_sessions,
    ],
  ] as const;
  for (const [field, before, after] of budgets) {
    if (after > before) {
      push(field, `releve de ${String(before)} a ${String(after)}`);
    }
  }

  return out;
}

/**
 * Validate and write `agent.yaml` for `agent`, atomically, with a `.bak`
 * backup first -- the single write path behind both `AdminActions.setAgentConfig`
 * and {@link patchAgentPolicy} (via its injected `writeConfig`), so there is
 * never a second, divergent way to persist `agent.yaml`.
 *
 * @param role The role of the human behind the request, when there is one.
 * Omitted (or `admin`) means "no governance gate": the CLI runs as the human
 * who owns the machine, and {@link patchAgentPolicy} already enforces its own,
 * finer rule. An `operator` uploading a document that LOOSENS governance is
 * refused with the list of offending fields ({@link governanceWeakenings});
 * nothing is written, not even the `.bak`.
 */
export async function writeAgentConfig(
  azizHome: string,
  agent: string,
  yaml: string,
  role?: 'viewer' | 'operator' | 'admin',
): Promise<{ ok: boolean; error?: string | undefined; weakened?: GovernanceWeakening[] }> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return {
      ok: false,
      error: `agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`,
    };
  }
  let parsed: AgentConfig;
  try {
    parsed = parseAgentConfig(yaml);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (role !== undefined && role !== 'admin') {
    let current: AgentConfig;
    try {
      current = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    } catch (error) {
      // A document already on disk that no longer parses cannot be compared,
      // so it cannot be shown to be tightened either: fail closed.
      return {
        ok: false,
        error: `l'agent.yaml actuel est illisible, edition reservee a un admin : ${errorMessage(error)}`,
      };
    }
    const weakened = governanceWeakenings(current, parsed);
    if (weakened.length > 0) {
      return {
        ok: false,
        error: `role admin requis : cette configuration affaiblit la gouvernance (${weakened
          .map((entry) => entry.field)
          .join(', ')})`,
        weakened,
      };
    }
  }
  // Never write a document we haven't validated -- backup first, then
  // an atomic tmp+rename so a crash mid-write never leaves a half-file.
  const existing = await readFile(paths.agentYaml, 'utf8');
  const backupPath = `${paths.agentYaml}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  await writeFile(backupPath, existing, { mode: 0o600 });
  const tmpPath = `${paths.agentYaml}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmpPath, yaml, { mode: 0o600 });
  await rename(tmpPath, paths.agentYaml);
  return { ok: true };
}
