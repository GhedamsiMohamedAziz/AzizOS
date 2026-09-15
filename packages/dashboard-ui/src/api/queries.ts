/**
 * React Query read hooks, one per dashboard resource.
 *
 * POLLING: 10 s for everything live (`POLL_MS`) — the same cadence the
 * pre-React page used for its own `setInterval` refresh. Slow-moving or on-demand
 * resources (an agent's YAML, a persona, a prompt preview) do not poll at all:
 * they are refetched by the mutation that changed them, via `invalidate*` in
 * `mutations.ts`.
 *
 * QUERY KEYS live in `queryKeys` so a mutation can invalidate exactly the
 * subtree it touched instead of blowing the whole cache away.
 */
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';

import { ApiError, apiFetch } from './client';
import type {
  AdminAgentConfigResult,
  AdminAuditApiResponse,
  AdminPersonaDiffResult,
  AdminPersonaHistoryResult,
  AdminPersonaVersionDetail,
  AdminArchivedAgentEntry,
  AdminListCatalogResult,
  AdminListIntegrationsResult,
  AdminListSkillsResult,
  AdminMemoryResult,
  AdminPersonaResult,
  AdminPreviewPromptResult,
  AdminTaskDetailResult,
  AdminTestPolicyResult,
  AdminUsersApiResponse,
  AgentNowApiResponse,
  AgentSummary,
  AlertsApiResponse,
  ApprovalHistoryEntry,
  ApprovalsHistoryApiResponse,
  ApprovalHostView,
  BudgetsApiResponse,
  ClaudeStatusApiResponse,
  CompanyApiResponse,
  CompanyTimelineApiResponse,
  WeeklyReportApiResponse,
  ConfigSummaryApiResponse,
  CostsApiResponse,
  EvalSuiteReport,
  GithubPrsApiResponse,
  HealthzResponse,
  JournalEventView,
  JournalPageApiResponse,
  JournalSearchApiResponse,
  MeApiResponse,
  SetupStatusApiResponse,
  ThreadDetail,
  ThreadsApiResponse,
  TimelineApiResponse,
  AdminBackupsResult,
  AdminVersionResult,
  WatchApiResponse,
  WorkflowDefinitionResult,
  WorkflowDiffResult,
  WorkflowExample,
  WorkflowRunDetail,
  WorkflowRunEventsResult,
  WorkflowRunSummary,
  WorkflowRunsApiResponse,
  WorkflowSummary,
  WorkflowUpcoming,
  WorkflowVersionsResult,
} from './types';

/** Live-polling cadence, in milliseconds. */
export const POLL_MS = 10_000;

/**
 * The faster cadence a RUNNING workflow run is watched at (plan lot 4).
 *
 * A run's DAG is the one surface where an operator is waiting for a colour to
 * change while they look at it; ten seconds reads as a frozen page. It only
 * applies while the run is non-terminal — a finished run is never polled at
 * all.
 */
export const RUN_POLL_MS = 5_000;

/**
 * The paging + time-window vocabulary every LIST hook shares (lot « P2/P3 »
 * §2), mirroring the server's own `ListQuery`. Empty strings mean "no bound"
 * and are dropped from the URL rather than sent — the server would reject
 * them anyway, and a query key made of empty strings still identifies the
 * unfiltered page exactly once.
 */
export interface ListFilters {
  offset: number;
  limit: number;
  since: string;
  until: string;
}

/** The unfiltered first page, for a caller that only wants a default. */
export function defaultListFilters(limit: number): ListFilters {
  return { offset: 0, limit, since: '', until: '' };
}

/**
 * Two list routes USED to answer a bare array and now answer an envelope
 * (`/api/journal/<agent>`, `/api/approvals/history`). A bundle is served by
 * the server it talks to, so the two are normally in lockstep — but a tab left
 * open across a server upgrade, or a freshly built bundle in front of a
 * long-running dashboard process, is exactly the skew this codebase keeps
 * degrading gracefully for. So an array is accepted and wrapped, rather than
 * crashing the page on `data.entries.map`.
 */
function asEnvelope<T, K extends string>(
  payload: T[] | (Record<K, T[]> & { total?: number; truncated?: boolean; offset?: number }),
  key: K,
  limit: number,
): Record<K, T[]> & { total: number; offset: number; limit: number; truncated: boolean } {
  if (Array.isArray(payload)) {
    return {
      [key]: payload,
      total: payload.length,
      offset: 0,
      limit,
      // An old server capped by `limit` and said nothing; "we asked for N and
      // got N" is the only honest signal that more may exist.
      truncated: payload.length >= limit,
    } as Record<K, T[]> & { total: number; offset: number; limit: number; truncated: boolean };
  }
  return payload as Record<K, T[]> & {
    total: number;
    offset: number;
    limit: number;
    truncated: boolean;
  };
}

/** `ListFilters` as query parameters, with the empty bounds dropped. */
function listParams(filters: ListFilters): Record<string, string | number | undefined> {
  return {
    offset: filters.offset,
    limit: filters.limit,
    since: filters.since.length > 0 ? filters.since : undefined,
    until: filters.until.length > 0 ? filters.until : undefined,
  };
}

export const queryKeys = {
  agents: ['agents'] as const,
  health: ['health'] as const,
  claude: ['claude'] as const,
  alerts: (limit: number, severity?: string, agent?: string, state?: string) =>
    ['alerts', limit, severity ?? '', agent ?? '', state ?? ''] as const,
  approvals: ['approvals'] as const,
  approvalsHistory: (filters: ListFilters & { agent: string; status: string }) =>
    [
      'approvals',
      'history',
      filters.agent,
      filters.status,
      filters.offset,
      filters.limit,
      filters.since,
      filters.until,
    ] as const,
  costs: ['costs'] as const,
  budgets: ['budgets'] as const,
  watch: ['watch'] as const,
  company: ['company'] as const,
  /** `/api/company?include=cancelled` — the "Annulés" collapsible section. */
  companyCancelled: ['company', 'cancelled'] as const,
  /** `/api/company/timeline?project=` — one key per project (`''` = toute la company). */
  companyTimeline: (project: string) => ['company', 'timeline', project] as const,
  /** `/api/company/report-weekly` — the « Rapport de la semaine » card. */
  weeklyReport: ['company', 'report-weekly'] as const,
  evals: ['evals'] as const,
  configSummary: (agent: string) => ['config-summary', agent] as const,
  /** The ONE query allowed to resolve Slack channel names over the network. */
  configSummaryChannels: (agent: string) => ['config-summary', agent, 'channels'] as const,
  journal: (agent: string, filters: ListFilters & { type: string }) =>
    [
      'journal',
      agent,
      filters.type,
      filters.offset,
      filters.limit,
      filters.since,
      filters.until,
    ] as const,
  journalSearch: (q: string, agent: string | undefined, filters: ListFilters & { type: string }) =>
    [
      'journal',
      'search',
      q,
      agent ?? null,
      filters.type,
      filters.offset,
      filters.limit,
      filters.since,
      filters.until,
    ] as const,
  threads: (agent: string, filters: ListFilters & { kind: string; status: string }) =>
    [
      'threads',
      agent,
      filters.kind,
      filters.status,
      filters.offset,
      filters.limit,
      filters.since,
      filters.until,
    ] as const,
  threadDetail: (agent: string, thread: string) => ['threads', 'detail', agent, thread] as const,
  timeline: (agent: string, limit: number, types: string | undefined) =>
    ['timeline', agent, limit, types ?? null] as const,
  agentConfig: (agent: string) => ['admin', 'config', agent] as const,
  persona: (agent: string) => ['admin', 'persona', agent] as const,
  personaPreview: (agent: string) => ['admin', 'persona', 'preview', agent] as const,
  policyTest: (agent: string, tool: string, input: string) =>
    ['admin', 'policy', 'test', agent, tool, input] as const,
  skills: (agent: string) => ['admin', 'skills', agent] as const,
  skillCatalog: ['admin', 'skills', 'catalog'] as const,
  integrations: (agent: string) => ['admin', 'integrations', agent] as const,
  archived: ['admin', 'archived'] as const,
  /* --- lot « Sauvegarde, restauration, mise a jour » (ADR-0011) ---------- */
  backups: ['admin', 'backups'] as const,
  version: ['admin', 'version'] as const,
  memory: (agent: string, q: string, limit: number, scope?: string, sort?: string) =>
    ['memory', agent, q, limit, scope ?? '', sort ?? ''] as const,
  task: (id: string) => ['admin', 'task', id] as const,
  setupStatus: ['setup-status'] as const,
  githubPrs: (agent: string) => ['github', 'prs', agent] as const,
  /* --- lot « Utilisateurs & rôles » -------------------------------------- */
  me: ['me'] as const,
  users: ['admin', 'users'] as const,
  /* --- lot « P1 produit » ------------------------------------------------ */
  agentNow: (agent: string) => ['agents', agent, 'now'] as const,
  personaHistory: (agent: string) => ['admin', 'persona', 'history', agent] as const,
  personaVersion: (agent: string, id: string) =>
    ['admin', 'persona', 'history', agent, id] as const,
  personaDiff: (agent: string, id: string, to: string) =>
    ['admin', 'persona', 'history', agent, id, 'diff', to] as const,
  audit: (params: {
    limit: number;
    offset: number;
    actor: string;
    action: string;
    agent: string;
    since: string;
  }) =>
    [
      'admin',
      'audit',
      params.limit,
      params.offset,
      params.actor,
      params.action,
      params.agent,
      params.since,
    ] as const,
  /* --- lot 4 « workflows » ------------------------------------------------ */
  workflows: ['workflows'] as const,
  workflow: (name: string) => ['workflows', 'definition', name] as const,
  workflowVersions: (name: string) => ['workflows', 'definition', name, 'history'] as const,
  workflowDiff: (name: string, at: string) =>
    ['workflows', 'definition', name, 'history', at, 'diff'] as const,
  workflowRuns: (filters: { name: string; status: string; since: string; limit: number }) =>
    ['workflows', 'runs', filters.name, filters.status, filters.since, filters.limit] as const,
  workflowRun: (id: string) => ['workflows', 'runs', 'detail', id] as const,
  workflowRunEvents: (id: string) => ['workflows', 'runs', 'detail', id, 'events'] as const,
  workflowUpcoming: (hours: number) => ['workflows', 'upcoming', hours] as const,
  workflowExamples: ['workflows', 'examples'] as const,
};

/* -------------------------------------------------------- fleet --------- */

export function useAgents(): UseQueryResult<AgentSummary[]> {
  return useQuery({
    queryKey: queryKeys.agents,
    queryFn: () => apiFetch<AgentSummary[]>('/api/agents'),
    refetchInterval: POLL_MS,
  });
}

/**
 * `/healthz` is the one unauthenticated route, and it answers HTTP **503 with
 * a complete, valid payload** when the fleet is `down`. That 503 is the
 * ANSWER, not a failure, so it is listed in `acceptStatus` and the body is
 * used exactly as a 200's would be — the Système page shows a real "down"
 * card instead of an error box. `retry: false` keeps a legitimately-down
 * fleet from being retried into a spinner.
 */
export function useHealth(): UseQueryResult<HealthzResponse> {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: () => apiFetch<HealthzResponse>('/healthz', { acceptStatus: [503] }),
    refetchInterval: POLL_MS,
    retry: false,
  });
}

export function useClaudeStatus(): UseQueryResult<ClaudeStatusApiResponse> {
  return useQuery({
    queryKey: queryKeys.claude,
    queryFn: () => apiFetch<ClaudeStatusApiResponse>('/api/claude'),
    refetchInterval: POLL_MS,
  });
}

/**
 * `GET /api/alerts`. `severity`, `agent` and `state` are additive filters: an
 * older server ignores the query parameters entirely and answers exactly as
 * it always did, so the card degrades to "no filtering" rather than breaking.
 */
export function useAlerts(
  limit = 20,
  filters: { severity?: string; agent?: string; state?: 'all' | 'open' | 'acked' } = {},
): UseQueryResult<AlertsApiResponse> {
  const { severity, agent, state } = filters;
  return useQuery({
    queryKey: queryKeys.alerts(limit, severity, agent, state),
    queryFn: () =>
      apiFetch<AlertsApiResponse>('/api/alerts', {
        params: {
          limit,
          severity,
          agent,
          // `all` is the server default: sending it would only make the key
          // and the URL noisier.
          state: state !== undefined && state !== 'all' ? state : undefined,
        },
      }),
    refetchInterval: POLL_MS,
  });
}

/* ------------------------------------------- sauvegardes et version ----- */

/**
 * Archives on disk plus the `backup:` schedule. Admin-only in BOTH directions
 * (the listing names absolute paths and says which archives are unencrypted --
 * i.e. exactly where the fleet's secrets lie in clear), so a non-admin gets a
 * 403 here and the card renders nothing.
 */
export function useBackups(enabled = true): UseQueryResult<AdminBackupsResult> {
  return useQuery({
    queryKey: queryKeys.backups,
    queryFn: () => apiFetch<AdminBackupsResult>('/api/admin/backups'),
    enabled,
    refetchInterval: POLL_MS,
  });
}

/**
 * Local version vs newest known tag. The server caches the remote lookup for
 * an hour, so polling this at the usual rate costs nothing; `checkedAt` says
 * how old the answer really is.
 */
export function useVersion(enabled = true): UseQueryResult<AdminVersionResult> {
  return useQuery({
    queryKey: queryKeys.version,
    queryFn: () => apiFetch<AdminVersionResult>('/api/admin/version'),
    enabled,
    refetchInterval: POLL_MS,
  });
}

export function useWatch(): UseQueryResult<WatchApiResponse> {
  return useQuery({
    queryKey: queryKeys.watch,
    queryFn: () => apiFetch<WatchApiResponse>('/api/watch'),
    refetchInterval: POLL_MS,
  });
}

/* ------------------------------------------------------ approvals ------- */

export function useApprovals(): UseQueryResult<ApprovalHostView[]> {
  return useQuery({
    queryKey: queryKeys.approvals,
    queryFn: () => apiFetch<ApprovalHostView[]>('/api/approvals'),
    refetchInterval: POLL_MS,
  });
}

/**
 * `GET /api/approvals/history` — one page, filtered by agent, outcome and
 * time window. The response is an ENVELOPE (`{ entries, total, … }`), which is
 * what makes "Charger plus" able to say how much is left.
 */
export function useApprovalsHistory(
  filters: ListFilters & { agent: string; status: string },
): UseQueryResult<ApprovalsHistoryApiResponse> {
  return useQuery({
    queryKey: queryKeys.approvalsHistory(filters),
    queryFn: async () =>
      asEnvelope(
        await apiFetch<ApprovalsHistoryApiResponse | ApprovalHistoryEntry[]>(
          '/api/approvals/history',
          {
            params: {
              ...listParams(filters),
              agent: filters.agent.length > 0 ? filters.agent : undefined,
              status: filters.status.length > 0 ? filters.status : undefined,
            },
          },
        ),
        'entries',
        filters.limit,
      ),
    refetchInterval: POLL_MS,
  });
}

/* ------------------------------------------------ money & company ------- */

export function useCosts(): UseQueryResult<CostsApiResponse> {
  return useQuery({
    queryKey: queryKeys.costs,
    queryFn: () => apiFetch<CostsApiResponse>('/api/costs'),
    refetchInterval: POLL_MS,
  });
}

export function useBudgets(): UseQueryResult<BudgetsApiResponse> {
  return useQuery({
    queryKey: queryKeys.budgets,
    queryFn: () => apiFetch<BudgetsApiResponse>('/api/budgets'),
    refetchInterval: POLL_MS,
  });
}

export function useCompany(): UseQueryResult<CompanyApiResponse> {
  return useQuery({
    queryKey: queryKeys.company,
    // `include=done` adds the 50 most recently finished tasks, which the
    // board's "Terminées" column renders.
    queryFn: () => apiFetch<CompanyApiResponse>('/api/company', { params: { include: 'done' } }),
    refetchInterval: POLL_MS,
  });
}

/**
 * `GET /api/company?include=cancelled` — same payload as {@link useCompany}
 * but with cancelled goals/projects/tasks folded back in, for the "Annulés"
 * collapsible section. Only fetched when `enabled` (the section is expanded)
 * so a page that never opens it never pays for the extra query.
 */
export function useCompanyCancelled(enabled: boolean): UseQueryResult<CompanyApiResponse> {
  return useQuery({
    queryKey: queryKeys.companyCancelled,
    queryFn: () =>
      apiFetch<CompanyApiResponse>('/api/company', { params: { include: 'cancelled' } }),
    enabled,
    refetchInterval: POLL_MS,
  });
}

/**
 * `GET /api/company/timeline[?project=]` (lot « Tâches ++ » §3).
 *
 * A separate query from {@link useCompany} rather than a widening of it: the
 * board needs open tasks and the timeline needs finished ones too, with their
 * dependency edges — two different reads of the same database, and the page
 * that shows one must not pay for the other.
 */
export function useCompanyTimeline(project: string): UseQueryResult<CompanyTimelineApiResponse> {
  return useQuery({
    queryKey: queryKeys.companyTimeline(project),
    queryFn: () =>
      apiFetch<CompanyTimelineApiResponse>('/api/company/timeline', {
        params: project === '' ? {} : { project },
      }),
    refetchInterval: POLL_MS,
  });
}

/**
 * `GET /api/company/report-weekly` (lot « Tâches ++ » §4).
 *
 * `retry: false` and a long interval on purpose: a server older than this
 * bundle answers 404, and the card then disappears rather than retrying a
 * route that will never exist. A week does not change every ten seconds.
 */
export function useWeeklyReport(): UseQueryResult<WeeklyReportApiResponse> {
  return useQuery({
    queryKey: queryKeys.weeklyReport,
    queryFn: () => apiFetch<WeeklyReportApiResponse>('/api/company/report-weekly'),
    refetchInterval: 5 * 60_000,
    retry: false,
  });
}

export function useEvals(): UseQueryResult<EvalSuiteReport[]> {
  return useQuery({
    queryKey: queryKeys.evals,
    queryFn: () => apiFetch<EvalSuiteReport[]>('/api/evals'),
    refetchInterval: POLL_MS,
  });
}

/** `GET /api/setup-status` — the onboarding checklist shown atop "Vue d'ensemble". */
export function useSetupStatus(): UseQueryResult<SetupStatusApiResponse> {
  return useQuery({
    queryKey: queryKeys.setupStatus,
    queryFn: () => apiFetch<SetupStatusApiResponse>('/api/setup-status'),
    refetchInterval: POLL_MS,
  });
}

/* -------------------------------------------------- per-agent ----------- */

export function useConfigSummary(
  agent: string | undefined,
): UseQueryResult<ConfigSummaryApiResponse> {
  return useQuery({
    queryKey: queryKeys.configSummary(agent ?? ''),
    queryFn: () =>
      apiFetch<ConfigSummaryApiResponse>('/api/config-summary', { params: { agent: agent ?? '' } }),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: POLL_MS,
  });
}

/**
 * The SAME route with `resolveChannels=1` — the only call in the whole
 * dashboard allowed to make the server ask Slack for channel names.
 *
 * It deliberately does NOT poll and never retries: it runs once when an
 * agent's view opens, warms the server's 24 h disk cache, and every later
 * poll of {@link useConfigSummary} then reads the names for free. Polling it
 * would be a `conversations.info` call per channel every ten seconds, which
 * is how a workspace gets rate-limited.
 */
export function useConfigSummaryChannels(
  agent: string | undefined,
): UseQueryResult<ConfigSummaryApiResponse> {
  return useQuery({
    queryKey: queryKeys.configSummaryChannels(agent ?? ''),
    queryFn: () =>
      apiFetch<ConfigSummaryApiResponse>('/api/config-summary', {
        params: { agent: agent ?? '', resolveChannels: 1 },
      }),
    enabled: agent !== undefined && agent.length > 0,
    staleTime: 60 * 60 * 1000,
    retry: false,
  });
}

export function useJournal(
  agent: string | undefined,
  filters: ListFilters & { type: string },
): UseQueryResult<JournalPageApiResponse> {
  return useQuery({
    queryKey: queryKeys.journal(agent ?? '', filters),
    queryFn: async () =>
      asEnvelope(
        await apiFetch<JournalPageApiResponse | JournalEventView[]>(
          `/api/journal/${encodeURIComponent(agent ?? '')}`,
          {
            params: {
              ...listParams(filters),
              type: filters.type.length > 0 ? filters.type : undefined,
            },
          },
        ),
        'events',
        filters.limit,
      ),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: POLL_MS,
  });
}

export function useJournalSearch(
  q: string,
  agent: string | undefined,
  filters: ListFilters & { type: string },
): UseQueryResult<JournalSearchApiResponse> {
  return useQuery({
    queryKey: queryKeys.journalSearch(q, agent, filters),
    queryFn: () =>
      apiFetch<JournalSearchApiResponse>('/api/journal/search', {
        params: {
          ...listParams(filters),
          q,
          agent,
          type: filters.type.length > 0 ? filters.type : undefined,
        },
      }),
    enabled: q.trim().length > 0,
  });
}

export function useThreads(
  agent: string | undefined,
  filters: ListFilters & { kind: string; status: string },
): UseQueryResult<ThreadsApiResponse> {
  return useQuery({
    queryKey: queryKeys.threads(agent ?? '', filters),
    queryFn: () =>
      apiFetch<ThreadsApiResponse>('/api/threads', {
        params: {
          ...listParams(filters),
          agent: agent ?? '',
          // The server calls the thread-kind filter `type`, like every other
          // list route, so the UI's `kind` maps onto it here rather than
          // introducing a fifth name for the same idea.
          type: filters.kind.length > 0 ? filters.kind : undefined,
          status: filters.status.length > 0 ? filters.status : undefined,
        },
      }),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: POLL_MS,
  });
}

export function useThreadDetail(
  agent: string | undefined,
  thread: string | undefined,
): UseQueryResult<ThreadDetail> {
  return useQuery({
    queryKey: queryKeys.threadDetail(agent ?? '', thread ?? ''),
    queryFn: () =>
      apiFetch<ThreadDetail>('/api/threads/detail', {
        params: { agent: agent ?? '', thread: thread ?? '' },
      }),
    enabled: agent !== undefined && agent.length > 0 && thread !== undefined && thread.length > 0,
  });
}

export function useTimeline(
  agent: string | undefined,
  limit = 200,
  types?: string,
): UseQueryResult<TimelineApiResponse> {
  return useQuery({
    queryKey: queryKeys.timeline(agent ?? '', limit, types),
    queryFn: () =>
      apiFetch<TimelineApiResponse>('/api/timeline', {
        params: { agent: agent ?? '', limit, types },
      }),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: POLL_MS,
  });
}

/** `GET /api/github/prs?agent=` — one agent's open PRs and their CI badges. */
export function useGithubPrs(agent: string | undefined): UseQueryResult<GithubPrsApiResponse> {
  return useQuery({
    queryKey: queryKeys.githubPrs(agent ?? ''),
    queryFn: () =>
      apiFetch<GithubPrsApiResponse>('/api/github/prs', { params: { agent: agent ?? '' } }),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: POLL_MS,
  });
}

/**
 * Every agent's open PRs at once, fanned out with `useQueries` — the
 * "toutes les PR ouvertes des agents" view on "Vue d'ensemble" has no
 * single-agent query to hang off, so it polls one per agent name given.
 */
export function useGithubPrsMany(agents: string[]): UseQueryResult<GithubPrsApiResponse>[] {
  return useQueries({
    queries: agents.map((agent) => ({
      queryKey: queryKeys.githubPrs(agent),
      queryFn: () => apiFetch<GithubPrsApiResponse>('/api/github/prs', { params: { agent } }),
      refetchInterval: POLL_MS,
    })),
  });
}

/* ------------------------------------------------- admin (reads) -------- */
/* These 404 when the dashboard was launched without admin actions injected. */

export function useAgentConfig(agent: string | undefined): UseQueryResult<AdminAgentConfigResult> {
  return useQuery({
    queryKey: queryKeys.agentConfig(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminAgentConfigResult>('/api/admin/config', { params: { agent: agent ?? '' } }),
    enabled: agent !== undefined && agent.length > 0,
  });
}

export function usePersona(agent: string | undefined): UseQueryResult<AdminPersonaResult> {
  return useQuery({
    queryKey: queryKeys.persona(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminPersonaResult>('/api/admin/persona', { params: { agent: agent ?? '' } }),
    enabled: agent !== undefined && agent.length > 0,
  });
}

export function usePersonaPreview(
  agent: string | undefined,
  enabled: boolean,
): UseQueryResult<AdminPreviewPromptResult> {
  return useQuery({
    queryKey: queryKeys.personaPreview(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminPreviewPromptResult>('/api/admin/persona/preview', {
        params: { agent: agent ?? '' },
      }),
    enabled: enabled && agent !== undefined && agent.length > 0,
  });
}

/** The policy simulator: a REAL engine decision, so it only runs when a tool has been typed. */
export function usePolicyTest(
  agent: string | undefined,
  tool: string,
  input: string,
  enabled: boolean,
): UseQueryResult<AdminTestPolicyResult> {
  return useQuery({
    queryKey: queryKeys.policyTest(agent ?? '', tool, input),
    queryFn: () =>
      apiFetch<AdminTestPolicyResult>('/api/admin/policy/test', {
        params: { agent: agent ?? '', tool, input: input.length > 0 ? input : undefined },
      }),
    enabled: enabled && agent !== undefined && agent.length > 0 && tool.trim().length > 0,
  });
}

export function useSkills(agent: string | undefined): UseQueryResult<AdminListSkillsResult> {
  return useQuery({
    queryKey: queryKeys.skills(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminListSkillsResult>('/api/admin/skills', { params: { agent: agent ?? '' } }),
    enabled: agent !== undefined && agent.length > 0,
  });
}

export function useSkillCatalog(enabled: boolean): UseQueryResult<AdminListCatalogResult> {
  return useQuery({
    queryKey: queryKeys.skillCatalog,
    queryFn: () => apiFetch<AdminListCatalogResult>('/api/admin/skills/catalog'),
    enabled,
  });
}

export function useIntegrations(
  agent: string | undefined,
): UseQueryResult<AdminListIntegrationsResult> {
  return useQuery({
    queryKey: queryKeys.integrations(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminListIntegrationsResult>('/api/admin/integrations', {
        params: { agent: agent ?? '' },
      }),
    enabled: agent !== undefined && agent.length > 0,
  });
}

export function useArchivedAgents(enabled: boolean): UseQueryResult<AdminArchivedAgentEntry[]> {
  return useQuery({
    queryKey: queryKeys.archived,
    queryFn: () => apiFetch<AdminArchivedAgentEntry[]>('/api/admin/agents/archived'),
    enabled,
  });
}

/**
 * `GET /api/memory`. `scope` and `sort` are additive (mémoire v2): an older
 * server ignores both query parameters and answers exactly as it always did,
 * with `stats` and the per-entry usage fields simply absent from the payload.
 */
export function useMemory(
  agent: string | undefined,
  q: string,
  limit = 20,
  scope?: string,
  sort?: 'recent' | 'recalled',
): UseQueryResult<AdminMemoryResult> {
  return useQuery({
    queryKey: queryKeys.memory(agent ?? '', q, limit, scope, sort),
    queryFn: () =>
      apiFetch<AdminMemoryResult>('/api/memory', {
        params: {
          agent: agent ?? '',
          q: q.length > 0 ? q : undefined,
          limit,
          scope,
          sort,
        },
      }),
    enabled: agent !== undefined && agent.length > 0,
  });
}

export function useTask(id: string | undefined): UseQueryResult<AdminTaskDetailResult> {
  return useQuery({
    queryKey: queryKeys.task(id ?? ''),
    queryFn: () =>
      apiFetch<AdminTaskDetailResult>('/api/admin/company/task', {
        params: { id: id ?? '' },
      }),
    enabled: id !== undefined && id.length > 0,
  });
}

/* --------------------------------------------- lot « P1 produit » ------- */

/**
 * Polling cadence that GIVES UP on a 404.
 *
 * Every route below is additive, so a dashboard bundle talking to a server
 * that predates it gets a 404 — forever, until that server is restarted.
 * Polling it every ten seconds would fill the console with identical failures
 * and put a request on the wire that can never succeed. Any OTHER failure is
 * transient (a host mid-restart, a busy database) and keeps polling.
 */
function pollUnlessMissing(query: { state: { error: Error | null } }): number | false {
  const error = query.state.error;
  return error instanceof ApiError && error.status === 404 ? false : POLL_MS;
}

/**
 * `GET /api/agents/<name>/now` — the "en ce moment" card.
 *
 * `retry: false` because the single most likely non-2xx here is a **404 from
 * a server that predates the route**, and retrying that only delays the
 * moment the card can decide to render nothing. A real transient failure is
 * covered by the 10 s poll.
 */
export function useAgentNow(agent: string | undefined): UseQueryResult<AgentNowApiResponse> {
  return useQuery({
    queryKey: queryKeys.agentNow(agent ?? ''),
    queryFn: () =>
      apiFetch<AgentNowApiResponse>(`/api/agents/${encodeURIComponent(agent ?? '')}/now`),
    enabled: agent !== undefined && agent.length > 0,
    refetchInterval: pollUnlessMissing,
    retry: false,
  });
}

export function usePersonaHistory(
  agent: string | undefined,
): UseQueryResult<AdminPersonaHistoryResult> {
  return useQuery({
    queryKey: queryKeys.personaHistory(agent ?? ''),
    queryFn: () =>
      apiFetch<AdminPersonaHistoryResult>('/api/admin/persona/history', {
        params: { agent: agent ?? '' },
      }),
    enabled: agent !== undefined && agent.length > 0,
    retry: false,
  });
}

export function usePersonaVersion(
  agent: string | undefined,
  id: string | undefined,
): UseQueryResult<AdminPersonaVersionDetail> {
  return useQuery({
    queryKey: queryKeys.personaVersion(agent ?? '', id ?? ''),
    queryFn: () =>
      apiFetch<AdminPersonaVersionDetail>('/api/admin/persona/history/detail', {
        params: { agent: agent ?? '', id: id ?? '' },
      }),
    enabled: agent !== undefined && agent.length > 0 && id !== undefined && id.length > 0,
  });
}

/** `to` omitted compares the version against the CURRENT prompt — the pre-restore question. */
export function usePersonaDiff(
  agent: string | undefined,
  id: string | undefined,
  to?: string,
): UseQueryResult<AdminPersonaDiffResult> {
  return useQuery({
    queryKey: queryKeys.personaDiff(agent ?? '', id ?? '', to ?? 'current'),
    queryFn: () =>
      apiFetch<AdminPersonaDiffResult>('/api/admin/persona/history/diff', {
        params: { agent: agent ?? '', id: id ?? '', to },
      }),
    enabled: agent !== undefined && agent.length > 0 && id !== undefined && id.length > 0,
  });
}

export interface AuditFilters {
  limit: number;
  offset: number;
  actor: string;
  action: string;
  agent: string;
  since: string;
}

/**
 * `GET /api/admin/audit`. Empty filter strings are dropped rather than sent,
 * so the URL only ever carries what the operator actually typed.
 */
export function useAudit(filters: AuditFilters): UseQueryResult<AdminAuditApiResponse> {
  return useQuery({
    queryKey: queryKeys.audit(filters),
    queryFn: () =>
      apiFetch<AdminAuditApiResponse>('/api/admin/audit', {
        params: {
          limit: filters.limit,
          offset: filters.offset,
          actor: filters.actor.length > 0 ? filters.actor : undefined,
          action: filters.action.length > 0 ? filters.action : undefined,
          agent: filters.agent.length > 0 ? filters.agent : undefined,
          since: filters.since.length > 0 ? filters.since : undefined,
        },
      }),
    refetchInterval: pollUnlessMissing,
    retry: false,
  });
}

/* --------------------------------------- utilisateurs & rôles ----------- */

/**
 * Who am I, and what will the server let me do?
 *
 * This is the gate the whole app hangs on: a 401 here means the token is
 * missing, wrong or disabled, and the shell shows the login page instead of a
 * screenful of failed panels. It never retries — retrying a rejected
 * credential only delays the login form — and it refetches on focus so a
 * revoked account is noticed when the operator comes back to the tab.
 */
export function useMe(): UseQueryResult<MeApiResponse> {
  return useQuery({
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => apiFetch<MeApiResponse>('/api/me', { signal }),
    retry: false,
    staleTime: 30_000,
  });
}

/** `GET /api/admin/users` — admin-only, so the card that uses it is admin-only too. */
export function useUsers(enabled: boolean): UseQueryResult<AdminUsersApiResponse> {
  return useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => apiFetch<AdminUsersApiResponse>('/api/admin/users', { signal }),
    enabled,
  });
}

/* -------------------------------------------------- lot 4 « workflows » --- */
/*
 * EVERY hook below `retry: false` + `pollUnlessMissing`. All of these routes
 * are additive: a bundle in front of a lot-2 dashboard gets a 404 that will
 * never become a 200 until that process restarts, and the page turns each one
 * into a « fonction indisponible sur ce serveur » card rather than a spinner.
 */

/** `GET /api/workflows` — the list, polled like every other live surface. */
export function useWorkflows(): UseQueryResult<WorkflowSummary[]> {
  return useQuery({
    queryKey: queryKeys.workflows,
    queryFn: () => apiFetch<WorkflowSummary[]>('/api/workflows'),
    refetchInterval: pollUnlessMissing,
    retry: false,
  });
}

/** `GET /api/workflows/<name>` — YAML source, parse and validation. */
export function useWorkflow(name: string | undefined): UseQueryResult<WorkflowDefinitionResult> {
  return useQuery({
    queryKey: queryKeys.workflow(name ?? ''),
    queryFn: () =>
      apiFetch<WorkflowDefinitionResult>(`/api/workflows/${encodeURIComponent(name ?? '')}`),
    enabled: name !== undefined && name.length > 0,
    retry: false,
  });
}

export function useWorkflowVersions(
  name: string | undefined,
): UseQueryResult<WorkflowVersionsResult> {
  return useQuery({
    queryKey: queryKeys.workflowVersions(name ?? ''),
    queryFn: () =>
      apiFetch<WorkflowVersionsResult>(`/api/workflows/${encodeURIComponent(name ?? '')}/history`),
    enabled: name !== undefined && name.length > 0,
    retry: false,
  });
}

/** A version against the CURRENT file — « what would Restaurer change? ». */
export function useWorkflowDiff(
  name: string | undefined,
  at: string | undefined,
): UseQueryResult<WorkflowDiffResult> {
  return useQuery({
    queryKey: queryKeys.workflowDiff(name ?? '', at ?? ''),
    queryFn: () =>
      apiFetch<WorkflowDiffResult>(
        `/api/workflows/${encodeURIComponent(name ?? '')}/history/${encodeURIComponent(at ?? '')}/diff`,
      ),
    enabled: name !== undefined && name.length > 0 && at !== undefined && at.length > 0,
    retry: false,
  });
}

/**
 * `GET /api/workflows/runs` — one page.
 *
 * The lot-2 server answered a BARE ARRAY here; `asEnvelope` accepts both, so
 * a bundle in front of one still lists runs (and honestly reports « au moins
 * N » instead of a total it was never told).
 */
export function useWorkflowRuns(filters: {
  name: string;
  status: string;
  since: string;
  limit: number;
}): UseQueryResult<WorkflowRunsApiResponse> {
  return useQuery({
    queryKey: queryKeys.workflowRuns(filters),
    queryFn: async () =>
      asEnvelope(
        await apiFetch<WorkflowRunsApiResponse | WorkflowRunSummary[]>('/api/workflows/runs', {
          params: {
            limit: filters.limit,
            name: filters.name.length > 0 ? filters.name : undefined,
            status: filters.status.length > 0 ? filters.status : undefined,
            since: filters.since.length > 0 ? filters.since : undefined,
          },
        }),
        'runs',
        filters.limit,
      ),
    refetchInterval: pollUnlessMissing,
    retry: false,
  });
}

/**
 * `GET /api/workflows/runs/<id>`.
 *
 * `live` polls every 5 s (plan lot 4, point 2: « auto-rafraîchissement 5 s
 * tant que le run n'est pas terminal »). A finished run never changes again,
 * so polling it would be a request per five seconds forever on a page an
 * operator leaves open.
 */
export function useWorkflowRun(
  id: string | undefined,
  live: boolean,
): UseQueryResult<WorkflowRunDetail> {
  return useQuery({
    queryKey: queryKeys.workflowRun(id ?? ''),
    queryFn: () =>
      apiFetch<WorkflowRunDetail>(`/api/workflows/runs/${encodeURIComponent(id ?? '')}`),
    enabled: id !== undefined && id.length > 0,
    refetchInterval: live ? RUN_POLL_MS : false,
    retry: false,
  });
}

/** The engine's own journal, filtered to one run. */
export function useWorkflowRunEvents(
  id: string | undefined,
  live: boolean,
): UseQueryResult<WorkflowRunEventsResult> {
  return useQuery({
    queryKey: queryKeys.workflowRunEvents(id ?? ''),
    queryFn: () =>
      apiFetch<WorkflowRunEventsResult>(
        `/api/workflows/runs/${encodeURIComponent(id ?? '')}/events`,
        { params: { limit: 200 } },
      ),
    enabled: id !== undefined && id.length > 0,
    refetchInterval: live ? RUN_POLL_MS : false,
    retry: false,
  });
}

/** `GET /api/workflows/upcoming?hours=` — the « prochains passages » card. */
export function useWorkflowUpcoming(hours = 168): UseQueryResult<WorkflowUpcoming[]> {
  return useQuery({
    queryKey: queryKeys.workflowUpcoming(hours),
    queryFn: () => apiFetch<WorkflowUpcoming[]>('/api/workflows/upcoming', { params: { hours } }),
    refetchInterval: pollUnlessMissing,
    retry: false,
  });
}

/** The definitions shipped in the repository. Only fetched when a dialog opens. */
export function useWorkflowExamples(enabled: boolean): UseQueryResult<WorkflowExample[]> {
  return useQuery({
    queryKey: queryKeys.workflowExamples,
    queryFn: () => apiFetch<WorkflowExample[]>('/api/workflows/examples'),
    enabled,
    retry: false,
  });
}
