/**
 * Cycle de vie complet d'un agent (phase 8) : archiver, lister les archives,
 * restaurer, dupliquer, editer l'identite, regenerer l'avatar.
 *
 * Meme forme que `persona.ts` / `policy.ts` : de simples fonctions sans
 * aucune notion HTTP, branchees sur `AdminActions` par `admin-actions.ts` et
 * sur `aziz agent <sous-commande>` par {@link registerAgentLifecycleCommands}.
 * Aucune logique de creation n'est reecrite ici : la duplication passe par
 * {@link createAgentOnDisk} (la meme fonction que `aziz agent create` et
 * `aziz team create`), l'avatar par {@link writeAvatarSvg} de `identity.ts`,
 * et l'ecriture d'`agent.yaml` par le `writeConfig` injecte (le
 * `writeAgentConfig` atomique + `.bak` d'`admin-actions.ts`).
 *
 * IMPORTANT -- il n'existe VOLONTAIREMENT aucune suppression definitive dans
 * cette API : {@link archiveAgent} ne fait que deplacer
 * `$AZIZ_HOME/agents/<nom>` vers `$AZIZ_HOME/archived/<nom>-<horodatage>/`.
 * Effacer reellement une archive est un `rm -rf` manuel, fait par un humain,
 * en dehors du produit : les cles age et git d'un agent, son coffre et son
 * journal d'audit ne doivent jamais pouvoir disparaitre sur un simple clic
 * de dashboard.
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { assertAgentName, lockLiveness, parseAgentConfig, type AgentConfig } from '@aziz/core';
import type {
  AdminArchiveAgentParams,
  AdminArchiveAgentResult,
  AdminArchivedAgentEntry,
  AdminDuplicateAgentParams,
  AdminDuplicateAgentResult,
  AdminIdentityPatch,
  AdminRegenerateAvatarResult,
  AdminRestoreAgentResult,
  AdminUpdateIdentityResult,
} from '@aziz/web';
import type { Command } from 'commander';
import { isMap, parseDocument } from 'yaml';

import { humanActor, openCompany } from '../company-store.js';
import { agentPaths, ensureAzizHome, listAgentNames, pathExists } from '../home.js';
import { writeAvatarSvg } from '../identity.js';
import { createAgentOnDisk } from './agent-create.js';

/** `$AZIZ_HOME/archived/` -- ou atterrissent les agents archives, 0700 comme le reste. */
export const ARCHIVED_DIR = 'archived';

/** Le descripteur ecrit a la racine de chaque archive. */
export const ARCHIVED_MARKER_FILE = 'ARCHIVED.json';

/** La note automatique posee sur chaque tache inachevee d'un agent archive. */
export const ARCHIVED_TASK_NOTE = 'agent archivé';

interface WriteConfigResult {
  ok: boolean;
  error?: string | undefined;
}

/** Contenu d'un `ARCHIVED.json`. */
interface ArchivedMarker {
  name: string;
  archivedAt: string;
  by: string;
  reason?: string;
}

/** Un horodatage ISO utilisable tel quel dans un nom de dossier (`:` et `.` remplaces). */
function isoStamp(at: Date): string {
  return at.toISOString().replace(/[:.]/g, '-');
}

/** `error instanceof Error ? error.message : String(error)`, comme ailleurs dans le CLI. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Un hote est considere VIVANT (donc l'agent non archivable) soit parce que
 * son pid repond a `kill(pid, 0)` -- exactement le test de `aziz status` et
 * de `deployLocal` --, soit parce qu'il a un pidfile sans
 * `state/stopped.marker` : personne ne l'a arrete volontairement, donc
 * `aziz watch` peut le relancer a tout moment. Archiver dans cette fenetre
 * ferait ecrire un hote dans un dossier qui vient d'etre deplace.
 */
async function detectLiveHost(azizHome: string, name: string): Promise<boolean> {
  const paths = agentPaths(azizHome, name);
  const { alive } = await lockLiveness(paths.hostPid);
  if (alive) return true;
  if (!(await pathExists(paths.hostPid))) return false;
  return !(await pathExists(paths.stoppedMarker));
}

/**
 * Poser la note automatique {@link ARCHIVED_TASK_NOTE} sur chaque tache
 * INACHEVEE (statut different de `done`) assignee a `name`, comme l'operateur
 * humain qui vient d'archiver -- meme acteur ({@link humanActor}) que toutes
 * les mutations company declenchees a la main.
 *
 * @returns Le nombre de taches annotees.
 */
async function noteUnfinishedTasks(azizHome: string, name: string): Promise<number> {
  const company = await openCompany(azizHome);
  try {
    const tasks = company.listTasks({ assignee: name }).filter((task) => task.status !== 'done');
    for (const task of tasks) {
      await company.addTaskNote(humanActor(), task.id, ARCHIVED_TASK_NOTE);
    }
    return tasks.length;
  } finally {
    company.close();
  }
}

/**
 * Archiver un agent : `$AZIZ_HOME/agents/<nom>` devient
 * `$AZIZ_HOME/archived/<nom>-<horodatage>/`, un `ARCHIVED.json` decrit
 * l'operation, et chaque tache inachevee de l'agent recoit la note
 * {@link ARCHIVED_TASK_NOTE}.
 *
 * Refuse tant que `confirmName` ne vaut pas EXACTEMENT le nom de l'agent
 * (confirmation forte) ou qu'un hote vivant tourne encore : c'est a
 * l'appelant de lancer `aziz stop <nom>` d'abord, jamais a cette fonction de
 * tuer un process a la place de l'operateur.
 */
export async function archiveAgent(
  azizHome: string,
  agent: string,
  params: AdminArchiveAgentParams,
): Promise<AdminArchiveAgentResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.root))) {
    return { ok: false, notFound: true, error: `agent "${agent}" introuvable : ${paths.root}` };
  }
  if (params.confirmName !== agent) {
    return {
      ok: false,
      error:
        `confirmation invalide : attendu exactement "${agent}" ` +
        `(archiver retire l'agent du roster).`,
    };
  }
  if (await detectLiveHost(azizHome, agent)) {
    return {
      ok: false,
      error:
        `agent "${agent}" a encore un hote actif ; lancez "aziz stop ${agent}" ` +
        `avant de l'archiver.`,
    };
  }

  const archivedRoot = join(azizHome, ARCHIVED_DIR);
  await mkdir(archivedRoot, { recursive: true, mode: 0o700 });
  const archivedAt = new Date();
  const archivedTo = join(archivedRoot, `${agent}-${isoStamp(archivedAt)}`);
  await rename(paths.root, archivedTo);

  const marker: ArchivedMarker = {
    name: agent,
    archivedAt: archivedAt.toISOString(),
    by: 'admin',
    ...(params.reason !== undefined && params.reason !== '' ? { reason: params.reason } : {}),
  };
  await writeFile(join(archivedTo, ARCHIVED_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`, {
    mode: 0o600,
  });

  await noteUnfinishedTasks(azizHome, agent);

  return { ok: true, archivedTo };
}

/**
 * Lister les archives presentes sous `$AZIZ_HOME/archived/`, triees par nom
 * de dossier (donc par agent puis par date). Un dossier sans `ARCHIVED.json`
 * lisible est ignore : il n'a pas ete produit par {@link archiveAgent} et
 * rien ici ne saurait le restaurer.
 */
export async function listArchived(azizHome: string): Promise<AdminArchivedAgentEntry[]> {
  const archivedRoot = join(azizHome, ARCHIVED_DIR);
  let dirs: string[];
  try {
    const entries = await readdir(archivedRoot, { withFileTypes: true });
    dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const result: AdminArchivedAgentEntry[] = [];
  for (const dir of dirs.sort()) {
    const path = join(archivedRoot, dir);
    try {
      const marker = JSON.parse(
        await readFile(join(path, ARCHIVED_MARKER_FILE), 'utf8'),
      ) as ArchivedMarker;
      result.push({ name: marker.name, archivedAt: marker.archivedAt, path });
    } catch {
      // Dossier etranger ou marqueur illisible : rien a en dire.
    }
  }
  return result;
}

/**
 * Restaurer une archive : `$AZIZ_HOME/archived/<dir>` redevient
 * `$AZIZ_HOME/agents/<nom>` (le nom vient du `ARCHIVED.json`, jamais du nom
 * de dossier). Refuse si un agent VIVANT porte deja ce nom -- ecraser un
 * agent en service par une vieille archive detruirait ses cles.
 */
export async function restoreAgent(
  azizHome: string,
  dir: string,
): Promise<AdminRestoreAgentResult> {
  if (dir.trim() === '' || dir.includes('/') || dir.includes('\\') || dir.startsWith('.')) {
    return { ok: false, error: `nom d'archive invalide : "${dir}"` };
  }
  const path = join(azizHome, ARCHIVED_DIR, dir);
  let marker: ArchivedMarker;
  try {
    marker = JSON.parse(await readFile(join(path, ARCHIVED_MARKER_FILE), 'utf8')) as ArchivedMarker;
  } catch {
    return { ok: false, error: `archive "${dir}" introuvable ou sans ${ARCHIVED_MARKER_FILE}` };
  }

  let name: string;
  try {
    name = assertAgentName(marker.name);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }

  const names = await listAgentNames(azizHome);
  const target = join(azizHome, 'agents', name);
  if (names.includes(name) || (await pathExists(target))) {
    return { ok: false, error: `un agent vivant porte deja le nom "${name}"` };
  }

  await ensureAzizHome(azizHome);
  await rename(path, target);
  // L'agent est de nouveau vivant : son marqueur d'archive n'a plus de sens.
  await rm(join(target, ARCHIVED_MARKER_FILE), { force: true });
  return { ok: true };
}

/**
 * Dupliquer un agent : le clone est un agent NEUF cree par
 * {@link createAgentOnDisk} (nouvelle cle age, nouvelle cle git ed25519,
 * nouvel avatar), qui herite ensuite du `agent.yaml` de la source avec
 * l'identite remplacee, et de son `voice.md` verbatim.
 *
 * Ce qui n'est JAMAIS copie : `identity/`, `secrets.age` et `state/` de la
 * source. Les references de jetons (`accounts.slack`, `accounts.github`)
 * sont retirees du `agent.yaml` du clone : elles pointent vers des secrets du
 * coffre de la SOURCE, que le clone n'a pas -- il doit connecter son propre
 * bot (`aziz connect slack`). En revanche `slack.channels` et
 * `slack.allow_users` sont conserves : le clone rejoint la meme equipe.
 */
export async function duplicateAgent(
  azizHome: string,
  source: string,
  params: AdminDuplicateAgentParams,
): Promise<AdminDuplicateAgentResult> {
  let sourcePaths: ReturnType<typeof agentPaths>;
  try {
    sourcePaths = agentPaths(azizHome, source);
  } catch (error) {
    return { ok: false, messages: [errorMessage(error)] };
  }
  if (!(await pathExists(sourcePaths.agentYaml))) {
    return { ok: false, messages: [`agent "${source}" introuvable : ${sourcePaths.agentYaml}`] };
  }

  let targetPaths: ReturnType<typeof agentPaths>;
  try {
    targetPaths = agentPaths(azizHome, params.name);
  } catch (error) {
    return { ok: false, messages: [errorMessage(error)] };
  }
  if (await pathExists(targetPaths.root)) {
    return { ok: false, messages: [`agent "${params.name}" existe deja : ${targetPaths.root}`] };
  }

  const sourceYaml = await readFile(sourcePaths.agentYaml, 'utf8');
  let config: AgentConfig;
  try {
    config = parseAgentConfig(sourceYaml);
  } catch (error) {
    return { ok: false, messages: [errorMessage(error)] };
  }

  const firstName = params.firstName ?? config.identity.first_name;
  const domain = config.identity.email.split('@')[1] ?? 'example.com';
  const email = params.email ?? `${params.name}@${domain}`;

  const doc = parseDocument(sourceYaml);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      messages: [`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`],
    };
  }
  doc.setIn(['name'], params.name);
  doc.setIn(['identity', 'first_name'], firstName);
  doc.setIn(['identity', 'handle'], params.name);
  doc.setIn(['identity', 'display_name'], firstName);
  doc.setIn(['identity', 'email'], email);
  doc.setIn(['identity', 'git', 'name'], `${firstName} (AZIZ)`);
  doc.setIn(['workspace', 'volume'], `${params.name}-workspace`);
  doc.deleteIn(['accounts', 'slack']);
  doc.deleteIn(['accounts', 'github']);
  const accounts = doc.getIn(['accounts']);
  if (isMap(accounts) && accounts.items.length === 0) {
    // Un bloc vide se serialise en `accounts:` (donc `null`), que le schema
    // refuse -- il faut un `{}` explicite.
    doc.setIn(['accounts'], {});
  }
  const targetYaml = String(doc);
  try {
    parseAgentConfig(targetYaml);
  } catch (error) {
    return { ok: false, messages: [errorMessage(error)] };
  }

  let created: Awaited<ReturnType<typeof createAgentOnDisk>>;
  try {
    created = await createAgentOnDisk({
      azizHome,
      name: params.name,
      firstName,
      email,
      timezone: config.identity.timezone,
      role: config.role,
    });
  } catch (error) {
    return { ok: false, messages: [errorMessage(error)] };
  }

  // L'identite neuve est sur le disque ; le `agent.yaml` genere est remplace
  // par celui de la source (persona, policy, capabilities, limits, slack).
  await writeFile(created.paths.agentYaml, targetYaml, { mode: 0o600 });
  if (await pathExists(sourcePaths.voiceMd)) {
    await writeFile(created.paths.voiceMd, await readFile(sourcePaths.voiceMd, 'utf8'), 'utf8');
  }

  return {
    ok: true,
    messages: [
      `Agent "${params.name}" duplique depuis "${source}" dans ${created.paths.root}`,
      `Recipient age (nouveau) : ${created.ageRecipient}`,
      `Slack : le clone doit connecter son propre bot (aziz connect slack ${params.name} ...)`,
    ],
  };
}

/** `identity.<champ>` vise par chaque cle d'un {@link AdminIdentityPatch}. */
const IDENTITY_FIELD_PATHS: Record<keyof AdminIdentityPatch, readonly string[]> = {
  first_name: ['identity', 'first_name'],
  display_name: ['identity', 'display_name'],
  title: ['identity', 'title'],
  bio: ['identity', 'bio'],
  email: ['identity', 'email'],
  timezone: ['identity', 'timezone'],
  language: ['identity', 'language'],
  git_name: ['identity', 'git', 'name'],
};

/** Format d'email accepte, en amont de zod, pour refuser avec un message clair. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Appliquer un patch partiel sur le bloc `identity:` d'`agent.yaml`.
 * L'ecriture passe par le `writeConfig` injecte (validation zod + `.bak` +
 * tmp/rename) : un email invalide est refuse AVANT tout ecriture, donc le
 * fichier reste strictement inchange.
 */
export async function updateIdentity(
  azizHome: string,
  agent: string,
  patch: AdminIdentityPatch,
  writeConfig: (agent: string, yaml: string) => Promise<WriteConfigResult>,
): Promise<AdminUpdateIdentityResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return {
      ok: false,
      notFound: true,
      messages: [],
      error: `agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`,
    };
  }

  const fields = (Object.keys(IDENTITY_FIELD_PATHS) as (keyof AdminIdentityPatch)[]).filter(
    (field) => patch[field] !== undefined,
  );
  if (fields.length === 0) {
    return { ok: false, messages: [], error: 'au moins un champ identity requis' };
  }
  if (patch.email !== undefined && !EMAIL_PATTERN.test(patch.email)) {
    return { ok: false, messages: [], error: `email invalide : "${patch.email}"` };
  }

  const yamlText = await readFile(paths.agentYaml, 'utf8');
  // Refus d'editer un document qu'on ne sait deja pas relire -- meme garde
  // que `setPersona` et `patchAgentPolicy`.
  try {
    parseAgentConfig(yamlText);
  } catch (error) {
    return { ok: false, messages: [], error: errorMessage(error) };
  }
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      messages: [],
      error: `Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`,
    };
  }
  for (const field of fields) {
    doc.setIn([...IDENTITY_FIELD_PATHS[field]], patch[field]);
  }
  const updated = String(doc);
  try {
    parseAgentConfig(updated);
  } catch (error) {
    return { ok: false, messages: [], error: errorMessage(error) };
  }

  const written = await writeConfig(agent, updated);
  if (!written.ok) {
    return { ok: false, messages: [], error: written.error };
  }
  return {
    ok: true,
    messages: [
      `Identite mise a jour (${fields.join(', ')}).`,
      `Redeployez pour appliquer : aziz restart ${agent}`,
    ],
  };
}

/**
 * Regenerer `avatar.svg` a partir du `identity.display_name` courant, avec la
 * MEME fonction que `aziz agent create` ({@link writeAvatarSvg}) -- jamais une
 * seconde generation qui pourrait diverger.
 */
export async function regenerateAvatar(
  azizHome: string,
  agent: string,
): Promise<AdminRegenerateAvatarResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return {
      ok: false,
      notFound: true,
      error: `agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`,
    };
  }
  let config: AgentConfig;
  try {
    config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  await writeAvatarSvg(paths.avatarSvg, config.identity.display_name);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface ArchiveOptions {
  yes?: boolean;
  confirmName?: string;
  reason?: string;
}

interface DuplicateOptions {
  firstName?: string;
  email?: string;
}

interface IdentityOptions {
  firstName?: string;
  displayName?: string;
  title?: string;
  bio?: string;
  email?: string;
  timezone?: string;
  language?: string;
  gitName?: string;
}

/**
 * Enregistrer les sous-commandes de cycle de vie sur le groupe
 * `aziz agent` (cree par `registerAgentCommand`, `agent-create.ts`) :
 * `archive`, `restore`, `duplicate`, `list-archived`, `identity`, `avatar`.
 *
 * `azizHome` est resolu par l'appelant et passe ici, exactement comme les
 * autres commandes le font depuis leur action.
 */
export function registerAgentLifecycleCommands(
  agent: Command,
  resolveHome: () => string,
  writeConfig: (azizHome: string, agent: string, yaml: string) => Promise<WriteConfigResult>,
): void {
  agent
    .command('archive')
    .description(
      'Archiver un agent : deplace $AZIZ_HOME/agents/<nom> vers archived/<nom>-<date>/. ' +
        'Aucune suppression definitive (un humain fait le rm a la main).',
    )
    .argument('<name>', "nom de l'agent")
    .option('--yes', 'confirmation forte : vaut --confirm-name <name>')
    .option('--confirm-name <name>', "retaper le nom de l'agent pour confirmer")
    .option('--reason <reason>', 'motif, conserve dans ARCHIVED.json')
    .action(async (name: string, options: ArchiveOptions) => {
      const confirmName = options.yes === true ? name : (options.confirmName ?? '');
      const result = await archiveAgent(resolveHome(), name, {
        confirmName,
        reason: options.reason,
      });
      if (!result.ok) {
        throw new Error(result.error ?? 'archivage refuse');
      }
      console.log(`Agent "${name}" archive dans ${String(result.archivedTo)}`);
      console.log(
        `Suppression definitive : rm -rf ${String(result.archivedTo)} (a la main, jamais par aziz).`,
      );
    });

  agent
    .command('list-archived')
    .description('Lister les agents archives sous $AZIZ_HOME/archived/')
    .action(async () => {
      const entries = await listArchived(resolveHome());
      if (entries.length === 0) {
        console.log('Aucune archive.');
        return;
      }
      for (const entry of entries) {
        console.log(`${entry.name}\t${entry.archivedAt}\t${entry.path}`);
      }
    });

  agent
    .command('restore')
    .description('Restaurer une archive vers $AZIZ_HOME/agents/<nom>')
    .argument('<dir>', 'nom du dossier sous archived/')
    .action(async (dir: string) => {
      const result = await restoreAgent(resolveHome(), dir);
      if (!result.ok) {
        throw new Error(result.error ?? 'restauration refusee');
      }
      console.log(`Archive "${dir}" restauree.`);
    });

  agent
    .command('duplicate')
    .description(
      'Dupliquer un agent : nouvelle identite (cles age/git, avatar), meme persona/policy/limits, ' +
        'sans aucun secret de la source.',
    )
    .argument('<source>', "nom de l'agent source")
    .argument('<name>', 'nom du clone')
    .option('--first-name <firstName>', 'prenom du clone (defaut : celui de la source)')
    .option('--email <email>', 'email du clone (defaut : <name>@<domaine de la source>)')
    .action(async (source: string, name: string, options: DuplicateOptions) => {
      const result = await duplicateAgent(resolveHome(), source, {
        name,
        firstName: options.firstName,
        email: options.email,
      });
      for (const message of result.messages) {
        console.log(message);
      }
      if (!result.ok) {
        throw new Error('duplication refusee');
      }
    });

  agent
    .command('identity')
    .description("Mettre a jour le bloc identity: d'un agent (redeploiement requis)")
    .argument('<name>', "nom de l'agent")
    .option('--first-name <firstName>', 'identity.first_name')
    .option('--display-name <displayName>', 'identity.display_name')
    .option('--title <title>', 'identity.title')
    .option('--bio <bio>', 'identity.bio')
    .option('--email <email>', 'identity.email')
    .option('--timezone <timezone>', 'identity.timezone')
    .option('--language <language>', 'identity.language')
    .option('--git-name <gitName>', 'identity.git.name')
    .action(async (name: string, options: IdentityOptions) => {
      const azizHome = resolveHome();
      const result = await updateIdentity(
        azizHome,
        name,
        {
          first_name: options.firstName,
          display_name: options.displayName,
          title: options.title,
          bio: options.bio,
          email: options.email,
          timezone: options.timezone,
          language: options.language,
          git_name: options.gitName,
        },
        (a, yaml) => writeConfig(azizHome, a, yaml),
      );
      if (!result.ok) {
        throw new Error(result.error ?? 'mise a jour refusee');
      }
      for (const message of result.messages) {
        console.log(message);
      }
    });

  agent
    .command('avatar')
    .description('Regenerer avatar.svg depuis identity.display_name')
    .argument('<name>', "nom de l'agent")
    .action(async (name: string) => {
      const azizHome = resolveHome();
      const result = await regenerateAvatar(azizHome, name);
      if (!result.ok) {
        throw new Error(result.error ?? 'regeneration refusee');
      }
      console.log(`Avatar regenere : ${agentPaths(azizHome, name).avatarSvg}`);
    });
}
