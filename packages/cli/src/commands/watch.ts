/**
 * `aziz watch` -- resident supervisor process (phase 6 plan revision 2 §1).
 *
 * Every {@link TICK_INTERVAL_MS} (15s), for each agent under `$AZIZ_HOME`:
 *
 * - intent: an agent carrying `state/stopped.marker` was stopped on purpose
 *   by a human (`aziz stop`). It is NEVER restarted -- only `aziz deploy`,
 *   which removes the marker, puts it back under supervision.
 * - liveness = pidfile + `kill(pid, 0)` (the same check `aziz status` and
 *   `aziz deploy`'s double-start guard use, {@link lockLiveness}). A dead
 *   host is redeployed through EXACTLY the `aziz deploy --local` code path
 *   ({@link deployLocal}), never a second spawn implementation, guarded by
 *   an in-process singleflight lock so a slow redeploy can't be started
 *   twice by two overlapping ticks, and rate-limited by a per-agent backoff
 *   ({@link backoffDelayMs}) so a host that cannot boot is not respawned
 *   every 15s forever.
 * - health, only checked when the pid IS alive: journal event age > 10min
 *   AND `state/heartbeat` age > 5min. v1 does NOT restart on this signal
 *   alone (a live-but-quiet host may simply be idle) -- it journals
 *   `watch.unhealthy`, once per transition into the unhealthy state (not
 *   once per tick, which would spam the journal every 15s for as long as
 *   the agent stays quiet).
 *
 * Where watch writes: its OWN journal, `$AZIZ_HOME/watch-audit.ndjson`,
 * hash-chained with a 32-byte HMAC key in `$AZIZ_HOME/watch-hmac.key` (mode
 * 0600, generated on first run) -- exactly azizd's arrangement
 * (`ensureAzizdHmacKey`). It must NOT append to an agent's own journal: that
 * file has a single legitimate writer, the live agent-host, and a second
 * process appending to it corrupts the hash chain (@aziz/core's
 * `FileEventJournal` documents the one-writer-per-file invariant). The agent
 * concerned travels in the event's `data.agent`.
 *
 * Only one `aziz watch` may run at a time, tracked by its own
 * `$AZIZ_HOME/watch.pid` -- a second one racing the first over the same
 * redeploy decisions would defeat the singleflight lock's whole purpose
 * (it is only good for one process).
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { emitAlert, JOURNAL_HMAC_KEY } from '@aziz/agent-host';
import { heartbeatAgeMs, isUnhealthy, lastJournalEventAgeMs } from '@aziz/fleet';
import {
  acquireLock,
  FileEventJournal,
  LockHeldError,
  lockLiveness,
  readLock,
  readWatchConfig,
  type AuditEvent,
  type HeldLock,
} from '@aziz/core';
import type { Command } from 'commander';

import { runScheduledBackupTick } from '../backup/schedule.js';
import { COMPANY_SQLITE_FILE, openCompany } from '../company-store.js';
import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import type { WorkflowSession } from '../workflows/engine.js';
import { DeployInProgressError, deployLocal } from './deploy.js';

/** watch's own audit journal, next to `watch.pid`. */
export const WATCH_JOURNAL_FILE = 'watch-audit.ndjson';
/** 0600 file holding the 32-byte HMAC key of that journal. */
export const WATCH_HMAC_KEY_FILE = 'watch-hmac.key';

/** Backoff ladder for repeated restart attempts on the same agent. */
const BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000];
/** Hard ceiling on the backoff delay (10 minutes). */
const BACKOFF_MAX_MS = 10 * 60 * 1000;
/** A host that dies less than this after a restart counts as a failed restart. */
const EARLY_DEATH_MS = 60_000;
/** Uninterrupted uptime after which an agent's backoff ladder is reset. */
const BACKOFF_RESET_AFTER_ALIVE_MS = 10 * 60 * 1000;

/** `$AZIZ_HOME/watch.pid` -- the resident `aziz watch` process's own pidfile. */
export function watchPidPath(azizHome: string): string {
  return join(azizHome, 'watch.pid');
}

/** `$AZIZ_HOME/watch-audit.ndjson` -- watch's own journal. */
export function watchJournalPath(azizHome: string): string {
  return join(azizHome, WATCH_JOURNAL_FILE);
}

export class WatchAlreadyRunningError extends Error {
  constructor(pid: number) {
    super(`aziz watch est deja actif (pid ${String(pid)}) ; un seul superviseur a la fois.`);
    this.name = 'WatchAlreadyRunningError';
  }
}

/**
 * Read (or create) watch's journal HMAC key. Same contract as azizd's
 * `ensureAzizdHmacKey`: no vault (watch has none), a 0600 key file inside the
 * 0700 `$AZIZ_HOME`.
 */
export async function ensureWatchHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, WATCH_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

// One journal object per `$AZIZ_HOME`: `FileEventJournal` keeps the chain head
// in memory, so two instances on the same file inside one process would each
// believe they own the tail.
const journals = new Map<string, FileEventJournal>();

/** watch's journal for `azizHome`, opened once per process. */
export async function watchJournal(azizHome: string): Promise<FileEventJournal> {
  const cached = journals.get(azizHome);
  if (cached !== undefined) return cached;
  const journal = FileEventJournal.create({
    filePath: watchJournalPath(azizHome),
    hmacKey: await ensureWatchHmacKey(azizHome),
  });
  journals.set(azizHome, journal);
  return journal;
}

/**
 * Incident 2026-09-07, #5: `aziz watch` kept redeploying hosts for 3 hours
 * while `watch-audit.ndjson` recorded NOTHING -- an append had started
 * failing (the in-memory `FileEventJournal`'s chain head went out of sync
 * with what was on disk) and every failure since then vanished with no trace
 * on stderr. This is the health this file now tracks, per `$AZIZ_HOME`, so
 * both {@link journalWatchEvent} (which updates it) and
 * {@link shouldSelfRestart} (which decides from it) share ONE source of
 * truth.
 */
export interface WatchJournalHealth {
  /** Epoch ms of the last SUCCESSFUL append, or `null` if none ever succeeded. */
  lastSuccessAt: number | null;
  /** True from the moment an append attempt fails until the next one succeeds. */
  lastAppendFailed: boolean;
  /** Append attempts (successful or not) recorded since `lastSuccessAt` -- "des evenements ont ete produits". */
  attemptsSinceLastSuccess: number;
}

/** Above this age with no successful append (AND attempts having been made), self-restart. */
export const SELF_RESTART_STALE_MS = 30 * 60 * 1000;

function freshJournalHealth(): WatchJournalHealth {
  return { lastSuccessAt: null, lastAppendFailed: false, attemptsSinceLastSuccess: 0 };
}

const journalHealthByHome = new Map<string, WatchJournalHealth>();

function journalHealthFor(azizHome: string): WatchJournalHealth {
  const existing = journalHealthByHome.get(azizHome);
  if (existing !== undefined) return existing;
  const fresh = freshJournalHealth();
  journalHealthByHome.set(azizHome, fresh);
  return fresh;
}

/**
 * Pure decision, exercised directly in tests without touching `process.exit`
 * (incident 2026-09-07, #5): self-restart when an append JUST failed, or
 * when no append has succeeded in over {@link SELF_RESTART_STALE_MS} while
 * attempts were actually being made (a quiet agent producing no events at
 * all is not a broken journal -- `attemptsSinceLastSuccess === 0` then, and
 * this returns `false`).
 */
export function shouldSelfRestart(health: WatchJournalHealth, now: number): boolean {
  if (health.lastAppendFailed) {
    return true;
  }
  if (health.lastSuccessAt === null) {
    return false;
  }
  return health.attemptsSinceLastSuccess > 0 && now - health.lastSuccessAt > SELF_RESTART_STALE_MS;
}

async function journalWatchEvent(
  azizHome: string,
  type: string,
  agent: string,
  data: Record<string, unknown>,
  now: number,
): Promise<void> {
  const health = journalHealthFor(azizHome);
  health.attemptsSinceLastSuccess += 1;
  try {
    const journal = await watchJournal(azizHome);
    await journal.append({
      ts: new Date(now).toISOString(),
      // The journal belongs to the supervisor; the supervised agent is in `data`.
      agent: 'watch',
      type,
      data: { agent, ...data },
    });
    health.lastSuccessAt = now;
    health.lastAppendFailed = false;
    health.attemptsSinceLastSuccess = 0;
  } catch (error) {
    health.lastAppendFailed = true;
    // NEVER swallowed (incident 2026-09-07, #5's actual cause): logged with
    // its cause on stderr regardless of what any caller further up the stack
    // also does with its own errors. Deliberately NOT rethrown: a broken
    // supervisor journal must not abort `checkAgent`'s redeploy decision for
    // THIS agent or any later one in the same tick -- `shouldSelfRestart` is
    // what turns "the journal is broken" into actual recovery (a process
    // restart) instead of quietly degrading forever.
    console.error(
      `aziz watch: echec append watch-audit.ndjson (type=${type}, agent=${agent}):`,
      error,
    );
  }
}

/**
 * The age of the last successfully journaled watch event, read from DISK
 * (not from in-memory {@link WatchJournalHealth}: `--status` runs in a
 * fresh, separate process from the resident supervisor). `null` when the
 * journal has no event at all, or cannot be read.
 */
export async function lastSuccessfulAppendAgeMs(
  azizHome: string,
  now: number = Date.now(),
): Promise<number | null> {
  try {
    const journal = await watchJournal(azizHome);
    const events = await journal.read();
    const last = events.at(-1);
    if (last === undefined) return null;
    return now - new Date(last.ts).getTime();
  } catch {
    return null;
  }
}

/**
 * Best-effort: journal `watch.self_restart` (the journal itself may be
 * exactly what is broken, so a failure here is swallowed -- `journalWatchEvent`
 * already logged its own cause), log to stderr, and report whether the
 * caller should now exit(1) so launchd/systemd (`KeepAlive`) brings up a
 * fresh process with a clean in-memory journal.
 */
export async function maybeSelfRestart(
  azizHome: string,
  now: number = Date.now(),
): Promise<boolean> {
  const health = journalHealthFor(azizHome);
  if (!shouldSelfRestart(health, now)) {
    return false;
  }
  const reason = health.lastAppendFailed
    ? 'watch-audit.ndjson: dernier append en echec'
    : `watch-audit.ndjson: aucun append reussi depuis plus de ${String(Math.round(SELF_RESTART_STALE_MS / 60_000))}min`;
  await journalWatchEvent(azizHome, 'watch.self_restart', 'watch', { reason }, now).catch(
    () => undefined,
  );
  console.error(`aziz watch: auto-redemarrage (${reason})`);
  return true;
}

/**
 * Sliding window over which repeated (but NOT consecutive) restart failures
 * are counted, and how many of them raise the alarm.
 *
 * The consecutive rule below (`failures >= 2`) misses the exact shape an
 * operator most wants to hear about: an agent that fails, comes back, holds
 * for ten uninterrupted minutes (which RESETS `failures`, see `checkAgent`),
 * then fails again, three times in half an hour. Nothing is ever "twice in a
 * row" there, and before this the fleet flapped in silence.
 */
const RESTART_FAILURE_WINDOW_MS = 30 * 60 * 1000;
const RESTART_FAILURE_WINDOW_THRESHOLD = 3;

/**
 * Drop the failures older than {@link RESTART_FAILURE_WINDOW_MS} and report
 * how many remain, `now` included. Pure, and exported for direct testing:
 * proving the window with real clock arithmetic beats waiting 30 real minutes
 * inside a supervision tick.
 */
export function pruneRestartFailures(timestamps: number[], now: number): number {
  const cutoff = now - RESTART_FAILURE_WINDOW_MS;
  let kept = 0;
  for (const ts of timestamps) {
    if (ts > cutoff) {
      timestamps[kept] = ts;
      kept += 1;
    }
  }
  timestamps.length = kept;
  return kept;
}

/**
 * `watch.restart.failed` becomes a `critical` alert on either of two signals:
 *
 *  - `failures >= 2` -- two failed restarts IN A ROW. A single blip is normal
 *    operational noise (deploy contention, a slow boot); two in a row is a
 *    crash loop worth waking a human for.
 *  - {@link RESTART_FAILURE_WINDOW_THRESHOLD} failures inside
 *    {@link RESTART_FAILURE_WINDOW_MS}, consecutive or not -- the flapping
 *    agent the first rule cannot see.
 *
 * ONE alert either way: both share `dedupeKey`, so an agent that trips both
 * rules in the same window still wakes a human exactly once (`emitAlert`'s own
 * dedupe claim), with the reason that actually fired in the detail.
 */
async function alertRestartFailed(
  azizHome: string,
  agent: string,
  state: AgentWatchState,
  reason: string,
  now: number,
): Promise<void> {
  state.recentFailures.push(now);
  const windowed = pruneRestartFailures(state.recentFailures, now);
  const consecutive = state.failures >= 2;
  const flapping = windowed >= RESTART_FAILURE_WINDOW_THRESHOLD;
  if (!consecutive && !flapping) return;

  const detail = consecutive
    ? `${String(state.failures)} echecs consecutifs. Derniere raison : ${reason}`
    : `${String(windowed)} echecs en ${String(Math.round(RESTART_FAILURE_WINDOW_MS / 60_000))}min. ` +
      `Derniere raison : ${reason}`;
  await emitAlert({
    azizHome,
    severity: 'critical',
    kind: 'watch.restart.failed',
    agent,
    title: `Redemarrage en boucle — ${agent}`,
    detail,
    dedupeKey: `watch.restart.failed:${agent}`,
    now,
  });
}

/**
 * `watch.started`, journaled once at boot so `watch-audit.ndjson` EXISTS as
 * soon as a supervisor has run (the dashboard and `aziz` operators otherwise
 * cannot tell "never launched" from "launched, nothing to report yet").
 * Carries the tick interval and the agents this supervisor is about to watch.
 */
export async function journalWatchStarted(
  azizHome: string,
  intervalMs: number,
  now: number = Date.now(),
): Promise<void> {
  const agents = await listAgentNames(azizHome);
  await journalWatchEvent(azizHome, 'watch.started', 'watch', { intervalMs, agents }, now);
}

/**
 * Les verrous déjà signalés comme portant l'ancien format, pour ne journaliser
 * `lock.legacy_format` qu'UNE fois par chemin et par superviseur — l'événement
 * dit « ce fichier n'a pas encore été réécrit », un fait qui ne change qu'une
 * fois, pas « ce tour l'a relu », qui se répéterait toutes les trente secondes.
 */
const legacyLocksReported = new Set<string>();

/**
 * Lire un verrou, et journaliser `lock.legacy_format` la première fois qu'il
 * porte l'ancien format (un entier nu).
 *
 * C'est le superviseur qui porte cet événement, et lui seul : il voit TOUS les
 * verrous de la flotte à chaque tour, et il possède déjà un journal
 * (`watch-audit.ndjson`) dont il est l'unique écrivain — au contraire de
 * `@aziz/core`, qui ne sait pas à quel `$AZIZ_HOME` ni à quel agent un chemin
 * appartient, et au contraire de l'hôte, dont la chaîne HMAC n'admet pas un
 * second écrivain.
 *
 * L'événement est ce qui rend la tolérance de lecture temporaire plutôt
 * qu'éternelle : tant qu'il apparaît, il reste un verrou que personne n'a
 * réécrit, et la tolérance ne peut pas être retirée.
 */
async function noteLegacyLock(
  azizHome: string,
  path: string,
  agent: string,
  now: number,
): Promise<{ alive: boolean; pid: number | null }> {
  const state = await readLock(path);
  if (state === null) return { alive: false, pid: null };
  if (state.legacy && !legacyLocksReported.has(path)) {
    legacyLocksReported.add(path);
    await journalWatchEvent(
      azizHome,
      'lock.legacy_format',
      agent,
      { path, pid: state.record.pid },
      now,
    );
  }
  return { alive: state.alive, pid: state.record.pid };
}

/**
 * Prendre `watch.pid`, en refusant si un superviseur est déjà vivant.
 *
 * Tout ce que cette fonction faisait à la main est passé dans `@aziz/core`
 * (`acquireLock`) : la création exclusive qui fait de la publication du
 * fichier l'opération décidant de la propriété (M12), le refus explicite d'un
 * lien symbolique par `lstat` avant toute tentative (M15 — `O_NOFOLLOW` seul ne
 * suffit pas quand `O_EXCL` est là aussi, le noyau répondant alors `EEXIST`),
 * et la réclamation d'un détenteur mort. Il ne reste ici que la traduction de
 * l'échec dans le vocabulaire de cette commande.
 *
 * @throws {WatchAlreadyRunningError} quand un superviseur vivant le tient.
 */
export async function acquireWatchPidfile(azizHome: string): Promise<HeldLock> {
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  try {
    return await acquireLock(watchPidPath(azizHome));
  } catch (error) {
    if (error instanceof LockHeldError) throw new WatchAlreadyRunningError(error.pid ?? -1);
    throw error;
  }
}

/**
 * Delay before restart attempt number `failures` (1-based): 15s, 30s, 60s,
 * 120s, then doubling, never above {@link BACKOFF_MAX_MS} (10 min).
 */
export function backoffDelayMs(failures: number): number {
  if (failures <= 0) return 0;
  const step = BACKOFF_STEPS_MS[failures - 1];
  if (step !== undefined) return step;
  const last = BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1] ?? 0;
  const doubled = last * 2 ** (failures - BACKOFF_STEPS_MS.length);
  return Math.min(doubled, BACKOFF_MAX_MS);
}

/** One agent's outcome for a single {@link runWatchTick} pass. */
export interface WatchTickResult {
  agent: string;
  action: 'ok' | 'redeployed' | 'redeploy-failed' | 'unhealthy' | 'stopped' | 'backoff';
  detail?: string;
}

/** Per-agent supervision memory (backoff ladder + uptime tracking). */
interface AgentWatchState {
  /** Consecutive failed restarts (redeploy error, or a host that died young). */
  failures: number;
  /** Epoch ms before which no restart is attempted. */
  nextAttemptAt: number;
  /** When watch last restarted this agent, for the "died young" verdict. */
  lastRestartAt: number | undefined;
  /** First tick at which the agent was seen alive since that restart. */
  aliveSince: number | undefined;
  /**
   * Epoch ms of every failed restart still inside
   * {@link RESTART_FAILURE_WINDOW_MS}. Deliberately NOT reset by the uptime
   * rule that clears `failures`: "it held for ten minutes" is exactly the
   * event that hides a flapping agent from the consecutive counter, so the
   * window has to outlive it.
   */
  recentFailures: number[];
}

// Module-level, deliberately: one `aziz watch` process supervises every
// agent from a single event loop, so these guards are process-wide, not
// per-call state a caller could thread through (there is exactly one caller
// in production: the resident tick loop below). Keyed by `$AZIZ_HOME` + name,
// which is what actually identifies an agent directory.
const redeployInFlight = new Set<string>();
const reportedUnhealthy = new Set<string>();
const watchStates = new Map<string, AgentWatchState>();
const reportedStopped = new Set<string>();

function agentKey(azizHome: string, agent: string): string {
  return `${azizHome}\u0000${agent}`;
}

function stateFor(key: string): AgentWatchState {
  const existing = watchStates.get(key);
  if (existing !== undefined) return existing;
  const fresh: AgentWatchState = {
    failures: 0,
    nextAttemptAt: 0,
    lastRestartAt: undefined,
    aliveSince: undefined,
    recentFailures: [],
  };
  watchStates.set(key, fresh);
  return fresh;
}

/** Record a failed restart attempt and arm the next backoff window. */
function penalize(state: AgentWatchState, now: number): number {
  state.failures += 1;
  state.lastRestartAt = undefined;
  state.aliveSince = undefined;
  const delay = backoffDelayMs(state.failures);
  state.nextAttemptAt = now + delay;
  return delay;
}

/** Check (and act on) exactly one agent. Exported for direct, real-agent testing. */
export async function checkAgent(
  azizHome: string,
  agent: string,
  now: number = Date.now(),
): Promise<WatchTickResult> {
  const paths = agentPaths(azizHome, agent);
  const key = agentKey(azizHome, agent);
  const state = stateFor(key);

  // Intent beats liveness: a human said stop.
  if (await pathExists(paths.stoppedMarker)) {
    reportedUnhealthy.delete(key);
    watchStates.delete(key);
    if (!reportedStopped.has(key)) {
      reportedStopped.add(key);
      await journalWatchEvent(azizHome, 'watch.stopped', agent, { reason: 'stopped.marker' }, now);
    }
    return { agent, action: 'stopped', detail: 'arret volontaire (stopped.marker)' };
  }
  reportedStopped.delete(key);

  const { alive } = await noteLegacyLock(azizHome, paths.hostPid, agent, now);

  if (!alive) {
    reportedUnhealthy.delete(key);
    if (redeployInFlight.has(key)) {
      return { agent, action: 'ok', detail: 'redeploiement deja en cours' };
    }

    // A host that died less than a minute after watch restarted it did not
    // recover: it crash-loops. Count it as a failed restart and wait rather
    // than spawn it again immediately.
    if (state.lastRestartAt !== undefined && now - state.lastRestartAt < EARLY_DEATH_MS) {
      const delay = penalize(state, now);
      await journalWatchEvent(
        azizHome,
        'watch.restart.failed',
        agent,
        { reason: 'died-within-60s', failures: state.failures, backoffMs: delay },
        now,
      );
      await alertRestartFailed(azizHome, agent, state, 'mort < 60s apres redemarrage', now);
      return {
        agent,
        action: 'backoff',
        detail: `mort < 60s apres redemarrage ; prochaine tentative dans ${String(delay)}ms`,
      };
    }

    if (now < state.nextAttemptAt) {
      return {
        agent,
        action: 'backoff',
        detail: `prochaine tentative dans ${String(state.nextAttemptAt - now)}ms`,
      };
    }

    redeployInFlight.add(key);
    try {
      const result = await deployLocal(azizHome, agent);
      state.lastRestartAt = now;
      state.aliveSince = undefined;
      await journalWatchEvent(
        azizHome,
        'watch.restarted',
        agent,
        { pid: result.pid ?? null, attempt: state.failures + 1 },
        now,
      );
      return { agent, action: 'redeployed', detail: `pid ${String(result.pid)}` };
    } catch (error) {
      if (error instanceof DeployInProgressError) {
        // Another deployer (a human's `aziz deploy`, or another `aziz
        // watch` tick) is already handling this agent's redeploy through
        // the same disk lock -- not a failed restart, so no backoff
        // penalty: penalizing here would just make this agent wait longer
        // for no reason once the other deployer succeeds.
        return { agent, action: 'ok', detail: 'deploiement concurrent en cours' };
      }
      const message = error instanceof Error ? error.message : String(error);
      const delay = penalize(state, now);
      await journalWatchEvent(
        azizHome,
        'watch.restart.failed',
        agent,
        { reason: 'deploy-error', error: message, failures: state.failures, backoffMs: delay },
        now,
      );
      await alertRestartFailed(azizHome, agent, state, message, now);
      return { agent, action: 'redeploy-failed', detail: message };
    } finally {
      redeployInFlight.delete(key);
    }
  }

  // Alive: once it has held for 10 uninterrupted minutes, the ladder resets.
  state.aliveSince ??= now;
  if (now - state.aliveSince >= BACKOFF_RESET_AFTER_ALIVE_MS) {
    state.failures = 0;
    state.nextAttemptAt = 0;
    state.lastRestartAt = undefined;
  }

  const journalAgeMs = await lastJournalEventAgeMs(paths.journal, now);
  const hbAgeMs = await heartbeatAgeMs(paths, now);
  if (isUnhealthy(journalAgeMs, hbAgeMs)) {
    if (!reportedUnhealthy.has(key)) {
      reportedUnhealthy.add(key);
      await journalWatchEvent(
        azizHome,
        'watch.unhealthy',
        agent,
        { journalAgeMs, heartbeatAgeMs: hbAgeMs },
        now,
      );
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'watch.unhealthy',
        agent,
        title: `Agent silencieux — ${agent}`,
        detail: `journal age ${String(journalAgeMs)}ms, heartbeat age ${String(hbAgeMs)}ms.`,
        dedupeKey: `watch.unhealthy:${agent}`,
        now,
      });
    }
    return { agent, action: 'unhealthy' };
  }

  reportedUnhealthy.delete(key);
  return { agent, action: 'ok' };
}

// -----------------------------------------------------------------------
// Alert sources (phase 8): watch tails each agent's OWN journal (read-only
// -- it never appends to it, that file has a single legitimate writer, the
// live host) and turns a handful of event types into alerts. A per-agent
// cursor, persisted in `state/alerts-cursor.json`, is what stops the same
// event from being re-alerted on the next tick.
// -----------------------------------------------------------------------

const ALERTS_CURSOR_FILE = join('state', 'alerts-cursor.json');

function alertsCursorPath(azizHome: string): string {
  return join(azizHome, ALERTS_CURSOR_FILE);
}

async function readAlertsCursors(azizHome: string): Promise<Record<string, number>> {
  try {
    const raw = await readFile(alertsCursorPath(azizHome), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeAlertsCursors(
  azizHome: string,
  cursors: Record<string, number>,
): Promise<void> {
  await mkdir(join(azizHome, 'state'), { recursive: true, mode: 0o700 });
  await writeFile(alertsCursorPath(azizHome), JSON.stringify(cursors), { mode: 0o600 });
}

// An agent's journal HMAC key never changes once minted -- cached so a busy
// `$AZIZ_HOME` doesn't re-open (and re-decrypt) every agent's vault on every
// 15s tick just to re-read the same key.
const journalHmacCache = new Map<string, Buffer>();

/**
 * Translate one already-journaled agent event into an alert. Only the event
 * types the supervisor cares about produce one; everything else is ignored.
 *
 * Exported for the test suite: this is the ONLY place an agent's structured
 * event becomes an operator alert, so it is worth proving against a real
 * `alerts.ndjson` rather than only through a full supervision tick.
 */
/** `String(value)` for a number, `'?'` for anything else -- avoids stringifying an arbitrary `unknown`. */
function numOrUnknown(value: unknown): string {
  return typeof value === 'number' ? String(value) : '?';
}

export async function alertForAgentEvent(
  azizHome: string,
  agent: string,
  event: AuditEvent,
  now: number,
): Promise<void> {
  const data = event.data;
  switch (event.type) {
    case 'task.circuit_opened': {
      const taskId = typeof data['taskId'] === 'string' ? data['taskId'] : 'inconnue';
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'task.circuit_opened',
        agent,
        title: `Tache bloquee (circuit ouvert) — ${agent}`,
        detail: `Tache ${taskId} : ${numOrUnknown(data['failures'])} echecs consecutifs.`,
        dedupeKey: `task.circuit_opened:${agent}:${taskId}`,
        now,
      });
      return;
    }
    case 'budget.exceeded': {
      const window = typeof data['window'] === 'string' ? data['window'] : 'inconnue';
      const day = event.ts.slice(0, 10);
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'budget.exceeded',
        agent,
        title: `Budget depasse — ${agent}`,
        detail: `Fenetre ${window} : ${numOrUnknown(data['spentUsd'])}$ depenses pour un plafond de ${numOrUnknown(data['capUsd'])}$.`,
        dedupeKey: `budget.exceeded:${agent}:${window}:${day}`,
        // One per window, per day -- not the generic 30-min window.
        dedupeWindowMs: 24 * 60 * 60 * 1000,
        now,
      });
      return;
    }
    /**
     * Lot « P1 produit » §1: the host journals `budget.threshold` the moment
     * a turn's cost pushes it past a configured fraction of its day/month
     * cap. Translating it here (rather than letting the host call
     * `emitAlert`) is what keeps `alerts.ndjson` to a single writer -- see
     * `runtime.ts`'s `checkBudgetThresholds` for the full reasoning.
     *
     * `warn` below 100 %, `critical` at or above it: crossing 100 % means the
     * agent will refuse its next turn, which is an outage, not a warning.
     */
    case 'budget.threshold': {
      const window = typeof data['window'] === 'string' ? data['window'] : 'inconnue';
      const threshold = typeof data['threshold'] === 'number' ? data['threshold'] : 0;
      const percent = Math.round(threshold * 100);
      const day = event.ts.slice(0, 10);
      await emitAlert({
        azizHome,
        severity: threshold >= 1 ? 'critical' : 'warn',
        kind: 'budget.threshold',
        agent,
        title: `Budget a ${String(percent)} % — ${agent}`,
        detail:
          `Fenetre ${window} : ${numOrUnknown(data['spentUsd'])}$ depenses ` +
          `pour un plafond de ${numOrUnknown(data['capUsd'])}$.`,
        dedupeKey: `budget.threshold:${agent}:${window}:${String(threshold)}:${day}`,
        // One per threshold, per window, per day -- the host already refuses
        // to journal the same crossing twice, this only guards the DM against
        // a journal replayed after a cursor reset.
        dedupeWindowMs: 24 * 60 * 60 * 1000,
        now,
      });
      return;
    }
    case 'agent.suspended': {
      const resumeAt = typeof data['resumeAt'] === 'string' ? data['resumeAt'] : undefined;
      const hhmm = resumeAt !== undefined ? new Date(resumeAt).toISOString().slice(11, 16) : '?';
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'agent.suspended',
        agent,
        title: `Agent suspendu — ${agent}`,
        detail: `Limite d'abonnement atteinte (reprise ~${hhmm}).`,
        dedupeKey: `agent.suspended:${agent}:${String(event.seq)}`,
        now,
      });
      return;
    }
    case 'agent.resumed': {
      await emitAlert({
        azizHome,
        severity: 'info',
        kind: 'agent.resumed',
        agent,
        title: `Agent repris — ${agent}`,
        detail: 'La suspension a ete levee.',
        dedupeKey: `agent.resumed:${agent}:${String(event.seq)}`,
        now,
      });
      return;
    }
    case 'policy.violation.detected': {
      await emitAlert({
        azizHome,
        severity: 'critical',
        kind: 'policy.violation.detected',
        agent,
        title: `Violation de politique — ${agent}`,
        detail: JSON.stringify(data).slice(0, 300),
        dedupeKey: `policy.violation.detected:${agent}:${String(event.seq)}`,
        now,
      });
      return;
    }
    default:
      return;
  }
}

/**
 * One bounded read of `agent`'s own journal, from where the last tick left
 * off, translated into alerts. Best-effort: an agent with no vault yet (not
 * deployed), or whose journal HMAC key isn't there yet, is simply skipped --
 * there is nothing to read.
 */
async function checkAgentJournalAlerts(
  azizHome: string,
  agent: string,
  now: number,
): Promise<void> {
  const cacheKey = agentKey(azizHome, agent);
  let hmacKey = journalHmacCache.get(cacheKey);
  if (hmacKey === undefined) {
    try {
      const paths = agentPaths(azizHome, agent);
      const vault = await loadAgentVault(paths);
      if (!(await vault.has(JOURNAL_HMAC_KEY))) return;
      hmacKey = Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex');
      journalHmacCache.set(cacheKey, hmacKey);
    } catch {
      return;
    }
  }

  const paths = agentPaths(azizHome, agent);
  const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
  const cursors = await readAlertsCursors(azizHome);
  const fromSeq = (cursors[agent] ?? 0) + 1;
  const events = await journal.read({ fromSeq, limit: 500 });
  if (events.length === 0) return;

  for (const event of events) {
    await alertForAgentEvent(azizHome, agent, event, now);
  }
  cursors[agent] = events[events.length - 1]!.seq;
  await writeAlertsCursors(azizHome, cursors);
}

/** Journal integrity check runs at most this often -- it re-reads every line. */
const VERIFY_INTERVAL_MS = 60 * 60 * 1000;
let lastVerifyAt = 0;

/**
 * Once an hour, re-run the same read-only chain verification `aziz doctor`
 * offers (`FileEventJournal.verify`) against watch's own journal and every
 * agent's -- a broken chain (truncation, tamper) is `critical`.
 */
async function verifyJournalsHourly(azizHome: string, now: number): Promise<void> {
  if (now - lastVerifyAt < VERIFY_INTERVAL_MS) return;
  lastVerifyAt = now;

  const watch = await watchJournal(azizHome);
  const watchBroken = await watch.verify();
  if (watchBroken !== null) {
    await emitAlert({
      azizHome,
      severity: 'critical',
      kind: 'journal.integrity',
      title: 'Journal watch corrompu',
      detail: `watch-audit.ndjson : chaine rompue a seq ${String(watchBroken)}.`,
      dedupeKey: 'journal.integrity:watch',
      now,
    });
  }

  for (const agent of await listAgentNames(azizHome)) {
    const cacheKey = agentKey(azizHome, agent);
    let hmacKey = journalHmacCache.get(cacheKey);
    if (hmacKey === undefined) {
      try {
        const vault = await loadAgentVault(agentPaths(azizHome, agent));
        if (!(await vault.has(JOURNAL_HMAC_KEY))) continue;
        hmacKey = Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex');
        journalHmacCache.set(cacheKey, hmacKey);
      } catch {
        continue;
      }
    }
    const paths = agentPaths(azizHome, agent);
    const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
    const broken = await journal.verify();
    if (broken !== null) {
      await emitAlert({
        azizHome,
        severity: 'critical',
        kind: 'journal.integrity',
        agent,
        title: `Journal corrompu — ${agent}`,
        detail: `audit.ndjson : chaine rompue a seq ${String(broken)}.`,
        dedupeKey: `journal.integrity:${agent}`,
        now,
      });
    }
  }
}

/**
 * Actor the supervisor books the overdue sweep under.
 *
 * `kind: 'human'` for the same reason as `agent-host`'s `SYSTEM_ACTOR`:
 * `Company` has exactly two kinds and an `agent` may not touch a task that is
 * not its own. This write is nobody's agent deciding anything -- it is the
 * supervisor recording a fact about the clock. The `system:` prefix is what
 * makes that readable in the journal, and `assertAgentName` rejects it, so no
 * real agent can ever collide with the name.
 */
const WATCH_ACTOR = { name: 'system:watch', kind: 'human' } as const;

/**
 * How many overdue tasks one tick may announce.
 *
 * The sweep is bounded for the same reason every other poller here is: a
 * `$AZIZ_HOME` where nobody ran the supervisor for a month could hold hundreds
 * of newly-late tasks, and a tick that journals all of them at once would
 * flood both the company journal and every workflow subscribed to
 * `task.overdue`. The rest are announced on the following ticks -- the stamp
 * is per task, so nothing is lost, it just arrives spread out.
 */
export const OVERDUE_SWEEP_LIMIT = 20;

/**
 * Journal `company.task.overdue` for tasks whose deadline has just passed
 * (lot « Tâches ++ » §1).
 *
 * EXACTLY ONCE per deadline: `Company.markTaskOverdue` is CAS-guarded on the
 * task's `overdue_at` stamp and only emits when the stamp actually landed, so
 * re-running this sweep every tick -- which is precisely what happens -- is
 * silent after the first time. The event reaches the workflow event bus
 * through `company-audit.ndjson`, like `task.done` already does; nothing here
 * talks to the engine directly.
 *
 * No `company.sqlite` (a fleet that never ran `aziz goal add`) is not an
 * error: there is simply nothing to sweep.
 *
 * @returns the ids announced by THIS call, oldest deadline first.
 */
export async function sweepOverdueTasks(
  azizHome: string,
  now: number = Date.now(),
): Promise<string[]> {
  if (!(await pathExists(join(azizHome, COMPANY_SQLITE_FILE)))) {
    return [];
  }
  const company = await openCompany(azizHome);
  try {
    const announced: string[] = [];
    for (const task of company.listOverdueTasks(new Date(now)).slice(0, OVERDUE_SWEEP_LIMIT)) {
      if (await company.markTaskOverdue(WATCH_ACTOR, task.id)) {
        announced.push(task.id);
      }
    }
    return announced;
  } finally {
    company.close();
  }
}

/** One full pass over every agent under `azizHome`. */
export async function runWatchTick(
  azizHome: string,
  now: number = Date.now(),
): Promise<WatchTickResult[]> {
  const names = await listAgentNames(azizHome);
  const results: WatchTickResult[] = [];
  for (const name of names) {
    results.push(await checkAgent(azizHome, name, now));
    await checkAgentJournalAlerts(azizHome, name, now);
  }
  await verifyJournalsHourly(azizHome, now);

  // Deadlines (lot « Tâches ++ » §1). Caught here for the same reason the
  // backup is: a company database that cannot be opened must not abort the
  // supervision of every agent.
  try {
    await sweepOverdueTasks(azizHome, now);
  } catch (error) {
    console.error('aziz watch: erreur pendant le balayage des echeances', error);
  }

  // Scheduled backup (`config.json`'s `backup:` block). It lives in the tick
  // rather than in its own timer for the same reason the workflow engine
  // does: this process is already resident, already under launchd, and one
  // more clock is one more thing that can silently stop. A run that throws is
  // caught INSIDE `runScheduledBackupTick` (it alerts and journals); the
  // catch here is the last resort that keeps a backup problem from aborting
  // the supervision tick for every agent.
  try {
    await runScheduledBackupTick(azizHome, new Date(now));
  } catch (error) {
    console.error('aziz watch: erreur pendant la sauvegarde planifiee', error);
  }

  return results;
}

/** Register `aziz watch [--status|--start|--stop|--restart]`. */
export function registerWatchCommand(program: Command): void {
  program
    .command('watch')
    .description(
      'Superviser tous les agents locaux : vivacite (redemarrage) et sante (signalee, v1)',
    )
    .option('--status', "afficher l'etat du superviseur resident sans en lancer un nouveau")
    .option('--start', 'demarrer un superviseur en arriere-plan (launchd si installe)')
    .option('--stop', 'arreter le superviseur resident')
    .option('--restart', 'redemarrer le superviseur resident')
    .option('--no-workflows', 'ne pas demarrer le moteur de workflows dans ce superviseur')
    .action(
      async (options: {
        status?: boolean;
        start?: boolean;
        stop?: boolean;
        restart?: boolean;
        /** commander turns `--no-workflows` into `workflows: false`. */
        workflows?: boolean;
      }) => {
        const azizHome = resolveAzizHome();

        // Imported lazily: `watch-control.ts` imports THIS module (for
        // `watchPidPath`), and a static import here would close that cycle.
        if (options.start === true || options.stop === true || options.restart === true) {
          const control = await import('./watch-control.js');
          const result =
            options.restart === true
              ? await control.restartWatch(azizHome)
              : options.stop === true
                ? await control.stopWatch(azizHome)
                : await control.startWatch(azizHome);
          console.log(`[${result.mode}] ${result.message}`);
          if (!result.ok) process.exitCode = 1;
          return;
        }

        if (options.status === true) {
          const { alive, pid } = await lockLiveness(watchPidPath(azizHome));
          console.log(alive ? `aziz watch actif (pid ${String(pid)})` : 'aziz watch non demarre');
          // Incident 2026-09-07, #5: this is the one signal an operator had NO
          // way to see before -- a resident watch that looks "actif" in the
          // pidfile sense while its own journal has stopped moving.
          const ageMs = await lastSuccessfulAppendAgeMs(azizHome);
          console.log(
            ageMs === null
              ? `${WATCH_JOURNAL_FILE} : aucun evenement journalise.`
              : `dernier append reussi il y a ${String(Math.round(ageMs / 1000))}s.`,
          );
          return;
        }

        const watchLock = await acquireWatchPidfile(azizHome);
        // The interval is read ONCE, at boot, from `config.json`'s `watch`
        // section, and travels into `watch.started` -- which is what lets the
        // dashboard tell "the configured interval" from "the interval this
        // running supervisor actually booted with", i.e. whether a restart is
        // still owed after an operator changed the setting.
        const tickIntervalMs = (await readWatchConfig(azizHome)).intervalMs;
        await journalWatchStarted(azizHome, tickIntervalMs);
        console.log(
          `aziz watch demarre (pid ${String(process.pid)}), intervalle ${String(tickIntervalMs)}ms, ` +
            `journal ${watchJournalPath(azizHome)}.`,
        );

        // The workflow engine (lot 2 of docs/plans/workflows-cron.md) lives
        // HERE and nowhere else: it is the supervisor that is already resident,
        // already under launchd, already the single writer of its journals.
        // `--no-workflows` turns it off; so does a `$AZIZ_HOME` with no
        // `workflows/` directory, which is the normal state of a fleet that
        // has never imported a definition.
        let workflows: WorkflowSession | null = null;
        let workflowsStarting = false;
        // Called at boot AND on every tick while the engine is not up: the
        // first definition is usually imported from the dashboard long after
        // the supervisor booted (incident 2026-09-09: a manual run sat in
        // `pending` for ever because the engine only looked at boot). A
        // failed start is retried on the next tick, never spun in a loop.
        const maybeStartWorkflows = async (): Promise<void> => {
          if (options.workflows === false || workflows !== null || workflowsStarting) return;
          workflowsStarting = true;
          try {
            const { startWorkflowEngine } = await import('../workflows/engine.js');
            workflows = await startWorkflowEngine({ azizHome, tickIntervalMs });
            if (workflows !== null) {
              console.log('aziz watch: moteur de workflows demarre.');
            }
          } catch (error) {
            console.error('aziz watch: moteur de workflows non demarre', error);
          } finally {
            workflowsStarting = false;
          }
        };
        await maybeStartWorkflows();
        if (options.workflows !== false && workflows === null) {
          console.log(
            'aziz watch: moteur de workflows inactif (aucun $AZIZ_HOME/workflows/) -- ' +
              'demarrera de lui-meme des que le dossier apparait.',
          );
        }

        const selfRestartExit = async (): Promise<void> => {
          clearInterval(timer);
          await workflows?.close().catch(() => undefined);
          await watchLock.release().catch(() => undefined);
          process.exit(1);
        };
        const tick = (): void => {
          void runWatchTick(azizHome)
            .catch((error: unknown) => {
              console.error('aziz watch: erreur pendant le tick', error);
            })
            .then(() => maybeStartWorkflows())
            .then(() => maybeSelfRestart(azizHome))
            .then((restarting) => {
              if (restarting) void selfRestartExit();
            })
            .catch((error: unknown) => {
              console.error("aziz watch: erreur pendant l'auto-surveillance", error);
            });
        };
        tick();
        // `selfRestartExit`/`tick` (both defined above) only ever READ `timer`
        // from inside a callback invoked later -- by the time either actually
        // runs, this assignment has already completed, so `const` here is safe
        // despite the forward reference in the closures above it.
        const timer = setInterval(tick, tickIntervalMs);

        let stopping = false;
        const shutdown = (): void => {
          if (stopping) return;
          stopping = true;
          clearInterval(timer);
          // The engine is stopped BEFORE the pidfile goes: `stop()` awaits the
          // tick in flight, so no step is left claimed by a process that is
          // already gone (which `resumeAfterRestart` would then have to repair
          // on the next boot for no reason).
          void (workflows?.close() ?? Promise.resolve())
            .catch(() => undefined)
            .then(() => watchLock.release())
            .catch(() => undefined)
            .then(() => process.exit(0));
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      },
    );
}
