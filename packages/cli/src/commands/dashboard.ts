/**
 * `aziz dashboard [--port <port>]` -- launches the local control-center
 * dashboard (phase 6 plan decision 1) and prints its authenticated URL.
 *
 * The auth token is PERSISTENT: minted once into `$AZIZ_HOME/dashboard.token`
 * (0600) and reused on every launch, so the printed URL survives service
 * restarts (found live: every launchd kickstart minted a new token and every
 * previously shared URL silently stopped working). `aziz dashboard
 * rotate-token` (M5) regenerates it on demand -- restart the service
 * afterwards to pick it up.
 *
 * The process stays in the foreground (like `aziz watch`) until SIGINT/SIGTERM,
 * so `Ctrl-C` shuts the server down cleanly rather than leaving it bound.
 *
 * (M5) The token is printed in clear on stdout ONLY when stdout is an
 * interactive TTY. A launchd/service launch redirects stdout to a log file,
 * and a log file is not a secret store: in that case only the base URL (no
 * `?token=`) and the token FILE's path are printed, never the token itself.
 */

import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DashboardServer } from '@aziz/web';
import type { Command } from 'commander';

import { buildAdminActions } from '../admin-actions.js';
import { resolveAzizHome } from '../home.js';

interface DashboardOptions {
  port: string;
}

/** Read (or mint and persist) the dashboard's stable auth token. */
export async function ensureDashboardToken(azizHome: string): Promise<string> {
  const path = join(azizHome, 'dashboard.token');
  try {
    const existing = (await readFile(path, 'utf8')).trim();
    if (/^[0-9a-f]{32}$/.test(existing)) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return mintDashboardToken(azizHome);
}

/**
 * Mint a NEW dashboard token and persist it (0600), unconditionally --
 * unlike {@link ensureDashboardToken}, which reuses an existing valid one.
 *
 * This is the single write path behind BOTH `aziz dashboard rotate-token` and
 * the dashboard's own `POST /api/admin/dashboard/rotate-token`
 * (`AdminActions.rotateDashboardToken`): there is never a second, divergent
 * way to rotate the credential. What differs between the two callers is only
 * what happens next -- the CLI tells the operator to restart the service,
 * while the running server adopts the new token in place (it is the process
 * that just returned it), which is why the UI confirms the rotation twice.
 */
export async function rotateDashboardToken(
  azizHome: string,
): Promise<{ token: string; path: string }> {
  const path = join(azizHome, 'dashboard.token');
  return { token: await mintDashboardToken(azizHome), path };
}

async function mintDashboardToken(azizHome: string): Promise<string> {
  const token = randomBytes(16).toString('hex');
  await writeFile(join(azizHome, 'dashboard.token'), `${token}\n`, { mode: 0o600 });
  return token;
}

export function registerDashboardCommand(program: Command): void {
  const dashboardCmd = program
    .command('dashboard')
    .description('Lancer le dashboard local (127.0.0.1), centre de controle')
    .option('--port <port>', 'port de depart (repli sur le port suivant si occupe)', '4780')
    .action(async (options: DashboardOptions) => {
      const azizHome = resolveAzizHome();
      const port = Number.parseInt(options.port, 10);
      if (!Number.isInteger(port) || port <= 0) {
        throw new Error(`--port invalide : ${options.port}`);
      }

      const token = await ensureDashboardToken(azizHome);
      const server = new DashboardServer({
        azizHome,
        port,
        token,
        admin: buildAdminActions(azizHome),
      });

      // L'arrêt est câblé AVANT le démarrage, pour la même raison qu'il l'est
      // dans `agent-host/src/main.ts` (ADR-0018 §1) : `start()` prend le verrou
      // d'instance, crée le fil de lecture et attend qu'il soit chargé, puis
      // lie le port — plusieurs centaines de millisecondes pendant lesquelles
      // un Ctrl-C tombait dans le vide. Le dashboard continuait alors de
      // tourner, verrou compris, alors que l'opérateur croyait l'avoir arrêté.
      // `stop()` tolère un serveur à moitié démarré (il l'a toujours fait) et
      // `shutdown` est idempotent, donc câbler tôt ne coûte rien.
      let stopping = false;
      const stopped = new Promise<void>((resolve) => {
        const shutdown = (): void => {
          if (stopping) return;
          stopping = true;
          server
            .stop()
            .catch(() => undefined)
            .then(resolve, resolve);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      });

      await server.start();
      // Un arrêt reçu PENDANT le démarrage : le serveur est maintenant en
      // route, il faut donc l'arrêter pour de bon plutôt que d'annoncer une URL
      // que personne n'a demandée.
      if (stopping) {
        await server.stop().catch(() => undefined);
        return;
      }

      // (M5) Never the token in clear when stdout isn't a human's terminal
      // (a launchd service redirects stdout to a log file, and a log file is
      // not a secret store).
      if (process.stdout.isTTY) {
        console.log(`Dashboard AZIZ : ${server.url}`);
        console.log(
          '(jeton persistant dans $AZIZ_HOME/dashboard.token -- URL stable entre relances)',
        );
      } else {
        console.log(`Dashboard AZIZ : http://127.0.0.1:${String(server.port)}/`);
        console.log(`jeton : ${join(azizHome, 'dashboard.token')}`);
      }
      console.log('Ctrl-C pour arreter.');

      await stopped;
    });

  /**
   * `aziz dashboard rotate-token` (M5): regenerate `$AZIZ_HOME/dashboard.token`
   * (32 random hex chars, 0600) unconditionally -- unlike {@link
   * ensureDashboardToken}, which reuses an existing valid token, this ALWAYS
   * mints a new one. The running server (if any) keeps using the OLD token
   * until restarted: it read the token once, at `start()`, and never
   * re-reads the file, so this never silently invalidates a live session out
   * from under an open tab -- the operator must restart the service to pick
   * up the rotated token.
   *
   * The dashboard's OWN rotation route (`POST
   * /api/admin/dashboard/rotate-token`) behaves differently on purpose: the
   * server that answers it adopts the new token in place, so the open tab can
   * reload straight onto the new URL. That is a deliberate lockout of every
   * OTHER holder of the old token, which is the whole point of rotating from
   * a browser -- hence the two-step confirmation in front of it.
   */
  dashboardCmd
    .command('rotate-token')
    .description(
      'Regenerer le jeton du dashboard (0600) -- redemarrez le service ensuite pour l appliquer',
    )
    .action(async () => {
      const { token, path } = await rotateDashboardToken(resolveAzizHome());
      console.log(`Nouveau jeton ecrit dans ${path} (mode 0600).`);
      console.log(
        `Nouvelle URL (une fois le service redemarre, port par defaut 4780) : ` +
          `http://127.0.0.1:4780/?token=${token}`,
      );
      console.log('Redemarrez le service dashboard pour appliquer le nouveau jeton.');
    });
}
