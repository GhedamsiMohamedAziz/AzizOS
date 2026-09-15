import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { readTailLines } from '../tail-read.js';

const DEFAULT_TAIL = 100;

interface LogsOptions {
  tail?: string;
}

/** Register `aziz logs <name> [--tail N]`. */
export function registerLogsCommand(program: Command): void {
  program
    .command('logs')
    .description("Afficher les N dernieres lignes du log de l'agent (defaut 100), s'il existe")
    .argument('<name>', "nom de l'agent")
    .option('--tail <n>', 'nombre de lignes a afficher depuis la fin', String(DEFAULT_TAIL))
    .action(async (name: string, options: LogsOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);

      if (!(await pathExists(paths.logFile))) {
        console.log(
          `Aucun log pour "${name}" (${paths.logFile} absent). L'agent n'a probablement pas encore ete deploye.`,
        );
        return;
      }

      const n = Number.parseInt(options.tail ?? String(DEFAULT_TAIL), 10);
      const count = Number.isInteger(n) && n > 0 ? n : DEFAULT_TAIL;
      const lines = await readTailLines(paths.logFile, count);
      console.log(lines.join('\n'));
    });
}
