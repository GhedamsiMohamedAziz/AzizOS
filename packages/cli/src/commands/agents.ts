/**
 * `aziz agents list [--json]` -- a compact roster of every agent under
 * `$AZIZ_HOME`: name, declared role/tier, and whether Slack is connected.
 *
 * Slack connection is reported via `vault.has(...)` only (phase 6 rule: an
 * operator command never surfaces a secret value, only whether one is
 * present) -- the same check `aziz doctor` already uses for its Slack line.
 */

import { readFile } from 'node:fs/promises';

import { parseAgentConfig } from '@aziz/core';
import type { Command } from 'commander';

import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';

/** One agent's roster entry, as produced by {@link collectAgentRoster}. */
export interface AgentRosterEntry {
  name: string;
  /** `undefined` when `agent.yaml` is absent or fails to parse. */
  role: string | undefined;
  tier: string | undefined;
  slackConnected: boolean;
}

/** Collect the roster for every agent under `azizHome`. */
export async function collectAgentRoster(azizHome: string): Promise<AgentRosterEntry[]> {
  const names = await listAgentNames(azizHome);
  const entries: AgentRosterEntry[] = [];
  for (const name of names) {
    const paths = agentPaths(azizHome, name);

    let role: string | undefined;
    let tier: string | undefined;
    if (await pathExists(paths.agentYaml)) {
      try {
        const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
        role = config.role;
        tier = config.tier;
      } catch {
        // Invalid agent.yaml: leave role/tier undefined, same as a missing one.
      }
    }

    let slackConnected = false;
    if (await pathExists(paths.secretsAge)) {
      try {
        const vault = await loadAgentVault(paths);
        slackConnected =
          (await vault.has('SLACK_BOT_TOKEN')) && (await vault.has('SLACK_APP_TOKEN'));
      } catch {
        slackConnected = false;
      }
    }

    entries.push({ name, role, tier, slackConnected });
  }
  return entries;
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function printTable(entries: readonly AgentRosterEntry[]): void {
  const header = { name: 'NOM', role: 'ROLE', tier: 'TIER', slack: 'SLACK' };
  const nameWidth = Math.max(header.name.length, ...entries.map((e) => e.name.length));
  const roleWidth = Math.max(header.role.length, ...entries.map((e) => (e.role ?? '-').length));
  const tierWidth = Math.max(header.tier.length, ...entries.map((e) => (e.tier ?? '-').length));

  console.log(
    `${padRight(header.name, nameWidth)}  ${padRight(header.role, roleWidth)}  ${padRight(header.tier, tierWidth)}  ${header.slack}`,
  );
  for (const entry of entries) {
    console.log(
      `${padRight(entry.name, nameWidth)}  ${padRight(entry.role ?? '-', roleWidth)}  ` +
        `${padRight(entry.tier ?? '-', tierWidth)}  ${entry.slackConnected ? 'o' : 'n'}`,
    );
  }
}

interface AgentsListOptions {
  json?: boolean;
}

/** Register `aziz agents list [--json]`. */
export function registerAgentsCommand(program: Command): void {
  const agents = program.command('agents').description('Lister les agents (roster)');

  agents
    .command('list')
    .description('Nom, role, tier et connexion Slack de chaque agent')
    .option('--json', 'sortie JSON machine-readable')
    .action(async (options: AgentsListOptions) => {
      const azizHome = resolveAzizHome();
      const entries = await collectAgentRoster(azizHome);

      if (options.json === true) {
        console.log(JSON.stringify(entries));
        return;
      }

      if (entries.length === 0) {
        console.log(`Aucun agent dans ${azizHome}. Utilisez "aziz agent create <name>".`);
        return;
      }

      printTable(entries);
    });
}
