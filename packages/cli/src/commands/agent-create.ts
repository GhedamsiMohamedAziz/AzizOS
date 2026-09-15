import { writeFile } from 'node:fs/promises';

import { REQUIRED_BIO_DISCLOSURE } from '@aziz/agent-host';
import { parseAgentConfig } from '@aziz/core';
import type { Command } from 'commander';

import { ensureAgentLayout, ensureAzizHome, resolveAzizHome } from '../home.js';
import { createIdentityKit } from '../identity.js';
import {
  isRoleTemplateId,
  renderAgentYaml,
  renderRoleTemplate,
  renderSlackManifest,
  renderVoiceMd,
  ROLE_TEMPLATE_DEFAULT_TITLE,
  ROLE_TEMPLATE_IDS,
} from '../templates.js';

interface AgentCreateOptions {
  role?: string;
  firstName: string;
  email: string;
  timezone: string;
  template?: string;
}

const BIO = REQUIRED_BIO_DISCLOSURE;

/** Inputs to {@link createAgentOnDisk}, shared by `aziz agent create` and `aziz team create`. */
export interface CreateAgentParams {
  azizHome: string;
  name: string;
  firstName: string;
  email: string;
  timezone: string;
  /** One of {@link ROLE_TEMPLATE_IDS}, or `undefined` for the legacy inline engineer template. */
  template?: string | undefined;
  /** Overrides the template's default role/title, or is required when `template` is omitted. */
  role?: string | undefined;
}

/** Files written and identity produced by {@link createAgentOnDisk}. */
export interface CreatedAgent {
  paths: Awaited<ReturnType<typeof ensureAgentLayout>>;
  ageRecipient: string;
  gitPublicKey: string;
}

/**
 * Generate and write a complete, valid agent (identity, `agent.yaml`,
 * `voice.md`, Slack manifest) under `$AZIZ_HOME/agents/<name>`. Extracted
 * from the `agent create` command action so `aziz team create` can create
 * every team member through the exact same path (phase 5, CTO volet
 * exigence 6) — no separate, divergent generation logic for teams.
 *
 * @throws {Error} When `template` is set to an unknown id, or when neither
 *   `template` nor `role` is given (nothing to put in `role:`/`title:`).
 */
export async function createAgentOnDisk(params: CreateAgentParams): Promise<CreatedAgent> {
  await ensureAzizHome(params.azizHome);
  const paths = await ensureAgentLayout(params.azizHome, params.name);

  const displayName = params.firstName;
  const handle = params.name;

  const kit = await createIdentityKit({ name: params.name, firstName: params.firstName, paths });

  let agentYaml: string;
  let voiceMd: string;

  if (params.template !== undefined) {
    if (!isRoleTemplateId(params.template)) {
      throw new Error(
        `Modele inconnu "${params.template}" -- attendu l'un de : ${ROLE_TEMPLATE_IDS.join(', ')}`,
      );
    }
    const title = params.role ?? ROLE_TEMPLATE_DEFAULT_TITLE[params.template];
    const rendered = await renderRoleTemplate(params.template, {
      name: params.name,
      role: title,
      firstName: params.firstName,
      displayName,
      handle,
      title,
      email: params.email,
      timezone: params.timezone,
      gitName: `${displayName} (AZIZ)`,
      language: 'fr',
      volume: `${params.name}-workspace`,
      bio: BIO,
    });
    agentYaml = rendered.agentYaml;
    voiceMd = rendered.voiceMd;
  } else {
    if (params.role === undefined) {
      throw new Error('precisez --role (aucun --template fourni)');
    }
    agentYaml = renderAgentYaml({
      name: params.name,
      role: params.role,
      firstName: params.firstName,
      displayName,
      handle,
      title: params.role,
      email: params.email,
      timezone: params.timezone,
      gitName: `${displayName} (AZIZ)`,
      // No `configDir`: a freshly created agent inherits the login of the
      // user who runs its host. Pointing at a directory nobody has logged
      // into would make every session fail with "Not logged in"; giving the
      // agent its own account is the explicit `aziz connect claude` step.
    });
    voiceMd = renderVoiceMd({ firstName: params.firstName, displayName, role: params.role });
  }

  // Fail closed: never write a config we haven't validated ourselves.
  parseAgentConfig(agentYaml);
  await writeFile(paths.agentYaml, agentYaml, { mode: 0o600 });
  await writeFile(paths.voiceMd, voiceMd, 'utf8');

  const slackManifest = renderSlackManifest({
    displayName,
    handle,
    bio: BIO,
  });
  await writeFile(paths.slackManifest, slackManifest, 'utf8');

  return { paths, ageRecipient: kit.ageRecipient, gitPublicKey: kit.gitPublicKey };
}

/**
 * Register `aziz agent create <name>`.
 *
 * @returns Le groupe `aziz agent`, pour que `main.ts` y accroche les
 *   sous-commandes de cycle de vie (`agent-lifecycle.ts`) sans que ce
 *   module ait a en dependre.
 */
export function registerAgentCommand(program: Command): Command {
  const agent = program.command('agent').description('Gerer les agents AZIZ');

  agent
    .command('create')
    .description(
      'Creer un nouvel agent : identite (cle age, cle git ed25519, avatar), agent.yaml valide, ' +
        'voice.md, manifeste Slack.',
    )
    .argument('<name>', "nom (slug) de l'agent")
    .option(
      '--template <id>',
      `modele de role (${ROLE_TEMPLATE_IDS.join('|')}) -- fixe profile/limits/policy par defaut`,
    )
    .option(
      '--role <role>',
      "role de l'agent (ex: senior-engineer) -- surcharge le titre par defaut du modele ; " +
        "requis en l'absence de --template",
    )
    .requiredOption('--first-name <firstName>', 'prenom affiche')
    .requiredOption('--email <email>', "adresse email de l'agent")
    .option('--timezone <timezone>', 'fuseau horaire IANA', 'Europe/Paris')
    .action(async (name: string, options: AgentCreateOptions) => {
      const azizHome = resolveAzizHome();
      const created = await createAgentOnDisk({
        azizHome,
        name,
        firstName: options.firstName,
        email: options.email,
        timezone: options.timezone,
        template: options.template,
        role: options.role,
      });
      const { paths } = created;

      console.log(`Agent "${name}" cree dans ${paths.root}`);
      console.log('');
      console.log('Fichiers generes :');
      console.log(`  - ${paths.agentYaml}`);
      console.log(`  - ${paths.voiceMd}`);
      console.log(`  - ${paths.slackManifest}`);
      console.log(`  - ${paths.ageKey} (0600)`);
      console.log(`  - ${paths.gitKeyPrivate} / ${paths.gitKeyPublic}`);
      console.log(`  - ${paths.avatarSvg}`);
      console.log('');
      console.log(`Recipient age (coffre)      : ${created.ageRecipient}`);
      console.log(`Cle publique git (ed25519)  : ${created.gitPublicKey}`);
      console.log('');
      console.log(
        'Compte Claude : herite de votre login abonnement (aucune action requise).\n' +
          `  Compte dedie (optionnel) : aziz connect claude ${name}`,
      );
      console.log('');
      console.log('Prochaines etapes :');
      console.log(`  1. aziz chat ${name}   (verifier l'agent tout de suite)`);
      console.log(
        `  2. Creer l'app Slack depuis ${paths.slackManifest} sur https://api.slack.com/apps`,
      );
      console.log(`  3. aziz connect slack ${name} --bot-token xoxb-... --app-token xapp-...`);
      console.log(`  4. aziz connect github ${name} --pat ghp_...`);
      console.log(`  5. aziz deploy --local ${name}`);
    });

  return agent;
}
