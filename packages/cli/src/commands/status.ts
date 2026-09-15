import { readFile } from 'node:fs/promises';

import { readSuspension, type Suspension } from '@aziz/agent-host';
import { heartbeatAgeMs, lastJournalEventAgeMs } from '@aziz/fleet';
import { lockLiveness, parseAgentConfig } from '@aziz/core';
import type { Command } from 'commander';

import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';

/** Human-readable host state for `aziz status`'s own output. */
async function hostState(hostPidPath: string): Promise<string> {
  const { alive, pid } = await lockLiveness(hostPidPath);
  if (pid === null) {
    return alive ? 'demarre' : 'non demarre';
  }
  return alive ? `demarre (pid ${String(pid)})` : `arrete (pid perime : ${String(pid)})`;
}

// "How stale is this agent?" is answered in ONE place for `aziz status`,
// `aziz watch` and the dashboard's `/healthz`: `@aziz/fleet`'s host-health
// module. Re-exported so `status.test.ts` and `watch.ts` keep their imports.
export { heartbeatAgeMs, lastJournalEventAgeMs } from '@aziz/fleet';

/** One agent's machine-readable status, as produced by {@link collectAgentStatuses}. */
export interface AgentStatusEntry {
  name: string;
  /** `'valide'` | `'INVALIDE'` | `'absent'` -- same states as the human output's `agent.yaml` line. */
  config: string;
  host: { alive: boolean; pid: number | null };
  heartbeatAgeMs: number | null;
  /**
   * DÉFAUT 3 (incident 2026-09-07): this field used to be named
   * `lastEventAgeMs`, inconsistent with both the function that computes it
   * ({@link lastJournalEventAgeMs}) and the equivalent field the dashboard's
   * own status API returns (`AgentSummary.lastJournalEventAgeMs`,
   * `@aziz/web`'s `dashboard-server.ts`) -- the same fact, named two
   * different ways across the two JSON APIs that report it. Anything reading
   * `aziz status --json` under the name established everywhere else in this
   * codebase (a monitoring script, `jq '.[0].lastJournalEventAgeMs'`, a
   * human echoing the dashboard's own field name) found no such key and
   * read that as `null` -- even for an agent whose journal genuinely held
   * events. Renamed to match; the computation itself was never wrong (see
   * `status.test.ts`, which writes real events through a real
   * `FileEventJournal` and asserts a positive age).
   */
  lastJournalEventAgeMs: number | null;
  /** `state/suspended.json` (phase 8, subscription resilience), or `null`. */
  suspended: Suspension | null;
}

/**
 * Collect every agent's status under `azizHome`, for `aziz status --json`.
 * Reuses the exact same primitives (`lockLiveness`, {@link heartbeatAgeMs},
 * {@link lastJournalEventAgeMs}) the human `aziz status` and `aziz watch`
 * use -- one source of truth for "is this agent alive/healthy", never a
 * second computation that could drift from the human-readable one.
 */
export async function collectAgentStatuses(
  azizHome: string,
  now: number = Date.now(),
): Promise<AgentStatusEntry[]> {
  const names = await listAgentNames(azizHome);
  const entries: AgentStatusEntry[] = [];
  for (const name of names) {
    const paths = agentPaths(azizHome, name);

    let config = 'absent';
    if (await pathExists(paths.agentYaml)) {
      try {
        parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
        config = 'valide';
      } catch {
        config = 'INVALIDE';
      }
    }

    entries.push({
      name,
      config,
      host: await lockLiveness(paths.hostPid),
      heartbeatAgeMs: await heartbeatAgeMs(paths, now),
      lastJournalEventAgeMs: await lastJournalEventAgeMs(paths.journal, now),
      suspended: await readSuspension(paths.stateDir),
    });
  }
  return entries;
}

interface StatusOptions {
  json?: boolean;
}

/** Register `aziz status [--json]`. */
export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Lister les agents et leur etat (config, secrets presents, hote)')
    .option('--json', 'sortie JSON machine-readable (aucune autre sortie sur stdout)')
    .action(async (options: StatusOptions) => {
      const azizHome = resolveAzizHome();

      if (options.json === true) {
        const entries = await collectAgentStatuses(azizHome);
        console.log(JSON.stringify(entries));
        return;
      }

      const names = await listAgentNames(azizHome);

      if (names.length === 0) {
        console.log(`Aucun agent dans ${azizHome}. Utilisez "aziz agent create <name>".`);
        return;
      }

      for (const name of names) {
        const paths = agentPaths(azizHome, name);

        let configState = 'absent';
        if (await pathExists(paths.agentYaml)) {
          try {
            const yamlText = await readFile(paths.agentYaml, 'utf8');
            parseAgentConfig(yamlText);
            configState = 'valide';
          } catch {
            configState = 'INVALIDE';
          }
        }

        let secrets: string[] = [];
        if (await pathExists(paths.secretsAge)) {
          try {
            const vault = await loadAgentVault(paths);
            secrets = await vault.list();
          } catch {
            secrets = ['<illisible>'];
          }
        }

        const suspended = await readSuspension(paths.stateDir);

        console.log(name);
        console.log(`  agent.yaml : ${configState}`);
        console.log(`  secrets    : ${secrets.length > 0 ? secrets.join(', ') : '(aucun)'}`);
        console.log(`  hote       : ${await hostState(paths.hostPid)}`);
        if (suspended !== null) {
          console.log(
            `  suspendu   : oui (${suspended.window}, reprise prevue ${suspended.resumeAt})`,
          );
        }
      }
    });
}
