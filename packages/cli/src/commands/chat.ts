import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

import { parseAgentConfig } from '@aziz/core';
import type { Command } from 'commander';

import { resolveAgentHostEntry } from '../agent-host-entry.js';
import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

/**
 * Register `aziz chat <name>`.
 *
 * Spawns a dedicated `agent-host` process in local mode (no Slack tokens
 * required — the host falls back to stdin/stdout when the vault holds none)
 * and drives it as a REPL: one typed line in, the agent's reply out. The
 * session, the policy, the approvals and the audit journal are the real
 * ones; only the transport is stdio instead of Slack.
 */
export function registerChatCommand(program: Command): void {
  program
    .command('chat')
    .description("Discuter avec l'agent en local (session Claude reelle, sans Slack)")
    .argument('<name>', "nom de l'agent")
    .action(async (name: string) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);

      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }
      const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));

      const child = spawn(process.execPath, [resolveAgentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: paths.root },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => process.stdout.write(chunk));

      console.log(
        `Session locale avec ${config.identity.display_name} (${name}). Ctrl-D pour quitter.`,
      );

      const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
      rl.prompt();
      rl.on('line', (line: string) => {
        if (line.trim().length > 0) {
          child.stdin.write(`${line.trim()}\n`);
        }
        rl.prompt();
      });

      await new Promise<void>((resolve) => {
        rl.on('close', () => {
          child.stdin.end();
        });
        child.on('close', () => resolve());
      });
    });
}
