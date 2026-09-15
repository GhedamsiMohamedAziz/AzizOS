/**
 * The exhaustive inventory of `$AZIZ_HOME`: what a backup MUST contain, what
 * it must NOT contain, and -- the point of this module -- a third answer,
 * `unknown`, for anything the rules below have never heard of.
 *
 * WHY A THIRD ANSWER. A backup that silently misses a file added six months
 * from now is worse than no backup: it restores, it looks healthy, and the
 * missing piece is discovered the day it is needed. So `inventoryHome` never
 * guesses. Every path is either explicitly included or explicitly excluded
 * (with a reason), and anything else lands in `unknown` -- which the real
 * end-to-end test (`backup-e2e.test.ts`) asserts is EMPTY after a full
 * scenario (agent created, deployed, task, memory, workflow imported). A new
 * file in `$AZIZ_HOME` therefore breaks that test until somebody decides,
 * deliberately, which side it belongs on. That is the guard-rail.
 *
 * ─── WHERE THE AGE KEY LIVES, AND WHAT THAT IMPLIES ────────────────────────
 *
 * `agents/<name>/identity/age.key` is the age IDENTITY that decrypts that
 * agent's vault (`secrets.age` -- Slack tokens, GitHub App key, the journal's
 * own HMAC key). It lives INSIDE `$AZIZ_HOME`, so:
 *
 *  - the backup MUST include it. `secrets.age` is copied verbatim, still
 *    encrypted; without `age.key` beside it the vault is unrecoverable and
 *    the "restore" would hand back an agent that cannot talk to anything and
 *    whose journal cannot be verified.
 *  - the backup is therefore AS SENSITIVE AS THE HOME ITSELF. An unencrypted
 *    `aziz-backup-*.tar.gz` is a plaintext copy of every credential the fleet
 *    holds. `aziz backup create --encrypt --recipient age1...` exists for
 *    exactly this, and both the CLI and the RUNBOOK say so out loud.
 *
 * ─── WHAT IS DELIBERATELY NOT BACKED UP ────────────────────────────────────
 *
 *  - `agents/<name>/workspace/` -- a git checkout. It is reproducible from
 *    its remote, it is the largest thing in the home by orders of magnitude,
 *    and anything in it that is NOT on a remote was never durable in the
 *    first place.
 *  - `cache/` -- by definition rebuildable (the Slack channel list, today).
 *  - Liveness artefacts: `*.pid`, `*.sock`, `*.lock`, `host.token`. They
 *    describe processes of the machine being restored FROM. Restoring them
 *    would make a fresh home claim hosts that do not exist.
 *  - `*.sqlite-wal` / `*.sqlite-shm`. Not an omission: the databases are
 *    snapshotted with `VACUUM INTO` (see `create.ts`), which folds the WAL
 *    into a single consistent file. Copying a live WAL beside a live main
 *    file is precisely the corruption that technique exists to avoid.
 *  - Logs, unless `--with-logs`.
 */

import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** What a file is, for an operator reading `aziz backup create`'s summary. */
export type BackupCategory =
  /** Fleet-wide configuration and human-facing state (`config.json`, `users.json`, workflows...). */
  | 'config'
  /** Per-agent definition and state that is not a journal, a database or a secret. */
  | 'agent'
  /** A secret: an age identity, a git signing key, an HMAC key, a dashboard token, the vault. */
  | 'secret'
  /** A hash-chained NDJSON journal (or its persisted chain head). */
  | 'journal'
  /** A SQLite database, snapshotted with `VACUUM INTO` rather than copied. */
  | 'sqlite'
  /** A log file: only present with `--with-logs`. */
  | 'logs';

/** One classified path under `$AZIZ_HOME`. */
export interface InventoryFile {
  /** POSIX-separated path relative to `$AZIZ_HOME`. */
  path: string;
  category: BackupCategory;
  size: number;
}

/** One path the inventory refuses to back up, and why. */
export interface ExcludedFile {
  path: string;
  reason: string;
}

/** The full classification of a home. */
export interface HomeInventory {
  included: InventoryFile[];
  excluded: ExcludedFile[];
  /**
   * Paths no rule recognised. ALWAYS EMPTY in a healthy tree -- a non-empty
   * list is the signal that this module fell behind the code that writes the
   * home, and the inventory test fails on it by design.
   */
  unknown: string[];
}

export interface InventoryOptions {
  /** Include log files: `watch.log`, each agent's `state/host.log`, and anything under `logs/`. */
  withLogs?: boolean;
}

/** A path is one of these exact names. */
function isName(rest: string, ...names: readonly string[]): boolean {
  return names.includes(rest);
}

/** A path sits under one of these directories (`dir/...`). */
function isUnder(rest: string, ...dirs: readonly string[]): boolean {
  return dirs.some((dir) => rest.startsWith(`${dir}/`));
}

/** `foo.ndjson` or its persisted chain head `foo.ndjson.head`. */
function isJournalOrHead(rest: string, ...names: readonly string[]): boolean {
  return names.some((name) => rest === name || rest === `${name}.head`);
}

/** Result of classifying one path: an include, an exclude, or neither. */
export type InventoryVerdict =
  { kind: 'include'; category: BackupCategory } | { kind: 'exclude'; reason: string };

const EXCLUDE_VOLATILE =
  'artefact de vivacite (verrou / pid / socket / jeton de session) : decrit la machine sauvegardee, pas les donnees';
const EXCLUDE_WAL =
  'journal WAL sqlite : la base est copiee de facon coherente par VACUUM INTO, jamais octet a octet';
const EXCLUDE_LOGS = 'journal texte : inclus seulement avec --with-logs';

/**
 * Les temporaires que `@aziz/core`'s `locks.ts` fabrique autour d'un verrou :
 * `<verrou>.new.<fabricant>.<uuid>` (le contenu, avant d'être rattaché
 * atomiquement) et `<verrou>.orphan.<fabricant>.<uuid>` (un orphelin réclamé,
 * avant d'être effacé). Les deux vivent le temps d'un `link`/`rename` et sont
 * retirés dans un `finally` ; ils ne peuvent survivre qu'à un processus tué
 * entre les deux, et ils décrivent alors la machine, pas les données.
 *
 * `acquireLock` balaie désormais ceux de SON verrou dont le fabricant est mort,
 * donc ils ne s'accumulent plus — mais cette règle reste : une sauvegarde peut
 * très bien être prise avant la prochaine prise de verrou, ou pendant qu'un
 * temporaire légitime est en vol.
 *
 * Remplace `rest.includes('.lock/')`, qui visait le CONTENU des anciens verrous
 * en répertoire (`dashboard.lock/pid`, `deploy.lock/`). Il n'existe plus de
 * verrou en répertoire : ils sont tous des fichiers, déjà pris par
 * `base.endsWith('.lock')`.
 */
const LOCK_DEBRIS = /\.(?:lock|pid)\.(?:new|orphan)\./;

/**
 * Rules shared by every level of the tree, applied FIRST so a stray lockfile
 * or WAL anywhere is excluded rather than reported as unknown.
 */
function classifyUniversal(rest: string, options: InventoryOptions): InventoryVerdict | null {
  const base = rest.slice(rest.lastIndexOf('/') + 1);

  if (
    base.endsWith('.lock') ||
    base.endsWith('.pid') ||
    base.endsWith('.sock') ||
    base === 'host.token' ||
    base === 'operator.token' ||
    LOCK_DEBRIS.test(base)
  ) {
    return { kind: 'exclude', reason: EXCLUDE_VOLATILE };
  }
  if (base.endsWith('-wal') || base.endsWith('-shm')) {
    return { kind: 'exclude', reason: EXCLUDE_WAL };
  }
  if (base.endsWith('.tmp') || base.startsWith('.')) {
    return { kind: 'exclude', reason: 'fichier temporaire en cours de reecriture atomique' };
  }
  if (base.endsWith('.log') || isUnder(rest, 'logs')) {
    return options.withLogs === true
      ? { kind: 'include', category: 'logs' }
      : { kind: 'exclude', reason: EXCLUDE_LOGS };
  }
  return null;
}

/** Classify a path under `agents/<name>/` (or `archived/<dir>/`). */
function classifyAgentPath(rest: string): InventoryVerdict | null {
  if (
    isName(rest, 'agent.yaml', 'voice.md', 'slack-manifest.yaml', 'avatar.svg', 'skills.lock.json')
  ) {
    return { kind: 'include', category: 'agent' };
  }
  if (isName(rest, 'secrets.age')) {
    // Copied verbatim, still encrypted. Useless without identity/age.key.
    return { kind: 'include', category: 'secret' };
  }
  if (isUnder(rest, 'identity')) {
    return { kind: 'include', category: 'secret' };
  }
  if (isUnder(rest, 'workspace', 'plugins')) {
    return {
      kind: 'exclude',
      reason:
        'clone git de travail / plugins installes : reproductibles depuis leur source, jamais une verite',
    };
  }
  if (!rest.startsWith('state/')) return null;

  const stateRest = rest.slice('state/'.length);
  if (isJournalOrHead(stateRest, 'audit.ndjson') || isUnder(stateRest, 'archive')) {
    return { kind: 'include', category: 'journal' };
  }
  if (isName(stateRest, 'aziz.sqlite', 'memory.sqlite')) {
    return { kind: 'include', category: 'sqlite' };
  }
  if (isUnder(stateRest, 'persona-history', 'workflow-replies', 'improvements')) {
    return { kind: 'include', category: 'agent' };
  }
  if (
    isName(
      stateRest,
      'deploy.json',
      'stopped.marker',
      'suspended.json',
      'integrations-status.json',
      'slack-identity.json',
      'alerts-dedupe.json',
      'alerts-cursor.json',
      'heartbeat',
    )
  ) {
    return { kind: 'include', category: 'agent' };
  }
  return null;
}

/** Classify a path relative to `$AZIZ_HOME`. Exported for direct, path-level testing. */
export function classifyHomePath(
  rest: string,
  options: InventoryOptions = {},
): InventoryVerdict | null {
  const universal = classifyUniversal(rest, options);
  if (universal !== null) return universal;

  // --- per-agent trees -----------------------------------------------------
  if (rest.startsWith('agents/')) {
    const withoutAgents = rest.slice('agents/'.length);
    const slash = withoutAgents.indexOf('/');
    if (slash === -1) return null;
    return classifyAgentPath(withoutAgents.slice(slash + 1));
  }
  // `aziz agent archive` moves a whole agent directory under `archived/<dir>/`.
  if (rest.startsWith('archived/')) {
    const withoutArchived = rest.slice('archived/'.length);
    const slash = withoutArchived.indexOf('/');
    if (slash === -1) return null;
    // An archived agent is a frozen directory; anything still in it travels.
    return (
      classifyAgentPath(withoutArchived.slice(slash + 1)) ?? {
        kind: 'include',
        category: 'agent',
      }
    );
  }

  // --- fleet-wide configuration -------------------------------------------
  if (
    isName(
      rest,
      'config.json',
      'users.json',
      'workflows-approvals.json',
      'alerts-ack.json',
      'migrations.json',
    )
  ) {
    return { kind: 'include', category: 'config' };
  }
  if (isName(rest, 'dashboard.token')) {
    return { kind: 'include', category: 'secret' };
  }
  if (isUnder(rest, 'workflows', 'evals')) {
    return { kind: 'include', category: 'config' };
  }
  // Fleet-level `state/`: the supervisor's own cursors (`alerts-cursor.json`,
  // `alerts-dedupe.json`) and the backup schedule's `lastRunAt`. Small, and
  // losing them means re-alerting on old events after a restore.
  if (isUnder(rest, 'state')) {
    return { kind: 'include', category: 'config' };
  }

  // --- fleet-wide journals and their keys ----------------------------------
  if (
    isJournalOrHead(
      rest,
      'watch-audit.ndjson',
      'admin-audit.ndjson',
      'workflow-audit.ndjson',
      'alerts.ndjson',
      'company-audit.ndjson',
      'backup-audit.ndjson',
    ) ||
    isUnder(rest, 'archive')
  ) {
    return { kind: 'include', category: 'journal' };
  }
  if (rest.endsWith('-hmac.key')) {
    return { kind: 'include', category: 'secret' };
  }

  // --- fleet-wide databases ------------------------------------------------
  if (isName(rest, 'company.sqlite', 'workflows.sqlite', 'memory/team.sqlite')) {
    return { kind: 'include', category: 'sqlite' };
  }

  // --- rebuildable ---------------------------------------------------------
  if (isUnder(rest, 'cache')) {
    return { kind: 'exclude', reason: 'cache reconstructible (liste des canaux Slack, ...)' };
  }

  return null;
}

/** Every FILE under `dir`, as POSIX paths relative to `root`. Directories are not returned. */
async function walkFiles(root: string, dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
    // Sockets, FIFOs and symlinks are neither walked nor stored: an archive
    // that can materialise one is an archive that can write outside its root.
  }
}

/**
 * Classify every file under `azizHome`.
 *
 * Read-only: it stats and lists, it never opens a database or a journal.
 * `aziz backup create` calls it to decide what to archive; the inventory test
 * calls it to prove nothing escaped classification.
 */
export async function inventoryHome(
  azizHome: string,
  options: InventoryOptions = {},
): Promise<HomeInventory> {
  const paths: string[] = [];
  await walkFiles(azizHome, azizHome, paths);
  paths.sort();

  const included: InventoryFile[] = [];
  const excluded: ExcludedFile[] = [];
  const unknown: string[] = [];

  for (const path of paths) {
    const verdict = classifyHomePath(path, options);
    if (verdict === null) {
      unknown.push(path);
      continue;
    }
    if (verdict.kind === 'exclude') {
      excluded.push({ path, reason: verdict.reason });
      continue;
    }
    let size: number;
    try {
      size = (await stat(join(azizHome, path))).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Vanished between the walk and the stat (a rotating journal): it was
      // never part of this backup, and pretending it was would fail the
      // create with a phantom file.
      continue;
    }
    included.push({ path, category: verdict.category, size });
  }

  return { included, excluded, unknown };
}
