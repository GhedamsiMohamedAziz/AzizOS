/**
 * Wire types for the AZIZ dashboard API.
 *
 * SOURCE OF TRUTH — these are a hand-kept MIRROR of, in this order:
 *   - `packages/web/src/dashboard-server.ts` (the `*ApiResponse` interfaces and
 *     the shapes written by each route handler),
 *   - `packages/web/src/admin-actions.ts` (every `Admin*Params` / `Admin*Result`),
 *   - `packages/web/src/journal-threads.ts` (`ThreadSummary`, `ThreadDetail`),
 *   - `packages/web/src/journal-verify.ts` (`JournalVerifyStatus`).
 *
 * WHY A MIRROR AND NOT AN IMPORT: `@aziz/web` is a NodeNext package whose
 * public entry (`index.ts`) re-exports `dashboard-server.js`, which imports
 * `node:http`, `node:fs`, `@aziz/agent-host` and `@aziz/company`. Depending on
 * it from a browser bundle would drag the entire Node server graph into Vite's
 * module graph for the sake of a handful of interfaces. `admin-actions.ts` is
 * pure types and would be importable on its own, but `@aziz/web` publishes no
 * subpath export for it, and adding one just to reach types would couple the
 * server's export map to the front-end's convenience.
 *
 * KEEPING IT HONEST: `packages/web/src/dashboard-server.test.ts` exercises
 * every route for real against a real server, so a server-side shape change
 * shows up there; this file must be updated in the same commit. Nothing here
 * is validated at runtime — the dashboard talks to its own server on
 * 127.0.0.1 behind a token, not to an untrusted third party.
 */

/* -------------------------------------------------- read-only API -------- */

/** `GET /healthz` (the one UNAUTHENTICATED route). HTTP 503 when `status === 'down'`. */
export interface HealthzResponse {
  status: 'ok' | 'degraded' | 'down';
  agents: {
    total: number;
    alive: number;
    suspended: number;
    unhealthy: number;
    /** Configured, non-archived, non-suspended agents whose host process is gone. */
    dead: number;
  };
  supervisor: { alive: boolean };
  /** `critical` alerts journaled in the last 24 h. */
  recentCriticalAlerts: number;
  lastAlert?: { severity: string; kind: string; ts: string };
}

/** Journal chain verification verdict for one agent (`journal-verify.ts`). */
export type JournalVerifyStatus =
  | { status: 'ok' }
  | { status: 'empty' }
  | { status: 'broken'; brokenAtSeq: number }
  | { status: 'unverifiable'; reason: string };

/** An agent paused by the host after hitting the Claude subscription ceiling. */
export interface Suspension {
  reason: 'subscription_limit';
  window: string;
  since: string;
  resumeAt: string;
}

/** `GET /api/agents` element. */
export interface AgentSummary {
  name: string;
  config: 'valide' | 'invalide' | 'absent';
  host: { alive: boolean; pid: number | null };
  lastJournalEventAgeMs: number | null;
  heartbeatAgeMs: number | null;
  verify: JournalVerifyStatus;
  suspended: Suspension | null;
  /**
   * The agent's own Slack user id (`aziz team link`), or `null` when it was
   * never resolved. Additive: an older server omits it, and the peers editor
   * then offers nobody rather than declaring a peer with no id.
   */
  slackUserId?: string | null;
  /**
   * Whether the server has an `avatar.svg` for this agent. Additive: an older
   * server omits it, and the UI then shows the coloured initial and puts
   * nothing on the wire.
   */
  hasAvatar?: boolean;
}

/** `GET /api/config-summary?agent=` — every block is absent when the config is invalid or missing. */
export interface ConfigSummaryApiResponse {
  available: boolean;
  error?: string;
  detail?: string;
  role?: string;
  /** Default model tier; the host maps it to a real Claude model at spawn. */
  tier?: string;
  /** Tier for conversation turns; absent means `standard`. */
  tierConversation?: string;
  profile?: string;
  identity?: {
    firstName: string;
    displayName: string;
    email: string;
    timezone: string;
    language: string;
  };
  slack?: {
    connected: boolean;
    channels: string[];
    listen: string[];
    /** `channelId -> name`, from the server's 24 h cache. Absent ids stay ids. */
    channelNames?: Record<string, string>;
    /** `slack.peer_exchange_limit`. */
    peerExchangeLimit?: number;
  };
  /** The operational half of `mail:`, absent when the agent has no mailbox. */
  mail?: {
    allowSenders: string[];
    sendPolicy: 'ask' | 'auto';
    autoSendDomains: string[];
    pollInterval: string;
  };
  autonomy?: { level: string; askOnlyFor: string[] };
  policy?: {
    autoCount: number;
    askCount: number;
    denyCount: number;
    /** Never truncated. */
    deny: string[];
    /** Head only, max 12 — use `autoAll` for the whole list. */
    auto: string[];
    autoAll: string[];
    ask: string[];
    askTimeout: string;
    askTimeouts: Array<{ match: string; timeout: string }>;
    protectedDeny: string[];
  };
  capabilities?: {
    skillAcquisition: string;
    selfImprovement: string;
    subagents: string;
    codeExec: boolean;
  };
  memory?: { scopes: string[]; nightlyRetro?: string };
  limits?: {
    maxTurnsPerTask: number;
    budgets: { perTask: number; perDay: number; perMonth: number };
  };
  /** Omitted entirely when the agent has no peers. */
  peers?: Array<{ name: string; user_id: string }>;
}

/** `GET /api/journal/<agent>` element. */
export interface JournalEventView {
  seq: number;
  ts: string;
  type: string;
  sizeBytes: number;
  /** Truncated `JSON.stringify` of the event payload. */
  preview: string;
}

export type ThreadKind = 'slack' | 'task' | 'ambient' | 'retro' | 'other';
export type ThreadOutcome = 'done' | 'failed' | 'rate_limited' | 'running';

export interface ThreadApprovalCounts {
  requested: number;
  granted: number;
  denied: number;
  expired: number;
}

/** `GET /api/threads?agent=` element. */
export interface ThreadSummary {
  threadId: string;
  kind: ThreadKind;
  channelId?: string;
  firstAt: string;
  lastAt: string;
  turns: number;
  toolCalls: number;
  approvals: ThreadApprovalCounts;
  costUsd: number;
  lastOutcome: ThreadOutcome;
  title: string;
}

export interface ThreadsApiResponse {
  threads: ThreadSummary[];
  truncated: boolean;
  /** Matching threads before paging. Additive: an older server omits it. */
  total?: number;
  offset?: number;
  limit?: number;
}

/** `GET /api/journal/<agent>` — one page, newest first. */
export interface JournalPageApiResponse {
  events: JournalEventView[];
  total: number;
  offset: number;
  limit: number;
  truncated: boolean;
}

/** One raw journal event inside a thread detail. */
export interface ThreadEvent {
  seq: number;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

/** One `claude` session inside a thread — `events` holds the seq numbers it covers. */
export interface ThreadIteration {
  sessionId: string | null;
  startedAt: string;
  endedAt?: string;
  outcome: ThreadOutcome;
  costUsd: number;
  toolCalls: number;
  events: number[];
}

/** `GET /api/threads/detail?agent=&thread=`. */
export interface ThreadDetail {
  threadId: string;
  events: ThreadEvent[];
  iterations: ThreadIteration[];
  totals: {
    turns: number;
    toolCalls: number;
    approvals: ThreadApprovalCounts;
    costUsd: number;
  };
}

/** `GET /api/timeline?agent=` element. */
export interface TimelineEvent {
  seq: number;
  ts: string;
  type: string;
  agent: string;
  data: Record<string, unknown>;
}

export interface TimelineApiResponse {
  events: TimelineEvent[];
  truncated: boolean;
}

/** `GET /api/journal/search?q=` element. */
export interface JournalSearchHit {
  seq: number;
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
}

export interface JournalSearchApiResponse {
  hits: JournalSearchHit[];
  truncated: boolean;
  /** Matching hits before paging. Additive: an older server omits it. */
  total?: number;
  offset?: number;
  limit?: number;
}

/** `GET /api/costs`. */
export interface CostsApiResponse {
  available: boolean;
  totals: Array<{ agent: string; day: string; usd: number }>;
  grandTotalUsd: number;
}

/** `GET /api/alerts` element. */
export interface AlertsApiEvent {
  seq: number;
  ts: string;
  severity: string;
  kind: string;
  agent: string | null;
  title: string;
  detail: string;
  /**
   * The journal entry's own `hash` — the stable id an acknowledgement is
   * keyed on. Additive: an older server omits it, and the UI then simply
   * offers no Acquitter button for that row rather than sending a bad id.
   */
  id?: string;
  /** Additive; absent from an older server, which the UI reads as "not acknowledged". */
  acked?: boolean;
  ackedAt?: string;
  ackedBy?: string;
}

export interface AlertsApiResponse {
  events: AlertsApiEvent[];
  /** Additive: unacknowledged alerts in the read window, before paging. */
  openCount?: number;
}

/** `GET /api/agents/<name>/now` — the "en ce moment" card. Every field is additive. */
export interface AgentNowMessage {
  ts: string;
  direction: 'in' | 'out';
  /** Slack channel ID as the journal recorded it — the server never resolves it to a name. */
  channelId: string | null;
  /** At most 200 characters. */
  preview: string;
}

export interface AgentNowApiResponse {
  agent: string;
  host: { alive: boolean; pid: number | null };
  heartbeatAgeMs: number | null;
  suspended: Suspension | null;
  currentTask: {
    id: string;
    title: string;
    status: string;
    projectId: string;
    updatedAt: string;
  } | null;
  lastIn: AgentNowMessage | null;
  lastOut: AgentNowMessage | null;
  spend: { dayUsd: number; monthUsd: number; available: boolean };
  lastError: { ts: string; type: string; detail: string } | null;
  /** Why the host is not running, when it is not. `null` while it is alive. */
  stopCause: { ts: string; type: string; detail: string } | null;
}

/** One approval a live agent-host is currently blocked on. */
export interface ApprovalRequest {
  id: string;
  agent: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  /**
   * WHAT is being approved, when the envelope alone is not enough (modèle de
   * menaces H5) : le corps d'un mail sortant, le contenu d'une note de mémoire
   * d'équipe. Borné et masqué côté hôte, éphémère : il n'existe que le temps
   * de la demande et n'entre jamais dans le journal d'audit.
   */
  preview?: string;
  requestedAt: string;
  timeoutMs: number;
}

/** `GET /api/approvals` element — one entry per agent, BARE ARRAY. */
export interface ApprovalHostView {
  agent: string;
  status: 'ok' | 'stopped' | 'error';
  pending: Array<ApprovalRequest & { ttlMs: number }>;
  error?: string;
}

/** `GET /api/approvals/history` element. */
export interface ApprovalHistoryEntry {
  id: string;
  agent: string;
  tool: string;
  requestedAt: string;
  outcome: 'granted' | 'denied' | 'expired' | 'pending';
  resolvedAt?: string;
  /** Only present when `outcome === 'pending'` and the request journaled a timeout. */
  ttlMs?: number;
  /** Why the agent asked. Absent on a line journaled before this shipped. */
  reason?: string;
  /**
   * The command (or arguments) the approval was about, bounded and redacted at
   * the source. Absent on a line journaled before this shipped — `Bash` alone
   * is then all there is to show, and the table says so.
   */
  command?: string;
}

/** `GET /api/approvals/history` — one page, newest request first. */
export interface ApprovalsHistoryApiResponse {
  entries: ApprovalHistoryEntry[];
  total: number;
  offset: number;
  limit: number;
  truncated: boolean;
}

/** `GET /api/evals` element — BARE ARRAY, max 20, newest `date` first. */
export interface EvalSuiteReport {
  suite: string;
  agent: string;
  date: string;
  score: number;
  total: number;
  costUsd: number;
}

/** `GET /api/company`. */
export interface CompanyApiResponse {
  available: boolean;
  /** `why` travels here too (not just via `getTask`'s ancestry) so a goal is editable without opening a task. */
  goals: Array<{ id: string; title: string; why: string; status: string }>;
  projects: Array<{ id: string; title: string; goalId: string; status: string }>;
  tasks: Array<{
    id: string;
    projectId: string;
    title: string;
    status: string;
    assignee: string | null;
    /** Scheduling weight, as stored by `Company` — shown on the board's cards. */
    priority: number;
    updatedAt: string;
    /** Deadline, ISO-8601, or `null` (lot « Tâches ++ » §1). */
    dueAt: string | null;
    /** Ids of the tasks still blocking this one; empty when nothing does. */
    blockedBy: string[];
  }>;
}

/** `GET /api/company/timeline[?project=]` (lot « Tâches ++ » §3). */
export interface CompanyTimelineApiResponse {
  available: boolean;
  project: string | null;
  projects: Array<{ id: string; title: string; goalId: string }>;
  tasks: Array<{
    id: string;
    projectId: string;
    title: string;
    status: string;
    assignee: string | null;
    priority: number;
    createdAt: string;
    dueAt: string | null;
    /** `updated_at` for a finished task; `null` while it is still open. */
    endedAt: string | null;
  }>;
  dependencies: Array<{ taskId: string; blockedBy: string }>;
  /** The SERVER's now, so the today marker does not depend on the browser clock. */
  now: string;
}

export type CompanyTimelineTask = CompanyTimelineApiResponse['tasks'][number];

/** `GET /api/company/report-weekly` — exactly `aziz report weekly --json` (§4). */
export interface WeeklyReportApiResponse {
  since: string;
  until: string;
  agents: Array<{
    agent: string;
    tasks_done: number;
    tasks_created: number;
    tasks_overdue: number;
    prs_merged: number;
    cost_usd: number;
  }>;
  totals: {
    tasks_done: number;
    tasks_created: number;
    tasks_overdue: number;
    prs_merged: number;
    cost_usd: number;
  };
  overdue_open: Array<{
    task: string;
    title: string;
    assignee: string | null;
    due_at: string;
    status: string;
  }>;
  prs_merged: Array<{ agent: string; task: string | null; url: string | null; at: string }>;
  lessons: Array<{ agent: string; key: string; content: string; updated_at: string }>;
}

/** One open task on the "Travail" board. */
export type CompanyTask = CompanyApiResponse['tasks'][number];
export type CompanyGoal = CompanyApiResponse['goals'][number];
export type CompanyProject = CompanyApiResponse['projects'][number];

/** `GET /api/setup-status` — onboarding checklist for a fresh dashboard. */
export interface SetupStatusApiResponse {
  agentCreated: boolean;
  slackConnected: boolean;
  githubConnected: boolean;
  firstTaskAssigned: boolean;
  complete: boolean;
}

/** `GET /api/github/prs?agent=` — an agent's open GitHub PRs, each with a CI badge. */
export interface GithubPrCheck {
  status: 'success' | 'failure' | 'pending' | 'none';
  details: string[];
}

export interface GithubPrItem {
  number: number;
  title: string;
  author: string;
  branch: string;
  url: string;
  draft: boolean;
  mergeable_state: string;
  checks: GithubPrCheck;
  updatedAt: string;
}

export interface GithubPrsApiResponse {
  available: boolean;
  /** Set only when `available` is false — no auth, no network, or GitHub itself down. */
  reason?: string;
  /**
   * `'missing'` when the agent holds no GitHub credential of its own. The
   * dashboard never borrows the machine's `gh` login to fill this list, so
   * this is the one failure an operator fixes with `aziz connect github`.
   */
  identity?: 'missing';
  repo?: string;
  prs: GithubPrItem[];
}

/** `GET /api/budgets`. */
export interface BudgetsApiResponse {
  available: boolean;
  agents: Array<{
    agent: string;
    hasCap: boolean;
    /** Additive (lot « P1 produit ») — absent from an older server. */
    taskCapUsd?: number | null;
    dayCapUsd: number | null;
    monthCapUsd: number | null;
    daySpentUsd: number;
    monthSpentUsd: number;
    enforced: {
      hasRow: boolean;
      /** Additive — absent from an older server. */
      taskCapUsd?: number | null;
      dayCapUsd: number | null;
      monthCapUsd: number | null;
      dayRemainingUsd: number | null;
      monthRemainingUsd: number | null;
    };
  }>;
}

/** One supervisor event, already flattened to a `detail` string by the server. */
export interface WatchEventView {
  seq: number;
  ts: string;
  type: string;
  agent: string;
  detail: string;
}

/** `GET /api/watch`. */
export interface WatchApiResponse {
  launched: boolean;
  supervisor: { alive: boolean; pid: number | null };
  /** Last 20, newest first. */
  events: WatchEventView[];
  perAgent: Array<{ agent: string; lastEvent: WatchEventView }>;
  /** How a start/stop/restart would be carried out. Additive. */
  mode?: 'launchd' | 'process';
  plistPath?: string;
  /** `config.json`'s `watch.interval_ms`, defaults applied. */
  configuredIntervalMs?: number;
  /** The interval the RUNNING supervisor booted with, or `null`. */
  runningIntervalMs?: number | null;
  /** When the running supervisor started, or `null`. */
  startedAt?: string | null;
  /** `true` when a live supervisor no longer matches the configured interval. */
  restartRequired?: boolean;
}

/** One archive on disk (`GET /api/admin/backups`). */
export interface AdminBackupSummary {
  path: string;
  name: string;
  createdAt: string | null;
  bytes: number;
  encrypted: boolean;
  azizVersion: string | null;
  agents: string[];
  files: number;
}

/** `GET /api/admin/backups` -- archives plus the `backup:` block of `config.json`. */
export interface AdminBackupsResult {
  outDir: string;
  archives: AdminBackupSummary[];
  schedule: {
    configured: boolean;
    cron?: string;
    keep?: number;
    out?: string;
    timezone?: string;
    encrypted?: boolean;
    error?: string;
  };
}

/** `POST /api/admin/backup/create`. */
export interface AdminCreateBackupResult {
  ok: boolean;
  error?: string;
  path?: string;
  bytes?: number;
  files?: number;
  encrypted?: boolean;
}

/** `POST /api/admin/backup/verify`. */
export interface AdminVerifyBackupResult {
  ok: boolean;
  error?: string;
  filesChecked?: number;
  journalsChecked?: number;
  databasesChecked?: number;
  problems?: string[];
}

/** `GET /api/admin/version` -- local version vs newest known tag, cached an hour server-side. */
export interface AdminVersionResult {
  localVersion: string;
  latestTag: string | null;
  reason?: string;
  upgradeAvailable: boolean;
  checkedAt: string;
}

/** `POST /api/admin/watch/{start,stop,restart}`. */
export interface AdminWatchControlResult {
  ok: boolean;
  error?: string;
  mode?: 'launchd' | 'process';
  pid?: number;
  message?: string;
}

/** `POST /api/admin/watch/interval`. */
export interface AdminSetWatchIntervalResult {
  ok: boolean;
  error?: string;
  /** What was actually stored, after clamping. */
  intervalMs?: number;
}

/** `POST /api/admin/mail/settings` input — an omitted field is left untouched. */
export interface AdminMailSettingsPatch {
  allowSenders?: string[];
  sendPolicy?: 'ask' | 'auto';
  autoSendDomains?: string[];
  pollInterval?: string;
}

/** `POST /api/admin/mail/settings`. */
export interface AdminSetMailSettingsResult {
  ok: boolean;
  error?: string;
}

/** `POST /api/admin/peers`. */
export interface AdminSetPeerAgentsResult {
  ok: boolean;
  error?: string;
}

/** `GET /api/claude` — Claude Code's statusline cache, or `{ available: false }`. */
export interface ClaudeStatusApiResponse {
  available: boolean;
  model?: string;
  version?: string;
  sessionName?: string;
  contextUsedPct?: number;
  sessionMinutes?: number;
  sessionCostUsd?: number;
  fiveHour?: { usedPct: number; resetsAt: string };
  sevenDay?: { usedPct: number; resetsAt: string };
  activeSessions?: number;
  updatedAt?: string;
}

/* ------------------------------------------------------- admin API ------- */
/* Mirrors packages/web/src/admin-actions.ts, one-for-one.                    */

export interface AdminOkResult {
  ok: boolean;
}

export interface AdminCreateAgentParams {
  name: string;
  template?: string;
  firstName?: string;
  email?: string;
  role?: string;
}

export interface AdminCreateAgentResult {
  ok: boolean;
  messages: string[];
}

export interface AdminAgentConfigResult {
  yaml: string;
}

export interface AdminSetConfigResult {
  ok: boolean;
  error?: string;
}

export interface AdminDeployResult {
  ok: boolean;
  pid?: number;
}

export type AdminRestartResult = AdminDeployResult;

export interface AdminResolveApprovalParams {
  agent: string;
  id: string;
  decision: 'allow' | 'deny';
}

export interface AdminResolveApprovalResult {
  ok: boolean;
  error?: string;
}

/**
 * Everything past `updatedAt` is additive (mémoire v2) and optional on
 * purpose: a dashboard bundle talking to an older server receives none of it,
 * and the table renders the columns empty rather than breaking.
 */
export interface AdminMemoryEntry {
  scope: string;
  key: string;
  content: string;
  updatedAt: string;
  createdAt?: string;
  lastRecalledAt?: string | null;
  recallCount?: number;
  source?: string;
  pinned?: boolean;
}

export interface AdminMemoryScopeStats {
  scope: string;
  count: number;
  pinned: number;
  lastUpdatedAt: string | null;
}

export interface AdminMemoryResult {
  entries: AdminMemoryEntry[];
  stats?: AdminMemoryScopeStats[];
}

export interface AdminMemoryMutationResult {
  ok: boolean;
  error?: string;
}

export interface AdminMemoryConsolidationReport {
  scope: string;
  duplicatesRemoved: number;
  evicted: number;
  remaining: number;
}

export interface AdminConsolidateMemoryResult {
  ok: boolean;
  reports?: AdminMemoryConsolidationReport[];
  error?: string;
}

export interface AdminAskTimeoutOverride {
  match: string;
  timeout: string;
}

/** Additive delta over the agent's CURRENT `policy` block; `set*` fields replace wholesale. */
export interface AdminPolicyPatch {
  addAuto?: string[];
  removeAuto?: string[];
  addAsk?: string[];
  removeAsk?: string[];
  addDeny?: string[];
  removeDeny?: string[];
  setAskTimeout?: string;
  setAskTimeouts?: AdminAskTimeoutOverride[];
}

export interface AdminPatchPolicyResult {
  ok: boolean;
  error?: string;
  added: string[];
  removed: string[];
}

export interface AdminTestPolicyResult {
  ok: boolean;
  error?: string;
  decision?: 'auto' | 'ask' | 'deny';
  rule?: string | null;
  reason?: string;
}

export interface AdminPersonaResult {
  persona: string;
  voiceMd: string;
}

export interface AdminSetPersonaParams {
  persona?: string;
  voiceMd?: string;
}

export interface AdminSetPersonaResult {
  ok: boolean;
  error?: string;
}

export interface AdminPreviewPromptResult {
  prompt: string;
}

export interface AdminSkillEntry {
  name: string;
  repo: string;
  commit: string;
  treeHash: string;
  installedAt: string;
  status: 'ok' | 'quarantined' | 'hash_mismatch';
}

export interface AdminListSkillsResult {
  installed: AdminSkillEntry[];
  lockPath: string;
}

export interface AdminCatalogEntry {
  name: string;
  repo: string;
  commit: string;
  treeHash: string;
  description?: string;
}

export interface AdminListCatalogResult {
  entries: AdminCatalogEntry[];
}

export interface AdminAcquireSkillResult {
  ok: boolean;
  error?: string;
  scan?: 'green' | 'yellow' | 'red';
}

export interface AdminRemoveSkillResult {
  ok: boolean;
  error?: string;
}

/** Additive patch over `agent.yaml`'s `capabilities:` block. */
export interface AdminCapabilitiesPatch {
  code_exec?: boolean;
  subagents?: 'dynamic' | 'static' | 'off';
  skill_acquisition?: 'auto' | 'ask' | 'off';
  self_improvement?: 'nightly' | 'off';
  browser?: boolean;
  thinking?: 'adaptive' | 'off';
}

export interface AdminSetCapabilitiesResult {
  ok: boolean;
  error?: string;
}

/**
 * The per-agent MODEL choice.
 *
 * It is expressed as a TIER, not a model id, because that is what
 * `agent.yaml` stores and what the host resolves at spawn time
 * (`MODEL_BY_TIER` in `@aziz/agent-host`: high -> opus, standard -> sonnet,
 * fast -> haiku). Storing a tier means a config can never pin a model name
 * that a `claude` CLI upgrade retires underneath it.
 */
export type AdminTier = 'high' | 'standard' | 'fast';

/** `POST /api/admin/tier` input; an omitted field is left untouched. */
export interface AdminTierPatch {
  tier?: AdminTier;
  tier_conversation?: AdminTier;
}

export interface AdminSetTierResult {
  ok: boolean;
  error?: string;
}

/** What each tier resolves to on the `claude` CLI, for display next to the choice. */
export const TIER_MODELS: Record<AdminTier, { model: string; label: string; hint: string }> = {
  high: { model: 'opus', label: 'Opus', hint: 'raisonnement le plus poussé, le plus coûteux' },
  standard: { model: 'sonnet', label: 'Sonnet', hint: 'équilibre qualité / coût — par défaut' },
  fast: { model: 'haiku', label: 'Haiku', hint: 'le plus rapide et le moins cher' },
};

export interface AdminIntegrationCheckSummary {
  ok: boolean;
  detail: string;
  at: string;
}

export interface AdminGithubIntegration {
  connected: boolean;
  mode: 'pat' | 'app' | null;
  account?: string;
  /** Scopes the last check read off the token. Empty = fine-grained PAT or App. */
  scopes?: string[];
  /** Non-empty means the card warns: this token can do far more than push. */
  broadScopes?: string[];
  lastCheck?: AdminIntegrationCheckSummary;
}

export interface AdminSlackIntegration {
  connected: boolean;
  botUserId?: string;
  team?: string;
  lastCheck?: AdminIntegrationCheckSummary;
}

export interface AdminClaudeIntegration {
  configDir: string | null;
}

/** Mirror of `AdminMailIntegration` (phase 9, canal mail). */
export interface AdminMailIntegration {
  connected: boolean;
  address?: string;
  provider?: string;
  sendPolicy?: 'ask' | 'auto';
  /** Size of `mail.allow_senders`. Zero means the agent hears nobody. */
  allowedSenders?: number;
  lastCheck?: AdminIntegrationCheckSummary;
}

export interface AdminListIntegrationsResult {
  github: AdminGithubIntegration;
  slack: AdminSlackIntegration;
  mail: AdminMailIntegration;
  claude: AdminClaudeIntegration;
}

export type AdminIntegrationKind = 'github' | 'slack' | 'mail';

export interface AdminConnectGithubResult {
  ok: boolean;
  error?: string;
}

export interface AdminCheckIntegrationResult {
  ok: boolean;
  detail: string;
  at: string;
}

/** `confirmName` must equal the agent's name exactly — strong confirmation for a roster removal. */
export interface AdminArchiveAgentParams {
  confirmName: string;
  reason?: string;
}

export interface AdminArchiveAgentResult {
  ok: boolean;
  error?: string;
  archivedTo?: string;
  /** Distinguishes "no such agent" (404) from a business refusal (400). */
  notFound?: boolean;
}

export interface AdminArchivedAgentEntry {
  name: string;
  archivedAt: string;
  path: string;
}

export interface AdminRestoreAgentResult {
  ok: boolean;
  error?: string;
}

export interface AdminDuplicateAgentParams {
  name: string;
  firstName?: string;
  email?: string;
}

export interface AdminDuplicateAgentResult {
  ok: boolean;
  messages: string[];
}

/** Partial patch of `agent.yaml`'s `identity:` block; `git_name` targets `identity.git.name`. */
export interface AdminIdentityPatch {
  first_name?: string;
  display_name?: string;
  title?: string;
  bio?: string;
  email?: string;
  timezone?: string;
  language?: string;
  git_name?: string;
}

export interface AdminUpdateIdentityResult {
  ok: boolean;
  error?: string;
  messages: string[];
  notFound?: boolean;
}

export interface AdminRegenerateAvatarResult {
  ok: boolean;
  error?: string;
  notFound?: boolean;
}

/* ------------------------------------------- company (lot 2 surface) ----- */

export interface AdminTaskView {
  id: string;
  projectId: string;
  title: string;
  description: string;
  assignee: string | null;
  status: string;
  priority: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  dueAt: string | null;
  overdueAt: string | null;
}

/** One dependency edge, resolved for display. */
export interface AdminTaskDependencyView {
  taskId: string;
  title: string;
  status: string;
  pending: boolean;
}

export interface AdminTaskNoteView {
  id: number;
  author: string;
  note: string;
  ts: string;
}

export interface AdminTaskDetailResult {
  task: AdminTaskView;
  ancestry: {
    goal: { title: string; why: string };
    project: { title: string };
  };
  notes: AdminTaskNoteView[];
  /** Optional: an older server omits them, and the sheet shows no section. */
  blockedBy?: AdminTaskDependencyView[];
  blocks?: AdminTaskDependencyView[];
}

export interface AdminCreateGoalResult {
  ok: boolean;
  id?: string;
  error?: string;
}

/** `POST /api/admin/company/task` input — a task is ALWAYS created in `backlog`. */
export interface AdminCreateTaskParams {
  projectId: string;
  title: string;
  assignee?: string;
  priority?: number;
  /** Optional deadline, ISO-8601 (lot « Tâches ++ » §1). */
  dueAt?: string;
}

/** `POST /api/admin/company/task-due` input — `null` CLEARS the deadline. */
export interface AdminSetTaskDueParams {
  taskId: string;
  dueAt: string | null;
}

/** `POST /api/admin/company/{task-block,task-unblock}` input. */
export interface AdminTaskDependencyParams {
  taskId: string;
  blockedBy: string;
}

export interface AdminCreateProjectResult {
  ok: boolean;
  id?: string;
  error?: string;
}

export interface AdminCreateTaskResult {
  ok: boolean;
  id?: string;
  error?: string;
}

/** `status` is ALWAYS the task's status AFTER the call — the new one, or the one that blocked the move. */
export interface AdminSetTaskStatusResult {
  ok: boolean;
  error?: string;
  status?: string;
}

export interface AdminAssignTaskResult {
  ok: boolean;
  error?: string;
}

export interface AdminSetTaskPriorityResult {
  ok: boolean;
  error?: string;
}

export interface AdminAddTaskNoteResult {
  ok: boolean;
  error?: string;
}

/* -------------------------------------------- edit / cancel / reopen ----- */
/* Modify / "delete" (cancel — no physical deletion) / reopen a goal, project
 * or task. Mirrors packages/web/src/admin-actions.ts one-for-one. */

/** `POST /api/admin/company/goal-update` input. An omitted field is left untouched. */
export interface AdminUpdateGoalParams {
  id: string;
  title?: string;
  why?: string;
}

/** `POST /api/admin/company/project-update` input. */
export interface AdminUpdateProjectParams {
  id: string;
  title?: string;
}

/** `POST /api/admin/company/task-update` input. */
export interface AdminUpdateTaskParams {
  id: string;
  title?: string;
  description?: string;
}

/** Generic `{ ok, error? }` result shared by every edit/cancel/reopen mutation below. */
export interface AdminCompanyMutationResult {
  ok: boolean;
  error?: string;
}

/**
 * `POST /api/admin/company/{goal,project,task}-cancel` input — the
 * product's only "delete": no route ever removes a row, this only moves it
 * to the terminal `cancelled` status (cascading for a goal/project).
 */
export interface AdminCancelParams {
  id: string;
  reason?: string;
}

/** `POST /api/admin/company/{goal,project,task}-reopen` input. */
export interface AdminReopenParams {
  id: string;
}

/* ------------------------------------------ lot « P1 produit » (additif) -- */
/* Mirrors the same block in packages/web/src/admin-actions.ts, one-for-one.
 * Every route below answers 404 on a server that predates it, so each caller
 * must degrade rather than assume the feature exists. */

/** `POST /api/admin/memory/note` input — a note an operator typed (`source: 'system'` server-side). */
export interface AdminUpsertMemoryNoteParams {
  agent: string;
  scope: string;
  key: string;
  content: string;
}

/** `POST /api/admin/budget` input — the ENFORCED caps (`company.sqlite`'s `budgets` row). */
export interface AdminSetBudgetParams {
  agent: string;
  perTaskUsd: number;
  perDayUsd: number;
  perMonthUsd: number;
}

export interface AdminBudgetMutationResult {
  ok: boolean;
  error?: string;
  perTaskUsd?: number;
  perDayUsd?: number;
  perMonthUsd?: number;
}

/** One saved version of an agent's system prompt. `id` is its ISO-8601 instant, filename-safe. */
export interface AdminPersonaVersion {
  id: string;
  savedAt: string;
  actor: string;
  note?: string;
  personaChars: number;
  voiceChars: number;
}

export interface AdminPersonaHistoryResult {
  versions: AdminPersonaVersion[];
  cap: number;
}

export interface AdminPersonaVersionDetail extends AdminPersonaVersion {
  persona: string;
  voiceMd: string;
}

export interface AdminDiffLine {
  kind: 'keep' | 'add' | 'remove';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface AdminDiffBlock {
  lines: AdminDiffLine[];
  added: number;
  removed: number;
  tooLarge: boolean;
}

export interface AdminPersonaDiffResult {
  from: string;
  /** The version compared against, or `'current'`. */
  to: string;
  persona: AdminDiffBlock;
  voice: AdminDiffBlock;
}

export interface AdminRestorePersonaResult {
  ok: boolean;
  error?: string;
}

/** `POST /api/admin/dashboard/rotate-token` — `token` comes back exactly once. */
export interface AdminRotateTokenResult {
  ok: boolean;
  error?: string;
  token?: string;
}

export interface AdminAckAlertsResult {
  ok: boolean;
  error?: string;
  acked?: number;
}

/** One admin action, as `GET /api/admin/audit` flattens it. */
export interface AdminAuditEntry {
  seq: number;
  ts: string;
  actor: string;
  action: string;
  agent: string;
  refused: boolean;
  /**
   * Which HUMAN asked for it: the principal id (`root`, a `users.json` id, or
   * `inconnu` on a 401). Absent on lines written before per-user tokens
   * existed — an old line honestly does not know who acted.
   */
  principal?: string;
  reason?: string;
  /** Truncated `JSON.stringify` of the payload — rendered as text, never as HTML. */
  excerpt: string;
}

/* ------------------------------------------- utilisateurs & rôles -------- */

/** The three dashboard roles, least to most privileged. */
export type DashboardRole = 'viewer' | 'operator' | 'admin';

/** What the server will let the current principal do. The server stays the source of truth. */
export interface DashboardPermissions {
  mutate: boolean;
  manageUsers: boolean;
  rotateRootToken: boolean;
  archiveAgents: boolean;
  editDenyRules: boolean;
  consolidateMemory: boolean;
  /** Additive: an older server omits it, and the cards then render nothing. */
  manageBackups?: boolean;
}

/** `GET /api/me`. */
export interface MeApiResponse {
  id: string;
  name: string;
  role: DashboardRole;
  permissions: DashboardPermissions;
}

/** One account, as `GET /api/admin/users` returns it. The token hash never travels. */
export interface AdminDashboardUser {
  id: string;
  name: string;
  email?: string;
  role: DashboardRole;
  createdAt: string;
  createdBy: string;
  disabledAt?: string;
  lastSeenAt?: string;
}

/** `GET /api/admin/users`. */
export interface AdminUsersApiResponse {
  users: AdminDashboardUser[];
}

/** `POST /api/admin/users` input. `createdBy` is filled in by the server from the caller. */
export interface AdminCreateUserParams {
  name: string;
  email?: string | undefined;
  role: DashboardRole;
}

/**
 * Every user mutation's result. `token` is present ONLY on create and rotate,
 * only in that one response — it is never stored and never recoverable.
 */
export interface AdminUserMutationResult {
  ok: boolean;
  error?: string;
  user?: AdminDashboardUser;
  token?: string;
}

/** `GET /api/admin/audit` result. */
export interface AdminAuditApiResponse {
  entries: AdminAuditEntry[];
  /** Matching entries in the window read — what `offset`/`limit` page through. */
  total: number;
  /** `true` when the byte budget stopped the read before the start of the trail. */
  truncated: boolean;
  /** `false` when a row failed its hash/HMAC check: the trail was edited on disk. */
  chainOk: boolean;
  chainBrokenAtSeq?: number;
  limit: number;
  offset: number;
}

/* ------------------------------------------------------------------------- */
/* Workflows (lot 4 de `docs/plans/workflows-cron.md`)                        */
/*                                                                            */
/* Mirrors `packages/web/src/admin-actions.ts`. Everything a LOT-2 server did */
/* not answer is optional here, so the page renders against an older server   */
/* with the corresponding block replaced by « fonction indisponible » rather  */
/* than crashing on an absent field.                                          */
/* ------------------------------------------------------------------------- */

/** One trigger, with the raw expression next to its next occurrence. */
export interface WorkflowTriggerView {
  kind: 'cron' | 'event' | 'manual';
  cron?: string;
  event?: string;
  filters?: Record<string, string>;
  nextRunAt?: string | null;
}

/** One run, without its steps. */
export interface WorkflowRunSummary {
  id: string;
  workflow: string;
  version: number;
  status: string;
  trigger: string;
  costUsd: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** `GET /api/workflows` element. */
export interface WorkflowSummary {
  name: string;
  description: string;
  version: number;
  enabled: boolean;
  timezone: string;
  triggers: string[];
  budgetUsd: number;
  nextRunAt: string | null;
  triggerDetails?: WorkflowTriggerView[];
  stepCount?: number;
  lastRun?: WorkflowRunSummary | null;
  cost30dUsd?: number;
  circuitOpen?: boolean;
}

/** `GET /api/workflows/runs` — an envelope since lot 4, a bare array before. */
export interface WorkflowRunsApiResponse {
  runs: WorkflowRunSummary[];
  total: number;
  offset: number;
  limit: number;
  truncated: boolean;
}

/** One step of a run. */
export interface WorkflowStepRunView {
  id: string;
  status: string;
  attempt: number;
  costUsd: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  type?: string;
  agent?: string | null;
  needs?: string[];
  when?: string | null;
  output?: string | null;
  outputTruncated?: boolean;
  owner?: string | null;
}

export interface WorkflowWaitView {
  stepId: string;
  kind: 'event' | 'until';
  event: string | null;
  until: string | null;
  createdAt: string;
}

export interface WorkflowRunApprovalView {
  id: string;
  stepId: string;
  to: string;
  summary: string;
  body: string;
  status: string;
  requestedAt: string;
  expiresAt: string | null;
  by: string | null;
}

/** `GET /api/workflows/runs/<id>`. */
export interface WorkflowRunDetail extends WorkflowRunSummary {
  steps: WorkflowStepRunView[];
  budgetUsd?: number;
  currentVersion?: number | null;
  /** `true` when the definition changed since this run was created. */
  stale?: boolean;
  waits?: WorkflowWaitView[];
  approvals?: WorkflowRunApprovalView[];
}

/** One thing wrong with a definition, at one place in it. */
export interface WorkflowIssue {
  path: string;
  message: string;
}

/** One step, as the guided form and the DAG read it. */
export interface WorkflowStepView {
  id: string;
  type: string;
  agent: string | null;
  needs: string[];
  when: string | null;
  onFailure: string;
  retries: number;
  timeout: string | null;
  summary: string;
}

export interface WorkflowParsed {
  name: string;
  description: string;
  version: number;
  enabled: boolean;
  timezone: string;
  budgetUsd: number;
  timeout: string;
  concurrency: number;
  onConcurrent: string;
  missed: string;
  vars: Record<string, string>;
  triggers: WorkflowTriggerView[];
  steps: WorkflowStepView[];
  order: string[];
}

export interface WorkflowValidation {
  ok: boolean;
  issues: WorkflowIssue[];
  /**
   * Ce qui n'empeche pas d'enregistrer mais que l'operateur n'a
   * probablement pas voulu : un workflow sans aucune etape visible, une
   * boucle mutuelle « workflow.failed » (modele de menaces M6).
   * Optionnel a la lecture : un serveur anterieur n'en envoie pas.
   */
  warnings?: WorkflowIssue[];
  parsed?: WorkflowParsed;
}

/** `GET /api/workflows/<name>`. */
export interface WorkflowDefinitionResult {
  name: string;
  yaml: string;
  path: string;
  hash: string;
  validation: WorkflowValidation;
  versionCount: number;
}

export interface WorkflowVersion {
  /** The snapshot's instant, ISO-8601 — its identity in every other route. */
  at: string;
  bytes: number;
  lines: number;
}

export interface WorkflowVersionsResult {
  versions: WorkflowVersion[];
  cap: number;
}

export interface WorkflowVersionDetail extends WorkflowVersion {
  yaml: string;
}

/** `GET /api/workflows/<name>/history/<at>/diff` — version versus current. */
export interface WorkflowDiffResult {
  from: string;
  to: 'current';
  yaml: AdminDiffBlock;
}

export interface WorkflowUpcoming {
  workflow: string;
  cron: string;
  timezone: string;
  at: string;
}

export interface WorkflowExample {
  file: string;
  name: string;
  description: string;
  triggers: string[];
  stepCount: number;
  yaml: string;
  installed: boolean;
}

export interface WorkflowRunEvent {
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface WorkflowRunEventsResult {
  events: WorkflowRunEvent[];
  truncated: boolean;
}

/** Every write to the registry answers this. */
export interface WorkflowSaveResult {
  ok: boolean;
  name?: string;
  version?: number;
  hash?: string;
  error?: string;
  issues?: WorkflowIssue[];
}

export interface WorkflowMutationResult {
  ok: boolean;
  runId?: string;
  error?: string;
}

/**
 * `POST /api/admin/workflows/draft` — une phrase, rédigée en définition par un
 * agent réel (lot « Prompt → Workflow »).
 *
 * `ok: true` veut dire que l'agent a répondu, PAS que son document valide :
 * `validation` porte le verdict du vrai validateur, et l'éditeur affiche ses
 * erreurs là où elles sont.
 */
export interface WorkflowDraftResult {
  ok: boolean;
  error?: string;
  /** `indisponible` (503) : aucun agent, hôte arrêté, agent suspendu. `delai` (504). */
  reason?: 'indisponible' | 'delai';
  agent?: string;
  yaml?: string;
  explanation?: string;
  /** Ce que l'agent a dû supposer. Possiblement vide. */
  questions?: string[];
  validation?: WorkflowValidation;
  costUsd?: number;
  retried?: boolean;
}

// --- Console temps réel d'un agent -----------------------------------------

/** Which file one console line came from. */
export type ConsoleSource = 'host' | 'journal' | 'session';

/** One line of an agent's console, as the server sends it. */
export interface ConsoleEntry {
  source: ConsoleSource;
  ts: string;
  /** `tool_use` / `tool_result` / `text` / `error` / `notice` / `log`, or a journal event type. */
  kind: string;
  text: string;
  tool?: string;
  ok?: boolean;
  sessionId?: string;
}

/** `GET /api/agents/<name>/console` — one page of history. */
export interface AgentConsolePage {
  agent: string;
  entries: ConsoleEntry[];
  hasMore: boolean;
}
