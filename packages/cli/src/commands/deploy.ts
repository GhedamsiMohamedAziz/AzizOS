import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import {
  acquireLock,
  LockHeldError,
  lockLiveness,
  parseAgentConfig,
  writeLock,
  type HeldLock,
} from '@aziz/core';
import type { Command } from 'commander';

import { resolveAgentHostEntry } from '../agent-host-entry.js';
import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

interface DeployOptions {
  local?: boolean;
}

/** Result of {@link deployLocal}. */
export interface DeployLocalResult {
  pid: number | undefined;
  logFile: string;
}

/**
 * Thrown by {@link deployLocal} when another deployment is already in
 * progress for the same agent (its `state/deploy.lock` lockdir is held and
 * not stale). Incident 2026-09-07, course 1: two concurrent deployers (a
 * human's `aziz deploy` and `aziz watch`'s tick) raced between the spawn and
 * the pidfile write, both believing the agent had no live host, and each
 * spawned a second one -- corrupting the agent's HMAC-chained journal.
 *
 * `aziz watch` treats this as a soft "someone else is already handling it"
 * signal, not a failed restart: it must NOT run this deploy's own
 * backoff/penalty logic on it.
 */
export class DeployInProgressError extends Error {
  constructor(agent: string) {
    super(`agent "${agent}" : un deploiement est deja en cours (verrou deploy.lock).`);
    this.name = 'DeployInProgressError';
  }
}

/** Bound on how long {@link deployLocal} waits for `state/host.pid` to name a live host. */
const HOST_ALIVE_TIMEOUT_MS = 20_000;
const HOST_ALIVE_POLL_MS = 50;

/**
 * Prendre `state/deploy.lock` pour la durée du déploiement.
 *
 * Toute la mécanique — création atomique, refus d'un lien symbolique,
 * réclamation d'un orphelin — vit désormais dans `@aziz/core`
 * (`acquireLock`) ; il ne reste ici que la traduction de son échec dans le
 * vocabulaire de cette commande.
 *
 * Ce qui a disparu au passage est un ÂGE. Ce verrou était un répertoire dont
 * l'orphelin se décidait à 60 s, ce qui répond à côté de la question :
 * l'affirmation utile n'est pas « ça fait longtemps », c'est « le déployeur
 * qui le tenait est mort ». Un déploiement qui plante en deux secondes
 * bloquait donc l'agent pendant une minute, et un déploiement légitimement
 * long se faisait voler son verrou. `acquireLock` tranche sur le détenteur
 * (pid ET heure de démarrage), donc immédiatement et sans se tromper.
 *
 * Exporté pour être testé directement : c'est en lançant DEUX appels
 * concurrents sur le même verrou orphelin qu'on prouve la course, sans passer
 * par un `deployLocal` complet (création d'agent, hôte lancé).
 */
export async function acquireDeployLock(
  paths: ReturnType<typeof agentPaths>,
  agent: string,
): Promise<HeldLock> {
  try {
    return await acquireLock(paths.deployLock);
  } catch (error) {
    if (error instanceof LockHeldError) throw new DeployInProgressError(agent);
    throw error;
  }
}

/**
 * Open `path` for writing with `O_NOFOLLOW` (M15). The attacker this guards
 * against is the agent process itself (same UID as `aziz`, no privilege
 * boundary to cross): if it replaces `state/host.pid` or `state/host.log`
 * with a symlink before the host writes to them, a plain `open`/`writeFile`
 * would happily follow it and let the host overwrite an arbitrary file the
 * user can write to -- e.g. `~/.zshrc` or a LaunchAgents plist, escalating a
 * compromised agent into arbitrary code execution on next shell/login.
 * `O_NOFOLLOW` makes `open` fail with `ELOOP` the instant `path` resolves to
 * a symlink, before any byte is written -- the target file is never touched.
 *
 * `extraFlags` carries the one thing that differs per caller (`O_APPEND` for
 * the log, `O_TRUNC` for a pidfile that is fully rewritten each time).
 */
export async function openGuarded(
  path: string,
  extraFlags: number,
  mode: number,
): Promise<FileHandle> {
  return open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | extraFlags,
    mode,
  );
}

/**
 * Attendre que le verrou `lockPath` désigne (`wanted === true`) ou ne désigne
 * plus (`wanted === false`) `pid` comme détenteur VIVANT.
 *
 * C'est `lockLiveness` qui tranche, et non un `kill(pid, 0)` nu : le pid seul
 * ne prouve rien. Un `aziz stop` qui attend la mort d'un hôte attend par
 * définition pendant que le système est libre de réattribuer ce numéro, et un
 * pid réattribué à n'importe quel processus (un `ls` de l'opérateur) faisait
 * alors répondre « toujours vivant » jusqu'à la fin du délai, puis lever
 * `HostStillAliveError` sur un hôte parfaitement mort — donc refuser un
 * redéploiement légitime. Le couple (pid, heure de démarrage) que porte le
 * verrou ferme ce trou, exactement comme il le ferme pour la prise de verrou.
 *
 * Et ce n'est pas seulement plus juste, c'est ce que l'appelant veut vraiment
 * savoir : `aziz stop` ne demande pas « le numéro 4242 existe-t-il ? », il
 * demande « l'hôte de cet agent écrit-il encore dans son répertoire d'état ? ».
 */
async function waitForLockHolder(
  lockPath: string,
  pid: number,
  wanted: boolean,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await lockLiveness(lockPath);
    if ((state.alive && state.pid === pid) === wanted) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Bound on how long {@link stopAgentHost} waits for the signalled host to be
 * really gone. The host's own SIGTERM handler stops the rhythm, drains what
 * is in flight and closes sqlite before exiting; that is bounded by the turn
 * it may be finishing, which is what this window covers.
 */
export const HOST_STOP_TIMEOUT_MS = 15_000;
const HOST_STOP_POLL_MS = 100;

/**
 * Thrown by {@link stopAgentHost} when the signalled host is still alive
 * after {@link HOST_STOP_TIMEOUT_MS}.
 *
 * Not a cosmetic failure: `stop` returning while the host is still running
 * means its state directory is still being written to, so whatever the caller
 * does next — redeploy, archive, back up, remove — races a live writer on the
 * agent's HMAC-chained journal and its sqlite files.
 */
export class HostStillAliveError extends Error {
  readonly pid: number;
  constructor(agent: string, pid: number) {
    super(
      `agent "${agent}" : l'hote (pid ${String(pid)}) n'est pas mort dans les ` +
        `${String(HOST_STOP_TIMEOUT_MS)}ms apres le SIGTERM.`,
    );
    this.name = 'HostStillAliveError';
    this.pid = pid;
  }
}

/**
 * Start a detached `agent-host` process for `name`: its stdout/stderr are
 * appended to `state/host.log`, and the host writes its own
 * `state/host.pid` once it is up.
 *
 * Exported so `aziz watch` can redeploy a dead agent through EXACTLY this
 * path (phase 6 plan revision 2 §1) -- never a second, divergent spawn.
 *
 * Guards against double-starting a host on the same agent directory
 * (revision 2 §2): two hosts writing the same HMAC-signed journal corrupt
 * its hash chain. `lockLiveness` on the existing pidfile decides, same
 * check `aziz status` reports.
 *
 * That liveness check alone is not enough: it races a second, concurrent
 * `deployLocal` call for the same agent (e.g. a human's `aziz deploy`
 * overlapping `aziz watch`'s tick) between "no pidfile yet" and this call's
 * own spawn (incident 2026-09-07, course 1). A disk lockdir,
 * `state/deploy.lock`, serializes the whole check-spawn-pidfile sequence
 * across processes: held from before the liveness check until
 * `state/host.pid` names the spawned host as a live holder (or
 * {@link HOST_ALIVE_TIMEOUT_MS} elapses), released in a `finally`. The parent
 * also writes `host.pid`
 * itself right after spawning (it already knows `child.pid`) rather than
 * waiting on the child's own -- idempotent -- write, closing the window as
 * tight as possible.
 *
 * @throws {Error} when the agent doesn't exist, its `agent.yaml` is
 *   invalid, or a host is already alive for it.
 * @throws {DeployInProgressError} when another deployment is already in
 *   progress for this agent.
 */
export async function deployLocal(azizHome: string, name: string): Promise<DeployLocalResult> {
  const paths = agentPaths(azizHome, name);

  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));

  const deployLock = await acquireDeployLock(paths, name);
  try {
    const { alive, pid: existingPid } = await lockLiveness(paths.hostPid);
    if (alive) {
      throw new Error(
        `agent "${name}" a deja un hote actif (pid ${String(existingPid)}) ; ` +
          `utilisez "aziz stop ${name}" avant de redeployer (deux hotes sur le meme agent ` +
          `corrompraient son journal).`,
      );
    }

    // Redeploying IS the intent to run again: the "stopped on purpose" mark a
    // previous `aziz stop` left is cleared here, so `aziz watch` resumes
    // supervising this agent (phase 6 review, finding 4).
    await rm(paths.stoppedMarker, { force: true });

    const logHandle = await openGuarded(paths.logFile, fsConstants.O_APPEND, 0o600);
    try {
      const child = spawn(process.execPath, [resolveAgentHostEntry()], {
        // AZIZ_HOME must reach the host explicitly: main.ts reads it to open
        // the shared company.sqlite, and without it the host silently runs
        // company-less -- no autonomy loop, no spend ledger, no azizco tools
        // (found live 2026-09-07: 53 real turns, zero ledger rows).
        // AZIZ_IDLE=1: a Slack-less agent otherwise falls into the stdin
        // loop, reads EOF from /dev/null and exits instantly (observed live
        // with the first Slack-less deploy, 2026-09-07) -- which aziz watch
        // then crash-loops. Idle only applies when Slack tokens are missing
        // (main.ts: the channel branch runs first), so this is safe for
        // Slack-connected agents.
        env: {
          ...process.env,
          AZIZ_AGENT_DIR: paths.root,
          AZIZ_HOME: azizHome,
          AZIZ_IDLE: '1',
        },
        detached: true,
        stdio: ['ignore', logHandle.fd, logHandle.fd],
      });
      child.unref();

      if (child.pid !== undefined) {
        // Le parent écrit `host.pid` tout de suite -- avant que l'enfant en
        // ait l'occasion -- pour qu'un second déployeur qui nous suit de près
        // voie un verrou vivant au plus tôt. L'hôte le réécrira à son nom,
        // avec SON jeton, pour pouvoir l'effacer en partant.
        await writeLock(paths.hostPid, child.pid);
        const becameAlive = await waitForLockHolder(
          paths.hostPid,
          child.pid,
          true,
          HOST_ALIVE_TIMEOUT_MS,
          HOST_ALIVE_POLL_MS,
        );
        if (!becameAlive) {
          throw new Error(
            `agent "${name}" : le hote (pid ${String(child.pid)}) n'a pas repondu dans les ${String(HOST_ALIVE_TIMEOUT_MS)}ms.`,
          );
        }
      }

      await writeFile(
        paths.deployJson,
        `${JSON.stringify(
          {
            agent: name,
            mode: 'local',
            pid: child.pid ?? null,
            deployedAt: new Date().toISOString(),
            status: 'started',
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );

      return { pid: child.pid, logFile: paths.logFile };
    } finally {
      await logHandle.close();
    }
  } finally {
    await deployLock.release();
  }
}

/** Result of {@link stopAgentHost}. */
export interface StopAgentHostResult {
  ok: boolean;
  pid?: number;
  message: string;
}

/**
 * Send SIGTERM to an agent's host (if any), WAIT for it to be really gone,
 * and mark it intentionally stopped -- the exact mutation `aziz stop <name>`
 * performs, extracted so the dashboard's `POST /api/admin/stop`
 * (packages/cli/src/admin-actions.ts) reuses this path rather than a second,
 * divergent one.
 *
 * The wait is the contract, not a precaution: a signalled host keeps writing
 * (it stops its rhythm, finishes the turn in flight, closes sqlite) for as
 * long as its own shutdown takes. `stop` used to return on the signal alone,
 * which is why every caller that touched the agent's directory right after --
 * `aziz restart` with its own bounded wait, the CLI suite with a retrying
 * `rm` -- had to re-implement the same wait behind it.
 *
 * @throws {HostStillAliveError} when the host is still alive after
 *   {@link HOST_STOP_TIMEOUT_MS}.
 */
export async function stopAgentHost(azizHome: string, name: string): Promise<StopAgentHostResult> {
  const paths = agentPaths(azizHome, name);

  // The mark goes down BEFORE the signal: between SIGTERM and the host's
  // actual exit there is a window in which `aziz watch` sees a dead pid
  // and would helpfully restart what the operator just stopped.
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  await writeFile(paths.stoppedMarker, `${new Date().toISOString()}\n`, { mode: 0o600 });

  // Le verrou est lu par `lockLiveness`, comme partout ailleurs : c'est lui qui
  // sait distinguer un hôte vivant d'un pid réattribué, et c'est aussi lui qui
  // lit encore l'ancien format d'entier nu le temps d'une version.
  const { alive, pid } = await lockLiveness(paths.hostPid);
  if (pid === null) {
    return {
      ok: true,
      message: `Agent "${name}" : aucun pidfile exploitable (${paths.hostPid}), rien a arreter.`,
    };
  }
  if (!alive) {
    return { ok: true, pid, message: `Agent "${name}" : process ${String(pid)} deja arrete.` };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return { ok: true, pid, message: `Agent "${name}" : process ${String(pid)} deja arrete.` };
    }
    throw error;
  }
  if (
    !(await waitForLockHolder(paths.hostPid, pid, false, HOST_STOP_TIMEOUT_MS, HOST_STOP_POLL_MS))
  ) {
    throw new HostStillAliveError(name, pid);
  }
  return { ok: true, pid, message: `Agent "${name}" : SIGTERM envoye au process ${String(pid)}.` };
}

/**
 * Register `aziz deploy --local <name>` and `aziz stop <name>`.
 *
 * `deploy --local` starts a detached `agent-host` process: its stdout and
 * stderr are appended to `state/host.log`, and the host writes its own
 * `state/host.pid` once it is up. `stop` sends that pid a SIGTERM, which the
 * host turns into an orderly shutdown (socket removed, channel disconnected),
 * and which also drops a `state/stopped.marker` so `aziz watch` treats the
 * agent as intentionally down (cleared by the next `deploy`).
 */
export function registerDeployCommand(program: Command): void {
  program
    .command('deploy')
    .description('Demarrer le process agent-host en arriere-plan (log + pidfile)')
    .argument('<name>', "nom de l'agent")
    .option('--local', 'deploiement local (seul mode supporte pour le moment)')
    .action(async (name: string, options: DeployOptions) => {
      if (!options.local) {
        throw new Error('seul "--local" est supporte pour le moment');
      }

      const azizHome = resolveAzizHome();
      const { pid, logFile } = await deployLocal(azizHome, name);

      console.log(`Agent "${name}" demarre (pid ${String(pid)}), log : ${logFile}`);
    });

  program
    .command('stop')
    .description("Arreter le process agent-host d'un agent (SIGTERM)")
    .argument('<name>', "nom de l'agent")
    .action(async (name: string) => {
      const result = await stopAgentHost(resolveAzizHome(), name);
      console.log(result.message);
    });
}
