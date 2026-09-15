import type { Command } from 'commander';

import { ensureAzizHome, readGlobalConfig, resolveAzizHome, writeGlobalConfig } from '../home.js';

/** Register `aziz init`. */
export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('Initialiser $AZIZ_HOME (config globale, dossier agents/)')
    .action(async () => {
      const azizHome = resolveAzizHome();
      await ensureAzizHome(azizHome);

      const existing = await readGlobalConfig(azizHome);
      if (existing) {
        console.log(`AZIZ_HOME deja initialise : ${azizHome}`);
        return;
      }

      await writeGlobalConfig(azizHome, { version: 1, createdAt: new Date().toISOString() });
      console.log(`AZIZ_HOME initialise : ${azizHome}`);
    });
}
