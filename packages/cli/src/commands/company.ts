/**
 * `aziz goal|project|task|member` -- the "company OS" work breakdown (phase
 * 3, lot F). Thin CLI over `@aziz/company`'s `Company`: every command opens
 * it, does exactly one mutation or query, and closes it again.
 *
 * All of these act as a human ({@link humanActor}) -- an agent never plans
 * its own work (revision 2, §2).
 */

import type { Command } from 'commander';

import type { TaskStatus } from '@aziz/company';

import { humanActor, openCompany } from '../company-store.js';
import { resolveAzizHome } from '../home.js';

/** Pad `value` to `width` columns (never truncates -- alignment, not layout). */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

interface TaskAddOptions {
  project: string;
  description?: string;
  priority?: string;
  assign?: string;
  due?: string;
}

interface TaskBlockOptions {
  by: string;
}

interface TaskStatusOptions {
  note?: string;
}

interface TaskListOptions {
  agent?: string;
  status?: string;
}

interface GoalEditOptions {
  title?: string;
  why?: string;
}

interface ProjectEditOptions {
  title?: string;
}

interface TaskEditOptions {
  title?: string;
  description?: string;
}

interface CancelOptions {
  reason?: string;
}

interface MemberAddOptions {
  role: string;
  kind: 'agent' | 'human';
  manager?: string;
}

/** Register `aziz goal`, `aziz project`, `aziz task` and `aziz member`. */
export function registerCompanyCommands(program: Command): void {
  registerGoalCommands(program);
  registerProjectCommands(program);
  registerTaskCommands(program);
  registerMemberCommands(program);
}

function registerGoalCommands(program: Command): void {
  const goal = program.command('goal').description('Gerer les objectifs de la company');

  goal
    .command('add')
    .description('Creer un objectif')
    .argument('<title>', "titre de l'objectif")
    .requiredOption('--why <why>', 'pourquoi cet objectif existe -- ce que voit toute tache fille')
    .action(async (title: string, options: { why: string }) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const created = await company.createGoal(humanActor(), { title, why: options.why });
        console.log(`Objectif cree : ${created.id}`);
        console.log(`  titre : ${created.title}`);
        console.log(`  why   : ${created.why}`);
      } finally {
        company.close();
      }
    });

  goal
    .command('list')
    .description('Lister les objectifs')
    .action(async () => {
      const company = await openCompany(resolveAzizHome());
      try {
        const goals = company.listGoals();
        if (goals.length === 0) {
          console.log('Aucun objectif. Utilisez "aziz goal add <titre> --why <pourquoi>".');
          return;
        }
        for (const g of goals) {
          console.log(`${col(g.id, 20)}${col(g.status, 11)}${g.title}`);
          console.log(`${' '.repeat(31)}why: ${g.why}`);
        }
      } finally {
        company.close();
      }
    });

  goal
    .command('edit')
    .description("Modifier le titre et/ou le pourquoi d'un objectif")
    .argument('<goalId>', "id de l'objectif")
    .option('--title <title>', 'nouveau titre')
    .option('--why <why>', 'nouveau pourquoi')
    .action(async (goalId: string, options: GoalEditOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const updated = await company.updateGoal(humanActor(), goalId, {
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.why !== undefined ? { why: options.why } : {}),
        });
        console.log(`Objectif ${updated.id} mis a jour.`);
        console.log(`  titre : ${updated.title}`);
        console.log(`  why   : ${updated.why}`);
      } finally {
        company.close();
      }
    });

  goal
    .command('cancel')
    .description(
      'Annuler un objectif (statut terminal, aucun effacement) -- annule en cascade ses projets et taches ouverts',
    )
    .argument('<goalId>', "id de l'objectif")
    .option('--reason <reason>', "raison de l'annulation")
    .action(async (goalId: string, options: CancelOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const cancelled = await company.cancelGoal(humanActor(), goalId, options.reason);
        console.log(`Objectif ${cancelled.id} annule.`);
      } finally {
        company.close();
      }
    });

  goal
    .command('reopen')
    .description('Rouvrir un objectif annule (retour a "active")')
    .argument('<goalId>', "id de l'objectif")
    .action(async (goalId: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const reopened = await company.reopenGoal(humanActor(), goalId);
        console.log(`Objectif ${reopened.id} rouvert (statut ${reopened.status}).`);
      } finally {
        company.close();
      }
    });
}

function registerProjectCommands(program: Command): void {
  const project = program.command('project').description('Gerer les projets de la company');

  project
    .command('add')
    .description('Creer un projet sous un objectif existant')
    .argument('<title>', 'titre du projet')
    .requiredOption('--goal <goalId>', "id de l'objectif parent")
    .action(async (title: string, options: { goal: string }) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const created = await company.createProject(humanActor(), {
          goalId: options.goal,
          title,
        });
        console.log(`Projet cree : ${created.id}`);
        console.log(`  titre  : ${created.title}`);
        console.log(`  goal   : ${created.goal_id}`);
      } finally {
        company.close();
      }
    });

  project
    .command('list')
    .description('Lister les projets')
    .option('--goal <goalId>', 'filtrer par objectif')
    .action(async (options: { goal?: string }) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const projects = company.listProjects(
          options.goal !== undefined ? { goalId: options.goal } : undefined,
        );
        if (projects.length === 0) {
          console.log('Aucun projet. Utilisez "aziz project add <titre> --goal <goalId>".');
          return;
        }
        for (const p of projects) {
          console.log(`${col(p.id, 20)}${col(p.status, 11)}${col(p.goal_id, 20)}${p.title}`);
        }
      } finally {
        company.close();
      }
    });

  project
    .command('edit')
    .description("Modifier le titre d'un projet")
    .argument('<projectId>', 'id du projet')
    .requiredOption('--title <title>', 'nouveau titre')
    .action(async (projectId: string, options: ProjectEditOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const updated = await company.updateProject(humanActor(), projectId, {
          ...(options.title !== undefined ? { title: options.title } : {}),
        });
        console.log(`Projet ${updated.id} mis a jour.`);
        console.log(`  titre : ${updated.title}`);
      } finally {
        company.close();
      }
    });

  project
    .command('cancel')
    .description(
      'Annuler un projet (statut terminal, aucun effacement) -- annule en cascade ses taches ouvertes',
    )
    .argument('<projectId>', 'id du projet')
    .option('--reason <reason>', "raison de l'annulation")
    .action(async (projectId: string, options: CancelOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const cancelled = await company.cancelProject(humanActor(), projectId, options.reason);
        console.log(`Projet ${cancelled.id} annule.`);
      } finally {
        company.close();
      }
    });

  project
    .command('reopen')
    .description('Rouvrir un projet annule (retour a "active")')
    .argument('<projectId>', 'id du projet')
    .action(async (projectId: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const reopened = await company.reopenProject(humanActor(), projectId);
        console.log(`Projet ${reopened.id} rouvert (statut ${reopened.status}).`);
      } finally {
        company.close();
      }
    });
}

function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('Gerer les taches de la company');

  task
    .command('add')
    .description('Creer une tache sous un projet existant')
    .argument('<title>', 'titre de la tache')
    .requiredOption('--project <projectId>', 'id du projet parent')
    .option('--description <description>', 'description detaillee')
    .option('--priority <priority>', 'priorite entiere (defaut 0, plus grand = plus urgent)')
    .option('--assign <agent>', 'assigner immediatement a cet agent ou humain')
    .option('--due <date>', 'echeance ISO-8601 (ex. 2026-09-30 ou 2026-09-30T17:00:00+02:00)')
    .action(async (title: string, options: TaskAddOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const created = await company.createTask(humanActor(), {
          projectId: options.project,
          title,
          assignee: options.assign ?? null,
          ...(options.description !== undefined ? { description: options.description } : {}),
          ...(options.priority !== undefined
            ? { priority: Number.parseInt(options.priority, 10) }
            : {}),
          ...(options.due !== undefined ? { dueAt: options.due } : {}),
        });
        console.log(`Tache creee : ${created.id}`);
        console.log(`  titre    : ${created.title}`);
        console.log(`  projet   : ${created.project_id}`);
        console.log(`  assignee : ${created.assignee ?? '(aucune)'}`);
        console.log(`  priorite : ${String(created.priority)}`);
        console.log(`  echeance : ${created.due_at ?? '(aucune)'}`);
      } finally {
        company.close();
      }
    });

  task
    .command('due')
    .description("Fixer ou retirer l'echeance d'une tache")
    .argument('<taskId>', 'id de la tache')
    .argument('<date>', 'date ISO-8601, ou "none" pour retirer l\'echeance')
    .action(async (taskId: string, date: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        // "none" is the ONE magic value, and it is spelled out rather than
        // being an empty argument: `aziz task due <id> ""` would be a typo
        // that silently cleared a deadline.
        const updated = await company.setTaskDueAt(
          humanActor(),
          taskId,
          date === 'none' ? null : date,
        );
        console.log(
          updated.due_at === null
            ? `Tache ${updated.id} : echeance retiree.`
            : `Tache ${updated.id} : echeance ${updated.due_at}.`,
        );
      } finally {
        company.close();
      }
    });

  task
    .command('block')
    .description("Declarer que cette tache attend la fin d'une autre (DAG, cycles refuses)")
    .argument('<taskId>', 'id de la tache bloquee')
    .requiredOption('--by <taskId>', 'id de la tache attendue')
    .action(async (taskId: string, options: TaskBlockOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        await company.blockTask(humanActor(), taskId, options.by);
        const blocking = company.blockingTasks(taskId);
        console.log(`Tache ${taskId} bloquee par ${options.by}.`);
        console.log(
          blocking.length === 0
            ? '  plus aucune dependance en attente.'
            : `  en attente de : ${blocking.map((t) => `${t.id} (${t.status})`).join(', ')}`,
        );
      } finally {
        company.close();
      }
    });

  task
    .command('unblock')
    .description("Retirer une dependance declaree par 'aziz task block'")
    .argument('<taskId>', 'id de la tache bloquee')
    .requiredOption('--by <taskId>', 'id de la dependance a retirer')
    .action(async (taskId: string, options: TaskBlockOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const removed = await company.unblockTask(humanActor(), taskId, options.by);
        console.log(
          removed
            ? `Tache ${taskId} : dependance ${options.by} retiree.`
            : `Tache ${taskId} : aucune dependance ${options.by} declaree.`,
        );
      } finally {
        company.close();
      }
    });

  task
    .command('assign')
    .description('(Re)assigner une tache')
    .argument('<taskId>', 'id de la tache')
    .argument('<agent>', "nom de l'agent ou de l'humain")
    .action(async (taskId: string, agent: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const updated = await company.assignTask(humanActor(), taskId, agent);
        console.log(`Tache ${updated.id} assignee a ${agent}.`);
      } finally {
        company.close();
      }
    });

  task
    .command('status')
    .description('Faire avancer une tache dans le flux (backlog -> ready -> in_progress -> ...)')
    .argument('<taskId>', 'id de la tache')
    .argument('<status>', 'backlog | ready | in_progress | review | done | blocked')
    .option('--note <note>', 'note attachee a la transition')
    .action(async (taskId: string, status: string, options: TaskStatusOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        // The status vocabulary and the legal transitions belong to `Company`,
        // which rejects both an unknown value and an illegal move; repeating
        // either here would be a second source of truth that can drift.
        const updated = await company.updateTaskStatus(
          humanActor(),
          taskId,
          status as TaskStatus,
          options.note,
        );
        console.log(`Tache ${updated.id} : statut ${updated.status}.`);
      } finally {
        company.close();
      }
    });

  task
    .command('list')
    .description('Lister les taches')
    .option('--agent <agent>', 'filtrer par assignee')
    .option('--status <status>', 'filtrer par statut')
    .action(async (options: TaskListOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const tasks = company.listTasks({
          ...(options.agent !== undefined ? { assignee: options.agent } : {}),
          ...(options.status !== undefined ? { status: options.status as TaskStatus } : {}),
        });
        if (tasks.length === 0) {
          console.log('Aucune tache pour ces filtres.');
          return;
        }
        const nowIso = new Date().toISOString();
        for (const t of tasks) {
          const late = t.due_at !== null && t.due_at < nowIso;
          console.log(
            `${col(t.id, 20)}${col(t.status, 13)}${col(String(t.priority), 4)}${col(
              t.assignee ?? '(non assignee)',
              20,
            )}${col(t.due_at === null ? '-' : `${t.due_at.slice(0, 10)}${late ? ' !' : ''}`, 14)}${t.title}`,
          );
        }
      } finally {
        company.close();
      }
    });

  task
    .command('show')
    .description('Afficher une tache et son ascendance complete (goal.why -> project -> task)')
    .argument('<taskId>', 'id de la tache')
    .action(async (taskId: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const ancestry = company.taskAncestry(taskId);
        console.log(`Objectif : ${ancestry.goal.title}`);
        console.log(`  why    : ${ancestry.goal.why}`);
        console.log(`Projet   : ${ancestry.project.title}`);
        console.log(`Tache    : ${ancestry.task.title}`);
        console.log(`  id       : ${ancestry.task.id}`);
        console.log(`  statut   : ${ancestry.task.status}`);
        console.log(`  priorite : ${String(ancestry.task.priority)}`);
        console.log(`  assignee : ${ancestry.task.assignee ?? '(aucune)'}`);
        console.log(`  echeance : ${ancestry.task.due_at ?? '(aucune)'}`);
        console.log(`  description : ${ancestry.task.description || '(aucune)'}`);

        const dependencies = company.listTaskDependencies(taskId);
        if (dependencies.length > 0) {
          const pending = new Set(company.blockingTasks(taskId).map((t) => t.id));
          console.log('Dependances :');
          for (const id of dependencies) {
            const dep = company.getTask(id);
            console.log(
              `  ${col(id, 20)}${col(dep?.status ?? 'inconnue', 13)}` +
                `${pending.has(id) ? 'EN ATTENTE' : 'ok'}${dep !== null ? ` -- ${dep.title}` : ''}`,
            );
          }
        }

        const notes = company.listTaskNotes(taskId);
        if (notes.length > 0) {
          console.log('Notes :');
          for (const note of notes) {
            console.log(`  [${note.ts}] ${note.author} : ${note.note}`);
          }
        }
      } finally {
        company.close();
      }
    });

  task
    .command('edit')
    .description("Modifier le titre et/ou la description d'une tache")
    .argument('<taskId>', 'id de la tache')
    .option('--title <title>', 'nouveau titre')
    .option('--description <description>', 'nouvelle description')
    .action(async (taskId: string, options: TaskEditOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const updated = await company.updateTask(humanActor(), taskId, {
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.description !== undefined ? { description: options.description } : {}),
        });
        console.log(`Tache ${updated.id} mise a jour.`);
        console.log(`  titre       : ${updated.title}`);
        console.log(`  description : ${updated.description || '(aucune)'}`);
      } finally {
        company.close();
      }
    });

  task
    .command('cancel')
    .description('Annuler une tache (statut terminal, aucun effacement)')
    .argument('<taskId>', 'id de la tache')
    .option('--reason <reason>', "raison de l'annulation")
    .action(async (taskId: string, options: CancelOptions) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const cancelled = await company.cancelTask(humanActor(), taskId, options.reason);
        console.log(`Tache ${cancelled.id} annulee.`);
      } finally {
        company.close();
      }
    });

  task
    .command('reopen')
    .description('Rouvrir une tache annulee (retour a "backlog")')
    .argument('<taskId>', 'id de la tache')
    .action(async (taskId: string) => {
      const company = await openCompany(resolveAzizHome());
      try {
        const reopened = await company.reopenTask(humanActor(), taskId);
        console.log(`Tache ${reopened.id} rouverte (statut ${reopened.status}).`);
      } finally {
        company.close();
      }
    });
}

function registerMemberCommands(program: Command): void {
  const member = program.command('member').description("Gerer l'organigramme de la company");

  member
    .command('add')
    .description("Ajouter un membre a l'organigramme")
    .argument('<name>', 'nom (unique) du membre')
    .requiredOption('--role <role>', 'role du membre')
    .requiredOption('--kind <kind>', 'agent ou human')
    .option('--manager <manager>', 'nom du manager (doit deja exister)')
    .action(async (name: string, options: MemberAddOptions) => {
      if (options.kind !== 'agent' && options.kind !== 'human') {
        throw new Error(`--kind doit valoir "agent" ou "human", recu "${String(options.kind)}"`);
      }
      const company = await openCompany(resolveAzizHome());
      try {
        const created = await company.addMember(humanActor(), {
          name,
          role: options.role,
          kind: options.kind,
          manager: options.manager ?? null,
        });
        console.log(`Membre ajoute : ${created.name}`);
        console.log(`  role    : ${created.role}`);
        console.log(`  type    : ${created.kind}`);
        console.log(`  manager : ${created.manager ?? '(aucun)'}`);
      } finally {
        company.close();
      }
    });

  member
    .command('list')
    .description("Lister l'organigramme")
    .action(async () => {
      const company = await openCompany(resolveAzizHome());
      try {
        const members = company.listMembers();
        if (members.length === 0) {
          console.log('Aucun membre. Utilisez "aziz member add <name> --role --kind".');
          return;
        }
        for (const m of members) {
          console.log(
            `${col(m.name, 16)}${col(m.kind, 7)}${col(m.role, 20)}${m.manager ?? '(aucun)'}`,
          );
        }
      } finally {
        company.close();
      }
    });
}
