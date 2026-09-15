/**
 * `azizd` process entry point (phase 2, lot A/C).
 *
 * Reads `$AZIZ_HOME` (default `~/.aziz`), starts the {@link AdminServer} on
 * `$AZIZ_HOME/azizd.sock`, backed by whichever backend {@link createBackend}
 * selects (see its doc comment for the rule).
 *
 * This file is the process shell only (env, signals, exit codes) -- exactly
 * like `packages/agent-host/src/main.ts` -- so it is exercised for real, as a
 * detached child process, by the azizd CLI lifecycle test rather than
 * measured for coverage in-process.
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAzizHome } from '@aziz/fleet';

import { createOplog } from '@aziz/core';

import { LocalProcessBackend } from './backend.js';
import { ContainerBackend } from './container-backend.js';
import { DockerClient, resolveDockerSocketPath } from './docker-client.js';
import { AdminServer, type DaemonBackend } from './server.js';
import { AZIZD_VERSION } from './version.js';

/**
 * Build the backend `azizd` runs against.
 *
 * Rule (documented in docs/RUNBOOK.md):
 *  - `AZIZ_BACKEND=container` -> {@link ContainerBackend}, and a missing
 *    Docker socket is a hard failure (the operator asked for containers).
 *  - `AZIZ_BACKEND=process`   -> {@link LocalProcessBackend}, even on a
 *    machine that has Docker (the phase-1 escape hatch, and what the
 *    integration tests of the admin API use).
 *  - unset -> containers when a Docker socket is reachable, local processes
 *    otherwise. A VPS with Docker therefore runs containers with no
 *    configuration at all.
 *
 * The container backend owns the supervisor, so it must be started (and
 * stopped) — hence the async signature and the returned `stop`.
 */
export async function createBackend(
  azizHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ backend: DaemonBackend; stop: () => Promise<void> }> {
  const requested = env['AZIZ_BACKEND'];
  if (requested === 'process') {
    return { backend: new LocalProcessBackend({ azizHome }), stop: () => Promise.resolve() };
  }
  const socketPath = resolveDockerSocketPath(env);
  if (requested !== 'container' && socketPath === null) {
    return { backend: new LocalProcessBackend({ azizHome }), stop: () => Promise.resolve() };
  }
  const docker = new DockerClient(socketPath === null ? {} : { socketPath });
  const backend = new ContainerBackend({ azizHome, docker });
  await backend.start();
  return { backend, stop: () => backend.stop() };
}

async function main(): Promise<void> {
  const azizHome = resolveAzizHome();
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  await mkdir(join(azizHome, 'agents'), { recursive: true, mode: 0o700 });

  const { backend, stop: stopBackend } = await createBackend(azizHome);
  const server = new AdminServer({
    socketPath: join(azizHome, 'azizd.sock'),
    backend,
    agentDir: (name: string) => join(azizHome, 'agents', name),
    version: AZIZD_VERSION,
  });

  await server.start();
  process.stdout.write(`azizd: listening on ${join(azizHome, 'azizd.sock')}\n`);

  let shuttingDown = false;
  const stop = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server
      .stop()
      .catch(() => undefined)
      .then(() => stopBackend().catch(() => undefined))
      .then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    createOplog('azizd').fatal(message);
    process.exit(1);
  });
}
