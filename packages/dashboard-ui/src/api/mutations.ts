/**
 * Admin mutations: every write the dashboard can perform.
 *
 * TWO FAILURE SHAPES, ONE UX — the server is deliberately inconsistent about
 * status codes on admin routes: `deploy`, `stop`, `restart`, `createAgent`,
 * `connectSlack`, `resolveApproval` and `checkIntegration` answer **200 with
 * `ok: false`**, while every other route maps `ok: false` to a 400. So the
 * rule here is: never branch on the HTTP status, always branch on `ok`.
 * {@link adminMutation} does exactly that — it turns an `ok: false` body into
 * a thrown `ApiError`, so a caller (and React Query's `onError`) sees one
 * single failure path and the toast layer never has to care which route it was.
 *
 * INVALIDATION — each hook lists the query keys its write can have changed.
 * Nothing calls `invalidateQueries()` with no key.
 */
import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';
import { toast } from 'sonner';

import { ApiError, apiFetch } from './client';
import { queryKeys } from './queries';
import { TIER_MODELS } from './types';
import { TASK_STATUS_LABELS } from '@/lib/format';
import type {
  AdminAckAlertsResult,
  AdminAcquireSkillResult,
  AdminAddTaskNoteResult,
  AdminArchiveAgentParams,
  AdminArchiveAgentResult,
  AdminAssignTaskResult,
  AdminBudgetMutationResult,
  AdminCancelParams,
  AdminCapabilitiesPatch,
  AdminCheckIntegrationResult,
  AdminCompanyMutationResult,
  AdminConnectGithubResult,
  AdminConsolidateMemoryResult,
  AdminCreateAgentParams,
  AdminCreateAgentResult,
  AdminCreateGoalResult,
  AdminCreateProjectResult,
  AdminCreateTaskParams,
  AdminCreateTaskResult,
  AdminCreateUserParams,
  AdminUserMutationResult,
  DashboardRole,
  AdminDeployResult,
  AdminDuplicateAgentParams,
  AdminDuplicateAgentResult,
  AdminIdentityPatch,
  AdminIntegrationKind,
  AdminMemoryMutationResult,
  AdminOkResult,
  AdminPatchPolicyResult,
  AdminPolicyPatch,
  AdminRegenerateAvatarResult,
  AdminRemoveSkillResult,
  AdminReopenParams,
  AdminRestartResult,
  AdminRestoreAgentResult,
  AdminRestorePersonaResult,
  AdminRotateTokenResult,
  AdminSetBudgetParams,
  AdminSetCapabilitiesResult,
  AdminSetConfigResult,
  AdminSetPersonaParams,
  AdminSetPersonaResult,
  AdminSetTaskDueParams,
  AdminSetTaskPriorityResult,
  AdminSetTaskStatusResult,
  AdminSetTierResult,
  AdminTierPatch,
  AdminUpdateGoalParams,
  AdminUpdateIdentityResult,
  AdminUpdateProjectParams,
  AdminTaskDependencyParams,
  AdminUpdateTaskParams,
  AdminUpsertMemoryNoteParams,
  AdminMailSettingsPatch,
  AdminSetMailSettingsResult,
  AdminSetPeerAgentsResult,
  AdminSetWatchIntervalResult,
  AdminCreateBackupResult,
  AdminVerifyBackupResult,
  AdminWatchControlResult,
  WorkflowDraftResult,
  WorkflowMutationResult,
  WorkflowSaveResult,
  WorkflowValidation,
} from './types';

/** Shape shared by every admin result: an `ok` flag and, on refusal, a French `error`. */
interface AdminResultLike {
  ok: boolean;
  error?: string;
  messages?: string[];
}

/**
 * Call an admin route and normalize its two refusal shapes into one throw.
 *
 * `messages` (createAgent / duplicateAgent / updateIdentity) carries validation
 * feedback rather than an `error` string, so it is used as the message when
 * `error` is absent.
 */
async function adminCall<T extends AdminResultLike>(
  path: string,
  body: unknown,
  method: 'POST' | 'PUT' = 'POST',
): Promise<T> {
  const result = await apiFetch<T>(path, { method, body });
  if (!result.ok) {
    const detail =
      result.error ??
      (result.messages && result.messages.length > 0
        ? result.messages.join(' · ')
        : 'action refusée');
    throw new ApiError(200, detail);
  }
  return result;
}

/** Message for the error toast — an `ApiError` already carries the server's French text. */
function failureText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'erreur inconnue';
}

/** Keys to invalidate; `readonly unknown[]` matches React Query's own key type. */
type Keys = readonly (readonly unknown[])[];

/**
 * The one mutation factory: run `fn`, toast the outcome, invalidate the keys
 * the write could have changed.
 */
function useAdminMutation<TVars, TResult>(
  fn: (vars: TVars) => Promise<TResult>,
  successText: (result: TResult, vars: TVars) => string,
  keysFor: (vars: TVars) => Keys,
): UseMutationResult<TResult, unknown, TVars> {
  const queryClient = useQueryClient();
  return useMutation<TResult, unknown, TVars>({
    mutationFn: fn,
    onSuccess: (result, vars) => {
      toast.success(successText(result, vars));
      for (const key of keysFor(vars)) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    onError: (error) => {
      toast.error(failureText(error));
    },
  });
}

/* ------------------------------------------------------- lifecycle ------ */

export function useDeployAgent(): UseMutationResult<AdminDeployResult, unknown, string> {
  return useAdminMutation(
    (agent: string) => adminCall<AdminDeployResult>('/api/admin/deploy', { agent }),
    (result, agent) =>
      result.pid === undefined
        ? `${agent} déployé`
        : `${agent} déployé · pid ${String(result.pid)}`,
    () => [queryKeys.agents, queryKeys.health, queryKeys.watch],
  );
}

export function useStopAgent(): UseMutationResult<AdminOkResult, unknown, string> {
  return useAdminMutation(
    (agent: string) => adminCall<AdminOkResult>('/api/admin/stop', { agent }),
    (_result, agent) => `${agent} arrêté`,
    () => [queryKeys.agents, queryKeys.health, queryKeys.watch],
  );
}

export function useRestartAgent(): UseMutationResult<AdminRestartResult, unknown, string> {
  return useAdminMutation(
    (agent: string) => adminCall<AdminRestartResult>('/api/admin/restart', { agent }),
    (result, agent) =>
      result.pid === undefined
        ? `${agent} redémarré`
        : `${agent} redémarré · pid ${String(result.pid)}`,
    () => [queryKeys.agents, queryKeys.health, queryKeys.watch],
  );
}

/* ----------------------------------------------------- roster ----------- */

export function useCreateAgent(): UseMutationResult<
  AdminCreateAgentResult,
  unknown,
  AdminCreateAgentParams
> {
  return useAdminMutation(
    (params: AdminCreateAgentParams) =>
      adminCall<AdminCreateAgentResult>('/api/admin/agents', params),
    (_result, params) => `agent ${params.name} créé`,
    () => [queryKeys.agents, queryKeys.health],
  );
}

export function useDuplicateAgent(): UseMutationResult<
  AdminDuplicateAgentResult,
  unknown,
  { source: string } & AdminDuplicateAgentParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminDuplicateAgentResult>('/api/admin/agents/duplicate', vars),
    (_result, vars) => `${vars.source} dupliqué en ${vars.name}`,
    () => [queryKeys.agents, queryKeys.health],
  );
}

export function useArchiveAgent(): UseMutationResult<
  AdminArchiveAgentResult,
  unknown,
  { agent: string } & AdminArchiveAgentParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminArchiveAgentResult>('/api/admin/agents/archive', vars),
    (_result, vars) => `${vars.agent} archivé`,
    () => [queryKeys.agents, queryKeys.health, queryKeys.archived],
  );
}

export function useRestoreAgent(): UseMutationResult<AdminRestoreAgentResult, unknown, string> {
  return useAdminMutation(
    (dir: string) => adminCall<AdminRestoreAgentResult>('/api/admin/agents/restore', { dir }),
    () => 'agent restauré',
    () => [queryKeys.agents, queryKeys.health, queryKeys.archived],
  );
}

export function useUpdateIdentity(): UseMutationResult<
  AdminUpdateIdentityResult,
  unknown,
  { agent: string; patch: AdminIdentityPatch }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminUpdateIdentityResult>('/api/admin/identity', vars),
    (result, vars) =>
      result.messages.length > 0
        ? `identité de ${vars.agent} mise à jour · ${result.messages.join(' · ')}`
        : `identité de ${vars.agent} mise à jour`,
    (vars) => [queryKeys.agents, queryKeys.configSummary(vars.agent)],
  );
}

export function useRegenerateAvatar(): UseMutationResult<
  AdminRegenerateAvatarResult,
  unknown,
  string
> {
  return useAdminMutation(
    (agent: string) => adminCall<AdminRegenerateAvatarResult>('/api/admin/avatar', { agent }),
    (_result, agent) => `avatar de ${agent} régénéré`,
    (agent) => [queryKeys.configSummary(agent)],
  );
}

/* ---------------------------------------------------- configuration ----- */

export function useSetAgentConfig(): UseMutationResult<
  AdminSetConfigResult,
  unknown,
  { agent: string; yaml: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetConfigResult>('/api/admin/config', vars, 'PUT'),
    (_result, vars) => `agent.yaml de ${vars.agent} enregistré`,
    (vars) => [
      queryKeys.agentConfig(vars.agent),
      queryKeys.configSummary(vars.agent),
      queryKeys.agents,
    ],
  );
}

export function usePatchPolicy(): UseMutationResult<
  AdminPatchPolicyResult,
  unknown,
  { agent: string; patch: AdminPolicyPatch }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminPatchPolicyResult>('/api/admin/policy', vars),
    (result) => {
      const changes = [...result.added.map((r) => `+${r}`), ...result.removed.map((r) => `−${r}`)];
      return changes.length > 0
        ? `politique mise à jour · ${changes.join(', ')}`
        : 'politique inchangée';
    },
    (vars) => [queryKeys.configSummary(vars.agent), queryKeys.agentConfig(vars.agent)],
  );
}

export function useSetCapabilities(): UseMutationResult<
  AdminSetCapabilitiesResult,
  unknown,
  { agent: string; patch: AdminCapabilitiesPatch }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetCapabilitiesResult>('/api/admin/capabilities', vars),
    () => 'capacités mises à jour',
    (vars) => [queryKeys.configSummary(vars.agent), queryKeys.agentConfig(vars.agent)],
  );
}

export function useSetPersona(): UseMutationResult<
  AdminSetPersonaResult,
  unknown,
  { agent: string } & AdminSetPersonaParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetPersonaResult>('/api/admin/persona', vars, 'PUT'),
    (_result, vars) => `persona de ${vars.agent} enregistrée`,
    (vars) => [
      queryKeys.persona(vars.agent),
      queryKeys.personaPreview(vars.agent),
      queryKeys.configSummary(vars.agent),
      // Every save produces a new version on disk, so the history list is
      // stale the moment this returns.
      queryKeys.personaHistory(vars.agent),
    ],
  );
}

/**
 * The per-agent MODEL choice. Invalidates the agent's config summary (which
 * is where the tier is read back from) and the raw `agent.yaml`, since the
 * write went through the same file.
 */
export function useSetTier(): UseMutationResult<
  AdminSetTierResult,
  unknown,
  { agent: string; patch: AdminTierPatch }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetTierResult>('/api/admin/tier', vars),
    (_result, vars) => {
      const chosen = vars.patch.tier ?? vars.patch.tier_conversation;
      const model = chosen !== undefined ? TIER_MODELS[chosen].label : 'modèle';
      return `${vars.agent} : ${model} — redéployez pour appliquer`;
    },
    (vars) => [queryKeys.configSummary(vars.agent), queryKeys.agentConfig(vars.agent)],
  );
}

/* --------------------------------------------------------- skills ------- */

export function useAcquireSkill(): UseMutationResult<
  AdminAcquireSkillResult,
  unknown,
  { agent: string; name: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminAcquireSkillResult>('/api/admin/skills/acquire', vars),
    (result, vars) =>
      result.scan === undefined
        ? `compétence ${vars.name} installée`
        : `compétence ${vars.name} installée · scan ${result.scan}`,
    (vars) => [queryKeys.skills(vars.agent)],
  );
}

export function useRemoveSkill(): UseMutationResult<
  AdminRemoveSkillResult,
  unknown,
  { agent: string; name: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminRemoveSkillResult>('/api/admin/skills/remove', vars),
    (_result, vars) => `compétence ${vars.name} retirée`,
    (vars) => [queryKeys.skills(vars.agent)],
  );
}

/* --------------------------------------------------- integrations ------- */

export function useConnectGithub(): UseMutationResult<
  AdminConnectGithubResult,
  unknown,
  { agent: string; pat: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminConnectGithubResult>('/api/admin/integrations/github', vars),
    (_result, vars) => `GitHub connecté pour ${vars.agent}`,
    (vars) => [queryKeys.integrations(vars.agent)],
  );
}

export function useConnectSlack(): UseMutationResult<
  AdminOkResult,
  unknown,
  { agent: string; botToken: string; appToken: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminOkResult>('/api/admin/slack', vars),
    (_result, vars) => `Slack connecté pour ${vars.agent}`,
    (vars) => [queryKeys.integrations(vars.agent), queryKeys.configSummary(vars.agent)],
  );
}

/**
 * Connect a mailbox (phase 9). The application password is sent once and never
 * read back: the form is deliberately never pre-filled, and the dashboard has
 * no endpoint that could return it.
 */
export function useConnectMail(): UseMutationResult<
  AdminConnectGithubResult,
  unknown,
  {
    agent: string;
    provider: 'gmail' | 'yahoo' | 'outlook' | 'custom';
    address: string;
    appPassword: string;
    allowSenders?: string[];
  }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminConnectGithubResult>('/api/admin/integrations/mail', vars),
    (_result, vars) => `boîte mail connectée pour ${vars.agent}`,
    (vars) => [queryKeys.integrations(vars.agent), queryKeys.configSummary(vars.agent)],
  );
}

export function useDisconnectIntegration(): UseMutationResult<
  AdminOkResult,
  unknown,
  { agent: string; kind: AdminIntegrationKind }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminOkResult>('/api/admin/integrations/disconnect', vars),
    (_result, vars) => `${vars.kind} déconnecté`,
    (vars) => [queryKeys.integrations(vars.agent), queryKeys.configSummary(vars.agent)],
  );
}

/**
 * A REAL ping against the live provider (bounded to 10 s server-side). Unlike
 * every other mutation here, an `ok: false` is a legitimate ANSWER, not a
 * refusal — the integration is simply broken — so it does not go through
 * `adminCall` and reports itself with a warning toast instead of an error one.
 */
export function useCheckIntegration(): UseMutationResult<
  AdminCheckIntegrationResult,
  unknown,
  { agent: string; kind: AdminIntegrationKind }
> {
  const queryClient = useQueryClient();
  return useMutation<
    AdminCheckIntegrationResult,
    unknown,
    { agent: string; kind: AdminIntegrationKind }
  >({
    mutationFn: (vars) =>
      apiFetch<AdminCheckIntegrationResult>('/api/admin/integrations/check', {
        method: 'POST',
        body: vars,
      }),
    onSuccess: (result, vars) => {
      if (result.ok) toast.success(`${vars.kind} : ${result.detail}`);
      else toast.warning(`${vars.kind} : ${result.detail}`);
      void queryClient.invalidateQueries({ queryKey: queryKeys.integrations(vars.agent) });
    },
    onError: (error) => {
      toast.error(failureText(error));
    },
  });
}

/* ---------------------------------------------------- approvals --------- */

export function useResolveApproval(): UseMutationResult<
  AdminOkResult,
  unknown,
  { agent: string; id: string; decision: 'allow' | 'deny' }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminOkResult>('/api/admin/approvals', vars),
    (_result, vars) => (vars.decision === 'allow' ? 'approbation accordée' : 'approbation refusée'),
    // `queryKeys.approvals` is `['approvals']`, which React Query matches as a
    // PREFIX — so the history (`['approvals', 'history', …]`) refetches too.
    () => [queryKeys.approvals, queryKeys.agents],
  );
}

/* ------------------------------------------------------ company OS ------ */
/* The "Travail" board's write path. Every one of these invalidates
 * `queryKeys.company` (the board itself) and, where a single task changed,
 * `queryKeys.task(id)` so an open detail sheet re-reads its notes/ancestry. */

export function useCreateGoal(): UseMutationResult<
  AdminCreateGoalResult,
  unknown,
  { title: string; why?: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCreateGoalResult>('/api/admin/company/goal', vars),
    () => 'objectif créé',
    () => [queryKeys.company],
  );
}

export function useCreateProject(): UseMutationResult<
  AdminCreateProjectResult,
  unknown,
  { goalId: string; title: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCreateProjectResult>('/api/admin/company/project', vars),
    () => 'projet créé',
    () => [queryKeys.company],
  );
}

export function useCreateTask(): UseMutationResult<
  AdminCreateTaskResult,
  unknown,
  AdminCreateTaskParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCreateTaskResult>('/api/admin/company/task', vars),
    () => 'tâche créée',
    () => [queryKeys.company],
  );
}

/**
 * One transition, CAS-guarded server-side.
 *
 * The result's `status` is ALWAYS the task's status AFTER the call — the new
 * one on success — so the toast reports what actually happened rather than
 * what was asked for.
 */
export function useSetTaskStatus(): UseMutationResult<
  AdminSetTaskStatusResult,
  unknown,
  { taskId: string; status: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetTaskStatusResult>('/api/admin/company/task-status', vars),
    (result, vars) => {
      const reached = result.status ?? vars.status;
      return `statut : ${TASK_STATUS_LABELS[reached] ?? reached}`;
    },
    (vars) => [queryKeys.company, queryKeys.task(vars.taskId)],
  );
}

export function useAssignTask(): UseMutationResult<
  AdminAssignTaskResult,
  unknown,
  { taskId: string; agent: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminAssignTaskResult>('/api/admin/company/task-assign', vars),
    (_result, vars) => `tâche réassignée à ${vars.agent}`,
    (vars) => [queryKeys.company, queryKeys.task(vars.taskId)],
  );
}

export function useSetTaskPriority(): UseMutationResult<
  AdminSetTaskPriorityResult,
  unknown,
  { taskId: string; priority: number }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetTaskPriorityResult>('/api/admin/company/task-priority', vars),
    (_result, vars) => `priorité : ${String(vars.priority)}`,
    (vars) => [queryKeys.company, queryKeys.task(vars.taskId)],
  );
}

/**
 * `POST /api/admin/company/task-due` — `dueAt: null` CLEARS the deadline
 * (lot « Tâches ++ » §1). It invalidates the timeline too: a date that moves
 * moves a bar.
 */
export function useSetTaskDue(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminSetTaskDueParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-due', vars),
    (_result, vars) => (vars.dueAt === null ? 'échéance retirée' : 'échéance enregistrée'),
    (vars) => [queryKeys.company, queryKeys.task(vars.taskId), ['company', 'timeline']],
  );
}

/** `POST /api/admin/company/task-block` — a cycle comes back as a business refusal. */
export function useBlockTask(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminTaskDependencyParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-block', vars),
    () => 'dépendance ajoutée',
    (vars) => [
      queryKeys.company,
      queryKeys.task(vars.taskId),
      queryKeys.task(vars.blockedBy),
      ['company', 'timeline'],
    ],
  );
}

/** `POST /api/admin/company/task-unblock` — removes one declared edge. */
export function useUnblockTask(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminTaskDependencyParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-unblock', vars),
    () => 'dépendance retirée',
    (vars) => [
      queryKeys.company,
      queryKeys.task(vars.taskId),
      queryKeys.task(vars.blockedBy),
      ['company', 'timeline'],
    ],
  );
}

export function useAddTaskNote(): UseMutationResult<
  AdminAddTaskNoteResult,
  unknown,
  { taskId: string; note: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminAddTaskNoteResult>('/api/admin/company/task-note', vars),
    () => 'note ajoutée',
    (vars) => [queryKeys.company, queryKeys.task(vars.taskId)],
  );
}

/* --------------------------------------- edit / cancel / reopen --------- */
/* "Supprimer" IS `cancelGoal`/`cancelProject`/`cancelTask` — a terminal
 * status, never a physical delete (the journal stays append-only). Every one
 * of these invalidates both `queryKeys.company` (the default board, which
 * excludes cancelled items) and `queryKeys.companyCancelled` (the "Annulés"
 * section, which asks for them explicitly). */

export function useUpdateGoal(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminUpdateGoalParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/goal-update', vars),
    () => 'objectif mis à jour',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useUpdateProject(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminUpdateProjectParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/project-update', vars),
    () => 'projet mis à jour',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useUpdateTask(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminUpdateTaskParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-update', vars),
    () => 'tâche mise à jour',
    (vars) => [queryKeys.company, queryKeys.companyCancelled, queryKeys.task(vars.id)],
  );
}

export function useCancelGoal(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminCancelParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/goal-cancel', vars),
    () => 'objectif annulé',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useCancelProject(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminCancelParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/project-cancel', vars),
    () => 'projet annulé',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useCancelTask(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminCancelParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-cancel', vars),
    () => 'tâche annulée',
    (vars) => [queryKeys.company, queryKeys.companyCancelled, queryKeys.task(vars.id)],
  );
}

export function useReopenGoal(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminReopenParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/goal-reopen', vars),
    () => 'objectif rouvert',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useReopenProject(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminReopenParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/project-reopen', vars),
    () => 'projet rouvert',
    () => [queryKeys.company, queryKeys.companyCancelled],
  );
}

export function useReopenTask(): UseMutationResult<
  AdminCompanyMutationResult,
  unknown,
  AdminReopenParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCompanyMutationResult>('/api/admin/company/task-reopen', vars),
    () => 'tâche rouverte',
    (vars) => [queryKeys.company, queryKeys.companyCancelled, queryKeys.task(vars.id)],
  );
}

/* ------------------------------------------------------------ mémoire --- */

/**
 * Mémoire v2 §8. All four routes are additive: a bundle pointed at an older
 * server gets a 404 from them, which {@link adminCall} already turns into the
 * same error toast as any other refusal — the read-only memory card keeps
 * working either way.
 *
 * Every hook invalidates the whole `['memory', ...]` prefix rather than one
 * exact key: the table is filtered and sorted client-side by query
 * parameters, so a forget or a pin changes rows under every combination of
 * them, not just the one currently on screen.
 */
export function useForgetMemory(): UseMutationResult<
  AdminMemoryMutationResult,
  unknown,
  { agent: string; scope: string; key: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminMemoryMutationResult>('/api/admin/memory/forget', vars),
    (_result, vars) => `note ${vars.scope}/${vars.key} oubliée`,
    () => [['memory']],
  );
}

export function useSetMemoryPinned(): UseMutationResult<
  AdminMemoryMutationResult,
  unknown,
  { agent: string; scope: string; key: string; pinned: boolean }
> {
  return useAdminMutation(
    (vars) =>
      adminCall<AdminMemoryMutationResult>(
        vars.pinned ? '/api/admin/memory/pin' : '/api/admin/memory/unpin',
        vars,
      ),
    (_result, vars) =>
      vars.pinned
        ? `note ${vars.scope}/${vars.key} épinglée`
        : `note ${vars.scope}/${vars.key} désépinglée`,
    () => [['memory']],
  );
}

export function useConsolidateMemory(): UseMutationResult<
  AdminConsolidateMemoryResult,
  unknown,
  { agent: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminConsolidateMemoryResult>('/api/admin/memory/consolidate', vars),
    (result) => {
      const reports = result.reports ?? [];
      const removed = reports.reduce(
        (sum, report) => sum + report.duplicatesRemoved + report.evicted,
        0,
      );
      return removed === 0
        ? 'mémoire déjà consolidée'
        : `mémoire consolidée · ${String(removed)} note(s) retirée(s)`;
    },
    () => [['memory']],
  );
}

/* --------------------------------------------- lot « P1 produit » ------- */

/**
 * Restore a saved version of the system prompt.
 *
 * Invalidates the history too: a restore is itself a save, so it APPENDS a
 * version rather than removing the ones after it — the list the operator is
 * looking at is one entry short the moment this returns.
 */
export function useRestorePersona(): UseMutationResult<
  AdminRestorePersonaResult,
  unknown,
  { agent: string; id: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminRestorePersonaResult>('/api/admin/persona/restore', vars),
    (_result, vars) => `version ${vars.id} restaurée`,
    (vars) => [
      queryKeys.persona(vars.agent),
      queryKeys.personaPreview(vars.agent),
      queryKeys.personaHistory(vars.agent),
      queryKeys.configSummary(vars.agent),
    ],
  );
}

/** Create or replace one memory note by hand. */
export function useUpsertMemoryNote(): UseMutationResult<
  AdminMemoryMutationResult,
  unknown,
  AdminUpsertMemoryNoteParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminMemoryMutationResult>('/api/admin/memory/note', vars),
    (_result, vars) => `note ${vars.scope}/${vars.key} enregistrée`,
    () => [['memory']],
  );
}

/**
 * The three ENFORCED-budget mutations. All of them invalidate `budgets` (the
 * caps AND the remaining amounts are recomputed server-side from the row that
 * just changed) — never `costs`, which the spend ledger alone drives.
 */
export function useSetBudget(): UseMutationResult<
  AdminBudgetMutationResult,
  unknown,
  AdminSetBudgetParams
> {
  return useAdminMutation(
    (vars) => adminCall<AdminBudgetMutationResult>('/api/admin/budget', vars),
    (_result, vars) => `plafonds appliqués pour ${vars.agent}`,
    () => [queryKeys.budgets],
  );
}

export function useSyncBudget(): UseMutationResult<
  AdminBudgetMutationResult,
  unknown,
  { agent: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminBudgetMutationResult>('/api/admin/budget/sync', vars),
    (_result, vars) => `plafonds déclarés appliqués pour ${vars.agent}`,
    () => [queryKeys.budgets],
  );
}

export function useUnsetBudget(): UseMutationResult<
  AdminBudgetMutationResult,
  unknown,
  { agent: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminBudgetMutationResult>('/api/admin/budget/unset', vars),
    (_result, vars) => `${vars.agent} n'est plus contraint`,
    () => [queryKeys.budgets],
  );
}

/**
 * Acknowledge alerts.
 *
 * Invalidates `health` as well as `alerts`: an acknowledged critical alert
 * stops counting against `/healthz`, so the badge at the top of the page is
 * wrong until it refetches.
 */
export function useAckAlerts(): UseMutationResult<
  AdminAckAlertsResult,
  unknown,
  { ids: string[] }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminAckAlertsResult>('/api/admin/alerts/ack', vars),
    (result) => {
      const acked = result.acked ?? 0;
      return acked === 0
        ? 'ces alertes étaient déjà acquittées'
        : `${String(acked)} alerte(s) acquittée(s)`;
    },
    () => [['alerts'], queryKeys.health],
  );
}

/**
 * Rotate the dashboard's session token.
 *
 * NOT built on {@link useAdminMutation}: every other mutation ends by
 * invalidating queries, and here that would fire a burst of requests carrying
 * the token that just stopped working — a wall of 401 toasts on top of a
 * successful action. The caller reloads the page onto the new URL instead,
 * which is the only correct "refresh" after this particular write.
 */
export function useRotateToken(): UseMutationResult<AdminRotateTokenResult, unknown, void> {
  return useMutation<AdminRotateTokenResult, unknown, void>({
    mutationFn: () => adminCall<AdminRotateTokenResult>('/api/admin/dashboard/rotate-token', {}),
    onError: (error) => {
      toast.error(failureText(error));
    },
  });
}

/* --------------------------------------------- lot « P2/P3 » ------------ */

/**
 * The three supervisor actions.
 *
 * All of them invalidate `watch` (the card they act on) and `agents`/`health`:
 * a supervisor coming up redeploys whatever it finds dead, so the roster this
 * page shows is stale within a tick.
 *
 * `message` is the implementation's own French sentence — it names the MODE
 * (`launchd` or the detached process), which is the one thing an operator
 * cannot deduce from the outcome, so it is what the toast says.
 */
function watchToast(result: AdminWatchControlResult, fallback: string): string {
  return result.message ?? fallback;
}

/* -------------------------------------- sauvegardes (ADR-0011) --------- */

/**
 * « Sauvegarder maintenant ». Admin-only, and the ONLY mutating backup route
 * the UI has: there is deliberately no restore and no upgrade button
 * (ADR-0011 §11 — both replace whole directories or stop every host, and both
 * need the machine in hand when they fail).
 *
 * The toast repeats whether the archive is encrypted, every single time: an
 * unencrypted one is a copy of every secret the fleet holds.
 */
export function useCreateBackup(): UseMutationResult<
  AdminCreateBackupResult,
  unknown,
  { withLogs?: boolean }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminCreateBackupResult>('/api/admin/backup/create', vars),
    (result) =>
      `sauvegarde créée (${String(result.files ?? 0)} fichiers)` +
      (result.encrypted === true ? ' — chiffrée' : ' — EN CLAIR : contient tous les secrets'),
    () => [queryKeys.backups],
  );
}

/** Verify one archive by path, with the same four checks `aziz backup verify` runs. */
export function useVerifyBackup(): UseMutationResult<
  AdminVerifyBackupResult,
  unknown,
  { path: string }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminVerifyBackupResult>('/api/admin/backup/verify', vars),
    (result) =>
      result.ok
        ? `archive vérifiée : ${String(result.filesChecked ?? 0)} fichiers, ` +
          `${String(result.journalsChecked ?? 0)} journaux, ${String(result.databasesChecked ?? 0)} bases`
        : `vérification EN ÉCHEC : ${result.problems?.[0] ?? result.error ?? 'raison inconnue'}`,
    () => [queryKeys.backups],
  );
}

export function useStartWatch(): UseMutationResult<AdminWatchControlResult, unknown, void> {
  return useAdminMutation(
    () => adminCall<AdminWatchControlResult>('/api/admin/watch/start', {}),
    (result) => watchToast(result, 'superviseur démarré'),
    () => [queryKeys.watch, queryKeys.agents, queryKeys.health],
  );
}

export function useStopWatch(): UseMutationResult<AdminWatchControlResult, unknown, void> {
  return useAdminMutation(
    () => adminCall<AdminWatchControlResult>('/api/admin/watch/stop', {}),
    (result) => watchToast(result, 'superviseur arrêté'),
    () => [queryKeys.watch, queryKeys.agents, queryKeys.health],
  );
}

export function useRestartWatch(): UseMutationResult<AdminWatchControlResult, unknown, void> {
  return useAdminMutation(
    () => adminCall<AdminWatchControlResult>('/api/admin/watch/restart', {}),
    (result) => watchToast(result, 'superviseur redémarré'),
    () => [queryKeys.watch, queryKeys.agents, queryKeys.health],
  );
}

/**
 * The surveillance interval. The toast says "au prochain démarrage" because
 * that is the truth: the running supervisor holds its timer from the value it
 * read at boot, and the card raises a "redémarrage requis" banner until it is
 * restarted.
 */
export function useSetWatchInterval(): UseMutationResult<
  AdminSetWatchIntervalResult,
  unknown,
  { intervalMs: number }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetWatchIntervalResult>('/api/admin/watch/interval', vars),
    (result, vars) =>
      `intervalle : ${String(Math.round((result.intervalMs ?? vars.intervalMs) / 1000))} s — au prochain démarrage du superviseur`,
    () => [queryKeys.watch],
  );
}

/**
 * The operational half of `mail:`. Invalidates the config summary (which is
 * where these settings are read back from) and the integrations card (whose
 * "expéditeurs autorisés" counter comes from the same block).
 */
export function useSetMailSettings(): UseMutationResult<
  AdminSetMailSettingsResult,
  unknown,
  { agent: string } & AdminMailSettingsPatch
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetMailSettingsResult>('/api/admin/mail/settings', vars),
    (_result, vars) => `réglages mail de ${vars.agent} enregistrés — redéployez pour appliquer`,
    (vars) => [
      queryKeys.configSummary(vars.agent),
      queryKeys.agentConfig(vars.agent),
      queryKeys.integrations(vars.agent),
    ],
  );
}

/** `slack.peer_agents`, sent BY NAME — the server resolves the Slack ids itself. */
export function useSetPeerAgents(): UseMutationResult<
  AdminSetPeerAgentsResult,
  unknown,
  { agent: string; peers: string[]; exchangeLimit?: number }
> {
  return useAdminMutation(
    (vars) => adminCall<AdminSetPeerAgentsResult>('/api/admin/peers', vars),
    (_result, vars) =>
      `${String(vars.peers.length)} pair(s) pour ${vars.agent} — redéployez pour appliquer`,
    (vars) => [queryKeys.configSummary(vars.agent), queryKeys.agentConfig(vars.agent)],
  );
}

/* --------------------------------------- utilisateurs & rôles ----------- */

/**
 * Create an account. The clear token comes back in THIS response and nowhere
 * else — the caller must show it before the dialog closes, because no route
 * can produce it again (only a rotation, which mints a different one).
 */
export function useCreateUser(): UseMutationResult<
  AdminUserMutationResult,
  unknown,
  AdminCreateUserParams
> {
  return useAdminMutation(
    (params) => adminCall<AdminUserMutationResult>('/api/admin/users', params),
    (_result, params) => `utilisateur « ${params.name} » créé`,
    () => [queryKeys.users],
  );
}

/** Mint a new token for an account. The previous one stops working immediately. */
export function useRotateUserToken(): UseMutationResult<AdminUserMutationResult, unknown, string> {
  return useAdminMutation(
    (id) => adminCall<AdminUserMutationResult>(`/api/admin/users/${id}/rotate`, {}),
    (result) => `jeton renouvelé pour « ${result.user?.name ?? 'utilisateur'} »`,
    () => [queryKeys.users],
  );
}

/** Disable or re-enable an account. Disabling is soft — the row stays for the audit trail. */
export function useSetUserDisabled(): UseMutationResult<
  AdminUserMutationResult,
  unknown,
  { id: string; disabled: boolean }
> {
  return useAdminMutation(
    ({ id, disabled }) =>
      adminCall<AdminUserMutationResult>(
        `/api/admin/users/${id}/${disabled ? 'disable' : 'enable'}`,
        {},
      ),
    (result, { disabled }) =>
      `« ${result.user?.name ?? 'utilisateur'} » ${disabled ? 'désactivé' : 'réactivé'}`,
    () => [queryKeys.users],
  );
}

export function useSetUserRole(): UseMutationResult<
  AdminUserMutationResult,
  unknown,
  { id: string; role: DashboardRole }
> {
  return useAdminMutation(
    ({ id, role }) => adminCall<AdminUserMutationResult>(`/api/admin/users/${id}/role`, { role }),
    (result, { role }) => `« ${result.user?.name ?? 'utilisateur'} » est désormais ${role}`,
    () => [queryKeys.users],
  );
}

/* --------------------------------------------- lot 4 « workflows » ------- */
/*
 * Every write of the Workflows page. All of them invalidate the whole
 * `['workflows']` PREFIX rather than one exact key: a run created from the
 * list changes the list's « dernier run » column, the runs table, and the
 * badge in the sidebar, and React Query matches keys by prefix — so one entry
 * refreshes every surface the write touched, and none it did not.
 */

/** `POST /api/admin/workflows/run` — operator+. `vars` fills the `${{ vars.* }}`. */
export function useRunWorkflow(): UseMutationResult<
  WorkflowMutationResult,
  unknown,
  { name: string; vars?: Record<string, string> }
> {
  return useAdminMutation(
    (vars) => adminCall<WorkflowMutationResult>('/api/admin/workflows/run', vars),
    (result, vars) =>
      result.runId === undefined ? `${vars.name} lancé` : `${vars.name} lancé · ${result.runId}`,
    () => [['workflows']],
  );
}

export function useCancelWorkflowRun(): UseMutationResult<
  WorkflowMutationResult,
  unknown,
  { runId: string }
> {
  return useAdminMutation(
    (vars) => adminCall<WorkflowMutationResult>('/api/admin/workflows/cancel', vars),
    () => 'run annulé',
    () => [['workflows']],
  );
}

/**
 * Relance une étape. `force` is what an operator sends after the server said
 * the step declares `on_failure: fail` — the refusal names the flag, so the
 * second click is a deliberate answer to it, not a retry of the same request.
 */
export function useRetryWorkflowStep(): UseMutationResult<
  WorkflowMutationResult,
  unknown,
  { runId: string; stepId: string; force?: boolean }
> {
  return useAdminMutation(
    (vars) => adminCall<WorkflowMutationResult>('/api/admin/workflows/retry', vars),
    (_result, vars) => `étape ${vars.stepId} relancée`,
    () => [['workflows']],
  );
}

/** Activer / désactiver — admin only, and the standing decision of the fleet. */
export function useSetWorkflowEnabled(): UseMutationResult<
  WorkflowMutationResult,
  unknown,
  { name: string; enabled: boolean }
> {
  return useAdminMutation(
    ({ name, enabled }) =>
      adminCall<WorkflowMutationResult>(`/api/admin/workflows/${enabled ? 'enable' : 'disable'}`, {
        name,
      }),
    (_result, vars) => `${vars.name} ${vars.enabled ? 'activé' : 'désactivé'}`,
    () => [['workflows']],
  );
}

/**
 * Enregistrer une définition.
 *
 * NOT built on {@link useAdminMutation}: a refusal here carries per-field
 * `issues` that the editor renders next to the path they belong to, and
 * `adminCall` would flatten them into a single toast string. So the raw
 * response is kept, and the caller decides what to show.
 */
export function useSaveWorkflow(): UseMutationResult<
  WorkflowSaveResult,
  unknown,
  { name: string; yaml: string }
> {
  const queryClient = useQueryClient();
  return useMutation<WorkflowSaveResult, unknown, { name: string; yaml: string }>({
    mutationFn: async (vars) => {
      try {
        return await apiFetch<WorkflowSaveResult>('/api/admin/workflows/save', {
          method: 'POST',
          body: vars,
        });
      } catch (error) {
        // A 400 carrying `{error, issues}` IS the answer the editor needs.
        if (error instanceof ApiError && error.status === 400) {
          return { ok: false, error: error.message };
        }
        throw error;
      }
    },
    onSuccess: (result, vars) => {
      if (result.ok) {
        toast.success(
          `${vars.name} enregistré${result.version === undefined ? '' : ` · version ${String(result.version)}`}`,
        );
        void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      } else {
        toast.error(result.error ?? 'définition invalide');
      }
    },
    onError: (error) => {
      toast.error(failureText(error));
    },
  });
}

export function useImportWorkflowExample(): UseMutationResult<
  WorkflowSaveResult,
  unknown,
  { file: string }
> {
  return useAdminMutation(
    (vars) => adminCall<WorkflowSaveResult>('/api/admin/workflows/import-example', vars),
    (result, vars) => `${result.name ?? vars.file} importé`,
    () => [['workflows']],
  );
}

/**
 * Restaurer une version. Like the system prompt's restore, this APPENDS a
 * version rather than removing the ones after it — so the version list is one
 * entry short the moment it returns, which the invalidation fixes.
 */
export function useRestoreWorkflowVersion(): UseMutationResult<
  WorkflowSaveResult,
  unknown,
  { name: string; at: string }
> {
  return useAdminMutation(
    (vars) => adminCall<WorkflowSaveResult>('/api/admin/workflows/restore', vars),
    () => 'version restaurée',
    () => [['workflows']],
  );
}

/**
 * `POST /api/admin/workflows/validate` — writes nothing.
 *
 * A mutation hook for a read-only check, because the check needs a REQUEST
 * BODY (a YAML document being typed) and React Query's `useQuery` keys on the
 * URL: a query per keystroke would be a cache entry per keystroke. It is
 * silent — no toast — because the editor renders the issues itself, in place.
 */
export function useValidateWorkflow(): UseMutationResult<
  WorkflowValidation,
  unknown,
  { yaml: string }
> {
  return useMutation<WorkflowValidation, unknown, { yaml: string }>({
    mutationFn: (vars) =>
      apiFetch<WorkflowValidation>('/api/admin/workflows/validate', {
        method: 'POST',
        body: vars,
      }),
  });
}

/**
 * `POST /api/admin/workflows/draft` — « Décrire un workflow » (operator+).
 *
 * NOT built on {@link useAdminMutation}, for two reasons. It writes nothing,
 * so a success toast would announce a change that did not happen; and a
 * document that does not validate comes back with `ok: true` and per-field
 * issues the card renders in place, which `adminCall` would flatten into a
 * toast. Only a real failure (no agent, host stopped, timeout) is thrown, and
 * the card turns it into one sentence next to the button.
 *
 * No React Query retry: a request that occupied an agent for three minutes
 * must never be replayed silently.
 */
export function useDraftWorkflow(): UseMutationResult<
  WorkflowDraftResult,
  unknown,
  { prompt: string; agent?: string; previousYaml?: string; complement?: string }
> {
  return useMutation<
    WorkflowDraftResult,
    unknown,
    { prompt: string; agent?: string; previousYaml?: string; complement?: string }
  >({
    retry: false,
    mutationFn: (vars) =>
      apiFetch<WorkflowDraftResult>('/api/admin/workflows/draft', { method: 'POST', body: vars }),
  });
}
