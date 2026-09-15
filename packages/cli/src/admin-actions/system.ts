/**
 * System: dashboard token, alerts, supervisor control, backups, version check, watch interval, mail settings, peer agents.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import { readFile } from 'node:fs/promises';

import { createBackup as createBackupArchive } from '../backup/create.js';
import { acquireBackupLock, releaseBackupLock } from '../backup/journal.js';
import { listArchives, readBackupSchedule } from '../backup/schedule.js';
import { readSidecarManifest, verifyBackup as verifyBackupArchive } from '../backup/verify.js';
import { defaultBackupOutDir } from '../commands/backup.js';
import { checkForUpgrade } from '../upgrade/upgrade.js';
import {
  withMailSettings,
  withPeerAgents,
  withPeerExchangeLimit,
  writeWatchInterval,
} from '@aziz/core';
import type {
  AdminAckAlertsParams,
  AdminAckAlertsResult,
  AdminActions,
  AdminRotateTokenResult,
  AdminMailSettingsPatch,
  AdminSetMailSettingsResult,
  AdminSetPeerAgentsParams,
  AdminSetPeerAgentsResult,
  AdminSetWatchIntervalParams,
  AdminBackupsResult,
  AdminBackupSummary,
  AdminCreateBackupParams,
  AdminCreateBackupResult,
  AdminVerifyBackupResult,
  AdminVersionResult,
  AdminSetWatchIntervalResult,
  AdminWatchControlResult,
} from '@aziz/web';

import { ackAlerts } from '../commands/alerts.js';
import { rotateDashboardToken } from '../commands/dashboard.js';
import { readAgentSlackUserId } from '../commands/team.js';
import { restartWatch, startWatch, stopWatch } from '../commands/watch-control.js';
import { humanActor } from '../company-store.js';
import { agentPaths, pathExists } from '../home.js';
import { writeAgentConfig } from './config.js';
import { errorMessage } from './shared.js';

/**
 * `aziz upgrade --check` costs a `git ls-remote` -- a network round-trip. The
 * Version card is polled like every other card (10s), so the answer is cached
 * for an hour, per process. A stale-but-honest answer beats hammering the
 * remote from a page that refreshes constantly; the response carries
 * `checkedAt` so the card can say how old it is.
 */
const VERSION_CACHE_MS = 60 * 60 * 1000;
let versionCache: { at: number; value: AdminVersionResult } | null = null;

export function systemActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'rotateDashboardToken'
  | 'ackAlerts'
  | 'startWatch'
  | 'stopWatch'
  | 'restartWatch'
  | 'listBackups'
  | 'createBackup'
  | 'verifyBackup'
  | 'checkVersion'
  | 'setWatchInterval'
  | 'setMailSettings'
  | 'setPeerAgents'
> {
  return {
    /**
     * Exactly `aziz dashboard rotate-token`'s write path
     * ({@link rotateDashboardToken}). The token comes back ONCE, in this
     * result; `dashboard-server.ts` adopts it in place and never journals it.
     */
    async rotateDashboardToken(): Promise<AdminRotateTokenResult> {
      try {
        const { token } = await rotateDashboardToken(azizHome);
        return { ok: true, token };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    async ackAlerts(params: AdminAckAlertsParams): Promise<AdminAckAlertsResult> {
      const result = await ackAlerts(azizHome, params.ids, humanActor().name);
      return result.ok
        ? { ok: true, acked: result.acked }
        : { ok: false, error: result.error ?? 'echec' };
    },

    // ---- Lot « P2/P3 » : contrôle du superviseur, réglages mail, pairs. ----

    /**
     * The three supervisor actions go through EXACTLY `aziz watch
     * --start|--stop|--restart`'s own path ({@link startWatch} &co. in
     * `commands/watch-control.ts`) -- launchd when the service is installed,
     * the detached `aziz watch` process otherwise. A `launchctl` that fails
     * (not installed in this domain, no session) throws; it is reported as a
     * refusal rather than crashing the request.
     */
    async startWatch(): Promise<AdminWatchControlResult> {
      try {
        return await startWatch(azizHome);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    async stopWatch(): Promise<AdminWatchControlResult> {
      try {
        return await stopWatch(azizHome);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    async restartWatch(): Promise<AdminWatchControlResult> {
      try {
        return await restartWatch(azizHome);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    /**
     * `config.json`'s `watch.interval_ms`, merged into whatever else that file
     * holds. Takes effect at the supervisor's NEXT boot -- the running process
     * holds its `setInterval` from the value it read at start-up -- which is
     * why the caller shows "redémarrage requis" rather than pretending the
     * change is live.
     */
    // -----------------------------------------------------------------
    // Sauvegardes et version (ADR-0011).
    //
    // Straight delegation to the SAME functions `aziz backup create|verify`
    // and `aziz upgrade --check` run -- the button and the command can
    // therefore never produce a different archive or a different verdict.
    // There is no `restoreBackup` and no `runUpgrade` here on purpose
    // (ADR-0011 §11): the contract does not expose them, so the route does
    // not exist and no future UI can grow one by accident.
    // -----------------------------------------------------------------

    async listBackups(): Promise<AdminBackupsResult> {
      const { config, error } = await readBackupSchedule(azizHome);
      const outDir = config?.out ?? defaultBackupOutDir(azizHome);
      const archives: AdminBackupSummary[] = [];
      for (const archive of await listArchives(outDir)) {
        // The sidecar first: reading it costs one small file, where opening
        // the archive costs gunzipping the whole thing. An archive whose
        // sidecar is gone still lists, with what the filesystem knows.
        const manifest = await readSidecarManifest(archive.path);
        archives.push({
          path: archive.path,
          name: archive.path.slice(archive.path.lastIndexOf('/') + 1),
          createdAt: manifest?.createdAt ?? null,
          bytes: archive.bytes,
          encrypted: archive.path.endsWith('.age'),
          azizVersion: manifest?.azizVersion ?? null,
          agents: manifest?.agents ?? [],
          files: manifest?.files.length ?? 0,
        });
      }
      return {
        outDir,
        archives,
        schedule: {
          configured: config !== null,
          ...(config === null
            ? {}
            : {
                cron: config.cron,
                keep: config.keep,
                out: config.out,
                timezone: config.timezone,
                encrypted: config.encryptTo !== undefined,
              }),
          ...(error === null ? {} : { error }),
        },
      };
    },

    async createBackup(params: AdminCreateBackupParams): Promise<AdminCreateBackupResult> {
      const { config } = await readBackupSchedule(azizHome);
      // The button writes where the SCHEDULE writes when one is configured:
      // an operator who set up `out` on an encrypted volume must not get a
      // clear-text copy somewhere else just because they clicked instead of
      // waiting for 3am. The recipient travels with it for the same reason.
      const outDir = config?.out ?? defaultBackupOutDir(azizHome);
      await acquireBackupLock(azizHome);
      try {
        const result = await createBackupArchive({
          azizHome,
          outDir,
          withLogs: params.withLogs === true,
          recipient: config?.encryptTo,
        });
        return {
          ok: true,
          path: result.archivePath,
          bytes: result.archiveBytes,
          files: result.manifest.files.length,
          encrypted: result.encrypted,
        };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        await releaseBackupLock(azizHome);
      }
    },

    async verifyBackup(path: string): Promise<AdminVerifyBackupResult> {
      try {
        // An encrypted archive is NOT verifiable from here: the identity that
        // opens it belongs to the operator, never to the server. The message
        // says so rather than reporting a false failure.
        if (path.endsWith('.age')) {
          return {
            ok: false,
            error:
              'archive chiffree : verifiez-la au terminal avec la cle privee ' +
              `("aziz backup verify ${path} --identity <age.key>"). Le serveur ne detient ` +
              "aucune identite age, et c'est voulu.",
          };
        }
        const result = await verifyBackupArchive({ archivePath: path });
        return {
          ok: result.ok,
          filesChecked: result.filesChecked,
          journalsChecked: result.journalsChecked,
          databasesChecked: result.databasesChecked,
          problems: result.problems.map(
            (problem) => `[${problem.check}] ${problem.file ?? '-'} : ${problem.detail}`,
          ),
        };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    async checkVersion(): Promise<AdminVersionResult> {
      const now = Date.now();
      // One hour of cache: `git ls-remote` is a network round-trip, and this
      // card is polled like every other. A stale-but-honest answer beats
      // hammering the remote from a page that refreshes every 10s.
      if (versionCache !== null && now - versionCache.at < VERSION_CACHE_MS) {
        return versionCache.value;
      }
      const checked = await checkForUpgrade();
      const value: AdminVersionResult = {
        localVersion: checked.localVersion,
        latestTag: checked.latestTag,
        ...(checked.reason === undefined ? {} : { reason: checked.reason }),
        upgradeAvailable: checked.upgradeAvailable,
        checkedAt: new Date(now).toISOString(),
      };
      versionCache = { at: now, value };
      return value;
    },

    async setWatchInterval(
      params: AdminSetWatchIntervalParams,
    ): Promise<AdminSetWatchIntervalResult> {
      try {
        const intervalMs = await writeWatchInterval(azizHome, params.intervalMs);
        return { ok: true, intervalMs };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    /**
     * The operational half of `mail:`, through `@aziz/core`'s document editor
     * (comments survive, the result is revalidated) and then the SAME
     * `writeAgentConfig` every other `agent.yaml` write uses -- backup, atomic
     * rename, one write path.
     */
    async setMailSettings(
      agent: string,
      patch: AdminMailSettingsPatch,
    ): Promise<AdminSetMailSettingsResult> {
      const paths = agentPaths(azizHome, agent);
      if (!(await pathExists(paths.agentYaml))) {
        return { ok: false, error: `agent "${agent}" introuvable` };
      }
      try {
        const updated = withMailSettings(await readFile(paths.agentYaml, 'utf8'), patch);
        return await writeAgentConfig(azizHome, agent, updated);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    /**
     * `slack.peer_agents`, resolved from agent NAMES to the real Slack user
     * ids `aziz team link` recorded in each peer's
     * `state/slack-identity.json`. A peer whose identity has never been
     * resolved is refused by name: declaring a peer with a made-up id would
     * silently mis-route the designated-responder rule and the anti-loop
     * counter.
     */
    async setPeerAgents(params: AdminSetPeerAgentsParams): Promise<AdminSetPeerAgentsResult> {
      const paths = agentPaths(azizHome, params.agent);
      if (!(await pathExists(paths.agentYaml))) {
        return { ok: false, error: `agent "${params.agent}" introuvable` };
      }
      const peers: { name: string; user_id: string }[] = [];
      for (const name of params.peers) {
        if (name === params.agent) {
          return { ok: false, error: `un agent ne peut pas être son propre pair (${name})` };
        }
        const userId = await readAgentSlackUserId(azizHome, name);
        if (userId === undefined) {
          return {
            ok: false,
            error: `identité Slack inconnue pour « ${name} » : lancez "aziz team link" avant de le déclarer comme pair.`,
          };
        }
        peers.push({ name, user_id: userId });
      }
      try {
        let updated = withPeerAgents(await readFile(paths.agentYaml, 'utf8'), peers);
        if (params.exchangeLimit !== undefined) {
          updated = withPeerExchangeLimit(updated, params.exchangeLimit);
        }
        return await writeAgentConfig(azizHome, params.agent, updated);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },

    // ---- Utilisateurs & rôles. Thin adapters over `@aziz/core`'s
    // `users.ts`, which is also what `aziz users …` calls: one write path,
    // one last-admin guard, no divergence between CLI and dashboard.
  };
}
