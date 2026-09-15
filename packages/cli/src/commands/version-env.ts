/**
 * `aziz version [--env]` -- the CLI's own version, plus (with `--env`) the
 * runtime environment an operator needs to diagnose "why doesn't this work
 * here": node version, platform, resolved `$AZIZ_HOME`, whether the `claude`
 * CLI and `gitleaks` are on `PATH`.
 *
 * Presence checks are bounded (5s `execFile` timeout, same bound `aziz
 * connect`/`aziz doctor` use for external processes) so a hung binary on
 * `PATH` cannot wedge `aziz version --env` forever.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { Command } from 'commander';

import { resolveAzizHome } from '../home.js';
import { CLI_VERSION } from '../version.js';

const execFileAsync = promisify(execFile);
const PRESENCE_TIMEOUT_MS = 5_000;

/** Result of probing an external binary's presence on `PATH`. */
export interface BinaryPresence {
  present: boolean;
  version?: string;
}

async function probeClaudeCli(): Promise<BinaryPresence> {
  try {
    const { stdout } = await execFileAsync('claude', ['--version'], {
      timeout: PRESENCE_TIMEOUT_MS,
    });
    return { present: true, version: stdout.trim() };
  } catch {
    return { present: false };
  }
}

async function probeGitleaks(): Promise<BinaryPresence> {
  try {
    const { stdout } = await execFileAsync('gitleaks', ['version'], {
      timeout: PRESENCE_TIMEOUT_MS,
    });
    return { present: true, version: stdout.trim() };
  } catch {
    return { present: false };
  }
}

/** Full environment report produced by `aziz version --env`. */
export interface VersionEnvReport {
  cliVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  azizHome: string;
  claude: BinaryPresence;
  gitleaks: BinaryPresence;
}

/** Collect {@link VersionEnvReport}. Exported so tests can check it directly. */
export async function collectVersionEnv(): Promise<VersionEnvReport> {
  const [claude, gitleaks] = await Promise.all([probeClaudeCli(), probeGitleaks()]);
  return {
    cliVersion: CLI_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    azizHome: resolveAzizHome(),
    claude,
    gitleaks,
  };
}

interface VersionOptions {
  env?: boolean;
}

/** Register `aziz version [--env]`. */
export function registerVersionCommand(program: Command): void {
  program
    .command('version')
    .description("Afficher la version d'aziz (et, avec --env, l'environnement d'execution)")
    .option('--env', "afficher aussi l'environnement d'execution (node, plateforme, outils)")
    .action(async (options: VersionOptions) => {
      if (options.env !== true) {
        console.log(CLI_VERSION);
        return;
      }

      const report = await collectVersionEnv();
      console.log(`aziz ${report.cliVersion}`);
      console.log(`node        : ${report.nodeVersion}`);
      console.log(`plateforme  : ${report.platform}/${report.arch}`);
      console.log(`AZIZ_HOME   : ${report.azizHome}`);
      console.log(
        `claude CLI  : ${report.claude.present ? `present (${report.claude.version ?? '?'})` : 'absent'}`,
      );
      console.log(`gitleaks    : ${report.gitleaks.present ? 'present' : 'absent'}`);
    });
}
