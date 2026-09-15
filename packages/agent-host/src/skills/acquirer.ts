/**
 * `skill_acquire` — acquiring a capability at run time, under governance
 * (phase 4, revision 2 §1/§2).
 *
 * The model never installs anything. It says *what it needs* ("a skill that
 * humanizes my writing"); the HOST resolves that against a curated catalogue,
 * clones at a pinned commit, scans, asks a human when the rules say so, builds
 * a minimal plugin out of an allowlisted copy, records the install in the
 * agent's own `skills.lock.json`, and journals every step.
 *
 * ```
 *  need ──▶ catalogue (curated, pinned)      off-catalogue ──▶ skill.rejected
 *             │
 *             ├─ local-fixture ──▶ copy from the repo
 *             └─ git clone --depth 1 ──▶ fetch <commit> ──▶ checkout
 *             │
 *             ▼
 *          scanSkillDir  (ADVISORY, see scanner.ts)
 *             │
 *             ├─ mode 'ask' | first pin | verdict != green ──▶ HostApprovalGate
 *             │      (verdict + findings + the first 800 chars of SKILL.md,
 *             │       fenced as untrusted content)
 *             │            └─ refus / timeout ──▶ skill.rejected
 *             ▼
 *          buildSkillPlugin ──▶ <agentDir>/plugins/<name>/
 *             ▼
 *          skills.lock.json  {name, repo, commit, sha256, verdict, acquiredAt}
 *             ▼
 *          skill.acquired
 * ```
 *
 * Design decisions that are security properties, not preferences:
 *
 * - **The catalogue is the trust root.** A `need` that resolves to nothing in
 *   `skills-catalog.json` is refused, whatever the mode, and an explicit
 *   `source` may only *select* a catalogue entry, never introduce a new
 *   repository. An agent that could name its own git URL would have a
 *   general-purpose code download channel.
 * - **A first pin is never automatic.** A catalogue entry whose commit is
 *   `PIN_ON_FIRST_ACQUIRE` has never been reviewed at a specific tree. The
 *   host resolves `HEAD`, journals the commit it resolved, and *requires* the
 *   `ask` path even under `mode: 'auto'` — pinning is a human act.
 * - **`auto` only buys silence for what a curator already reviewed**: a
 *   catalogue entry, a pinned commit, and a `green` scan. Anything else falls
 *   back to the human.
 * - **The scan does not decide.** See `scanner.ts`: it is advisory. What
 *   bounds the damage is `buildSkillPlugin`'s allowlist (no `hooks/`, no
 *   `.mcp.json`, no `commands/`, no `agents/`, host-written `plugin.json`) and
 *   the fact that a copied script only ever runs through `Bash`, under policy.
 * - **Installs are verified before every SPAWN, not just at start-up.**
 *   {@link SkillAcquirer.pluginDirs} — the function that produces the
 *   `--plugin-dir` list the CLI is about to be handed — re-hashes each
 *   installed plugin against the lock at that very moment. A mismatch is
 *   journaled as `skill.tampered`, the plugin is renamed to
 *   `<name>.quarantine` (which preserves the evidence), and it is excluded
 *   from the spawn being prepared. {@link SkillAcquirer.verifyInstalled} runs
 *   the same check at start-up and additionally sweeps plugin directories no
 *   lock entry claims.
 *
 *   Re-hashing per spawn rather than per boot is what makes the check meet the
 *   threat: a long-lived host that verified only at start-up would happily
 *   load, for the rest of its life, a plugin tampered with one minute after
 *   boot. The trees are a handful of small files, so the cost is noise next to
 *   spawning a `claude` session.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { fenceContent, type ApprovalGate, type EventJournal } from '@aziz/core';

import {
  buildSkillPlugin,
  hashPluginTree,
  PLUGIN_MANIFEST_PATH,
  SKILL_NAME_PATTERN,
  SkillCopyError,
} from './plugin-builder.js';
import {
  formatFindings,
  scanSkillDir,
  summarizeFindings,
  type SkillScanVerdict,
} from './scanner.js';

const run = promisify(execFile);

/** Catalogue commit marker meaning "no reviewed tree yet"; forces the ask path. */
export const PIN_ON_FIRST_ACQUIRE = 'PIN_ON_FIRST_ACQUIRE';

/** Catalogue `repo` marker for a skill that ships inside this repository. */
export const LOCAL_FIXTURE_REPO = 'local-fixture';

/** Directory name, under the agent directory, holding the built plugins. */
export const PLUGINS_DIRNAME = 'plugins';

/** Lock file name, inside the agent directory. */
export const SKILLS_LOCK = 'skills.lock.json';

/** Suffix given to a plugin whose hash no longer matches the lock. */
export const QUARANTINE_SUFFIX = '.quarantine';

/** How much of `SKILL.md` a human is shown before approving. */
export const APPROVAL_EXCERPT_CHARS = 800;

/** Wall-clock cap on a `git` invocation. */
const GIT_TIMEOUT_MS = 120_000;

/**
 * Marker `tree_hash` for a catalogue entry whose installable tree has never
 * been reviewed at a fixed shape — the `tree_hash` counterpart of
 * {@link PIN_ON_FIRST_ACQUIRE}. Tolerated (with a warning from
 * `scripts/scan-skills.mjs`), never verified.
 */
export const TREE_HASH_PIN = 'PIN';

/** One entry of `skills-catalog.json`. */
export interface SkillCatalogEntry {
  name: string;
  repo: string;
  commit: string;
  license: string;
  scan: string;
  /** Path of the skill inside the repository (`.` for the root). */
  skill_path: string;
  role: string;
  /**
   * sha256 of the BUILT plugin tree this entry is expected to produce — the
   * same digest {@link buildSkillPlugin} returns, over the same bytes
   * (phase 4 review, major 7).
   *
   * The pinned `commit` says "this is the source a curator reviewed". It does
   * NOT say what the host will end up installing: `buildSkillPlugin` copies a
   * subset of that source and writes a manifest of its own, so the thing that
   * actually reaches `--plugin-dir` is a derived tree the commit never named.
   * `tree_hash` names it, and the acquirer refuses to keep an install whose
   * built tree does not match.
   *
   * {@link TREE_HASH_PIN} (`'PIN'`) means "not reviewed at a fixed tree yet"
   * and disables the check for that entry — the same bounded, warned-about
   * state {@link PIN_ON_FIRST_ACQUIRE} is for the commit.
   */
  tree_hash: string;
}

/** One installed skill, as recorded in `<agentDir>/skills.lock.json`. */
export interface SkillLockEntry {
  name: string;
  repo: string;
  commit: string;
  /** sha256 of the BUILT plugin tree (see `hashPluginTree`). */
  sha256: string;
  verdict: SkillScanVerdict;
  acquiredAt: string;
}

export interface SkillsLock {
  version: 1;
  skills: SkillLockEntry[];
}

export type SkillAcquisitionMode = 'auto' | 'ask' | 'off';

export interface SkillAcquirerOptions {
  /** Path of the curated `skills-catalog.json`. */
  catalogPath: string;
  /** The agent's directory: `plugins/` and `skills.lock.json` live here. */
  agentDir: string;
  /** Audit journal. Every decision here lands in it. */
  journal: EventJournal;
  /** Agent name, recorded on every journal event. */
  agent: string;
  /** Human approval path. Required for anything but a fully automatic install. */
  approvalGate?: ApprovalGate | undefined;
  /** `capabilities.skill_acquisition`. */
  mode: SkillAcquisitionMode;
  /**
   * Root a `local-fixture` entry's `skill_path` is resolved against. Defaults
   * to the catalogue's own directory, which is the repository root.
   */
  fixtureRoot?: string | undefined;
  /** Timeout of one approval request, in ms. */
  askTimeoutMs?: number | undefined;
}

/** Outcome of one {@link SkillAcquirer.acquire} call. */
export type SkillAcquireResult =
  | {
      ok: true;
      name: string;
      commit: string;
      verdict: SkillScanVerdict;
      sha256: string;
      pluginDir: string;
      /** Files the copy allowlist refused, for the model to see. */
      skipped: string[];
      /** True when the skill loads on the NEXT run, not the current one. */
      availableNextTurn: true;
    }
  | { ok: false; reason: string; verdict?: SkillScanVerdict | undefined };

/** Parse and shape-check the curated catalogue. */
export function parseSkillCatalog(json: string): SkillCatalogEntry[] {
  const raw: unknown = JSON.parse(json);
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !Array.isArray((raw as { entries?: unknown }).entries)
  ) {
    throw new Error('skills-catalog.json: expected an object with an "entries" array');
  }
  const entries: SkillCatalogEntry[] = [];
  for (const item of (raw as { entries: unknown[] }).entries) {
    if (typeof item !== 'object' || item === null) {
      throw new Error('skills-catalog.json: an entry is not an object');
    }
    const entry = item as Record<string, unknown>;
    for (const key of [
      'name',
      'repo',
      'commit',
      'license',
      'scan',
      'skill_path',
      'role',
      'tree_hash',
    ]) {
      const value = entry[key];
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`skills-catalog.json: entry is missing a string "${key}"`);
      }
    }
    const name = entry['name'] as string;
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw new Error(`skills-catalog.json: invalid skill name ${JSON.stringify(name)}`);
    }
    const skillPath = entry['skill_path'] as string;
    if (isAbsolute(skillPath) || skillPath.split('/').includes('..')) {
      throw new Error(`skills-catalog.json: ${name} has a traversing skill_path`);
    }
    const treeHash = entry['tree_hash'] as string;
    if (treeHash !== TREE_HASH_PIN && !/^[0-9a-f]{64}$/.test(treeHash)) {
      throw new Error(
        `skills-catalog.json: ${name} has an invalid tree_hash ` +
          `(expected a sha256 hex digest or ${JSON.stringify(TREE_HASH_PIN)})`,
      );
    }
    entries.push({
      name,
      repo: entry['repo'] as string,
      commit: entry['commit'] as string,
      license: entry['license'] as string,
      scan: entry['scan'] as string,
      skill_path: skillPath,
      role: entry['role'] as string,
      tree_hash: treeHash,
    });
  }
  return entries;
}

/**
 * Resolve a free-text need to a catalogue entry: exact name first, then a
 * substring search over `name` and `role`. Ambiguity refuses rather than
 * guessing — installing "some skill that matched" is not an acceptable answer
 * to an under-specified need.
 */
export function resolveNeed(
  entries: readonly SkillCatalogEntry[],
  need: string,
  source?: string,
): { entry: SkillCatalogEntry } | { error: string } {
  const scoped =
    source === undefined || source.length === 0
      ? entries
      : entries.filter((entry) => entry.repo === source);
  if (scoped.length === 0) {
    return {
      error: `source ${JSON.stringify(source ?? '')} absente du catalogue curé : une acquisition hors catalogue est refusée`,
    };
  }

  const needle = need.trim().toLowerCase();
  if (needle.length === 0) {
    return { error: 'need vide' };
  }
  const exact = scoped.find((entry) => entry.name.toLowerCase() === needle);
  if (exact !== undefined) {
    return { entry: exact };
  }
  const matches = scoped.filter(
    (entry) =>
      entry.name.toLowerCase().includes(needle) || entry.role.toLowerCase().includes(needle),
  );
  if (matches.length === 1 && matches[0] !== undefined) {
    return { entry: matches[0] };
  }
  if (matches.length > 1) {
    return {
      error: `besoin ambigu : ${matches.map((entry) => entry.name).join(', ')} — nomme la skill exactement`,
    };
  }
  return { error: `aucune entrée du catalogue curé ne correspond à ${JSON.stringify(need)}` };
}

/**
 * Read `<agentDir>/skills.lock.json`, or an empty lock when it is absent or
 * unreadable. Standalone (no {@link SkillAcquirer} instance required) so a
 * read-only caller — the dashboard's `listSkills`, `aziz skills list` — never
 * has to construct a full acquirer (catalogue path, journal, approval gate)
 * just to look at the lock. {@link SkillAcquirer.readLock} delegates here, so
 * there is exactly one implementation.
 */
export async function readSkillsLock(agentDir: string): Promise<SkillsLock> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(agentDir, SKILLS_LOCK), 'utf8'));
    const skills = (raw as { skills?: unknown }).skills;
    if (!Array.isArray(skills)) {
      return { version: 1, skills: [] };
    }
    return { version: 1, skills: skills as SkillLockEntry[] };
  } catch {
    return { version: 1, skills: [] };
  }
}

/** Status of one locked skill, as reported to an operator (never mutates anything). */
export type SkillInstallStatus = 'ok' | 'quarantined' | 'hash_mismatch';

/**
 * Read-only counterpart of {@link SkillAcquirer.verifyOne}: re-hashes one
 * installed plugin tree with the SAME {@link hashPluginTree} the host uses at
 * every spawn, and reports what it finds — but never renames or journals
 * anything. A listing must not have side effects; quarantining on drift stays
 * the host's job (`verifyInstalled`/`pluginDirs`), not a `GET` route's.
 *
 * @param pluginsDir - `<agentDir>/plugins`.
 * @param entry - The lock entry to check.
 */
export async function verifySkillEntryStatus(
  pluginsDir: string,
  entry: SkillLockEntry,
): Promise<SkillInstallStatus> {
  const dir = join(pluginsDir, entry.name);
  try {
    await readFile(join(dir, PLUGIN_MANIFEST_PATH), 'utf8');
    const { sha256 } = await hashPluginTree(dir);
    return sha256 === entry.sha256 ? 'ok' : 'hash_mismatch';
  } catch {
    try {
      await stat(`${dir}${QUARANTINE_SUFFIX}`);
      return 'quarantined';
    } catch {
      return 'hash_mismatch';
    }
  }
}

export class SkillAcquirer {
  private readonly options: SkillAcquirerOptions;
  private readonly pluginsDir: string;
  private readonly lockPath: string;
  /** Mutex chain serializing every read-modify-write of {@link lockPath}. */
  private lockWrites: Promise<void> = Promise.resolve();

  constructor(options: SkillAcquirerOptions) {
    this.options = options;
    this.pluginsDir = join(options.agentDir, PLUGINS_DIRNAME);
    this.lockPath = join(options.agentDir, SKILLS_LOCK);
  }

  /** Where the built plugins live. */
  pluginsRoot(): string {
    return this.pluginsDir;
  }

  /**
   * Acquire the skill answering `need`.
   *
   * @param need - Free text from the model, or an exact catalogue name.
   * @param source - Optional catalogue `repo` to disambiguate. It can only
   *   *select* an existing entry; naming a repository absent from the
   *   catalogue is a refusal, not a download.
   */
  async acquire(need: string, source?: string): Promise<SkillAcquireResult> {
    if (this.options.mode === 'off') {
      return this.reject(need, "capabilities.skill_acquisition = 'off'");
    }

    let entries: SkillCatalogEntry[];
    try {
      entries = parseSkillCatalog(await readFile(this.options.catalogPath, 'utf8'));
    } catch (error) {
      return this.reject(need, `catalogue illisible : ${message(error)}`);
    }

    const resolved = resolveNeed(entries, need, source);
    if ('error' in resolved) {
      return this.reject(need, resolved.error);
    }
    const entry = resolved.entry;

    const workRoot = await mkdtemp(join(tmpdir(), 'aziz-skill-'));
    try {
      const fetched = await this.fetchSource(entry, workRoot);
      if ('error' in fetched) {
        return this.reject(entry.name, fetched.error);
      }
      const { sourceDir, commit, firstPin } = fetched;

      const scan = await scanSkillDir(sourceDir);
      await this.append('skill.scanned', {
        name: entry.name,
        repo: entry.repo,
        commit,
        verdict: scan.verdict,
        findings: summarizeFindings(scan.findings),
      });

      const needsApproval = this.options.mode === 'ask' || firstPin || scan.verdict !== 'green';
      if (needsApproval) {
        const decision = await this.askHuman(
          entry,
          commit,
          scan.verdict,
          scan.findings,
          sourceDir,
          firstPin,
        );
        if (!decision.approved) {
          return this.reject(entry.name, decision.reason, scan.verdict);
        }
      }

      let built;
      try {
        await mkdir(this.pluginsDir, { recursive: true, mode: 0o700 });
        built = await buildSkillPlugin({ sourceDir, name: entry.name, destDir: this.pluginsDir });
      } catch (error) {
        // A SkillCopyError is the allowlist doing its job — the source carried
        // a symlink, a hard link or a traversing name. Nothing is installed.
        await rm(join(this.pluginsDir, entry.name), { recursive: true, force: true });
        return this.reject(
          entry.name,
          error instanceof SkillCopyError
            ? `copie refusée : ${error.message}`
            : `construction du plugin impossible : ${message(error)}`,
          scan.verdict,
        );
      }

      // The curated tree hash, when there is one, is checked against what was
      // really built — AFTER the build, because the digest is over the built
      // tree, not the source. A mismatch means the thing that would reach
      // `--plugin-dir` is not the thing a curator reviewed (an upstream force
      // push behind a moved tag, a builder change nobody re-reviewed, a
      // tampered local fixture), so nothing is installed and nothing is
      // locked.
      if (entry.tree_hash !== TREE_HASH_PIN && built.sha256 !== entry.tree_hash) {
        await rm(join(this.pluginsDir, entry.name), { recursive: true, force: true });
        await this.append('skill.treehash.mismatch', {
          name: entry.name,
          repo: entry.repo,
          commit,
          expected: entry.tree_hash,
          actual: built.sha256,
        });
        return this.reject(
          entry.name,
          `arbre construit non conforme au catalogue (tree_hash attendu ${entry.tree_hash}, ` +
            `obtenu ${built.sha256})`,
          scan.verdict,
        );
      }

      await this.upsertLock({
        name: entry.name,
        repo: entry.repo,
        commit,
        sha256: built.sha256,
        verdict: scan.verdict,
        acquiredAt: new Date().toISOString(),
      });

      await this.append('skill.acquired', {
        name: entry.name,
        repo: entry.repo,
        commit,
        sha256: built.sha256,
        verdict: scan.verdict,
        files: built.files.length,
        skipped: built.skipped,
        approved: needsApproval,
      });

      return {
        ok: true,
        name: entry.name,
        commit,
        verdict: scan.verdict,
        sha256: built.sha256,
        pluginDir: built.pluginDir,
        skipped: built.skipped,
        // The CLI resolves `--plugin-dir` at spawn. A skill acquired mid-run
        // is on disk but NOT in the running session's plugin list; it becomes
        // usable on the next turn, which is what the runtime spawns with.
        availableNextTurn: true,
      };
    } finally {
      await rm(workRoot, { recursive: true, force: true });
    }
  }

  /**
   * Verify every installed plugin against the lock. Called at start-up.
   *
   * A plugin whose tree no longer hashes to the recorded `sha256` — or which
   * has vanished, or which is present with no lock entry at all — is renamed
   * to `<name>.quarantine`. Renaming, not deleting: the plugin stops being
   * loaded (the runtime only passes directories named exactly as a lock entry)
   * while the evidence stays on disk for a human.
   *
   * @returns The names that were quarantined.
   */
  async verifyInstalled(): Promise<string[]> {
    const lock = await this.readLock();
    const quarantined: string[] = [];

    for (const entry of lock.skills) {
      await this.verifyOne(entry, quarantined);
    }

    // A plugin directory nobody locked is just as much a tampering signal: it
    // is a skill that would load without ever having been acquired.
    const known = new Set(lock.skills.map((entry) => entry.name));
    for (const name of await this.listPluginDirs()) {
      if (!known.has(name)) {
        await this.append('skill.tampered', { name, expected: null, actual: 'unlocked plugin' });
        await this.quarantine(name, quarantined);
      }
    }
    return quarantined;
  }

  /**
   * The `--plugin-dir` arguments for the spawn ABOUT TO HAPPEN: one per locked
   * skill whose installed tree still hashes to what the lock recorded.
   *
   * This is not a cached list and not a name filter. Every call re-runs
   * {@link hashPluginTree} on every installed plugin and compares it with
   * `skills.lock.json`, exactly as start-up does; a tree that drifted is
   * journaled `skill.tampered`, quarantined on the spot, and left out of the
   * list being built. The window between "the host booted" and "this session
   * starts" is therefore closed rather than assumed empty.
   *
   * Cost: a few small files re-read per spawn, immediately before spawning a
   * `claude` session that costs orders of magnitude more.
   */
  async pluginDirs(): Promise<string[]> {
    const lock = await this.readLock();
    const dirs: string[] = [];
    const quarantined: string[] = [];
    for (const entry of lock.skills) {
      if (await this.verifyOne(entry, quarantined)) {
        dirs.push(join(this.pluginsDir, entry.name));
      }
    }
    return dirs;
  }

  /**
   * Re-hash ONE locked plugin against its lock entry, quarantining it on any
   * mismatch, and answer whether it may be loaded.
   *
   * A missing plugin manifest counts as a failure even when the hash matches:
   * the CLI would not recognise the directory as a plugin, and a locked skill
   * whose manifest vanished is drift like any other.
   *
   * @returns `true` when the tree is intact and loadable.
   */
  private async verifyOne(entry: SkillLockEntry, quarantined: string[]): Promise<boolean> {
    const dir = join(this.pluginsDir, entry.name);
    let actual: string;
    try {
      await readFile(join(dir, PLUGIN_MANIFEST_PATH), 'utf8');
      actual = (await hashPluginTree(dir)).sha256;
    } catch (error) {
      await this.append('skill.tampered', {
        name: entry.name,
        expected: entry.sha256,
        actual: null,
        error: message(error),
      });
      await this.quarantine(entry.name, quarantined);
      return false;
    }
    if (actual !== entry.sha256) {
      await this.append('skill.tampered', { name: entry.name, expected: entry.sha256, actual });
      await this.quarantine(entry.name, quarantined);
      return false;
    }
    return true;
  }

  /** Current lock content; an absent or unreadable lock reads as empty. */
  async readLock(): Promise<SkillsLock> {
    return readSkillsLock(this.options.agentDir);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Get the skill's source tree: a copy from this repository for a
   * `local-fixture` entry, a real shallow clone at the pinned commit
   * otherwise.
   */
  private async fetchSource(
    entry: SkillCatalogEntry,
    workRoot: string,
  ): Promise<{ sourceDir: string; commit: string; firstPin: boolean } | { error: string }> {
    if (entry.repo === LOCAL_FIXTURE_REPO) {
      const root = this.options.fixtureRoot ?? dirname(resolve(this.options.catalogPath));
      const sourceDir = resolve(root, entry.skill_path);
      if (!sourceDir.startsWith(resolve(root))) {
        return { error: 'skill_path sort du dépôt' };
      }
      return { sourceDir, commit: entry.commit, firstPin: false };
    }

    const clone = join(workRoot, 'clone');
    try {
      await run('git', ['clone', '--depth', '1', '--no-tags', entry.repo, clone], {
        timeout: GIT_TIMEOUT_MS,
      });
      let commit: string;
      let firstPin = false;
      if (entry.commit === PIN_ON_FIRST_ACQUIRE) {
        // No reviewed tree exists yet. Resolve what HEAD is TODAY, journal it,
        // and force the human path: pinning is a decision, not a side effect.
        const head = await run('git', ['rev-parse', 'HEAD'], {
          cwd: clone,
          timeout: GIT_TIMEOUT_MS,
        });
        commit = head.stdout.trim();
        firstPin = true;
        await this.append('skill.pin.resolved', {
          name: entry.name,
          repo: entry.repo,
          commit,
          note: `catalogue à ${PIN_ON_FIRST_ACQUIRE} — épingler ce commit à la main après revue`,
        });
      } else {
        await run('git', ['fetch', '--depth', '1', 'origin', entry.commit], {
          cwd: clone,
          timeout: GIT_TIMEOUT_MS,
        });
        await run('git', ['checkout', '--detach', 'FETCH_HEAD'], {
          cwd: clone,
          timeout: GIT_TIMEOUT_MS,
        });
        const head = await run('git', ['rev-parse', 'HEAD'], {
          cwd: clone,
          timeout: GIT_TIMEOUT_MS,
        });
        commit = head.stdout.trim();
        if (commit !== entry.commit) {
          return {
            error: `commit épinglé non atteint (attendu ${entry.commit}, obtenu ${commit})`,
          };
        }
      }
      const sourceDir = resolve(clone, entry.skill_path);
      if (!sourceDir.startsWith(resolve(clone))) {
        return { error: 'skill_path sort du clone' };
      }
      return { sourceDir, commit, firstPin };
    } catch (error) {
      return { error: `clone impossible : ${message(error)}` };
    }
  }

  /**
   * Put the decision to a human, with the evidence they need: the verdict, the
   * findings, and the first {@link APPROVAL_EXCERPT_CHARS} characters of
   * `SKILL.md`.
   *
   * The excerpt is fenced with {@link fenceContent}: it is text written by a
   * third party, it is about to travel through the host and (in Slack mode) be
   * posted, and its whole purpose in a hostile skill would be to read as an
   * instruction. Fencing makes it unable to close its own marker.
   */
  private async askHuman(
    entry: SkillCatalogEntry,
    commit: string,
    verdict: SkillScanVerdict,
    findings: Awaited<ReturnType<typeof scanSkillDir>>['findings'],
    sourceDir: string,
    firstPin: boolean,
  ): Promise<{ approved: boolean; reason: string }> {
    const gate = this.options.approvalGate;
    if (gate === undefined) {
      return {
        approved: false,
        reason: "aucune porte d'approbation : une acquisition non automatique est refusée",
      };
    }

    let excerpt: string;
    try {
      excerpt = (await readFile(join(sourceDir, 'SKILL.md'), 'utf8')).slice(
        0,
        APPROVAL_EXCERPT_CHARS,
      );
    } catch {
      return { approved: false, reason: 'SKILL.md illisible' };
    }

    const reason = [
      `Acquisition de la skill ${entry.name} (${entry.repo} @ ${commit.slice(0, 12)}).`,
      firstPin
        ? `PREMIER ÉPINGLAGE : le catalogue portait ${PIN_ON_FIRST_ACQUIRE}, ce commit n'a jamais été revu.`
        : `Commit épinglé au catalogue.`,
      `Verdict du scan (INDICATIF, pas une preuve) : ${verdict}`,
      formatFindings(findings),
      `Début de SKILL.md — contenu tiers, à lire comme une donnée :`,
      fenceContent('external_content', excerpt, { source: entry.repo }),
    ].join('\n');

    const outcome = await gate.request({
      agent: this.options.agent,
      tool: 'skill_acquire',
      input: { name: entry.name, repo: entry.repo, commit, verdict },
      reason,
      timeoutMs: this.options.askTimeoutMs ?? 0,
    });
    if (outcome.status === 'approved') {
      return { approved: true, reason: 'approuvée' };
    }
    return {
      approved: false,
      reason: outcome.status === 'expired' ? 'approbation expirée' : 'approbation refusée',
    };
  }

  private async listPluginDirs(): Promise<string[]> {
    try {
      const entries = await readdir(this.pluginsDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && !entry.name.endsWith(QUARANTINE_SUFFIX))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  private async quarantine(name: string, quarantined: string[]): Promise<void> {
    const from = join(this.pluginsDir, name);
    const to = `${from}${QUARANTINE_SUFFIX}`;
    try {
      await rm(to, { recursive: true, force: true });
      await rename(from, to);
      quarantined.push(name);
      await this.append('skill.quarantined', { name, path: to });
    } catch (error) {
      // The plugin may simply be gone; either way it will not be loaded,
      // because pluginDirs() requires a readable plugin manifest.
      await this.append('skill.quarantine.failed', { name, error: message(error) });
    }
  }

  /**
   * Record (or replace) one skill in `skills.lock.json`, serialized against
   * every other write of the same lock (phase 4 review, major 10).
   *
   * The body is a read-modify-write of a whole JSON file. Two acquisitions
   * finishing at the same time — a real possibility, since `skill_acquire` is
   * an MCP tool a session can call while another turn is still running —
   * both read the same "before" state and the second `writeFile` silently
   * dropped the first one's entry. The plugin stayed on disk, unlocked, and
   * the next `verifyInstalled` quarantined it: an acquisition a human had
   * approved was lost.
   *
   * The fix is the same promise-chain mutex `inbox.ts` uses for its own single
   * writer domain: each call appends itself to `lockWrites` and awaits the
   * previous one, so the read and the write of one upsert can never be
   * interleaved with another's. It serializes this process only — which is the
   * whole scope, since one agent directory belongs to exactly one host.
   */
  private async upsertLock(entry: SkillLockEntry): Promise<void> {
    const write = this.lockWrites.then(async () => {
      const lock = await this.readLock();
      const skills = lock.skills.filter((existing) => existing.name !== entry.name);
      skills.push(entry);
      skills.sort((left, right) => left.name.localeCompare(right.name));
      await writeFile(this.lockPath, `${JSON.stringify({ version: 1, skills }, null, 2)}\n`, {
        mode: 0o600,
      });
    });
    // The chain must survive a failed write, or one error would wedge every
    // later acquisition; the error is still propagated to THIS caller.
    this.lockWrites = write.catch(() => undefined);
    await write;
  }

  private async reject(
    name: string,
    reason: string,
    verdict?: SkillScanVerdict,
  ): Promise<SkillAcquireResult> {
    await this.append('skill.rejected', { name, reason, verdict: verdict ?? null });
    return verdict === undefined ? { ok: false, reason } : { ok: false, reason, verdict };
  }

  private async append(type: string, data: Record<string, unknown>): Promise<void> {
    await this.options.journal.append({
      ts: new Date().toISOString(),
      agent: this.options.agent,
      type,
      data,
    });
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
