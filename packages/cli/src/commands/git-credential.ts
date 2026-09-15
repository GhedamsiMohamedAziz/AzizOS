/**
 * `aziz git-credential <name>` — the git credential helper AZIZ installs in
 * every agent's `GIT_CONFIG_GLOBAL`.
 *
 * This is not an operator command. It is invoked by `git` itself, inside the
 * agent's own session, through the `credential.helper` line that
 * `agent-host`'s `github-identity.ts` writes into `state/gitconfig`:
 *
 * ```
 * [credential]
 * 	helper =
 * 	helper = "!'/usr/local/bin/node' '/…/cli/dist/main.js' git-credential 'leo' --home '/…/.aziz'"
 * ```
 *
 * It exists so an agent can push and open PRs **as itself**: the credential
 * comes from that agent's age vault and from nowhere else. Before this
 * existed, `git` fell through to `~/.gitconfig` and the machine's keychain,
 * so an agent with no identity of its own committed under the operator's
 * name — the "agents use the machine's gh credentials" gap.
 *
 * Three properties, all enforced in `serveGitCredential`:
 *
 * - **read-only**: `store` and `erase` are accepted and do nothing. Only
 *   `aziz connect github` writes the vault.
 * - **GitHub only**: an `https://` request for any other host gets an empty
 *   answer, so a remote the agent was talked into adding cannot harvest the
 *   token.
 * - **audited, never leaked**: `git.credential.served` is journaled with the
 *   host and the outcome, DANS la chaîne d'audit de l'agent et nulle part
 *   ailleurs. Le jeton n'est jamais imprimé ailleurs que sur stdout, pour git.
 *
 * The output goes to stdout in git's own `key=value` format; an empty stdout
 * means "no credential", which is exactly the fail-closed answer for an agent
 * whose vault holds nothing.
 */

import { parseAgentConfig } from '@aziz/core';
import { serveGitCredential } from '@aziz/agent-host';
import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { sendAgentFrame } from '../workflows/host-client.js';

interface GitCredentialOptions {
  home?: string;
}

/** Read stdin to EOF — git writes the request block and closes. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Run one helper invocation and return what git must read on stdout.
 *
 * Exported so the whole path (vault → journal → credential block) is testable
 * against a real agent directory without spawning `git`.
 *
 * @param azizHome `$AZIZ_HOME` the agent lives under.
 * @param name The agent whose vault is consulted.
 * @param operation git's operation argument: `get`, `store` or `erase`.
 * @param input The `key=value` block git wrote on stdin.
 */
export async function runGitCredentialHelper(
  azizHome: string,
  name: string,
  operation: string,
  input: string,
): Promise<string> {
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    // An unknown agent is not an error worth a stack trace in the middle of a
    // `git push`: it is simply "no credential", like every other refusal.
    return '';
  }
  const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  const vault = await loadAgentVault(paths);

  return serveGitCredential({
    operation,
    input,
    vault,
    config,
    onServed: async (detail) => {
      // L'hôte, et lui seul, écrit. Ce helper tourne dans SON propre processus,
      // lancé par `git` au milieu d'un tour ; la chaîne HMAC de l'agent n'admet
      // qu'un écrivain, et un second y ajoutant une ligne fait repartir la tête
      // (le `prevHash` de la ligne suivante devient périmé, `journal.verify()`
      // casse — constaté sur la suite token-fd, 2026-09-10). La correction
      // précédente contournait le problème avec un sidecar NDJSON, c'est-à-dire
      // un second format d'audit à côté de la chaîne. Ici la responsabilité est
      // renversée : le helper DÉCRIT ce qu'il a fait, l'hôte l'INSCRIT.
      //
      // L'hôte et le sujet sont le même agent, donc la trame part sur son
      // socket avec le jeton OPÉRATEUR (`state/operator.token`) — jamais
      // `state/host.token`, qui est la moitié modèle et qui, lui, voyage dans
      // l'environnement du processus `claude`.
      const sent = await sendAgentFrame(
        azizHome,
        name,
        {
          kind: 'audit_note',
          type: 'git.credential.served',
          data: { served: detail.served, host: detail.host, reason: detail.reason, operation },
        },
        // Court : ce helper bloque un `git push`. Une piste d'audit ne vaut pas
        // de faire attendre l'opération qu'elle observe.
        GIT_CREDENTIAL_FRAME_TIMEOUT_MS,
      );
      if (!sent.ok) {
        // Hôte absent : l'événement est PERDU, et il est dit qu'il l'est.
        //
        // Ce cas n'est pas l'agent au travail : c'est un humain qui lance
        // `aziz connect check` ou un `git` à la main, hors session. Il n'y a
        // alors aucune action d'agent à auditer, et rien ne justifie de faire
        // échouer la commande ni d'ouvrir un second journal pour la consigner.
        // La ligne stderr rend la perte visible plutôt que silencieuse.
        process.stderr.write('git-credential: hôte absent, non journalisé\n');
      }
    },
  });
}

/** Plafond d'attente de la trame d'audit : un `git push` attend derrière. */
const GIT_CREDENTIAL_FRAME_TIMEOUT_MS = 5_000;

/** Register `aziz git-credential <name>`. */
export function registerGitCredentialCommand(program: Command): void {
  program
    .command('git-credential')
    .description(
      "Helper de credential git de l'agent (invoque par git, pas par un humain) : rend le " +
        "jeton GitHub du coffre de l'agent, uniquement pour github.com, en lecture seule.",
    )
    .argument('<name>', "nom de l'agent")
    .argument('[operation]', 'get, store ou erase (git le fournit)', 'get')
    .option('--home <path>', "$AZIZ_HOME de l'agent (par defaut : $AZIZ_HOME du process)")
    .action(async (name: string, operation: string, options: GitCredentialOptions) => {
      const azizHome =
        options.home !== undefined && options.home.trim() !== '' ? options.home : resolveAzizHome();
      const output = await runGitCredentialHelper(azizHome, name, operation, await readStdin());
      if (output !== '') {
        process.stdout.write(output);
      }
    });
}
