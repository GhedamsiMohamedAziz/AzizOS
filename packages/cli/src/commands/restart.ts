/**
 * `aziz restart <name>` -- stop an agent's host then redeploy it, reusing
 * {@link stopAgentHost} and {@link deployLocal} exactly as `aziz stop`/`aziz
 * deploy --local` and `aziz watch` do -- never a second, divergent stop/spawn
 * implementation, and no second wait-for-death of its own.
 */

import { lockLiveness } from '@aziz/core';
import type { Command } from 'commander';

import { agentPaths, resolveAzizHome } from '../home.js';
import { deployLocal, stopAgentHost } from './deploy.js';

/** Result of {@link restartAgent}. */
export interface RestartResult {
  oldPid: number | null;
  newPid: number | undefined;
}

/**
 * Stop `name`'s host (if any), then redeploy it through {@link deployLocal}.
 *
 * There is no wait here any more: {@link stopAgentHost} only returns once the
 * old host is really gone, and throws `HostStillAliveError` otherwise — which
 * aborts the redeployment exactly as this function's own bounded wait used to.
 *
 * @throws {Error} `HostStillAliveError`, when the old host outlives its SIGTERM.
 */
export async function restartAgent(azizHome: string, name: string): Promise<RestartResult> {
  const paths = agentPaths(azizHome, name);
  const { pid: oldPid } = await lockLiveness(paths.hostPid);

  await stopAgentHost(azizHome, name);

  const { pid: newPid } = await deployLocal(azizHome, name);
  return { oldPid, newPid };
}

/** Register `aziz restart <name>`. */
export function registerRestartCommand(program: Command): void {
  program
    .command('restart')
    .description(
      "Redemarrer l'hote d'un agent (SIGTERM + attente bornee, puis redeploiement local)",
    )
    .argument('<name>', "nom de l'agent")
    .action(async (name: string) => {
      const azizHome = resolveAzizHome();
      const { oldPid, newPid } = await restartAgent(azizHome, name);
      console.log(
        `Agent "${name}" redemarre : ancien pid ${oldPid === null ? '(aucun)' : String(oldPid)}, ` +
          `nouveau pid ${String(newPid)}.`,
      );
    });
}
