/**
 * `aziz team create --file team.yaml [--dry-run]` and `aziz team link --file
 * team.yaml` (phase 5, CTO volet exigence 6).
 *
 * Native peers (`slack.peer_agents`) need each agent's real Slack user id,
 * which is only knowable AFTER a Slack app exists and has been connected
 * (`aziz connect slack`) -- creating a team member and knowing its Slack
 * identity are two different moments, so this is deliberately two commands:
 *
 * - `team create` builds every member (idempotent: an existing agent is
 *   skipped, not recreated) and, for members ALREADY linked from a previous
 *   run, refreshes their mutual `peer_agents` -- a brand-new member is never
 *   linked yet, so on a first run this step is a no-op.
 * - `team link` reads each member's REAL Slack user id via `auth.test`
 *   (using the bot token from its vault -- no mock, no guessed id), persists
 *   it next to the agent (`state/slack-identity.json`), and fills in
 *   `slack.peer_agents` for every pair of members whose identity is now
 *   known.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { parseAgentConfig, withChannels, withPeerAgents } from '@aziz/core';
import type { Command } from 'commander';
import { parse as parseYaml } from 'yaml';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { ROLE_TEMPLATE_IDS } from '../templates.js';
import { createAgentOnDisk } from './agent-create.js';

// ---------------------------------------------------------------------------
// team.yaml
// ---------------------------------------------------------------------------

/** One `team:` entry in `team.yaml`. */
export interface TeamMemberSpec {
  name: string;
  template: string;
  first_name: string;
  email: string;
}

/** Parsed, validated `team.yaml`. */
export interface TeamFile {
  team: TeamMemberSpec[];
  channels: string[];
}

/** Thrown when `team.yaml` is malformed. */
export class InvalidTeamFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTeamFileError';
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidTeamFileError(`team.yaml : champ "${field}" manquant ou vide`);
  }
  return value;
}

/**
 * Parse and validate a `team.yaml` document: `{team: [{name, template,
 * first_name, email}], channels?: [...]}`.
 */
export function parseTeamFile(yamlText: string): TeamFile {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InvalidTeamFileError(`team.yaml : YAML invalide : ${message}`);
  }
  if (typeof raw !== 'object' || raw === null || !('team' in raw)) {
    throw new InvalidTeamFileError('team.yaml : la cle racine "team" est requise');
  }
  const doc = raw as Record<string, unknown>;
  const rawTeam = doc['team'];
  if (!Array.isArray(rawTeam) || rawTeam.length === 0) {
    throw new InvalidTeamFileError('team.yaml : "team" doit etre une liste non vide');
  }
  const team: TeamMemberSpec[] = rawTeam.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new InvalidTeamFileError(`team.yaml : team[${index}] doit etre un objet`);
    }
    const member = entry as Record<string, unknown>;
    const name = requireString(member['name'], `team[${index}].name`);
    const template = requireString(member['template'], `team[${index}].template`);
    if (!(ROLE_TEMPLATE_IDS as readonly string[]).includes(template)) {
      throw new InvalidTeamFileError(
        `team.yaml : team[${index}].template "${template}" inconnu -- attendu l'un de : ` +
          ROLE_TEMPLATE_IDS.join(', '),
      );
    }
    return {
      name,
      template,
      first_name: requireString(member['first_name'], `team[${index}].first_name`),
      email: requireString(member['email'], `team[${index}].email`),
    };
  });

  const rawChannels = doc['channels'];
  const channels =
    rawChannels === undefined
      ? []
      : Array.isArray(rawChannels)
        ? rawChannels.map((c, i) => requireString(c, `channels[${i}]`))
        : (() => {
            throw new InvalidTeamFileError('team.yaml : "channels" doit etre une liste');
          })();

  return { team, channels };
}

// ---------------------------------------------------------------------------
// Slack identity (auth.test) -- real network call, no mock
// ---------------------------------------------------------------------------

/** Thrown when `auth.test` fails (bad token, network error, Slack-side error). */
export class SlackAuthTestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackAuthTestError';
  }
}

/**
 * Call the real Slack `auth.test` API with a bot token and return its own
 * Slack user id. This is the only reliable source of truth for "what is
 * this bot's user id" -- guessing or asking the operator to paste it in
 * would silently drift the moment a bot is recreated.
 */
export async function slackAuthTest(botToken: string): Promise<{ userId: string }> {
  let response: Response;
  try {
    response = await fetch('https://slack.com/api/auth.test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${botToken}` },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SlackAuthTestError(`auth.test : erreur reseau : ${message}`);
  }
  const body = (await response.json()) as { ok: boolean; user_id?: string; error?: string };
  if (!body.ok || typeof body.user_id !== 'string') {
    throw new SlackAuthTestError(`auth.test a echoue : ${body.error ?? 'reponse invalide'}`);
  }
  return { userId: body.user_id };
}

// ---------------------------------------------------------------------------
// Known Slack identity, persisted next to the agent (not in agent.yaml:
// agent.yaml only ever describes PEERS, never a self-reference).
// ---------------------------------------------------------------------------

/**
 * The Slack user id `aziz team link` recorded for `name` (from a real
 * `auth.test`), or `undefined` when it was never resolved.
 *
 * Exported for `AdminActions.setPeerAgents`, which must translate the agent
 * NAMES a browser sends into the ids `slack.peer_agents` stores -- through
 * this one reader, never a second parse of the same file.
 */
export async function readAgentSlackUserId(
  azizHome: string,
  name: string,
): Promise<string | undefined> {
  return readKnownUserId(azizHome, name);
}

async function readKnownUserId(azizHome: string, name: string): Promise<string | undefined> {
  const paths = agentPaths(azizHome, name);
  try {
    const raw = await readFile(join(paths.stateDir, 'slack-identity.json'), 'utf8');
    const data = JSON.parse(raw) as { user_id?: unknown };
    return typeof data.user_id === 'string' ? data.user_id : undefined;
  } catch {
    return undefined;
  }
}

async function writeKnownUserId(azizHome: string, name: string, userId: string): Promise<void> {
  const paths = agentPaths(azizHome, name);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(paths.stateDir, 'slack-identity.json'),
    `${JSON.stringify({ user_id: userId }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Recompute `slack.peer_agents` for every existing member whose Slack
 * identity is currently known, from every OTHER member's currently known
 * identity. Replaces the full list on each member (never a partial merge),
 * so a member removed from `team.yaml` disappears from everyone's peers on
 * the next run.
 */
async function syncPeerAgents(
  azizHome: string,
  members: readonly TeamMemberSpec[],
): Promise<{ name: string; linked: boolean }[]> {
  const known = new Map<string, string>();
  for (const member of members) {
    const userId = await readKnownUserId(azizHome, member.name);
    if (userId !== undefined) known.set(member.name, userId);
  }

  const results: { name: string; linked: boolean }[] = [];
  for (const member of members) {
    const paths = agentPaths(azizHome, member.name);
    if (!(await pathExists(paths.agentYaml))) {
      results.push({ name: member.name, linked: known.has(member.name) });
      continue;
    }
    const peers = members
      .filter((other) => other.name !== member.name && known.has(other.name))
      .map((other) => ({ name: other.name, user_id: known.get(other.name) as string }));
    const current = await readFile(paths.agentYaml, 'utf8');
    const updated = withPeerAgents(current, peers);
    if (updated !== current) {
      await writeFile(paths.agentYaml, updated, { mode: 0o600 });
    }
    results.push({ name: member.name, linked: known.has(member.name) });
  }
  return results;
}

/**
 * Write `team.yaml`'s `channels:` into every member's `slack.channels`
 * (findings review §6): `parseTeamFile` already validates the field, but
 * nothing ever wrote it to an agent's `agent.yaml` -- a team declared with
 * `channels:` silently ran with the schema default (`[]`), so `ambient`
 * listening (gated on `channels`) never armed anywhere it was configured to.
 * A no-op when `channels` is empty, so a `team.yaml` without the field keeps
 * whatever each member already has.
 */
async function applyTeamChannels(
  azizHome: string,
  members: readonly TeamMemberSpec[],
  channels: readonly string[],
): Promise<void> {
  if (channels.length === 0) {
    return;
  }
  for (const member of members) {
    const paths = agentPaths(azizHome, member.name);
    if (!(await pathExists(paths.agentYaml))) {
      continue;
    }
    const current = await readFile(paths.agentYaml, 'utf8');
    const updated = withChannels(current, channels);
    if (updated !== current) {
      await writeFile(paths.agentYaml, updated, { mode: 0o600 });
    }
  }
}

/**
 * One agent's `slack.peer_agents` entry declared without the reciprocal
 * declaration on the peer's own side (findings review §3): a peer not
 * declared BACK is counted as a HUMAN by that peer's `passesPeerGates`
 * (`isPeerUser` returns `false` for it there), which silently disarms the
 * anti-loop guard and the designated-responder rule for every message that
 * peer sends.
 */
export interface PeerAsymmetry {
  /** The agent whose `slack.peer_agents` names `peer`. */
  agent: string;
  /** The peer that does not name `agent` back. */
  peer: string;
}

/**
 * Check every entry of `agent`'s `peers` against the PEER'S OWN, currently
 * on-disk `agent.yaml` (when that agent exists locally under `azizHome`): is
 * `agent` listed in the peer's `slack.peer_agents` too? Used by both `aziz
 * team link` (which just wrote both sides and expects none) and `aziz
 * doctor` (which has only the one agent's declared peers to start from).
 *
 * A peer with no local `agent.yaml` (declared but not managed on this
 * `AZIZ_HOME`) cannot be verified and is silently skipped -- there is
 * nothing here to read its own peer list from.
 */
export async function findPeerAsymmetries(
  azizHome: string,
  agent: string,
  peers: readonly { name: string; user_id: string }[],
): Promise<PeerAsymmetry[]> {
  const asymmetries: PeerAsymmetry[] = [];
  for (const peer of peers) {
    const peerPaths = agentPaths(azizHome, peer.name);
    if (!(await pathExists(peerPaths.agentYaml))) {
      continue;
    }
    const peerConfig = parseAgentConfig(await readFile(peerPaths.agentYaml, 'utf8'));
    const reciprocated = peerConfig.slack.peer_agents.some((p) => p.name === agent);
    if (!reciprocated) {
      asymmetries.push({ agent, peer: peer.name });
    }
  }
  return asymmetries;
}

/**
 * {@link findPeerAsymmetries} for every member of a `team link` run, using
 * each member's FRESHLY WRITTEN `agent.yaml` (read back from disk, not the
 * in-memory `known` map): `syncPeerAgents` already corrects symmetry for
 * every pair inside `members` by construction (it always writes the full,
 * shared roster), so this is a verification of that write, not a second
 * mechanism -- it only ever reports something when a member declares a peer
 * OUTSIDE this `team.yaml` (a cross-team pairing `team link` cannot fix on
 * its own) or when a write silently failed.
 */
async function verifyTeamPeerSymmetry(
  azizHome: string,
  members: readonly TeamMemberSpec[],
): Promise<PeerAsymmetry[]> {
  const asymmetries: PeerAsymmetry[] = [];
  for (const member of members) {
    const paths = agentPaths(azizHome, member.name);
    if (!(await pathExists(paths.agentYaml))) {
      continue;
    }
    const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    asymmetries.push(
      ...(await findPeerAsymmetries(azizHome, member.name, config.slack.peer_agents)),
    );
  }
  return asymmetries;
}

function printPlan(
  file: string,
  plan: readonly { member: TeamMemberSpec; exists: boolean }[],
  channels: readonly string[],
): void {
  console.log(`Plan pour ${file} :`);
  for (const { member, exists } of plan) {
    console.log(
      `  - ${member.name} (${member.template}) : ${exists ? 'existe deja -- ignore' : 'sera cree'}`,
    );
  }
  if (channels.length > 0) {
    console.log(`  Canaux : ${channels.join(', ')}`);
  }
}

/**
 * Interactive confirmation gate (findings review §11): `aziz team create`
 * without `--dry-run` used to create every member on the spot, with no
 * chance to review the plan first -- the ONLY way to see it before acting
 * was `--dry-run`, a second, separate invocation. `--yes` skips this for
 * scripts (the demo, CI) that already reviewed the plan out of band.
 *
 * Reads a single line from stdin; anything but `y`/`yes` (case-insensitive)
 * aborts. Throws rather than exiting the process itself, so the caller keeps
 * control of `process.exitCode` the way every other failure in this command
 * does.
 */
async function confirmOrAbort(prompt: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = await rl.question(`${prompt} [y/N] `);
  } finally {
    rl.close();
  }
  if (!/^y(es)?$/iu.test(answer.trim())) {
    throw new Error('annule : confirmation refusee (relancez avec --yes pour scripter).');
  }
}

function printChecklist(azizHome: string, members: readonly TeamMemberSpec[]): void {
  console.log('');
  console.log('Checklist :');
  console.log('  1. Creer une app Slack par agent, depuis son manifeste :');
  for (const member of members) {
    console.log(`       - ${agentPaths(azizHome, member.name).slackManifest}`);
  }
  console.log('     (https://api.slack.com/apps -- "Create New App" -> "From a manifest")');
  console.log('  2. Connecter chaque agent :');
  console.log('       aziz connect slack <name> --bot-token xoxb-... --app-token xapp-...');
  console.log('  3. Une fois tous les agents connectes :');
  console.log('       aziz team link --file <team.yaml>');
  console.log('  4. Deployer chaque agent :');
  console.log('       aziz deploy --local <name>');
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface TeamCreateOptions {
  file: string;
  dryRun?: boolean;
  yes?: boolean;
}

interface TeamLinkOptions {
  file: string;
}

/** Register `aziz team create` and `aziz team link`. */
export function registerTeamCommand(program: Command): void {
  const team = program.command('team').description("Gerer une equipe d'agents (team.yaml)");

  team
    .command('create')
    .description(
      'Creer tous les agents decrits dans un team.yaml (idempotent : un agent existant est ignore).',
    )
    .requiredOption('--file <path>', 'chemin du fichier team.yaml')
    .option('--dry-run', 'afficher le plan sans rien creer')
    .option('--yes', 'ne pas demander de confirmation interactive (pour scripter)')
    .action(async (options: TeamCreateOptions) => {
      const azizHome = resolveAzizHome();
      const teamFile = parseTeamFile(await readFile(options.file, 'utf8'));

      const plan = await Promise.all(
        teamFile.team.map(async (member) => ({
          member,
          exists: await pathExists(agentPaths(azizHome, member.name).agentYaml),
        })),
      );

      if (options.dryRun === true) {
        printPlan(options.file, plan, teamFile.channels);
        console.log("(--dry-run : rien n'est cree)");
        return;
      }

      if (options.yes !== true) {
        printPlan(options.file, plan, teamFile.channels);
        await confirmOrAbort('Creer/mettre a jour ces agents ?');
      }

      for (const { member, exists } of plan) {
        if (exists) {
          console.log(`- ${member.name} : deja present, ignore (idempotent).`);
          continue;
        }
        await createAgentOnDisk({
          azizHome,
          name: member.name,
          firstName: member.first_name,
          email: member.email,
          timezone: 'Europe/Paris',
          template: member.template,
        });
        console.log(`- ${member.name} : cree (modele ${member.template}).`);
      }

      // No-op on a first run (nobody linked yet); fills in peers already
      // known from a previous `team link` when adding a member later.
      await syncPeerAgents(azizHome, teamFile.team);
      await applyTeamChannels(azizHome, teamFile.team, teamFile.channels);

      printChecklist(azizHome, teamFile.team);
    });

  team
    .command('link')
    .description(
      "Lire l'user_id Slack reel de chaque agent (auth.test) et mettre a jour " +
        'leurs slack.peer_agents mutuels.',
    )
    .requiredOption('--file <path>', 'chemin du fichier team.yaml')
    .action(async (options: TeamLinkOptions) => {
      const azizHome = resolveAzizHome();
      const teamFile = parseTeamFile(await readFile(options.file, 'utf8'));

      for (const member of teamFile.team) {
        const paths = agentPaths(azizHome, member.name);
        if (!(await pathExists(paths.agentYaml))) {
          console.log(`- ${member.name} : agent introuvable (aziz team create d'abord), ignore.`);
          continue;
        }
        const vault = await loadAgentVault(paths);
        if (!(await vault.has('SLACK_BOT_TOKEN'))) {
          console.log(
            `- ${member.name} : pas de jeton Slack (aziz connect slack d'abord), ignore.`,
          );
          continue;
        }
        const botToken = await vault.get('SLACK_BOT_TOKEN');
        const { userId } = await slackAuthTest(botToken);
        await writeKnownUserId(azizHome, member.name, userId);
        console.log(`- ${member.name} : user_id Slack = ${userId}`);
      }

      const results = await syncPeerAgents(azizHome, teamFile.team);
      const linked = results.filter((r) => r.linked).length;
      console.log('');
      console.log(`${linked}/${results.length} agents lies ; peer_agents mis a jour.`);
      if (linked < results.length) {
        console.log(
          'Agents non lies (relancez `aziz team link` une fois `aziz connect slack` fait) : ' +
            results
              .filter((r) => !r.linked)
              .map((r) => r.name)
              .join(', '),
        );
      }

      // Findings review §3: verify the symmetry `syncPeerAgents` just wrote.
      // Silent under normal operation (the sync above already corrects every
      // pair inside this team.yaml); a report here means a member declares a
      // peer OUTSIDE this file, or a write silently failed.
      const asymmetries = await verifyTeamPeerSymmetry(azizHome, teamFile.team);
      if (asymmetries.length > 0) {
        console.log('');
        console.log('Asymetrie de peer_agents detectee (garde anti-boucle desactivee cote pair) :');
        for (const { agent, peer } of asymmetries) {
          console.log(
            `  - ${agent} declare ${peer} comme pair, mais ${peer} ne declare pas ${agent} en retour.`,
          );
        }
      }
    });
}
