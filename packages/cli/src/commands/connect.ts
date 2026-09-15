import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ACCOUNT_APP_PATTERN, CLAUDE_OAUTH_TOKEN } from '@aziz/agent-host';
import {
  accountTokenKey,
  GITHUB_APP_PRIVATE_KEY,
  GITHUB_PAT,
  MAIL_APP_PASSWORD,
  MAIL_PROVIDER_PRESETS,
  MAIL_USER,
  withClaudeConfigDir,
  withGitHubAccount,
  withMailAccount,
  type MailProvider,
} from '@aziz/core';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { checkIntegration, disconnectIntegration } from './integrations.js';

/** Thrown when a token doesn't match the expected prefix for its provider. */
export class InvalidTokenFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTokenFormatError';
  }
}

function assertSlackBotToken(token: string): void {
  if (!token.startsWith('xoxb-')) {
    throw new InvalidTokenFormatError('jeton bot Slack invalide : doit commencer par "xoxb-"');
  }
}

function assertSlackAppToken(token: string): void {
  if (!token.startsWith('xapp-')) {
    throw new InvalidTokenFormatError('jeton app Slack invalide : doit commencer par "xapp-"');
  }
}

/**
 * Validate and store an agent's Slack tokens in its vault -- the exact
 * mutation `aziz connect slack` performs, extracted so the dashboard's
 * `POST /api/admin/slack` (packages/cli/src/admin-actions.ts) goes through
 * the SAME path rather than a second, divergent one. Never logs the tokens.
 *
 * @throws {InvalidTokenFormatError} when either token has the wrong prefix.
 */
export async function connectSlackTokens(
  azizHome: string,
  name: string,
  botToken: string,
  appToken: string,
): Promise<void> {
  assertSlackBotToken(botToken);
  assertSlackAppToken(appToken);
  const paths = agentPaths(azizHome, name);
  const vault = await loadAgentVault(paths);
  await vault.set('SLACK_BOT_TOKEN', botToken);
  await vault.set('SLACK_APP_TOKEN', appToken);
}

/**
 * Store an agent's mailbox credentials and record where to dial -- the exact
 * mutation `aziz connect mail` performs, extracted so the dashboard's
 * `POST /api/admin/integrations/mail` goes through the SAME path rather than a
 * second, divergent one. Never logs the password.
 *
 * Two writes, in this order:
 *
 * 1. `agent.yaml`'s `mail:` section, through the schema (endpoints resolved
 *    from the provider preset and written out in full, so what an operator
 *    reads is what the host will dial);
 * 2. the vault: `MAIL_USER` and `MAIL_APP_PASSWORD`.
 *
 * `agent.yaml` first, and validated: a vault holding a credential the
 * configuration cannot describe is a dead secret -- the same rule
 * {@link connectGithubPat} follows.
 *
 * @param allowSenders Replaces `mail.allow_senders` when given. Omit it on a
 *   re-connect (a rotated application password) so an operator's narrowed list
 *   survives.
 */
export async function connectMailAccount(
  azizHome: string,
  name: string,
  input: {
    provider: MailProvider;
    address: string;
    appPassword: string;
    /** IMAP/SMTP login; defaults to the address, which is what all three providers use. */
    user?: string | undefined;
    allowSenders?: readonly string[] | undefined;
    /** Required for `provider: custom`, which has no preset. */
    imap?: { host: string; port: number; tls: boolean } | undefined;
    smtp?: { host: string; port: number; starttls: boolean } | undefined;
  },
): Promise<void> {
  if (input.appPassword.trim() === '') {
    throw new InvalidTokenFormatError(
      "mot de passe d'application vide : generez-en un dans les reglages de securite du fournisseur",
    );
  }
  const preset = input.provider === 'custom' ? undefined : MAIL_PROVIDER_PRESETS[input.provider];
  const imap = input.imap ?? preset?.imap;
  const smtp = input.smtp ?? preset?.smtp;
  if (imap === undefined || smtp === undefined) {
    throw new Error(
      '--provider custom exige les coordonnees IMAP et SMTP : renseignez la section mail: ' +
        'de agent.yaml (imap.host/port/tls, smtp.host/port/starttls) avant de connecter la boite',
    );
  }

  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const updated = withMailAccount(await readFile(paths.agentYaml, 'utf8'), {
    provider: input.provider,
    address: input.address,
    imap,
    smtp,
    ...(input.allowSenders === undefined ? {} : { allowSenders: input.allowSenders }),
  });

  const vault = await loadAgentVault(paths);
  await vault.set(MAIL_USER, input.user ?? input.address);
  await vault.set(MAIL_APP_PASSWORD, input.appPassword);
  await writeFile(paths.agentYaml, updated, { mode: 0o600 });
}

/**
 * The token prefixes GitHub itself mints for a user credential:
 *
 * - `ghp_` — classic personal access token;
 * - `github_pat_` — fine-grained personal access token;
 * - `gho_` — OAuth user token, which is what `gh auth login` stores and what
 *   `gh auth token` hands back. Refusing it meant the operator's OWN, already
 *   authenticated credential was the one shape `aziz connect github` would not
 *   take — found by the phase-5 demo, which is specified to pass exactly that.
 *
 * Installation tokens (`ghs_`) are deliberately absent: they expire in an hour
 * and belong to `--app`, which renews them, not to a vault that would keep a
 * dead secret.
 */
const GITHUB_PAT_PREFIXES = ['ghp_', 'github_pat_', 'gho_'] as const;

function assertGithubPat(token: string): void {
  if (!GITHUB_PAT_PREFIXES.some((prefix) => token.startsWith(prefix))) {
    throw new InvalidTokenFormatError(
      `PAT GitHub invalide : doit commencer par ${GITHUB_PAT_PREFIXES.map((p) => `"${p}"`).join(', ')}`,
    );
  }
}

/**
 * A GitHub App private key is a PEM file downloaded from the app's settings
 * page. GitHub issues PKCS#1 (`BEGIN RSA PRIVATE KEY`); a key converted to
 * PKCS#8 (`BEGIN PRIVATE KEY`) works just as well with `@octokit/auth-app`,
 * so both headers are accepted and nothing else is.
 */
function assertGithubAppPrivateKey(pem: string): void {
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem)) {
    throw new InvalidTokenFormatError(
      'cle privee GitHub App invalide : le fichier doit contenir "-----BEGIN RSA PRIVATE KEY-----" ' +
        '(ou "-----BEGIN PRIVATE KEY-----") ; telechargez le .pem depuis les reglages de la GitHub App',
    );
  }
}

/** `claude setup-token` mints subscription OAuth tokens prefixed `sk-ant-oat`. */
function assertClaudeOauthToken(token: string): void {
  if (!token.startsWith('sk-ant-oat')) {
    throw new InvalidTokenFormatError(
      'jeton OAuth Claude invalide : doit commencer par "sk-ant-oat" (obtenu via `claude setup-token`)',
    );
  }
}

/**
 * Validate and store an agent's GitHub PAT in its vault, and record
 * `accounts.github.kind: pat` in `agent.yaml` -- the exact mutation
 * `aziz connect github --pat` performs, extracted so the dashboard's
 * `POST /api/admin/integrations/github` (`packages/cli/src/commands/integrations.ts`)
 * goes through the SAME path rather than a second, divergent one. Never
 * logs the token.
 *
 * @throws {InvalidTokenFormatError} when `pat` doesn't match a GitHub PAT prefix.
 */
export async function connectGithubPat(azizHome: string, name: string, pat: string): Promise<void> {
  assertGithubPat(pat);
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const updated = withGitHubAccount(await readFile(paths.agentYaml, 'utf8'), { kind: 'pat' });
  const vault = await loadAgentVault(paths);
  await vault.set(GITHUB_PAT, pat);
  await writeFile(paths.agentYaml, updated, { mode: 0o600 });
}

interface SlackConnectOptions {
  botToken?: string;
  botTokenFile?: string;
  appToken?: string;
  appTokenFile?: string;
}

interface GithubConnectOptions {
  pat?: string;
  patFile?: string;
  app?: boolean;
  appId?: string;
  installationId?: string;
  privateKey?: string;
}

interface AccountConnectOptions {
  token?: string;
  tokenFile?: string;
}

interface MailConnectOptions {
  provider: string;
  address: string;
  appPassword?: string;
  appPasswordFile?: string;
  user?: string;
  allowSender?: string[];
}

interface ClaudeConnectOptions {
  configDir?: string;
  oauthToken?: string;
  oauthTokenFile?: string;
}

/**
 * Read stdin to EOF. Used by the `-` form of every `--*-file` option: the
 * secret then never exists as a filesystem path either, only as a pipe
 * (`printf %s "$TOKEN" | aziz connect ... --oauth-token-file -`).
 */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Resolve one secret from its two accepted forms.
 *
 * `--<flag> <value>` puts the secret in `argv`, where it is readable by any
 * local user through `ps`/`/proc/<pid>/cmdline` and ends up in the shell
 * history. It is kept for compatibility and interactive convenience, but it
 * warns; `--<flag>-file <path>` (or `-` for stdin) is the supported way.
 *
 * The value is trimmed: a `$(...)`-captured token or a here-doc file almost
 * always carries a trailing newline, and a token with a stray `\n` fails at
 * the far end of the system with an opaque 401.
 */
async function resolveSecret(
  flag: string,
  inline: string | undefined,
  file: string | undefined,
): Promise<string | undefined> {
  if (inline !== undefined && file !== undefined) {
    throw new Error(`--${flag} et --${flag}-file sont exclusifs : choisissez l'un des deux`);
  }
  if (file !== undefined) {
    const raw = file === '-' ? await readStdin() : await readFile(file, 'utf8');
    const value = raw.trim();
    if (value === '') {
      throw new Error(
        `--${flag}-file ${file === '-' ? '(stdin)' : file} : aucune valeur lue (fichier vide ?)`,
      );
    }
    return value;
  }
  if (inline === undefined) return undefined;
  console.warn(
    `Avertissement : --${flag} expose le secret dans argv (visible via \`ps\` et ` +
      `enregistre dans l'historique du shell). Preferez --${flag}-file <chemin> ` +
      `ou --${flag}-file - pour le lire sur stdin.`,
  );
  return inline.trim();
}

/**
 * Register `aziz connect slack|github|account|claude <name>`.
 *
 * `slack`, `github` and `account` store a secret in the agent's vault.
 * `slack`/`github` write the agent's own INFRASTRUCTURE credentials under
 * their historical key names; `account` writes a third-party account's token
 * under `ACCOUNT_<APP>_TOKEN`, the only namespace `DirectVaultBroker` reports
 * as a connected account (phase 4 review, major 11). Existing keys are never
 * renamed.
 *
 * `claude` stores no secret at all: the subscription login lives in a
 * `CLAUDE_CONFIG_DIR` that only an interactive `claude /login` can populate,
 * so the command prepares the directory, records it in `agent.yaml`, and
 * prints the command the human has to run.
 */
export function registerConnectCommand(program: Command): void {
  const connect = program
    .command('connect')
    .description(
      'Connecter un compte externe a un agent (jetons stockes dans son coffre age, jamais en clair)',
    );

  connect
    .command('slack')
    .description("Stocker les jetons Slack de l'agent dans son coffre")
    .argument('<name>', "nom de l'agent")
    .option('--bot-token <token>', 'jeton bot Slack (xoxb-...) — deconseille : visible dans `ps`')
    .option('--bot-token-file <path>', 'fichier contenant le jeton bot Slack ("-" = stdin)')
    .option(
      '--app-token <token>',
      'jeton app Slack Socket Mode (xapp-...) — deconseille : visible dans `ps`',
    )
    .option('--app-token-file <path>', 'fichier contenant le jeton app Slack ("-" = stdin)')
    .action(async (name: string, options: SlackConnectOptions) => {
      // stdin can only be consumed once: two `-` would leave the second empty.
      if (options.botTokenFile === '-' && options.appTokenFile === '-') {
        throw new Error(
          'un seul secret peut etre lu sur stdin : utilisez "-" pour l un et un fichier pour l autre',
        );
      }
      const botToken = await resolveSecret('bot-token', options.botToken, options.botTokenFile);
      const appToken = await resolveSecret('app-token', options.appToken, options.appTokenFile);
      if (botToken === undefined) throw new Error('precisez --bot-token ou --bot-token-file');
      if (appToken === undefined) throw new Error('precisez --app-token ou --app-token-file');

      const azizHome = resolveAzizHome();
      await connectSlackTokens(azizHome, name, botToken, appToken);

      console.log(
        `Slack connecte pour "${name}" (SLACK_BOT_TOKEN, SLACK_APP_TOKEN stockes dans le coffre).`,
      );
    });

  connect
    .command('github')
    .description(
      "Donner a l'agent son identite GitHub : PAT (--pat) ou GitHub App dediee (--app). " +
        'Le secret va au coffre, agent.yaml ne garde que les coordonnees publiques.',
    )
    .argument('<name>', "nom de l'agent")
    .option(
      '--pat <token>',
      'personal access token GitHub (ghp_... ou github_pat_...) — deconseille : visible dans `ps`',
    )
    .option('--pat-file <path>', 'fichier contenant le PAT GitHub ("-" = stdin)')
    .option('--app', 'utiliser une GitHub App dediee (jetons d installation d 1 h, renouveles)')
    .option('--app-id <id>', 'App ID de la GitHub App (avec --app)')
    .option('--installation-id <id>', "Installation ID de l'app sur le compte cible (avec --app)")
    .option('--private-key <path>', 'chemin du fichier .pem telecharge depuis la GitHub App')
    .action(async (name: string, options: GithubConnectOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }

      if (options.app === true) {
        if (
          options.appId === undefined ||
          options.installationId === undefined ||
          options.privateKey === undefined
        ) {
          throw new Error('--app exige --app-id, --installation-id et --private-key <chemin .pem>');
        }
        const pem = await readFile(options.privateKey, 'utf8');
        assertGithubAppPrivateKey(pem);

        // agent.yaml first, and through the schema: a vault holding a key the
        // configuration cannot describe is a dead secret.
        const updated = withGitHubAccount(await readFile(paths.agentYaml, 'utf8'), {
          kind: 'app',
          appId: options.appId,
          installationId: options.installationId,
        });

        const vault = await loadAgentVault(paths);
        await vault.set(GITHUB_APP_PRIVATE_KEY, pem);
        await writeFile(paths.agentYaml, updated, { mode: 0o600 });

        console.log(
          `GitHub App connectee pour "${name}" (app ${options.appId}, installation ${options.installationId}).`,
        );
        console.log(
          `${GITHUB_APP_PRIVATE_KEY} stocke dans le coffre ; ${paths.agentYaml} mis a jour.`,
        );
        console.log(
          "Le jeton d'installation (1 h) est demande a chaque tour et injecte uniquement dans " +
            "l'environnement du process claude enfant — jamais dans l'env du conteneur.",
        );
        return;
      }

      const pat = await resolveSecret('pat', options.pat, options.patFile);
      if (pat === undefined) {
        throw new Error('precisez --pat <token> (ou --pat-file) ou --app avec ses trois options');
      }
      await connectGithubPat(azizHome, name, pat);

      console.log(`GitHub connecte pour "${name}" (${GITHUB_PAT} stocke dans le coffre).`);
    });

  connect
    .command('mail')
    .description(
      "Donner a l'agent sa propre boite mail (Gmail, Yahoo, Outlook.com) : le mot de passe " +
        "d'application va au coffre, agent.yaml ne garde que l'adresse et les serveurs.",
    )
    .argument('<name>', "nom de l'agent")
    .requiredOption('--provider <provider>', 'gmail, yahoo, outlook ou custom')
    .requiredOption('--address <address>', 'adresse de la boite (ex: leo@gmail.com)')
    .option(
      '--app-password <password>',
      "mot de passe d'application du fournisseur — deconseille : visible dans `ps`",
    )
    .option('--app-password-file <path>', "fichier contenant le mot de passe ('-' = stdin)")
    .option('--user <login>', 'login IMAP/SMTP si different de --address')
    .option(
      '--allow-sender <entry>',
      'expediteur autorise : adresse (a@b.c) ou domaine (@b.c). Repetable.',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .action(async (name: string, options: MailConnectOptions) => {
      const provider = options.provider;
      if (
        provider !== 'gmail' &&
        provider !== 'yahoo' &&
        provider !== 'outlook' &&
        provider !== 'custom'
      ) {
        throw new Error('--provider doit valoir gmail, yahoo, outlook ou custom');
      }
      const appPassword = await resolveSecret(
        'app-password',
        options.appPassword,
        options.appPasswordFile,
      );
      if (appPassword === undefined) {
        throw new Error('precisez --app-password ou --app-password-file');
      }

      const azizHome = resolveAzizHome();
      await connectMailAccount(azizHome, name, {
        provider,
        address: options.address,
        appPassword,
        ...(options.user === undefined ? {} : { user: options.user }),
        // An EMPTY repeated option means "leave the existing list alone": a
        // password rotation must not silently reopen a mailbox the operator
        // had narrowed to two addresses.
        ...(options.allowSender !== undefined && options.allowSender.length > 0
          ? { allowSenders: options.allowSender }
          : {}),
      });

      console.log(
        `Boite mail connectee pour "${name}" : ${options.address} (${provider}). ` +
          `${MAIL_USER} et ${MAIL_APP_PASSWORD} stockes dans le coffre.`,
      );
      console.log(
        'Verifiez la connexion reelle (IMAP + SMTP) avec : aziz connect check ' + `${name} mail`,
      );
      if (options.allowSender === undefined || options.allowSender.length === 0) {
        // Only when the operator gave none: `allow_senders` is fail-closed, so
        // an agent whose list is empty hears nobody at all — and saying that
        // to someone who just filled it in would read as a broken command.
        console.log(
          "Tant que mail.allow_senders est vide, l'agent n'ecoute personne : ajoutez-y les " +
            'adresses (ou @domaines) autorises a lui donner des ordres (--allow-sender).',
        );
      }
    });

  connect
    .command('account')
    .description(
      'Connecter un compte tiers generique a un agent : le jeton va au coffre sous ' +
        'ACCOUNT_<APP>_TOKEN. C est ce que repond `mcp__azizsk__account_request`.',
    )
    .argument('<name>', "nom de l'agent")
    .argument('<app>', "nom de l'application (minuscules, ex: notion, linear)")
    .option('--token <token>', 'jeton du service — deconseille : visible dans `ps`')
    .option('--token-file <path>', 'fichier contenant le jeton ("-" = stdin)')
    .action(async (name: string, app: string, options: AccountConnectOptions) => {
      // Same shape the host accepts in `account_request` (ACCOUNT_APP_PATTERN):
      // the value becomes a vault key, so it is validated, not trusted.
      if (!ACCOUNT_APP_PATTERN.test(app)) {
        throw new Error(
          `nom d application invalide : ${JSON.stringify(app)} (attendu ${String(ACCOUNT_APP_PATTERN)})`,
        );
      }
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }
      const token = await resolveSecret('token', options.token, options.tokenFile);
      if (token === undefined) throw new Error('precisez --token ou --token-file');

      const key = accountTokenKey(app);
      const vault = await loadAgentVault(paths);
      await vault.set(key, token);

      console.log(`Compte "${app}" connecte pour "${name}" (${key} stocke dans le coffre).`);
      console.log(
        'Ce prefixe ACCOUNT_ est ce qui distingue un compte tiers des identifiants d infrastructure ' +
          'de l agent (SLACK_*, GITHUB_*, CLAUDE_*), qui ne sont pas des comptes broker et restent ' +
          'inchanges.',
      );
    });

  connect
    .command('claude')
    .description(
      "Donner a l'agent son propre CLAUDE_CONFIG_DIR (login abonnement dedie). " +
        "Sans cette commande, l'agent herite du login de l'utilisateur qui lance son hote.",
    )
    .argument('<name>', "nom de l'agent")
    .option('--config-dir <path>', 'repertoire CLAUDE_CONFIG_DIR (defaut: <agent>/claude-config)')
    .option(
      '--oauth-token <token>',
      'jeton abonnement obtenu par `claude setup-token` (sk-ant-oat...), stocke au coffre — ' +
        'mode conteneur ; deconseille : visible dans `ps`',
    )
    .option(
      '--oauth-token-file <path>',
      'fichier contenant le jeton abonnement Claude ("-" = stdin)',
    )
    .action(async (name: string, options: ClaudeConnectOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }

      // Token path: there is nothing interactive left to do, so it does not
      // touch the config dir nor print the /login instructions.
      const oauthToken = await resolveSecret(
        'oauth-token',
        options.oauthToken,
        options.oauthTokenFile,
      );
      if (oauthToken !== undefined) {
        assertClaudeOauthToken(oauthToken);
        const vault = await loadAgentVault(paths);
        await vault.set(CLAUDE_OAUTH_TOKEN, oauthToken);

        console.log(`Jeton Claude stocke pour "${name}" (${CLAUDE_OAUTH_TOKEN} dans le coffre).`);
        console.log(
          "Il est injecte comme CLAUDE_CODE_OAUTH_TOKEN dans l'environnement du process claude " +
            "enfant, a chaque tour — jamais dans l'env du conteneur, jamais journalise.",
        );
        return;
      }

      const configDir = options.configDir ?? join(paths.root, 'claude-config');
      // `recursive: true` only applies the mode to directories it creates, so
      // force it: this directory ends up holding the agent's OAuth state.
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await chmod(configDir, 0o700);

      // Rewrites the document in place (comments preserved) and re-validates
      // it before it is written back.
      const updated = withClaudeConfigDir(await readFile(paths.agentYaml, 'utf8'), configDir);
      await writeFile(paths.agentYaml, updated, { mode: 0o600 });

      console.log(`Compte Claude dedie pour "${name}" : ${configDir} (0700).`);
      console.log(`accounts.claude.config_dir ecrit dans ${paths.agentYaml}.`);
      console.log('');
      // A `/login` is an interactive OAuth flow in a terminal: no command can
      // perform it on the human's behalf, so we print the exact one to run.
      console.log('Il reste UNE etape manuelle : le login est interactif.');
      console.log('Lancez exactement :');
      console.log('');
      console.log(`  CLAUDE_CONFIG_DIR=${configDir} claude /login`);
      console.log('');
      console.log(
        'Tant que ce login n\'est pas fait, l\'agent repondra "Not logged in". ' +
          'Pour revenir au login herite, supprimez le bloc accounts.claude de agent.yaml.',
      );
    });

  connect
    .command('check')
    .description(
      'Verifier une integration en direct (ping reel vers le fournisseur : API GitHub, ' +
        'auth.test Slack, login IMAP + SMTP pour le mail), et enregistrer le resultat dans ' +
        'state/integrations-status.json',
    )
    .argument('<name>', "nom de l'agent")
    .argument('<kind>', 'github, slack ou mail')
    .action(async (name: string, kind: string) => {
      if (kind !== 'github' && kind !== 'slack' && kind !== 'mail') {
        throw new Error('kind doit valoir "github", "slack" ou "mail"');
      }
      const azizHome = resolveAzizHome();
      const result = await checkIntegration(azizHome, name, kind);
      console.log(
        `${kind} pour "${name}" : ${result.ok ? 'OK' : 'ECHEC'} -- ${result.detail} (${result.at})`,
      );
    });

  connect
    .command('remove')
    .description("Retirer les identifiants d'une integration du coffre de l'agent")
    .argument('<name>', "nom de l'agent")
    .argument('<kind>', 'github, slack ou mail')
    .action(async (name: string, kind: string) => {
      if (kind !== 'github' && kind !== 'slack' && kind !== 'mail') {
        throw new Error('kind doit valoir "github", "slack" ou "mail"');
      }
      const azizHome = resolveAzizHome();
      await disconnectIntegration(azizHome, name, kind);
      console.log(`${kind} deconnecte pour "${name}".`);
    });
}
