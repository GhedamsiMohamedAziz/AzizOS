/**
 * `aziz skills list|catalog|add|remove` -- and the shared implementation
 * behind the dashboard's skills manager (`GET /api/admin/skills`,
 * `GET /api/admin/skills/catalog`, `POST /api/admin/skills/acquire`,
 * `POST /api/admin/skills/remove`), phase 8 ("SKILLS & CAPACITÉS gérables
 * depuis le dashboard").
 *
 * Same shape as `policy.ts`: plain functions with no CLI/HTTP concern baked
 * in. `packages/cli/src/admin-actions.ts` wires them into `AdminActions` for
 * the dashboard, and {@link registerSkillsCommand} wires them into `aziz
 * skills *` for the CLI -- exactly one implementation of each.
 *
 * `acquireAgentSkill` runs the REAL `@aziz/agent-host` acquirer -- the same
 * clone/scan/build/lock path `skill_acquire` takes inside a live session, not
 * a second implementation. It always acquires in `'auto'` mode: the admin
 * action calling this IS the human decision (an operator explicitly chose
 * this catalogue entry for this agent from the dashboard or the CLI), so a
 * SECOND, interactive approval gate would have nothing to talk to over an
 * HTTP request or a one-shot CLI invocation. `'auto'` still only buys silence
 * for what the catalogue and the real-time scan already vouch for: a
 * catalogue entry pinned to a real commit (not `PIN_ON_FIRST_ACQUIRE`) whose
 * scan comes back `green`. Anything else is refused with the acquirer's own
 * reason, verbatim -- no bypass of the trust rules `SkillAcquirer.acquire`
 * enforces, only of the interactive-human step it would otherwise require.
 *
 * Acquiring while the agent's host is live is safe by construction: the host
 * re-hashes every installed plugin against `skills.lock.json` at every SPAWN
 * (`SkillAcquirer.pluginDirs`), not just at start-up, so a skill written to
 * disk mid-run is picked up on the agent's NEXT turn without needing the host
 * to be restarted or even aware anything changed.
 */

import { readFile, rm as removeTree, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FileEventJournal, parseAgentConfig, type AgentConfig } from '@aziz/core';
import {
  ensureJournalHmacKey,
  parseSkillCatalog,
  PLUGINS_DIRNAME,
  readSkillsLock,
  resolveSkillsCatalogPath,
  SkillAcquirer,
  SKILLS_LOCK,
  verifySkillEntryStatus,
} from '@aziz/agent-host';
import type {
  AdminAcquireSkillResult,
  AdminCatalogEntry,
  AdminListCatalogResult,
  AdminListSkillsResult,
  AdminRemoveSkillResult,
  AdminSkillEntry,
} from '@aziz/web';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';

/**
 * Every installed skill for `agent`, with a FRESH `status` -- read-only, no
 * mutation, no journal write (a `GET` must never have side effects). Reuses
 * {@link readSkillsLock} and {@link verifySkillEntryStatus}, the exact
 * functions the host's own re-hash uses.
 */
export async function listAgentSkills(
  azizHome: string,
  agent: string,
): Promise<AdminListSkillsResult> {
  const paths = agentPaths(azizHome, agent);
  // `readSkillsLock` treats an unreadable lock as an EMPTY lock, which is the
  // right answer for a real agent that has never acquired a skill -- and the
  // wrong one for an agent that does not exist, where it invented a plausible
  // `lockPath` under a directory that is not there. Existence is checked here
  // so the dashboard can answer 404 instead of a convincing empty listing.
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable`);
  }
  const lock = await readSkillsLock(paths.root);
  const pluginsDir = join(paths.root, PLUGINS_DIRNAME);
  const installed: AdminSkillEntry[] = [];
  for (const entry of lock.skills) {
    installed.push({
      name: entry.name,
      repo: entry.repo,
      commit: entry.commit,
      treeHash: entry.sha256,
      installedAt: entry.acquiredAt,
      status: await verifySkillEntryStatus(pluginsDir, entry),
    });
  }
  return { installed, lockPath: join(paths.root, SKILLS_LOCK) };
}

/**
 * The curated catalogue, read exactly the way the host resolves it
 * ({@link resolveSkillsCatalogPath}) -- checkout root, or next to `dist/` in
 * a deployed image, or `$AZIZ_SKILLS_CATALOG`. An absent catalogue (a host
 * shipped without one) reads as an empty list, never a throw.
 */
export async function listSkillCatalog(): Promise<AdminListCatalogResult> {
  const catalogPath = await resolveSkillsCatalogPath();
  if (catalogPath === undefined) {
    return { entries: [] };
  }
  const entries = parseSkillCatalog(await readFile(catalogPath, 'utf8'));
  const view: AdminCatalogEntry[] = entries.map((entry) => ({
    name: entry.name,
    repo: entry.repo,
    commit: entry.commit,
    treeHash: entry.tree_hash,
    description: entry.role,
  }));
  return { entries: view };
}

async function loadAgentConfigOrThrow(azizHome: string, agent: string): Promise<AgentConfig> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  return parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
}

/**
 * Acquire `name` for `agent` -- the real `SkillAcquirer.acquire`, catalogue
 * membership checked up front so an off-catalogue name is refused with a
 * clear reason rather than the acquirer's own (equally correct, but less
 * specific to this call site) refusal.
 */
export async function acquireAgentSkill(
  azizHome: string,
  agent: string,
  name: string,
): Promise<AdminAcquireSkillResult> {
  let config: AgentConfig;
  try {
    config = await loadAgentConfigOrThrow(azizHome, agent);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (config.capabilities.skill_acquisition === 'off') {
    return { ok: false, error: "capabilities.skill_acquisition = 'off' pour cet agent" };
  }

  const catalogPath = await resolveSkillsCatalogPath();
  if (catalogPath === undefined) {
    return { ok: false, error: 'catalogue de skills indisponible sur cet hote' };
  }
  const entries = parseSkillCatalog(await readFile(catalogPath, 'utf8'));
  if (!entries.some((entry) => entry.name === name)) {
    return { ok: false, error: `"${name}" absente du catalogue cure` };
  }

  const paths = agentPaths(azizHome, agent);
  const vault = await loadAgentVault(paths);
  const journal = FileEventJournal.create({
    filePath: paths.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });
  const acquirer = new SkillAcquirer({
    catalogPath,
    agentDir: paths.root,
    journal,
    agent,
    // See the module doc: this call site IS the human decision. No
    // interactive approvalGate is wired -- a first-pin or a non-green scan
    // is refused, not silently waved through.
    mode: 'auto',
  });

  const result = await acquirer.acquire(name);
  if (result.ok) {
    return { ok: true, scan: result.verdict };
  }
  return { ok: false, error: result.reason, scan: result.verdict };
}

/**
 * Remove `name` from `agent`'s `skills.lock.json` and delete its built
 * plugin directory. Lock first, directory second (atomic-ish ordering): a
 * crash between the two leaves an orphaned plugin directory that the host's
 * own `verifyInstalled` sweep already treats as tampering (`skill.tampered`,
 * quarantined) -- never a silently loadable, unlocked plugin.
 */
export async function removeAgentSkill(
  azizHome: string,
  agent: string,
  name: string,
): Promise<AdminRemoveSkillResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas` };
  }
  const lock = await readSkillsLock(paths.root);
  if (!lock.skills.some((entry) => entry.name === name)) {
    return { ok: false, error: `"${name}" n'est pas installee pour "${agent}"` };
  }
  const remaining = lock.skills.filter((entry) => entry.name !== name);
  const lockPath = join(paths.root, SKILLS_LOCK);
  await writeFile(lockPath, `${JSON.stringify({ version: 1, skills: remaining }, null, 2)}\n`, {
    mode: 0o600,
  });
  await removeTree(join(paths.root, PLUGINS_DIRNAME, name), { recursive: true, force: true });
  return { ok: true };
}

/** Register `aziz skills list|catalog|add|remove`. */
export function registerSkillsCommand(program: Command): void {
  const skills = program.command('skills').description("Skills installees d'un agent");

  skills
    .command('list')
    .description("Lister les skills installees d'un agent")
    .argument('<agent>', "nom de l'agent")
    .option('--json', 'sortie JSON machine-readable')
    .action(async (agent: string, opts: { json?: boolean }) => {
      const result = await listAgentSkills(resolveAzizHome(), agent);
      if (opts.json === true) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.installed.length === 0) {
        console.log('(aucune skill installee)');
        return;
      }
      for (const entry of result.installed) {
        console.log(`${entry.name}  ${entry.status}  ${entry.repo}@${entry.commit.slice(0, 12)}`);
      }
    });

  skills
    .command('catalog')
    .description('Lister le catalogue cure des skills disponibles')
    .action(async () => {
      const result = await listSkillCatalog();
      for (const entry of result.entries) {
        console.log(`${entry.name}  ${entry.repo}  ${entry.description ?? ''}`);
      }
    });

  skills
    .command('add')
    .description('Acquerir une skill du catalogue pour un agent')
    .argument('<agent>', "nom de l'agent")
    .argument('<name>', 'nom de la skill (catalogue)')
    .action(async (agent: string, name: string) => {
      const result = await acquireAgentSkill(resolveAzizHome(), agent, name);
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`skill "${name}" acquise pour "${agent}" (scan: ${result.scan ?? 'n/a'})`);
    });

  skills
    .command('remove')
    .description("Retirer une skill installee d'un agent")
    .argument('<agent>', "nom de l'agent")
    .argument('<name>', 'nom de la skill')
    .action(async (agent: string, name: string) => {
      const result = await removeAgentSkill(resolveAzizHome(), agent, name);
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`skill "${name}" retiree de "${agent}"`);
    });
}
