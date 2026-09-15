/**
 * `aziz users add|list|rotate|disable|enable|set-role` -- the humans who may
 * open the dashboard, and what each of them is allowed to do (lot
 * « Utilisateurs & rôles », ADR-0009).
 *
 * Every subcommand writes through `@aziz/core`'s `users.ts`, which is also
 * what the dashboard's own `/api/admin/users` routes call: one write path,
 * one last-admin guard, no divergence between the terminal and the browser.
 *
 * TOKEN PRINTING follows `dashboard.ts`'s rule exactly. A token is shown ONCE,
 * at creation or rotation, and the ready-to-paste `http://…/?token=…` URL is
 * printed only when stdout is an interactive TTY -- a launchd/service launch
 * redirects stdout to a log file, and a log file is not a secret store.
 */

import type { Command } from 'commander';

import {
  createDashboardUser,
  DASHBOARD_ROLES,
  isDashboardRole,
  listDashboardUsers,
  rotateDashboardUserToken,
  setDashboardUserDisabled,
  setDashboardUserRole,
  type DashboardRole,
  type DashboardUserMutation,
} from '@aziz/core';

import { resolveAzizHome } from '../home.js';

/** Default port `aziz dashboard` binds, used only to build the convenience URL. */
const DEFAULT_DASHBOARD_PORT = 4780;

interface AddOptions {
  role: string;
  email?: string;
}

/**
 * The one place a clear token is printed. Never journaled, never re-derivable:
 * a lost token is rotated, not recovered.
 */
function printToken(name: string, token: string): void {
  console.log(`Jeton de ${name} (affiche une seule fois) : ${token}`);
  if (process.stdout.isTTY) {
    console.log(
      `URL : http://127.0.0.1:${String(DEFAULT_DASHBOARD_PORT)}/?token=${token}` +
        ' (adaptez le port si le dashboard en utilise un autre)',
    );
  } else {
    console.log(
      'Sortie non interactive : URL complete non imprimee (un journal n est pas un coffre).',
    );
  }
}

/** Print a refusal and exit non-zero, the same shape the sibling commands use. */
function failIfRefused(result: DashboardUserMutation): asserts result is DashboardUserMutation {
  if (!result.ok) {
    throw new Error(result.error ?? 'echec');
  }
}

function parseRole(raw: string): DashboardRole {
  if (!isDashboardRole(raw)) {
    throw new Error(`role invalide : ${raw} (attendu : ${DASHBOARD_ROLES.join(', ')})`);
  }
  return raw;
}

export function registerUsersCommand(program: Command): void {
  const users = program
    .command('users')
    .description('Gerer les humains qui accedent au dashboard (jetons par utilisateur)');

  users
    .command('add <name>')
    .description('Creer un utilisateur et imprimer son jeton (une seule fois)')
    .option('--role <role>', `role : ${DASHBOARD_ROLES.join('|')}`, 'viewer')
    .option('--email <email>', 'courriel (facultatif, purement informatif)')
    .action(async (name: string, options: AddOptions) => {
      const role = parseRole(options.role);
      const result = await createDashboardUser(resolveAzizHome(), {
        name,
        email: options.email,
        role,
        // Created from a terminal: whoever holds the shell already holds
        // `$AZIZ_HOME`, which is exactly what `root` means here.
        createdBy: 'root',
      });
      failIfRefused(result);
      console.log(`Utilisateur "${name}" cree (${role}) -- id ${result.user!.id}`);
      printToken(name, result.token!);
    });

  users
    .command('list')
    .description('Lister les utilisateurs du dashboard (jamais les jetons)')
    .action(async () => {
      const list = await listDashboardUsers(resolveAzizHome());
      if (list.length === 0) {
        console.log(
          'Aucun utilisateur. Le jeton historique $AZIZ_HOME/dashboard.token reste valable (role admin).',
        );
        return;
      }
      for (const user of list) {
        const state = user.disabledAt === undefined ? 'actif' : `desactive ${user.disabledAt}`;
        const seen = user.lastSeenAt ?? 'jamais';
        console.log(
          `${user.id}  ${user.role.padEnd(8)}  ${user.name}` +
            `${user.email === undefined ? '' : ` <${user.email}>`}` +
            `  [${state}]  vu : ${seen}`,
        );
      }
    });

  users
    .command('rotate <id>')
    .description('Renouveler le jeton d un utilisateur (l ancien cesse immediatement)')
    .action(async (id: string) => {
      const result = await rotateDashboardUserToken(resolveAzizHome(), id);
      failIfRefused(result);
      console.log(`Jeton renouvele pour "${result.user!.name}" -- l ancien ne fonctionne plus.`);
      printToken(result.user!.name, result.token!);
    });

  users
    .command('disable <id>')
    .description('Desactiver un utilisateur (suppression douce : la ligne reste pour l audit)')
    .action(async (id: string) => {
      const result = await setDashboardUserDisabled(resolveAzizHome(), id, true);
      failIfRefused(result);
      console.log(`Utilisateur "${result.user!.name}" desactive.`);
    });

  users
    .command('enable <id>')
    .description('Reactiver un utilisateur desactive (son jeton redevient valable)')
    .action(async (id: string) => {
      const result = await setDashboardUserDisabled(resolveAzizHome(), id, false);
      failIfRefused(result);
      console.log(`Utilisateur "${result.user!.name}" reactive.`);
    });

  users
    .command('set-role <id> <role>')
    .description(`Changer le role d un utilisateur (${DASHBOARD_ROLES.join('|')})`)
    .action(async (id: string, rawRole: string) => {
      const role = parseRole(rawRole);
      const result = await setDashboardUserRole(resolveAzizHome(), id, role);
      failIfRefused(result);
      console.log(`Role de "${result.user!.name}" : ${role}.`);
    });
}
