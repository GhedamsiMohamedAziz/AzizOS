/**
 * Company: goals, projects, tasks, their notes, dependencies and the weekly report.
 *
 * One domain of the real `AdminActions` (ADR-0019, plan M4): the method
 * bodies are those of the former single `admin-actions.ts`, unchanged, and
 * `buildAdminActions` (`./index.ts`) composes every domain into the object
 * the dashboard is given.
 */

import type { Company, TaskStatus } from '@aziz/company';

import type {
  AdminActions,
  AdminAddTaskNoteParams,
  AdminAddTaskNoteResult,
  AdminAssignTaskParams,
  AdminAssignTaskResult,
  AdminCancelParams,
  AdminCompanyMutationResult,
  AdminCreateGoalParams,
  AdminCreateGoalResult,
  AdminCreateProjectParams,
  AdminCreateProjectResult,
  AdminCreateTaskParams,
  AdminCreateTaskResult,
  AdminReopenParams,
  AdminSetTaskPriorityParams,
  AdminSetTaskPriorityResult,
  AdminSetTaskStatusParams,
  AdminSetTaskStatusResult,
  AdminSetTaskDueParams,
  AdminTaskDependencyParams,
  AdminTaskDependencyView,
  AdminTaskDetailResult,
  AdminUpdateGoalParams,
  AdminUpdateProjectParams,
  AdminUpdateTaskParams,
  AdminWeeklyReportResult,
} from '@aziz/web';
import { listAgentNames } from '@aziz/web';

import { buildWeeklyReport } from '../commands/report.js';
import { humanActor, openCompany } from '../company-store.js';
import { errorMessage } from './shared.js';

/**
 * One dependency edge, resolved to what the sheet renders: the other task's
 * title, its status, and whether it is still holding things up. A task id that
 * no longer resolves (never possible through the API, but the row is a foreign
 * key the database itself enforces, not an invariant this function may assume)
 * degrades to its id rather than throwing on the whole detail read.
 */
function dependencyView(company: Company, taskId: string): AdminTaskDependencyView {
  const task = company.getTask(taskId);
  return {
    taskId,
    title: task?.title ?? taskId,
    status: task?.status ?? 'inconnue',
    pending: task === null || (task.status !== 'done' && task.status !== 'cancelled'),
  };
}

export function companyActions(
  azizHome: string,
): Pick<
  AdminActions,
  | 'createGoal'
  | 'createProject'
  | 'createTask'
  | 'setTaskStatus'
  | 'assignTask'
  | 'setTaskPriority'
  | 'setTaskDueAt'
  | 'blockTask'
  | 'unblockTask'
  | 'weeklyReport'
  | 'addTaskNote'
  | 'getTask'
  | 'updateGoal'
  | 'updateProject'
  | 'updateTask'
  | 'cancelGoal'
  | 'cancelProject'
  | 'cancelTask'
  | 'reopenGoal'
  | 'reopenProject'
  | 'reopenTask'
> {
  return {
    /**
     * Exactly `aziz goal add`'s path (`commands/company.ts`): open
     * `Company`, one mutation, close. The dashboard operator always acts as
     * {@link humanActor} -- an agent never plans its own work (revision 2, §2).
     */
    async createGoal(params: AdminCreateGoalParams): Promise<AdminCreateGoalResult> {
      const company = await openCompany(azizHome);
      try {
        const goal = await company.createGoal(humanActor(), {
          title: params.title,
          why: params.why ?? '',
        });
        return { ok: true, id: goal.id };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz project add`'s path. */

    async createProject(params: AdminCreateProjectParams): Promise<AdminCreateProjectResult> {
      const company = await openCompany(azizHome);
      try {
        const project = await company.createProject(humanActor(), {
          goalId: params.goalId,
          title: params.title,
        });
        return { ok: true, id: project.id };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task add`'s path. */

    async createTask(params: AdminCreateTaskParams): Promise<AdminCreateTaskResult> {
      const company = await openCompany(azizHome);
      try {
        const task = await company.createTask(humanActor(), {
          projectId: params.projectId,
          title: params.title,
          assignee: params.assignee ?? null,
          ...(params.priority !== undefined ? { priority: params.priority } : {}),
          ...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
        });
        return { ok: true, id: task.id };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz task status`'s path -- the real transition, CAS-guarded
     * by `Company.updateTaskStatus`. `status` in the result is ALWAYS the
     * task's current status once the call returns, success or failure, so a
     * caller never has to re-fetch to show what actually happened.
     */
    async setTaskStatus(params: AdminSetTaskStatusParams): Promise<AdminSetTaskStatusResult> {
      const company = await openCompany(azizHome);
      try {
        const updated = await company.updateTaskStatus(
          humanActor(),
          params.taskId,
          params.status as TaskStatus,
        );
        return { ok: true, status: updated.status };
      } catch (error) {
        const current = company.getTask(params.taskId);
        const result: AdminSetTaskStatusResult = { ok: false, error: errorMessage(error) };
        if (current !== null) result.status = current.status;
        return result;
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz task assign`'s path, guarded first by an on-disk check:
     * `agent` must exist under `$AZIZ_HOME/agents`, otherwise the dashboard
     * could point a task at a name nothing will ever pick up.
     */
    async assignTask(params: AdminAssignTaskParams): Promise<AdminAssignTaskResult> {
      const names = await listAgentNames(azizHome);
      if (!names.includes(params.agent)) {
        return {
          ok: false,
          error: `agent "${params.agent}" introuvable sous $AZIZ_HOME/agents`,
        };
      }
      const company = await openCompany(azizHome);
      try {
        await company.assignTask(humanActor(), params.taskId, params.agent);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** `Company.setTaskPriority` -- humans only, same as `assignTask`. */

    async setTaskPriority(params: AdminSetTaskPriorityParams): Promise<AdminSetTaskPriorityResult> {
      const company = await openCompany(azizHome);
      try {
        await company.setTaskPriority(humanActor(), params.taskId, params.priority);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task due`'s path -- `null` clears the deadline. */

    async setTaskDueAt(params: AdminSetTaskDueParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.setTaskDueAt(humanActor(), params.taskId, params.dueAt);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz task block`'s path. A cycle is refused by `Company` itself
     * and comes back as a business `{ ok: false, error }`, not a 500: the
     * operator asked for something the graph cannot hold, and the reason the
     * engine produced is the reason to show them.
     */
    async blockTask(params: AdminTaskDependencyParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.blockTask(humanActor(), params.taskId, params.blockedBy);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task unblock`'s path. */

    async unblockTask(params: AdminTaskDependencyParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.unblockTask(humanActor(), params.taskId, params.blockedBy);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz report weekly --json`'s path -- the SAME aggregation the
     * workflow's `command` step runs, so the dashboard's card and the Friday
     * mail can never disagree about the week.
     */
    async weeklyReport(): Promise<AdminWeeklyReportResult> {
      return buildWeeklyReport(azizHome, new Date());
    },

    /** Exactly `aziz task status --note`'s note-only sibling: `Company.addTaskNote`. */

    async addTaskNote(params: AdminAddTaskNoteParams): Promise<AdminAddTaskNoteResult> {
      const company = await openCompany(azizHome);
      try {
        await company.addTaskNote(humanActor(), params.taskId, params.note);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz task show`'s path: full ancestry (goal.why + project
     * title) plus every note, oldest first. Throws (never caught here) when
     * the task does not exist -- `dashboard-server.ts`'s handler turns that
     * into a clean 404, same as `getAgentConfig`.
     */
    async getTask(taskId: string): Promise<AdminTaskDetailResult> {
      const company = await openCompany(azizHome);
      try {
        const ancestry = company.taskAncestry(taskId);
        const notes = company.listTaskNotes(taskId);
        const t = ancestry.task;
        return {
          task: {
            id: t.id,
            projectId: t.project_id,
            title: t.title,
            description: t.description,
            assignee: t.assignee,
            status: t.status,
            priority: t.priority,
            createdBy: t.created_by,
            createdAt: t.created_at,
            updatedAt: t.updated_at,
            dueAt: t.due_at,
            overdueAt: t.overdue_at,
          },
          ancestry: { goal: ancestry.goal, project: ancestry.project },
          notes: notes.map((n) => ({ id: n.id, author: n.author, note: n.note, ts: n.ts })),
          blockedBy: company.listTaskDependencies(taskId).map((id) => dependencyView(company, id)),
          blocks: company.listTaskDependents(taskId).map((id) => dependencyView(company, id)),
        };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz goal edit`'s path. */

    async updateGoal(params: AdminUpdateGoalParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.updateGoal(humanActor(), params.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.why !== undefined ? { why: params.why } : {}),
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz project edit`'s path. */

    async updateProject(params: AdminUpdateProjectParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.updateProject(humanActor(), params.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task edit`'s path. */

    async updateTask(params: AdminUpdateTaskParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.updateTask(humanActor(), params.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.description !== undefined ? { description: params.description } : {}),
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /**
     * Exactly `aziz goal cancel`'s path -- the product's only "delete":
     * `Company.cancelGoal` moves the goal to the terminal `cancelled` status
     * and cascades to its open projects and tasks. No route ever removes a row.
     */
    async cancelGoal(params: AdminCancelParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.cancelGoal(humanActor(), params.id, params.reason);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz project cancel`'s path -- cascades to the project's open tasks. */

    async cancelProject(params: AdminCancelParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.cancelProject(humanActor(), params.id, params.reason);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task cancel`'s path. */

    async cancelTask(params: AdminCancelParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.cancelTask(humanActor(), params.id, params.reason);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz goal reopen`'s path. */

    async reopenGoal(params: AdminReopenParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.reopenGoal(humanActor(), params.id);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz project reopen`'s path. */

    async reopenProject(params: AdminReopenParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.reopenProject(humanActor(), params.id);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },

    /** Exactly `aziz task reopen`'s path. */

    async reopenTask(params: AdminReopenParams): Promise<AdminCompanyMutationResult> {
      const company = await openCompany(azizHome);
      try {
        await company.reopenTask(humanActor(), params.id);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      } finally {
        company.close();
      }
    },
  };
}
