/**
 * `aziz upgrade` -- move a running fleet to a new tag without ever leaving it
 * unable to start.
 *
 * ─── THE ORDER, AND WHY IT IS THAT ORDER ───────────────────────────────────
 *
 *  0. REFUSE ON A DIRTY TREE. An upgrade that has to `git checkout` over
 *     local edits either loses them or fails halfway. Neither is acceptable
 *     on a machine that is running a company, so this is a refusal, not a
 *     warning.
 *  1. BACK UP FIRST, ALWAYS. Before anything is fetched, `backup create` runs
 *     against the live home. Every later step is then reversible in the only
 *     way that actually matters -- from a verified archive, not from hope.
 *     The archive is KEPT whatever happens, success included.
 *  2. FETCH + CHECKOUT the requested tag (default: the newest one).
 *  3. `pnpm install --frozen-lockfile` then `pnpm build`. `--frozen-lockfile`
 *     because an upgrade is not the moment to discover a floating dependency.
 *  4. MIGRATIONS (`migrations.ts`), after the build so they run with the NEW
 *     code, before any host restarts so no host ever opens a half-migrated
 *     database.
 *  5. RESTART IN ORDER: the supervisor, then each agent host ONE AT A TIME.
 *     Never all at once -- a fleet where every host restarts simultaneously is
 *     a fleet where a single bad build takes everything down before anybody
 *     notices, and where N hosts race the same `company.sqlite` on boot.
 *  6. `aziz doctor` at the end, because "the build succeeded" is not the same
 *     claim as "the fleet is healthy". The command PRINTS that instruction
 *     rather than running doctor itself: doctor's verdict belongs to a human
 *     reading it, not to an exit code buried inside an upgrade.
 *
 * ─── ROLLBACK ──────────────────────────────────────────────────────────────
 *
 * If the install, the build or the migrations fail, the repository goes back
 * to the commit it was on, is rebuilt there, and the fleet is restarted on
 * it. The backup from step 1 is never deleted. A rollback that itself fails
 * says so loudly and points at the archive -- at that point the honest
 * instruction is `aziz backup restore`, not another automatic attempt.
 */

import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createBackup, type CreateBackupResult } from '../backup/create.js';
import { appendBackupEvent } from '../backup/journal.js';
import { defaultBackupOutDir } from '../commands/backup.js';
import { restartAgent } from '../commands/restart.js';
import { restartWatch } from '../commands/watch-control.js';
import { listAgentNames } from '../home.js';
import { CLI_VERSION } from '../version.js';
import { runMigrations, type RunMigrationsResult } from './migrations.js';

const execFileAsync = promisify(execFile);

/** Bound on a git invocation. Local, and it must never hang the command. */
const GIT_TIMEOUT_MS = 60_000;
/** Bound on `pnpm install` / `pnpm build`. Slow by nature; still bounded. */
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

/** Thrown for every refusal an operator can act on directly. */
export class UpgradeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpgradeRefusedError';
  }
}

/** The repository this `aziz` was built from, found from the module's own location. */
export async function resolveRepoRoot(): Promise<string> {
  // Resolved from `import.meta.url` rather than from the working directory:
  // `aziz upgrade` is typically run from the operator's home directory, not
  // from the checkout.
  const from = dirname(fileURLToPath(import.meta.url));
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: from,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch {
    throw new UpgradeRefusedError(
      `aziz n'a pas ete installe depuis un depot git (aucun depot au-dessus de ${from}) : ` +
        `"aziz upgrade" ne sait mettre a jour qu'une installation issue de "git clone" ` +
        `(voir install.sh). Mettez a jour a la main, ou reinstallez.`,
    );
  }
}

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: repo, timeout: GIT_TIMEOUT_MS });
  return stdout.trim();
}

/** `true` when the working tree has any modification, staged or not. */
export async function isTreeDirty(repo: string): Promise<boolean> {
  return (await git(repo, ['status', '--porcelain'])) !== '';
}

/** Sort `vX.Y.Z` tags, newest last. Anything unparsable sorts first (it never "wins"). */
export function sortVersionTags(tags: readonly string[]): string[] {
  const key = (tag: string): number[] =>
    tag
      .replace(/^v/, '')
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  return [...tags].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i += 1) {
      const diff = (ka[i] ?? 0) - (kb[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return a.localeCompare(b);
  });
}

/** What `aziz upgrade --check` answers. */
export interface UpgradeCheckResult {
  localVersion: string;
  /** Newest tag known to the remote, or `null` when it could not be determined. */
  latestTag: string | null;
  /** Present when `latestTag` is null: why. Never a thrown error -- "unknown" is a valid answer. */
  reason?: string;
  /** `true` when `latestTag` is strictly newer than `localVersion`. */
  upgradeAvailable: boolean;
}

/**
 * Compare the local version to the newest tag on the remote.
 *
 * `git ls-remote --tags` and nothing else: it is the one command that answers
 * this without a network client, without credentials, and without `gh` being
 * installed. A machine with no network gets `latestTag: null` and a reason --
 * which is a legitimate answer and must never be reported as "up to date".
 */
export async function checkForUpgrade(repoRoot?: string): Promise<UpgradeCheckResult> {
  let repo: string;
  try {
    repo = repoRoot ?? (await resolveRepoRoot());
  } catch (error) {
    return {
      localVersion: CLI_VERSION,
      latestTag: null,
      reason: error instanceof Error ? error.message : String(error),
      upgradeAvailable: false,
    };
  }

  try {
    const stdout = await git(repo, ['ls-remote', '--tags', '--refs', 'origin']);
    const tags = stdout
      .split('\n')
      .map((line) => line.split('refs/tags/')[1]?.trim())
      .filter((tag): tag is string => tag !== undefined && /^v?\d+\.\d+\.\d+$/.test(tag));
    if (tags.length === 0) {
      return {
        localVersion: CLI_VERSION,
        latestTag: null,
        reason: 'aucun tag de version sur le distant',
        upgradeAvailable: false,
      };
    }
    const latestTag = sortVersionTags(tags).at(-1) as string;
    const newest = sortVersionTags([latestTag, `v${CLI_VERSION}`]).at(-1);
    return {
      localVersion: CLI_VERSION,
      latestTag,
      upgradeAvailable: newest === latestTag && latestTag.replace(/^v/, '') !== CLI_VERSION,
    };
  } catch (error) {
    return {
      localVersion: CLI_VERSION,
      latestTag: null,
      reason: `distant injoignable : ${error instanceof Error ? error.message : String(error)}`,
      upgradeAvailable: false,
    };
  }
}

/** One step of the plan, as printed by `--dry-run` and as executed. */
export interface UpgradeStep {
  step: string;
  detail: string;
}

export interface UpgradeOptions {
  azizHome: string;
  /** Target tag. Defaults to the newest tag known locally after the fetch. */
  to?: string | undefined;
  dryRun?: boolean;
  /** Directory the pre-upgrade backup is written to. Defaults to `aziz-backups/` beside the home. */
  backupOutDir?: string | undefined;
  /** age recipient for the pre-upgrade backup. Absent: the archive is in clear. */
  backupRecipient?: string | undefined;
  repoRoot?: string | undefined;
  /** Injected by the test so a broken build can be provoked without breaking the real repo. */
  runBuild?: ((repo: string) => Promise<void>) | undefined;
  /** Injected by the test: restarting a real fleet is not part of what a build-failure test proves. */
  restart?: ((azizHome: string, steps: UpgradeStep[]) => Promise<void>) | undefined;
}

export interface UpgradeResult {
  ok: boolean;
  dryRun: boolean;
  plan: UpgradeStep[];
  fromCommit: string;
  fromVersion: string;
  targetTag: string | null;
  backup?: CreateBackupResult;
  migrations?: RunMigrationsResult;
  /** Set when the upgrade failed and the repository was put back. */
  rolledBackTo?: string;
  error?: string;
}

/** `pnpm install --frozen-lockfile` then `pnpm build`, in `repo`. */
async function defaultBuild(repo: string): Promise<void> {
  await execFileAsync('pnpm', ['install', '--frozen-lockfile'], {
    cwd: repo,
    timeout: BUILD_TIMEOUT_MS,
  });
  await execFileAsync('pnpm', ['build'], { cwd: repo, timeout: BUILD_TIMEOUT_MS });
}

/**
 * Restart the fleet in the safe order. Failures are collected into the plan,
 * never thrown: a partially restarted fleet is information the operator needs,
 * not a reason to abandon the remaining agents.
 *
 * The dashboard is intentionally NOT restarted from here. It is a read-mostly
 * server with no state of its own, and the only way to restart it is a
 * launchd job an operator may or may not have installed -- guessing would
 * either be a no-op dressed up as an action, or a `launchctl` call against a
 * service watching a DIFFERENT `$AZIZ_HOME`. The RUNBOOK says to restart it.
 */
async function defaultRestartFleet(azizHome: string, steps: UpgradeStep[]): Promise<void> {
  const watch = await restartWatch(azizHome).catch((error: unknown) => ({
    ok: false,
    mode: 'process' as const,
    message: error instanceof Error ? error.message : String(error),
  }));
  steps.push({ step: 'redemarrage superviseur', detail: `[${watch.mode}] ${watch.message}` });

  for (const name of await listAgentNames(azizHome)) {
    try {
      const { newPid } = await restartAgent(azizHome, name);
      steps.push({ step: `redemarrage ${name}`, detail: `nouveau pid ${String(newPid)}` });
    } catch (error) {
      steps.push({
        step: `redemarrage ${name}`,
        detail: `ECHEC : ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}

/**
 * Run (or plan) an upgrade.
 *
 * @throws {UpgradeRefusedError} on a dirty tree, a missing repository, or no
 *   usable target tag -- every case where the right move is for a human to
 *   decide rather than for this command to guess.
 */
export async function runUpgrade(options: UpgradeOptions): Promise<UpgradeResult> {
  const repo = options.repoRoot ?? (await resolveRepoRoot());
  const build = options.runBuild ?? defaultBuild;
  const restartFleet = options.restart ?? defaultRestartFleet;
  const dryRun = options.dryRun === true;
  const plan: UpgradeStep[] = [];

  if (await isTreeDirty(repo)) {
    throw new UpgradeRefusedError(
      `le depot ${repo} a des modifications locales : "aziz upgrade" refuse de les ecraser. ` +
        `Committez-les, mettez-les de cote (git stash), ou annulez-les, puis relancez.`,
    );
  }

  const fromCommit = await git(repo, ['rev-parse', 'HEAD']);
  const fromVersion = CLI_VERSION;

  if (!dryRun) {
    // `|| true`-style tolerance on purpose: a clone with no reachable remote
    // (the upgrade test's local clone) must still be able to target a tag it
    // already has.
    await git(repo, ['fetch', '--tags', '--force', 'origin']).catch(() => '');
  }

  let targetTag = options.to?.trim();
  if (targetTag === undefined || targetTag === '') {
    const tags = (await git(repo, ['tag', '--list']))
      .split('\n')
      .map((tag) => tag.trim())
      .filter((tag) => /^v?\d+\.\d+\.\d+$/.test(tag));
    targetTag = sortVersionTags(tags).at(-1);
    if (targetTag === undefined) {
      throw new UpgradeRefusedError(`aucun tag de version dans ${repo} : precisez --to vX.Y.Z.`);
    }
  }

  const agents = await listAgentNames(options.azizHome);
  plan.push({ step: 'depot', detail: `${repo} (HEAD ${fromCommit.slice(0, 12)})` });
  plan.push({ step: 'cible', detail: targetTag });
  plan.push({
    step: 'sauvegarde prealable',
    detail: `backup create --out ${options.backupOutDir ?? defaultBackupOutDir(options.azizHome)}`,
  });
  plan.push({ step: 'checkout', detail: `git checkout ${targetTag}` });
  plan.push({ step: 'build', detail: 'pnpm install --frozen-lockfile && pnpm build' });
  plan.push({ step: 'migrations', detail: 'registre ordonne, idempotent (migrations.json)' });
  plan.push({
    step: 'redemarrage',
    detail: `superviseur puis ${agents.join(', ') || 'aucun agent'}, un par un`,
  });
  plan.push({ step: 'verification', detail: 'aziz doctor' });

  if (dryRun) {
    const migrations = await runMigrations(options.azizHome, { dryRun: true });
    return { ok: true, dryRun: true, plan, fromCommit, fromVersion, targetTag, migrations };
  }

  // --- 1. backup ------------------------------------------------------------
  const backup = await createBackup({
    azizHome: options.azizHome,
    outDir: options.backupOutDir ?? defaultBackupOutDir(options.azizHome),
    recipient: options.backupRecipient,
  });
  plan.push({ step: 'sauvegarde faite', detail: backup.archivePath });

  // The upgrade's own trail, in the same hash-chained journal as the backups
  // it depends on: an operator asking "what happened to this fleet" reads ONE
  // file, and the archive that would undo it is named in the same story.
  await appendBackupEvent(options.azizHome, 'upgrade.started', {
    targetTag,
    fromVersion,
    fromCommit,
    backup: backup.archivePath,
  });

  // --- 2-5. checkout, build, migrations, restart ----------------------------
  try {
    await git(repo, ['checkout', '--detach', targetTag]);
    await build(repo);
    const migrations = await runMigrations(options.azizHome);
    if (!migrations.ok) {
      const failed = migrations.outcomes.find((outcome) => outcome.status === 'failed');
      throw new Error(`migration ${failed?.id ?? '?'} en echec : ${failed?.error ?? 'inconnu'}`);
    }
    plan.push({
      step: 'migrations appliquees',
      detail: `${String(migrations.applied)} appliquee(s) sur ${String(migrations.outcomes.length)}`,
    });

    await restartFleet(options.azizHome, plan);
    await appendBackupEvent(options.azizHome, 'upgrade.completed', {
      targetTag,
      fromVersion,
      migrations: migrations.applied,
    });

    return {
      ok: true,
      dryRun: false,
      plan,
      fromCommit,
      fromVersion,
      targetTag,
      backup,
      migrations,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    plan.push({ step: 'ECHEC', detail: message });
    await appendBackupEvent(options.azizHome, 'upgrade.failed', {
      targetTag,
      reason: message,
      backup: backup.archivePath,
    }).catch(() => undefined);

    try {
      await git(repo, ['checkout', '--detach', fromCommit]);
      await build(repo);
      plan.push({ step: 'rollback', detail: `revenu sur ${fromCommit.slice(0, 12)}, rebuild ok` });
      await restartFleet(options.azizHome, plan);
    } catch (rollbackError) {
      plan.push({
        step: 'ROLLBACK EN ECHEC',
        detail:
          `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}. ` +
          `La sauvegarde ${backup.archivePath} est intacte : restaurez-la ` +
          `("aziz backup restore ${backup.archivePath}") avant toute autre tentative.`,
      });
      return {
        ok: false,
        dryRun: false,
        plan,
        fromCommit,
        fromVersion,
        targetTag,
        backup,
        error: message,
      };
    }

    return {
      ok: false,
      dryRun: false,
      plan,
      fromCommit,
      fromVersion,
      targetTag,
      backup,
      rolledBackTo: fromCommit,
      error: message,
    };
  }
}
