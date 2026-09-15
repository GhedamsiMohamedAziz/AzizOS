/**
 * The API contract mirror, proven (ADR-0019 §4, ARCHITECTURE.md [R-26]).
 *
 * `packages/dashboard-ui/src/api/types.ts` is a hand-kept copy of the shapes
 * this server answers with and accepts. Until that copy is replaced by
 * `import type` from `@aziz/web/api`, this file keeps it HONEST at the level
 * that matters -- the wire:
 *
 *  - a RESPONSE type (`*Result`, `*ApiResponse`, a view) is checked as
 *    "what the server emits is readable by the UI": `Wire<Server> extends Ui`.
 *    The UI may declare a field optional that a newer server always sends
 *    (it must keep working against an older server), and may ignore a field
 *    it does not render; it may NOT expect a field the server never sends,
 *    nor a different type for one it does.
 *  - a REQUEST type (`*Params`, `*Patch`, `*Query`, `*Filter`) is checked
 *    the other way: "what the UI sends is accepted by the server":
 *    `Ui extends Wire<Server>`. The UI may not omit a field the server
 *    requires, nor send a different type.
 *
 * `Wire<T>` is the JSON view of a type: an optional field typed
 * `?: X | undefined` on the server (the shape `exactOptionalPropertyTypes`
 * forces on in-memory objects) is `?: X` once serialised, because JSON has
 * no `undefined`. Comparing the raw types instead would flag 74 of 135 types
 * for a difference that never reaches the browser.
 *
 * A mismatch is a compile error under `pnpm typecheck:tests`, on the line
 * that names the type. This is a `.test-d.ts` on purpose: vitest never runs
 * it (there is nothing to run -- `satisfies` is erased), `tsc -b` never builds
 * it (excluded like the tests), and only the typecheck of the test suites
 * enforces it. Known limits: a REQUIRED `x: X | undefined` is read as `x: X`
 * (JSON drops the key), and `Record<string, unknown>` subtrees are outside the
 * contract by construction. Generated once from the names both sides export, then
 * hand-maintained: add a line when a type is added to both sides; delete the
 * file with the mirror.
 */

import type * as admin_actions_ts from '../admin-actions.js';
import type * as journal_threads_ts from '../journal-threads.js';
import type * as journal_verify_ts from '../journal-verify.js';
import type * as routes_company_plus_ts from '../routes-company-plus.js';
import type * as server_auth_ts from '../server/auth.js';
import type * as routes_agents_ts from '../routes/agents.js';
import type * as routes_alerts_ts from '../routes/alerts.js';
import type * as routes_approvals_ts from '../routes/approvals.js';
import type * as routes_company_ts from '../routes/company.js';
import type * as routes_console_ts from '../routes/console.js';
import type * as routes_costs_ts from '../routes/costs.js';
import type * as routes_github_ts from '../routes/github.js';
import type * as routes_journal_ts from '../routes/journal.js';
import type * as routes_supervision_ts from '../routes/supervision.js';
import type * as routes_system_ts from '../routes/system.js';
import type * as admin_audit_ts from '../admin-audit.js';
import type * as routes_audit_ts from '../routes/audit.js';
import type * as console_source_ts from '../console-source.js';
import type * as routes_users_ts from '../routes/users.js';
import type * as core from '@aziz/core';
import type * as Ui from '../../../dashboard-ui/src/api/types.js';

/** The JSON view of `T`: `undefined` cannot travel, so an optional `X | undefined` field is an optional `X` field. */
type Wire<T> = T extends readonly (infer U)[]
  ? Wire<U>[]
  : T extends (...args: never) => unknown
    ? never
    : // A Map serialises to `{}` and a Set/Date to something else entirely:
      // none of them is a wire shape, so none may satisfy one.
      T extends Map<unknown, unknown> | Set<unknown> | Date | RegExp
      ? never
      : T extends object
        ? { [K in keyof T]: Wire<Exclude<T[K], undefined>> }
        : T;

/** A response: the server's wire shape must be readable as the UI's wire shape. */
type Reads<Server, UiType> = Wire<Server> extends Wire<UiType> ? true : false;

/** A request: the UI's wire shape must be acceptable as the server's wire shape. */
type Sends<Server, UiType> = Wire<UiType> extends Wire<Server> ? true : false;

/**
 * One line per mirrored type. `true satisfies ...` fails to compile ON THAT
 * LINE when the two sides are not wire-compatible, so the error names the type.
 */
export const mirror = {
  AdminAckAlertsResult: true satisfies Reads<
    admin_actions_ts.AdminAckAlertsResult,
    Ui.AdminAckAlertsResult
  >,
  AdminAcquireSkillResult: true satisfies Reads<
    admin_actions_ts.AdminAcquireSkillResult,
    Ui.AdminAcquireSkillResult
  >,
  AdminAddTaskNoteResult: true satisfies Reads<
    admin_actions_ts.AdminAddTaskNoteResult,
    Ui.AdminAddTaskNoteResult
  >,
  AdminAgentConfigResult: true satisfies Reads<
    admin_actions_ts.AdminAgentConfigResult,
    Ui.AdminAgentConfigResult
  >,
  AdminArchiveAgentParams: true satisfies Sends<
    admin_actions_ts.AdminArchiveAgentParams,
    Ui.AdminArchiveAgentParams
  >,
  AdminArchiveAgentResult: true satisfies Reads<
    admin_actions_ts.AdminArchiveAgentResult,
    Ui.AdminArchiveAgentResult
  >,
  AdminArchivedAgentEntry: true satisfies Reads<
    admin_actions_ts.AdminArchivedAgentEntry,
    Ui.AdminArchivedAgentEntry
  >,
  AdminAskTimeoutOverride: true satisfies Reads<
    admin_actions_ts.AdminAskTimeoutOverride,
    Ui.AdminAskTimeoutOverride
  >,
  AdminAssignTaskResult: true satisfies Reads<
    admin_actions_ts.AdminAssignTaskResult,
    Ui.AdminAssignTaskResult
  >,
  AdminBackupSummary: true satisfies Reads<
    admin_actions_ts.AdminBackupSummary,
    Ui.AdminBackupSummary
  >,
  AdminBackupsResult: true satisfies Reads<
    admin_actions_ts.AdminBackupsResult,
    Ui.AdminBackupsResult
  >,
  AdminBudgetMutationResult: true satisfies Reads<
    admin_actions_ts.AdminBudgetMutationResult,
    Ui.AdminBudgetMutationResult
  >,
  AdminCancelParams: true satisfies Sends<admin_actions_ts.AdminCancelParams, Ui.AdminCancelParams>,
  AdminCapabilitiesPatch: true satisfies Sends<
    admin_actions_ts.AdminCapabilitiesPatch,
    Ui.AdminCapabilitiesPatch
  >,
  AdminCatalogEntry: true satisfies Reads<admin_actions_ts.AdminCatalogEntry, Ui.AdminCatalogEntry>,
  AdminCheckIntegrationResult: true satisfies Reads<
    admin_actions_ts.AdminCheckIntegrationResult,
    Ui.AdminCheckIntegrationResult
  >,
  AdminClaudeIntegration: true satisfies Reads<
    admin_actions_ts.AdminClaudeIntegration,
    Ui.AdminClaudeIntegration
  >,
  AdminCompanyMutationResult: true satisfies Reads<
    admin_actions_ts.AdminCompanyMutationResult,
    Ui.AdminCompanyMutationResult
  >,
  AdminConnectGithubResult: true satisfies Reads<
    admin_actions_ts.AdminConnectGithubResult,
    Ui.AdminConnectGithubResult
  >,
  AdminConsolidateMemoryResult: true satisfies Reads<
    admin_actions_ts.AdminConsolidateMemoryResult,
    Ui.AdminConsolidateMemoryResult
  >,
  AdminCreateAgentParams: true satisfies Sends<
    admin_actions_ts.AdminCreateAgentParams,
    Ui.AdminCreateAgentParams
  >,
  AdminCreateAgentResult: true satisfies Reads<
    admin_actions_ts.AdminCreateAgentResult,
    Ui.AdminCreateAgentResult
  >,
  AdminCreateBackupResult: true satisfies Reads<
    admin_actions_ts.AdminCreateBackupResult,
    Ui.AdminCreateBackupResult
  >,
  AdminCreateGoalResult: true satisfies Reads<
    admin_actions_ts.AdminCreateGoalResult,
    Ui.AdminCreateGoalResult
  >,
  AdminCreateProjectResult: true satisfies Reads<
    admin_actions_ts.AdminCreateProjectResult,
    Ui.AdminCreateProjectResult
  >,
  AdminCreateTaskParams: true satisfies Sends<
    admin_actions_ts.AdminCreateTaskParams,
    Ui.AdminCreateTaskParams
  >,
  AdminCreateTaskResult: true satisfies Reads<
    admin_actions_ts.AdminCreateTaskResult,
    Ui.AdminCreateTaskResult
  >,
  // The route stamps `createdBy` from the authenticated principal
  // (`routes/users.ts`); the browser never sends it, so the HTTP body is the
  // port's params minus that one field.
  AdminCreateUserParams: true satisfies Sends<
    Omit<admin_actions_ts.AdminCreateUserParams, 'createdBy'>,
    Ui.AdminCreateUserParams
  >,
  AdminDashboardUser: true satisfies Reads<
    admin_actions_ts.AdminDashboardUser,
    Ui.AdminDashboardUser
  >,
  AdminDeployResult: true satisfies Reads<admin_actions_ts.AdminDeployResult, Ui.AdminDeployResult>,
  AdminDiffLine: true satisfies Reads<admin_actions_ts.AdminDiffLine, Ui.AdminDiffLine>,
  AdminDuplicateAgentParams: true satisfies Sends<
    admin_actions_ts.AdminDuplicateAgentParams,
    Ui.AdminDuplicateAgentParams
  >,
  AdminDuplicateAgentResult: true satisfies Reads<
    admin_actions_ts.AdminDuplicateAgentResult,
    Ui.AdminDuplicateAgentResult
  >,
  AdminGithubIntegration: true satisfies Reads<
    admin_actions_ts.AdminGithubIntegration,
    Ui.AdminGithubIntegration
  >,
  AdminIdentityPatch: true satisfies Sends<
    admin_actions_ts.AdminIdentityPatch,
    Ui.AdminIdentityPatch
  >,
  AdminIntegrationCheckSummary: true satisfies Reads<
    admin_actions_ts.AdminIntegrationCheckSummary,
    Ui.AdminIntegrationCheckSummary
  >,
  AdminIntegrationKind: true satisfies Reads<
    admin_actions_ts.AdminIntegrationKind,
    Ui.AdminIntegrationKind
  >,
  AdminListCatalogResult: true satisfies Reads<
    admin_actions_ts.AdminListCatalogResult,
    Ui.AdminListCatalogResult
  >,
  AdminListIntegrationsResult: true satisfies Reads<
    admin_actions_ts.AdminListIntegrationsResult,
    Ui.AdminListIntegrationsResult
  >,
  AdminListSkillsResult: true satisfies Reads<
    admin_actions_ts.AdminListSkillsResult,
    Ui.AdminListSkillsResult
  >,
  AdminMailIntegration: true satisfies Reads<
    admin_actions_ts.AdminMailIntegration,
    Ui.AdminMailIntegration
  >,
  AdminMailSettingsPatch: true satisfies Sends<
    admin_actions_ts.AdminMailSettingsPatch,
    Ui.AdminMailSettingsPatch
  >,
  AdminMemoryConsolidationReport: true satisfies Reads<
    admin_actions_ts.AdminMemoryConsolidationReport,
    Ui.AdminMemoryConsolidationReport
  >,
  AdminMemoryEntry: true satisfies Reads<admin_actions_ts.AdminMemoryEntry, Ui.AdminMemoryEntry>,
  AdminMemoryMutationResult: true satisfies Reads<
    admin_actions_ts.AdminMemoryMutationResult,
    Ui.AdminMemoryMutationResult
  >,
  AdminMemoryResult: true satisfies Reads<admin_actions_ts.AdminMemoryResult, Ui.AdminMemoryResult>,
  AdminMemoryScopeStats: true satisfies Reads<
    admin_actions_ts.AdminMemoryScopeStats,
    Ui.AdminMemoryScopeStats
  >,
  AdminOkResult: true satisfies Reads<admin_actions_ts.AdminOkResult, Ui.AdminOkResult>,
  AdminPatchPolicyResult: true satisfies Reads<
    admin_actions_ts.AdminPatchPolicyResult,
    Ui.AdminPatchPolicyResult
  >,
  AdminPersonaDiffResult: true satisfies Reads<
    admin_actions_ts.AdminPersonaDiffResult,
    Ui.AdminPersonaDiffResult
  >,
  AdminPersonaHistoryResult: true satisfies Reads<
    admin_actions_ts.AdminPersonaHistoryResult,
    Ui.AdminPersonaHistoryResult
  >,
  AdminPersonaResult: true satisfies Reads<
    admin_actions_ts.AdminPersonaResult,
    Ui.AdminPersonaResult
  >,
  AdminPersonaVersion: true satisfies Reads<
    admin_actions_ts.AdminPersonaVersion,
    Ui.AdminPersonaVersion
  >,
  AdminPersonaVersionDetail: true satisfies Reads<
    admin_actions_ts.AdminPersonaVersionDetail,
    Ui.AdminPersonaVersionDetail
  >,
  AdminPolicyPatch: true satisfies Sends<admin_actions_ts.AdminPolicyPatch, Ui.AdminPolicyPatch>,
  AdminPreviewPromptResult: true satisfies Reads<
    admin_actions_ts.AdminPreviewPromptResult,
    Ui.AdminPreviewPromptResult
  >,
  AdminRegenerateAvatarResult: true satisfies Reads<
    admin_actions_ts.AdminRegenerateAvatarResult,
    Ui.AdminRegenerateAvatarResult
  >,
  AdminRemoveSkillResult: true satisfies Reads<
    admin_actions_ts.AdminRemoveSkillResult,
    Ui.AdminRemoveSkillResult
  >,
  AdminReopenParams: true satisfies Sends<admin_actions_ts.AdminReopenParams, Ui.AdminReopenParams>,
  AdminResolveApprovalParams: true satisfies Sends<
    admin_actions_ts.AdminResolveApprovalParams,
    Ui.AdminResolveApprovalParams
  >,
  AdminResolveApprovalResult: true satisfies Reads<
    admin_actions_ts.AdminResolveApprovalResult,
    Ui.AdminResolveApprovalResult
  >,
  AdminRestartResult: true satisfies Reads<
    admin_actions_ts.AdminRestartResult,
    Ui.AdminRestartResult
  >,
  AdminRestoreAgentResult: true satisfies Reads<
    admin_actions_ts.AdminRestoreAgentResult,
    Ui.AdminRestoreAgentResult
  >,
  AdminRestorePersonaResult: true satisfies Reads<
    admin_actions_ts.AdminRestorePersonaResult,
    Ui.AdminRestorePersonaResult
  >,
  AdminRotateTokenResult: true satisfies Reads<
    admin_actions_ts.AdminRotateTokenResult,
    Ui.AdminRotateTokenResult
  >,
  AdminSetBudgetParams: true satisfies Sends<
    admin_actions_ts.AdminSetBudgetParams,
    Ui.AdminSetBudgetParams
  >,
  AdminSetCapabilitiesResult: true satisfies Reads<
    admin_actions_ts.AdminSetCapabilitiesResult,
    Ui.AdminSetCapabilitiesResult
  >,
  AdminSetConfigResult: true satisfies Reads<
    admin_actions_ts.AdminSetConfigResult,
    Ui.AdminSetConfigResult
  >,
  AdminSetMailSettingsResult: true satisfies Reads<
    admin_actions_ts.AdminSetMailSettingsResult,
    Ui.AdminSetMailSettingsResult
  >,
  AdminSetPeerAgentsResult: true satisfies Reads<
    admin_actions_ts.AdminSetPeerAgentsResult,
    Ui.AdminSetPeerAgentsResult
  >,
  AdminSetPersonaParams: true satisfies Sends<
    admin_actions_ts.AdminSetPersonaParams,
    Ui.AdminSetPersonaParams
  >,
  AdminSetPersonaResult: true satisfies Reads<
    admin_actions_ts.AdminSetPersonaResult,
    Ui.AdminSetPersonaResult
  >,
  AdminSetTaskDueParams: true satisfies Sends<
    admin_actions_ts.AdminSetTaskDueParams,
    Ui.AdminSetTaskDueParams
  >,
  AdminSetTaskPriorityResult: true satisfies Reads<
    admin_actions_ts.AdminSetTaskPriorityResult,
    Ui.AdminSetTaskPriorityResult
  >,
  AdminSetTaskStatusResult: true satisfies Reads<
    admin_actions_ts.AdminSetTaskStatusResult,
    Ui.AdminSetTaskStatusResult
  >,
  AdminSetTierResult: true satisfies Reads<
    admin_actions_ts.AdminSetTierResult,
    Ui.AdminSetTierResult
  >,
  AdminSetWatchIntervalResult: true satisfies Reads<
    admin_actions_ts.AdminSetWatchIntervalResult,
    Ui.AdminSetWatchIntervalResult
  >,
  AdminSkillEntry: true satisfies Reads<admin_actions_ts.AdminSkillEntry, Ui.AdminSkillEntry>,
  AdminSlackIntegration: true satisfies Reads<
    admin_actions_ts.AdminSlackIntegration,
    Ui.AdminSlackIntegration
  >,
  AdminTaskDependencyParams: true satisfies Sends<
    admin_actions_ts.AdminTaskDependencyParams,
    Ui.AdminTaskDependencyParams
  >,
  AdminTaskDependencyView: true satisfies Reads<
    admin_actions_ts.AdminTaskDependencyView,
    Ui.AdminTaskDependencyView
  >,
  AdminTaskDetailResult: true satisfies Reads<
    admin_actions_ts.AdminTaskDetailResult,
    Ui.AdminTaskDetailResult
  >,
  AdminTaskNoteView: true satisfies Reads<admin_actions_ts.AdminTaskNoteView, Ui.AdminTaskNoteView>,
  AdminTaskView: true satisfies Reads<admin_actions_ts.AdminTaskView, Ui.AdminTaskView>,
  AdminTestPolicyResult: true satisfies Reads<
    admin_actions_ts.AdminTestPolicyResult,
    Ui.AdminTestPolicyResult
  >,
  AdminTier: true satisfies Reads<admin_actions_ts.AdminTier, Ui.AdminTier>,
  AdminTierPatch: true satisfies Sends<admin_actions_ts.AdminTierPatch, Ui.AdminTierPatch>,
  AdminUpdateGoalParams: true satisfies Sends<
    admin_actions_ts.AdminUpdateGoalParams,
    Ui.AdminUpdateGoalParams
  >,
  AdminUpdateIdentityResult: true satisfies Reads<
    admin_actions_ts.AdminUpdateIdentityResult,
    Ui.AdminUpdateIdentityResult
  >,
  AdminUpdateProjectParams: true satisfies Sends<
    admin_actions_ts.AdminUpdateProjectParams,
    Ui.AdminUpdateProjectParams
  >,
  AdminUpdateTaskParams: true satisfies Sends<
    admin_actions_ts.AdminUpdateTaskParams,
    Ui.AdminUpdateTaskParams
  >,
  AdminUpsertMemoryNoteParams: true satisfies Sends<
    admin_actions_ts.AdminUpsertMemoryNoteParams,
    Ui.AdminUpsertMemoryNoteParams
  >,
  AdminUserMutationResult: true satisfies Reads<
    admin_actions_ts.AdminUserMutationResult,
    Ui.AdminUserMutationResult
  >,
  AdminVerifyBackupResult: true satisfies Reads<
    admin_actions_ts.AdminVerifyBackupResult,
    Ui.AdminVerifyBackupResult
  >,
  AdminVersionResult: true satisfies Reads<
    admin_actions_ts.AdminVersionResult,
    Ui.AdminVersionResult
  >,
  AdminWatchControlResult: true satisfies Reads<
    admin_actions_ts.AdminWatchControlResult,
    Ui.AdminWatchControlResult
  >,
  JournalSearchHit: true satisfies Reads<journal_threads_ts.JournalSearchHit, Ui.JournalSearchHit>,
  ThreadApprovalCounts: true satisfies Reads<
    journal_threads_ts.ThreadApprovalCounts,
    Ui.ThreadApprovalCounts
  >,
  ThreadDetail: true satisfies Reads<journal_threads_ts.ThreadDetail, Ui.ThreadDetail>,
  ThreadIteration: true satisfies Reads<journal_threads_ts.ThreadIteration, Ui.ThreadIteration>,
  ThreadKind: true satisfies Reads<journal_threads_ts.ThreadKind, Ui.ThreadKind>,
  ThreadOutcome: true satisfies Reads<journal_threads_ts.ThreadOutcome, Ui.ThreadOutcome>,
  ThreadSummary: true satisfies Reads<journal_threads_ts.ThreadSummary, Ui.ThreadSummary>,
  TimelineEvent: true satisfies Reads<journal_threads_ts.TimelineEvent, Ui.TimelineEvent>,
  JournalEventView: true satisfies Reads<journal_verify_ts.JournalEventView, Ui.JournalEventView>,
  JournalVerifyStatus: true satisfies Reads<
    journal_verify_ts.JournalVerifyStatus,
    Ui.JournalVerifyStatus
  >,
  CompanyTimelineApiResponse: true satisfies Reads<
    routes_company_plus_ts.CompanyTimelineApiResponse,
    Ui.CompanyTimelineApiResponse
  >,
  CompanyTimelineTask: true satisfies Reads<
    routes_company_plus_ts.CompanyTimelineTask,
    Ui.CompanyTimelineTask
  >,
  DashboardPermissions: true satisfies Reads<
    server_auth_ts.DashboardPermissions,
    Ui.DashboardPermissions
  >,
  MeApiResponse: true satisfies Reads<server_auth_ts.MeApiResponse, Ui.MeApiResponse>,
  AgentNowApiResponse: true satisfies Reads<
    routes_agents_ts.AgentNowApiResponse,
    Ui.AgentNowApiResponse
  >,
  AgentNowMessage: true satisfies Reads<routes_agents_ts.AgentNowMessage, Ui.AgentNowMessage>,
  AgentSummary: true satisfies Reads<routes_agents_ts.AgentSummary, Ui.AgentSummary>,
  ConfigSummaryApiResponse: true satisfies Reads<
    routes_agents_ts.ConfigSummaryApiResponse,
    Ui.ConfigSummaryApiResponse
  >,
  AlertsApiEvent: true satisfies Reads<routes_alerts_ts.AlertsApiEvent, Ui.AlertsApiEvent>,
  AlertsApiResponse: true satisfies Reads<routes_alerts_ts.AlertsApiResponse, Ui.AlertsApiResponse>,
  ApprovalHistoryEntry: true satisfies Reads<
    routes_approvals_ts.ApprovalHistoryEntry,
    Ui.ApprovalHistoryEntry
  >,
  ApprovalHostView: true satisfies Reads<routes_approvals_ts.ApprovalHostView, Ui.ApprovalHostView>,
  ApprovalsHistoryApiResponse: true satisfies Reads<
    routes_approvals_ts.ApprovalsHistoryApiResponse,
    Ui.ApprovalsHistoryApiResponse
  >,
  CompanyApiResponse: true satisfies Reads<
    routes_company_ts.CompanyApiResponse,
    Ui.CompanyApiResponse
  >,
  AgentConsolePage: true satisfies Reads<routes_console_ts.AgentConsolePage, Ui.AgentConsolePage>,
  BudgetsApiResponse: true satisfies Reads<
    routes_costs_ts.BudgetsApiResponse,
    Ui.BudgetsApiResponse
  >,
  CostsApiResponse: true satisfies Reads<routes_costs_ts.CostsApiResponse, Ui.CostsApiResponse>,
  GithubPrCheck: true satisfies Reads<routes_github_ts.GithubPrCheck, Ui.GithubPrCheck>,
  GithubPrItem: true satisfies Reads<routes_github_ts.GithubPrItem, Ui.GithubPrItem>,
  GithubPrsApiResponse: true satisfies Reads<
    routes_github_ts.GithubPrsApiResponse,
    Ui.GithubPrsApiResponse
  >,
  JournalPageApiResponse: true satisfies Reads<
    routes_journal_ts.JournalPageApiResponse,
    Ui.JournalPageApiResponse
  >,
  JournalSearchApiResponse: true satisfies Reads<
    routes_journal_ts.JournalSearchApiResponse,
    Ui.JournalSearchApiResponse
  >,
  ThreadsApiResponse: true satisfies Reads<
    routes_journal_ts.ThreadsApiResponse,
    Ui.ThreadsApiResponse
  >,
  TimelineApiResponse: true satisfies Reads<
    routes_journal_ts.TimelineApiResponse,
    Ui.TimelineApiResponse
  >,
  WatchApiResponse: true satisfies Reads<
    routes_supervision_ts.WatchApiResponse,
    Ui.WatchApiResponse
  >,
  WatchEventView: true satisfies Reads<routes_supervision_ts.WatchEventView, Ui.WatchEventView>,
  ClaudeStatusApiResponse: true satisfies Reads<
    routes_system_ts.ClaudeStatusApiResponse,
    Ui.ClaudeStatusApiResponse
  >,
  HealthzResponse: true satisfies Reads<routes_system_ts.HealthzResponse, Ui.HealthzResponse>,
  SetupStatusApiResponse: true satisfies Reads<
    routes_system_ts.SetupStatusApiResponse,
    Ui.SetupStatusApiResponse
  >,

  // The UI names these without the server's `Admin` prefix, or under a `View` /
  // `ApiResponse` suffix; the pairs are explicit here. `CompanyGoal`, `CompanyProject`
  // and `CompanyTask` are derived from `CompanyApiResponse`, already checked above.
  WorkflowDiffResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowDiffResult,
    Ui.WorkflowDiffResult
  >,
  WorkflowDraftResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowDraftResult,
    Ui.WorkflowDraftResult
  >,
  WorkflowExample: true satisfies Reads<admin_actions_ts.AdminWorkflowExample, Ui.WorkflowExample>,
  WorkflowIssue: true satisfies Reads<admin_actions_ts.AdminWorkflowIssue, Ui.WorkflowIssue>,
  WorkflowMutationResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowMutationResult,
    Ui.WorkflowMutationResult
  >,
  WorkflowParsed: true satisfies Reads<admin_actions_ts.AdminWorkflowParsed, Ui.WorkflowParsed>,
  WorkflowRunDetail: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRunDetail,
    Ui.WorkflowRunDetail
  >,
  WorkflowRunEvent: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRunEvent,
    Ui.WorkflowRunEvent
  >,
  WorkflowRunEventsResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRunEventsResult,
    Ui.WorkflowRunEventsResult
  >,
  WorkflowSaveResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowSaveResult,
    Ui.WorkflowSaveResult
  >,
  WorkflowStepView: true satisfies Reads<
    admin_actions_ts.AdminWorkflowStepView,
    Ui.WorkflowStepView
  >,
  WorkflowSummary: true satisfies Reads<admin_actions_ts.AdminWorkflowSummary, Ui.WorkflowSummary>,
  WorkflowUpcoming: true satisfies Reads<
    admin_actions_ts.AdminWorkflowUpcoming,
    Ui.WorkflowUpcoming
  >,
  WorkflowValidation: true satisfies Reads<
    admin_actions_ts.AdminWorkflowValidation,
    Ui.WorkflowValidation
  >,
  WorkflowVersion: true satisfies Reads<admin_actions_ts.AdminWorkflowVersion, Ui.WorkflowVersion>,
  WorkflowVersionDetail: true satisfies Reads<
    admin_actions_ts.AdminWorkflowVersionDetail,
    Ui.WorkflowVersionDetail
  >,
  WorkflowVersionsResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowVersionsResult,
    Ui.WorkflowVersionsResult
  >,
  WorkflowRunSummary: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRun,
    Ui.WorkflowRunSummary
  >,
  WorkflowStepRunView: true satisfies Reads<
    admin_actions_ts.AdminWorkflowStepRun,
    Ui.WorkflowStepRunView
  >,
  WorkflowTriggerView: true satisfies Reads<
    admin_actions_ts.AdminWorkflowTrigger,
    Ui.WorkflowTriggerView
  >,
  WorkflowWaitView: true satisfies Reads<admin_actions_ts.AdminWorkflowWait, Ui.WorkflowWaitView>,
  WorkflowRunApprovalView: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRunApproval,
    Ui.WorkflowRunApprovalView
  >,
  WorkflowRunsApiResponse: true satisfies Reads<
    admin_actions_ts.AdminWorkflowRunsPage,
    Ui.WorkflowRunsApiResponse
  >,
  WorkflowDefinitionResult: true satisfies Reads<
    admin_actions_ts.AdminWorkflowDefinition,
    Ui.WorkflowDefinitionResult
  >,
  AdminAuditEntry: true satisfies Reads<admin_audit_ts.AdminAuditEntry, Ui.AdminAuditEntry>,
  AdminAuditApiResponse: true satisfies Reads<
    routes_audit_ts.AdminAuditApiResponse,
    Ui.AdminAuditApiResponse
  >,
  AdminUsersApiResponse: true satisfies Reads<
    routes_users_ts.AdminUsersApiResponse,
    Ui.AdminUsersApiResponse
  >,
  AdminDiffBlock: true satisfies Reads<admin_actions_ts.AdminDiffBlock, Ui.AdminDiffBlock>,
  ConsoleEntry: true satisfies Reads<console_source_ts.ConsoleEntry, Ui.ConsoleEntry>,
  ConsoleSource: true satisfies Reads<console_source_ts.ConsoleSource, Ui.ConsoleSource>,
  DashboardRole: true satisfies Reads<core.DashboardRole, Ui.DashboardRole>,
  EvalSuiteReport: true satisfies Reads<routes_system_ts.EvalSuiteReport, Ui.EvalSuiteReport>,
  ThreadEvent: true satisfies Reads<journal_threads_ts.ThreadDetailEvent, Ui.ThreadEvent>,
  WeeklyReportApiResponse: true satisfies Reads<
    admin_actions_ts.AdminWeeklyReportResult,
    Ui.WeeklyReportApiResponse
  >,
} as const;
