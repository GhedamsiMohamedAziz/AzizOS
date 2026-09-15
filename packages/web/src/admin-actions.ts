/**
 * `AdminActions` -- the contract between the dashboard's HTTP routes
 * (`dashboard-server.ts`) and their REAL implementations, injected by the
 * caller (`aziz dashboard`, `packages/cli/src/admin-actions.ts`).
 *
 * `packages/web` must never depend on `packages/cli` at runtime (that would
 * be a dependency cycle -- the CLI's `aziz dashboard` command already
 * depends on `@aziz/web`). So this package only DECLARES the shape of the
 * mutating actions and defines the HTTP routes that call them; it never
 * implements them. Without an `admin` object, every `/api/admin/*` and
 * `/api/memory` route answers 404, and the dashboard stays exactly as
 * read-only as it always was (lot A contract, frozen for lot B).
 */

/** `POST /api/admin/agents` input. */
export interface AdminCreateAgentParams {
  name: string;
  template?: string | undefined;
  firstName?: string | undefined;
  email?: string | undefined;
  role?: string | undefined;
}

/** `POST /api/admin/agents` result -- `messages` carries both success and validation feedback. */
export interface AdminCreateAgentResult {
  ok: boolean;
  messages: string[];
}

/** `POST /api/admin/slack` input. Tokens never appear in any response, log, or journal. */
export interface AdminConnectSlackParams {
  agent: string;
  botToken: string;
  appToken: string;
}

/** Generic `{ ok }` result for actions with no further payload. */
export interface AdminOkResult {
  ok: boolean;
}

/** `GET /api/admin/config` result: the agent's raw `agent.yaml` text. */
export interface AdminAgentConfigResult {
  yaml: string;
}

/** `PUT /api/admin/config` result: `error` is set (and `ok` false) when the YAML failed validation. */
export interface AdminSetConfigResult {
  ok: boolean;
  error?: string | undefined;
  /**
   * Present, and non-empty, exactly when the write was refused because it
   * LOOSENS governance and the caller is not `admin` (threat model H1). Each
   * entry names one field and says what the change does; the route audits the
   * list so a refusal is as readable six months later as it is on screen.
   */
  weakened?: { field: string; detail: string }[];
}

/** `POST /api/admin/deploy` result. */
export interface AdminDeployResult {
  ok: boolean;
  pid?: number | undefined;
}

/** `POST /api/admin/approvals` input -- resolve one pending approval of a live agent-host. */
export interface AdminResolveApprovalParams {
  agent: string;
  /** The approval's own id (`approvalId` in the host frame), not a correlation id. */
  id: string;
  decision: 'allow' | 'deny';
  /**
   * Who decided, as a PRINCIPAL the host accepts (threat model C2):
   * `dashboard:<user id>` from the dashboard route, `cli:<uid>` from the
   * terminal. The host refuses a free string, so this is not decoration — it
   * is what makes the audit line name the channel that asserted the identity.
   * Omitted means "the local CLI operator".
   */
  by?: string | undefined;
}

/** `POST /api/admin/approvals` result: `error` explains why the host refused or was unreachable. */
export interface AdminResolveApprovalResult {
  ok: boolean;
  error?: string | undefined;
}

/** `GET /api/memory` query. */
export interface AdminMemoryQuery {
  q?: string | undefined;
  limit?: number | undefined;
  /**
   * Restrict to one memory scope (mémoire v2). `'team'` reads the SHARED
   * `$AZIZ_HOME/memory/team.sqlite` instead of the agent's own database —
   * every other scope reads the agent's.
   */
  scope?: string | undefined;
  /**
   * `'recent'` (the default, and what the route always did) orders by
   * `updated_at`; `'recalled'` orders by how often a note actually proved
   * useful. Ignored when `q` is set — a search is ordered by its own ranking.
   */
  sort?: 'recent' | 'recalled' | undefined;
}

/**
 * One row of `state/memory.sqlite`'s `entries` table (see `@aziz/memory`'s
 * schema). Everything past `updatedAt` is additive (mémoire v2) and optional:
 * a dashboard talking to an older server simply receives none of it.
 */
export interface AdminMemoryEntry {
  scope: string;
  key: string;
  content: string;
  updatedAt: string;
  createdAt?: string | undefined;
  lastRecalledAt?: string | null | undefined;
  recallCount?: number | undefined;
  source?: string | undefined;
  pinned?: boolean | undefined;
}

/** Per-scope counters shown beside the table (mémoire v2 §8). */
export interface AdminMemoryScopeStats {
  scope: string;
  count: number;
  pinned: number;
  lastUpdatedAt: string | null;
}

/** `GET /api/memory` result. `stats` is additive; an older server omits it. */
export interface AdminMemoryResult {
  entries: AdminMemoryEntry[];
  stats?: AdminMemoryScopeStats[] | undefined;
}

/** `POST /api/admin/memory/{forget,pin,unpin}` input. */
export interface AdminMemoryMutationParams {
  agent: string;
  scope: string;
  key: string;
}

/**
 * `POST /api/admin/memory/note` input -- create or replace ONE note by hand
 * (lot « P1 produit » §4). `source` defaults to `'system'`: a note an operator
 * typed is not something the agent learned, and the distinction is what makes
 * `source` worth storing at all. A `scope` of `'team'` addresses the SHARED
 * team memory, exactly like {@link AdminMemoryMutationParams}.
 */
export interface AdminUpsertMemoryNoteParams {
  agent: string;
  scope: string;
  key: string;
  content: string;
  source?: 'agent' | 'retro' | 'system' | undefined;
}

/** Result of a memory mutation: `error` says why it was refused. */
export interface AdminMemoryMutationResult {
  ok: boolean;
  error?: string | undefined;
}

/** What one scope's consolidation removed (mirrors `@aziz/memory`'s report). */
export interface AdminMemoryConsolidationReport {
  scope: string;
  duplicatesRemoved: number;
  evicted: number;
  remaining: number;
}

/** `POST /api/admin/memory/consolidate` result. */
export interface AdminConsolidateMemoryResult {
  ok: boolean;
  reports?: AdminMemoryConsolidationReport[] | undefined;
  error?: string | undefined;
}

/** One override of `policy.ask_timeout` for a single rule (mirrors `@aziz/core`'s `agent.yaml` shape). */
export interface AdminAskTimeoutOverride {
  match: string;
  timeout: string;
}

/**
 * `POST /api/admin/policy` input -- every field is an optional, additive
 * delta over the agent's CURRENT `policy` block: `add*`/`remove*` name rule
 * strings to add to (or remove from) one tier, `setAskTimeout` replaces
 * `policy.ask_timeout` wholesale, and `setAskTimeouts` replaces the whole
 * `policy.ask_timeouts` list (same "replace, don't merge" contract as
 * `withPeerAgents`/`withChannels` in `@aziz/core`'s `schema.ts`).
 */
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

/**
 * `POST /api/admin/policy` result. `added`/`removed` carry the rule strings
 * actually changed, each prefixed with its tier (`"deny:Bash(rm -rf:*)"`), for
 * the audit journal -- this is governance, not a secret, so it is journaled in
 * clear text.
 */
export interface AdminPatchPolicyResult {
  ok: boolean;
  error?: string | undefined;
  added: string[];
  removed: string[];
}

/** `GET /api/admin/policy/test` query. */
export interface AdminTestPolicyParams {
  agent: string;
  tool: string;
  input?: string | undefined;
}

/** `GET /api/admin/policy/test` result: the real engine's decision for `{tool, input}` against the agent's effective policy. */
export interface AdminTestPolicyResult {
  ok: boolean;
  error?: string | undefined;
  decision?: 'auto' | 'ask' | 'deny' | undefined;
  rule?: string | null | undefined;
  reason?: string | undefined;
}

/** `GET /api/admin/persona` result: the agent's current persona (`agent.yaml`'s `persona` field) and voice guide (`voice.md`, empty string if the file does not exist). */
export interface AdminPersonaResult {
  persona: string;
  voiceMd: string;
}

/**
 * `PUT /api/admin/persona` input -- a partial update: an omitted field is left
 * untouched, same "only what's provided changes" contract as {@link AdminPolicyPatch}.
 */
export interface AdminSetPersonaParams {
  persona?: string | undefined;
  voiceMd?: string | undefined;
  /**
   * Free-text note stored with the version this save produces
   * (`state/persona-history/`, lot « P1 produit » §3). Additive: an omitted
   * note simply leaves the version unlabelled.
   */
  note?: string | undefined;
}

/** `PUT /api/admin/persona` result. `error` is set (and `ok` false) when a `persona` edit failed `agent.yaml` validation -- nothing is written in that case. */
export interface AdminSetPersonaResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `GET /api/admin/persona/preview` result: the EXACT system prompt the real
 * runtime (`@aziz/agent-host`'s `buildAgentSystemPrompt`) would assemble for
 * this agent right now. Inputs that only exist inside a live session (the
 * recalled-memory digest, the team brief) are not available outside one, so
 * the preview marks them with a literal placeholder instead of leaving them
 * empty or fabricating content.
 */
export interface AdminPreviewPromptResult {
  prompt: string;
}

/** `POST /api/admin/restart` result -- same shape as {@link AdminDeployResult}: the new host's pid once the old one has actually died and the new one is up. */
export interface AdminRestartResult {
  ok: boolean;
  pid?: number | undefined;
}

// ---------------------------------------------------------------------------
// Company OS mutations (lot G) -- the "Travail" page's write path, over
// `@aziz/company`'s `Company`, always as the human operator running the
// dashboard.
// ---------------------------------------------------------------------------

/** `POST /api/admin/company/goal` input. */
export interface AdminCreateGoalParams {
  title: string;
  why?: string | undefined;
}

/** `POST /api/admin/company/goal` result. */
export interface AdminCreateGoalResult {
  ok: boolean;
  id?: string | undefined;
  error?: string | undefined;
}

/** `POST /api/admin/company/project` input. */
export interface AdminCreateProjectParams {
  goalId: string;
  title: string;
}

/** `POST /api/admin/company/project` result. */
export interface AdminCreateProjectResult {
  ok: boolean;
  id?: string | undefined;
  error?: string | undefined;
}

/** `POST /api/admin/company/task` input. */
export interface AdminCreateTaskParams {
  projectId: string;
  title: string;
  assignee?: string | undefined;
  priority?: number | undefined;
  /** Optional deadline, ISO-8601 (lot « Tâches ++ » §1). Omitted = no deadline. */
  dueAt?: string | undefined;
}

/**
 * `POST /api/admin/company/task-due` input -- `Company.setTaskDueAt`.
 * `dueAt: null` CLEARS the deadline; that is why the field is nullable rather
 * than simply optional, an omitted field could not express "remove it".
 */
export interface AdminSetTaskDueParams {
  taskId: string;
  dueAt: string | null;
}

/**
 * `POST /api/admin/company/{task-block,task-unblock}` input -- one edge of the
 * dependency DAG (lot « Tâches ++ » §2). `blockedBy` is the task that must
 * finish first.
 */
export interface AdminTaskDependencyParams {
  taskId: string;
  blockedBy: string;
}

/** `POST /api/admin/company/task` result. */
export interface AdminCreateTaskResult {
  ok: boolean;
  id?: string | undefined;
  error?: string | undefined;
}

/** `POST /api/admin/company/task-status` input. */
export interface AdminSetTaskStatusParams {
  taskId: string;
  status: string;
}

/**
 * `POST /api/admin/company/task-status` result. `status` is ALWAYS the
 * task's current status after the call -- the new one on success, or the
 * one that made the requested transition impossible (an illegal move, or a
 * `CompanyConflictError` racing a concurrent transition) on failure, so a
 * caller never has to re-fetch just to show what actually happened.
 */
export interface AdminSetTaskStatusResult {
  ok: boolean;
  error?: string | undefined;
  status?: string | undefined;
}

/** `POST /api/admin/company/task-assign` input. */
export interface AdminAssignTaskParams {
  taskId: string;
  agent: string;
}

/** `POST /api/admin/company/task-assign` result. `error` is set when `agent` does not exist under `$AZIZ_HOME/agents`. */
export interface AdminAssignTaskResult {
  ok: boolean;
  error?: string | undefined;
}

/** `POST /api/admin/company/task-priority` input. */
export interface AdminSetTaskPriorityParams {
  taskId: string;
  priority: number;
}

/** `POST /api/admin/company/task-priority` result. */
export interface AdminSetTaskPriorityResult {
  ok: boolean;
  error?: string | undefined;
}

/** `POST /api/admin/company/task-note` input. */
export interface AdminAddTaskNoteParams {
  taskId: string;
  note: string;
}

/** `POST /api/admin/company/task-note` result. */
export interface AdminAddTaskNoteResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `POST /api/admin/company/goal-update` input. An omitted field is left
 * untouched, same "only what's provided changes" contract as {@link AdminPolicyPatch}.
 */
export interface AdminUpdateGoalParams {
  id: string;
  title?: string | undefined;
  why?: string | undefined;
}

/** `POST /api/admin/company/project-update` input. */
export interface AdminUpdateProjectParams {
  id: string;
  title?: string | undefined;
}

/** `POST /api/admin/company/task-update` input. */
export interface AdminUpdateTaskParams {
  id: string;
  title?: string | undefined;
  description?: string | undefined;
}

/** Generic `{ ok, error? }` result shared by every edit/cancel/reopen mutation below. */
export interface AdminCompanyMutationResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `POST /api/admin/company/{goal,project,task}-cancel` input -- the
 * product's only "delete": no route ever removes a row, this only moves it
 * to the terminal `cancelled` status (cascading for a goal/project).
 */
export interface AdminCancelParams {
  id: string;
  reason?: string | undefined;
}

/** `POST /api/admin/company/{goal,project,task}-reopen` input. */
export interface AdminReopenParams {
  id: string;
}

/** One task, camelCased for the dashboard's JSON wire shape. */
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
  /** Deadline, ISO-8601, or `null` (lot « Tâches ++ » §1). */
  dueAt: string | null;
  /** When `task.overdue` was announced for the CURRENT deadline, or `null`. */
  overdueAt: string | null;
}

/**
 * `GET /api/company/report-weekly` -- exactly what `aziz report weekly --json`
 * prints (lot « Tâches ++ » §4).
 *
 * The dashboard does NOT recompute the week: it reads the same aggregation the
 * workflow's `command` step reads, so the card on « Vue d'ensemble » and the
 * mail that goes out on Friday can never disagree. Deliberately loose about
 * the row shape (`unknown` fields would only be re-narrowed by every caller):
 * what the server guarantees is the field NAMES, and the CLI owns their
 * meaning.
 */
export interface AdminWeeklyReportResult {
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

/** One dependency of a task, resolved enough for the sheet to render a link. */
export interface AdminTaskDependencyView {
  taskId: string;
  title: string;
  status: string;
  /** Whether it is still holding the task back (not `done`/`cancelled`). */
  pending: boolean;
}

/** One task note, camelCased. */
export interface AdminTaskNoteView {
  id: number;
  author: string;
  note: string;
  ts: string;
}

/**
 * `GET /api/admin/company/task?id=` result -- the task, its ancestry (the
 * goal's *why* and the project's title, exactly what `Company.taskAncestry`
 * exposes), and every note, oldest first.
 */
export interface AdminTaskDetailResult {
  task: AdminTaskView;
  ancestry: {
    goal: { title: string; why: string };
    project: { title: string };
  };
  notes: AdminTaskNoteView[];
  /**
   * Every task this one declares a dependency on, in the order they were
   * declared (lot « Tâches ++ » §2). Additive: an older server omits the
   * field, and the sheet then shows no dependency section at all rather than
   * an empty one.
   */
  blockedBy?: AdminTaskDependencyView[];
  /** Every task that depends on THIS one -- what finishing it would release. */
  blocks?: AdminTaskDependencyView[];
}

// ---------------------------------------------------------------------------
// Skills & capabilities (phase 8) -- managing an agent's installed skills and
// its `capabilities:` block from the dashboard, over the exact same on-disk
// paths (`skills.lock.json`, `plugins/<name>/`, `skills-catalog.json`,
// `agent.yaml`) the host and `aziz skills`/`skill_acquire` already use.
// ---------------------------------------------------------------------------

/**
 * One installed skill, as reported by `GET /api/admin/skills` --
 * camelCased from `@aziz/agent-host`'s `SkillLockEntry` plus a freshly
 * computed `status`. `status` is never cached: it is the re-hash the host
 * itself runs at every spawn (`hashPluginTree`), computed read-only, right
 * now, against `skills.lock.json`.
 */
export interface AdminSkillEntry {
  name: string;
  repo: string;
  commit: string;
  treeHash: string;
  installedAt: string;
  status: 'ok' | 'quarantined' | 'hash_mismatch';
}

/** `GET /api/admin/skills?agent=` result. */
export interface AdminListSkillsResult {
  installed: AdminSkillEntry[];
  lockPath: string;
}

/** One entry of the curated `skills-catalog.json`, camelCased. */
export interface AdminCatalogEntry {
  name: string;
  repo: string;
  commit: string;
  treeHash: string;
  description?: string | undefined;
}

/** `GET /api/admin/skills/catalog` result. */
export interface AdminListCatalogResult {
  entries: AdminCatalogEntry[];
}

/** `POST /api/admin/skills/acquire` input. */
export interface AdminAcquireSkillParams {
  agent: string;
  name: string;
}

/** `POST /api/admin/skills/acquire` result. `scan` is the real scanner's verdict when acquisition ran far enough to produce one. */
export interface AdminAcquireSkillResult {
  ok: boolean;
  error?: string | undefined;
  scan?: 'green' | 'yellow' | 'red' | undefined;
}

/** `POST /api/admin/skills/remove` input. */
export interface AdminRemoveSkillParams {
  agent: string;
  name: string;
}

/** `POST /api/admin/skills/remove` result. */
export interface AdminRemoveSkillResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `POST /api/admin/capabilities` input -- an additive patch over
 * `agent.yaml`'s `capabilities:` block. An omitted field is left untouched,
 * same "only what's provided changes" contract as {@link AdminPolicyPatch}.
 */
export interface AdminCapabilitiesPatch {
  code_exec?: boolean | undefined;
  subagents?: 'dynamic' | 'static' | 'off' | undefined;
  skill_acquisition?: 'auto' | 'ask' | 'off' | undefined;
  self_improvement?: 'nightly' | 'off' | undefined;
  browser?: boolean | undefined;
  thinking?: 'adaptive' | 'off' | undefined;
}

/** `POST /api/admin/capabilities` result. `error` is set (and `ok` false) when the patch failed `agent.yaml` validation -- nothing is written in that case. */
export interface AdminSetCapabilitiesResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * The three model tiers an agent can run at. The host resolves a tier to a
 * real Claude model at spawn time (`MODEL_BY_TIER` in `@aziz/agent-host`'s
 * `runtime.ts`), which is why the CHOICE is expressed as a tier here rather
 * than as a model id: the tier is what `agent.yaml` has always stored, and it
 * keeps a config from pinning a model name that a `claude` CLI upgrade may
 * retire underneath it.
 */
export type AdminTier = 'high' | 'standard' | 'fast';

/**
 * `POST /api/admin/tier` input -- the per-agent MODEL choice, as an additive
 * patch over `agent.yaml`'s top-level `tier` / `tier_conversation` keys. An
 * omitted field is left untouched, same "only what's provided changes"
 * contract as {@link AdminPolicyPatch} and {@link AdminCapabilitiesPatch}.
 */
export interface AdminTierPatch {
  /** Default tier for every turn (autonomy, playbooks, tasks). */
  tier?: AdminTier | undefined;
  /** Tier for CONVERSATION turns specifically; falls back to `standard` when unset. */
  tier_conversation?: AdminTier | undefined;
}

/** `POST /api/admin/tier` result. `error` is set (and `ok` false) when the patch failed `agent.yaml` validation -- nothing is written in that case. */
export interface AdminSetTierResult {
  ok: boolean;
  error?: string | undefined;
}

// ---------------------------------------------------------------------------
// Cycle de vie des agents (phase 8) -- archiver, restaurer, dupliquer, editer
// l'identite et regenerer l'avatar depuis le dashboard, au-dessus de
// `@aziz/cli`'s `commands/agent-lifecycle.ts`.
//
// Il n'existe VOLONTAIREMENT aucune suppression definitive dans ce contrat :
// archiver deplace le dossier de l'agent sous `$AZIZ_HOME/archived/`, et
// l'effacement reel reste un `rm` manuel fait par un humain, hors produit.
// ---------------------------------------------------------------------------

/**
 * `POST /api/admin/agents/archive` input. `confirmName` doit valoir
 * EXACTEMENT le nom de l'agent : c'est la confirmation forte d'une action
 * qui retire l'agent du roster.
 */
export interface AdminArchiveAgentParams {
  confirmName: string;
  reason?: string | undefined;
}

/**
 * `POST /api/admin/agents/archive` result. `archivedTo` est le chemin absolu
 * du dossier d'archive cree ; `notFound` distingue "cet agent n'existe pas"
 * (404) d'un refus metier (400).
 */
export interface AdminArchiveAgentResult {
  ok: boolean;
  error?: string | undefined;
  archivedTo?: string | undefined;
  notFound?: boolean | undefined;
}

/** Une archive, telle que decrite par son `ARCHIVED.json`. */
export interface AdminArchivedAgentEntry {
  name: string;
  archivedAt: string;
  /** Chemin absolu de `$AZIZ_HOME/archived/<dir>`. */
  path: string;
}

/** `POST /api/admin/agents/restore` result. */
export interface AdminRestoreAgentResult {
  ok: boolean;
  error?: string | undefined;
}

/** `POST /api/admin/agents/duplicate` input (le clone, pas la source). */
export interface AdminDuplicateAgentParams {
  name: string;
  firstName?: string | undefined;
  email?: string | undefined;
}

/** `POST /api/admin/agents/duplicate` result -- meme forme que {@link AdminCreateAgentResult}. */
export interface AdminDuplicateAgentResult {
  ok: boolean;
  messages: string[];
}

/**
 * `POST /api/admin/identity` input -- un patch partiel du bloc `identity:`
 * de `agent.yaml`. Un champ absent n'est pas touche, meme contrat que
 * {@link AdminPolicyPatch}. `git_name` vise `identity.git.name`.
 */
export interface AdminIdentityPatch {
  first_name?: string | undefined;
  display_name?: string | undefined;
  title?: string | undefined;
  bio?: string | undefined;
  email?: string | undefined;
  timezone?: string | undefined;
  language?: string | undefined;
  git_name?: string | undefined;
}

/**
 * `POST /api/admin/identity` result. `messages` porte la note "il faut
 * redeployer pour appliquer" ; `notFound` vaut `true` quand l'agent n'existe
 * pas (404).
 */
export interface AdminUpdateIdentityResult {
  ok: boolean;
  error?: string | undefined;
  messages: string[];
  notFound?: boolean | undefined;
}

/** `POST /api/admin/avatar` result. */
export interface AdminRegenerateAvatarResult {
  ok: boolean;
  error?: string | undefined;
  notFound?: boolean | undefined;
}

// ---------------------------------------------------------------------------
// Lot « P1 produit » -- budgets editables, historique du prompt systeme,
// rotation du jeton, acquittement d'alertes. Tout ce bloc est ADDITIF : un
// dashboard qui parle a un serveur plus ancien recoit simplement 404 sur les
// routes correspondantes et n'affiche pas les commandes associees.
// ---------------------------------------------------------------------------

/**
 * `POST /api/admin/budget` input -- the ENFORCED caps, i.e. a row in
 * `company.sqlite`'s `budgets` table, exactly what `aziz budget set` writes.
 * Nothing here touches `agent.yaml`'s DECLARED `limits.budget_usd`: the two
 * stores are deliberately distinct (see `buildBudgets` in
 * `dashboard-server.ts`), and conflating them is the mistake this contract
 * exists to prevent.
 */
export interface AdminSetBudgetParams {
  agent: string;
  perTaskUsd: number;
  perDayUsd: number;
  perMonthUsd: number;
}

/** Generic `{ ok, error? }` result shared by the three budget mutations. */
export interface AdminBudgetMutationResult {
  ok: boolean;
  error?: string | undefined;
  /** The caps actually stored, echoed back so a caller never re-reads to confirm. */
  perTaskUsd?: number | undefined;
  perDayUsd?: number | undefined;
  perMonthUsd?: number | undefined;
}

/**
 * One saved version of an agent's system prompt
 * (`state/persona-history/<iso>.json`). `id` is the file's basename without
 * its extension -- the ISO-8601 instant it was written, with `:`/`.` replaced
 * so it is a legal filename on every platform.
 */
export interface AdminPersonaVersion {
  id: string;
  savedAt: string;
  actor: string;
  note?: string | undefined;
  /** Character counts, so a list can be rendered without shipping every version's full text. */
  personaChars: number;
  voiceChars: number;
}

/** `GET /api/admin/persona/history?agent=` result, newest first. */
export interface AdminPersonaHistoryResult {
  versions: AdminPersonaVersion[];
  /** Hard cap kept on disk; older versions are evicted past it. */
  cap: number;
}

/** `GET /api/admin/persona/history/detail?agent=&id=` result: one version, in full. */
export interface AdminPersonaVersionDetail extends AdminPersonaVersion {
  persona: string;
  voiceMd: string;
}

/** One line of a computed diff (mirrors `line-diff.ts`'s `DiffLine`). */
export interface AdminDiffLine {
  kind: 'keep' | 'add' | 'remove';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/**
 * `GET /api/admin/persona/history/diff?agent=&id=[&to=]` result: `id` versus
 * `to` (another version id), or versus the CURRENT persona/voice when `to` is
 * omitted -- which is the comparison an operator actually wants before
 * restoring.
 */
/** One computed diff, with its counts and whether it was cut short. */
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

/** `POST /api/admin/persona/restore` input. Restoring is a NEW save, never a rollback of history. */
export interface AdminRestorePersonaParams {
  agent: string;
  id: string;
}

/** `POST /api/admin/persona/restore` result. */
export interface AdminRestorePersonaResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `POST /api/admin/dashboard/rotate-token` result. `token` is returned
 * EXACTLY ONCE, in this response, and is never journaled, logged or readable
 * back through any route -- the caller must use it immediately or re-read
 * `$AZIZ_HOME/dashboard.token` by hand.
 */
export interface AdminRotateTokenResult {
  ok: boolean;
  error?: string | undefined;
  token?: string | undefined;
}

/** `POST /api/admin/alerts/ack` input -- one alert, or every alert currently listed. */
export interface AdminAckAlertsParams {
  /** Alert ids: the journal entry `hash` of each alert (see `alerts-ack.ts`). */
  ids: string[];
}

/** `POST /api/admin/alerts/ack` result. */
export interface AdminAckAlertsResult {
  ok: boolean;
  error?: string | undefined;
  /** How many ids were newly acknowledged (already-acknowledged ids are not counted twice). */
  acked?: number | undefined;
}

// ---------------------------------------------------------------------------
// Contrôle du superviseur (lot « P2/P3 » §1) -- additif.
//
// Le dashboard LIT déjà l'état de `aziz watch` tout seul (`/api/watch` : le
// pidfile, le journal du superviseur, `config.json`), comme il lit tout le
// reste de `$AZIZ_HOME`. Seules les ÉCRITURES passent ici, comme partout
// ailleurs : démarrer, arrêter, redémarrer, et changer l'intervalle.
// ---------------------------------------------------------------------------

/** How a supervisor action was carried out -- mirrors `@aziz/cli`'s `WatchControlMode`. */
export type AdminWatchMode = 'launchd' | 'process';

/**
 * `POST /api/admin/watch/{start,stop,restart}` result. `mode` says whether the
 * action went through launchd or through the detached process, which is the
 * one thing an operator cannot deduce from the outcome alone.
 */
export interface AdminWatchControlResult {
  ok: boolean;
  error?: string | undefined;
  mode?: AdminWatchMode | undefined;
  pid?: number | undefined;
  /** The implementation's own French sentence, shown as-is in the toast. */
  message?: string | undefined;
}

/** `POST /api/admin/watch/interval` input. */
export interface AdminSetWatchIntervalParams {
  intervalMs: number;
}

/**
 * `POST /api/admin/watch/interval` result. `intervalMs` is what was actually
 * stored AFTER clamping, so a caller never has to re-read to confirm; the new
 * value only applies at the supervisor's next boot.
 */
export interface AdminSetWatchIntervalResult {
  ok: boolean;
  error?: string | undefined;
  intervalMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// Réglages du canal mail et annuaire des pairs (lot « P2/P3 » §3) -- additif.
//
// Les deux écrivent dans `agent.yaml` par les éditeurs de document de
// `@aziz/core` (`withMailSettings`, `withPeerAgents`), qui préservent les
// commentaires et revalident le résultat avant de le rendre : jamais un
// re-rendu du fichier depuis un template.
//
// AUCUN SECRET ne passe par là : l'adresse et le mot de passe d'application
// restent le domaine de `connectMail` (le second ne quittant jamais le coffre).
// ---------------------------------------------------------------------------

/**
 * `POST /api/admin/mail/settings` input -- an additive patch over the agent's
 * `mail:` block. An omitted field is left untouched, same "only what's
 * provided changes" contract as {@link AdminPolicyPatch}; a provided LIST
 * replaces its counterpart wholesale, same contract as `withPeerAgents`.
 */
export interface AdminMailSettingsPatch {
  /** Replaces `mail.allow_senders`. An EMPTY list means the agent hears nobody. */
  allowSenders?: string[] | undefined;
  sendPolicy?: 'ask' | 'auto' | undefined;
  /** Replaces `mail.auto_send_domains`. Only consulted under `send_policy: auto`. */
  autoSendDomains?: string[] | undefined;
  /** `mail.poll_interval`, a duration string (`30s`, `2m`, `1h`). */
  pollInterval?: string | undefined;
}

/** `POST /api/admin/mail/settings` result. Nothing is written when `ok` is false. */
export interface AdminSetMailSettingsResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * `POST /api/admin/peers` input -- the full new peer list, BY AGENT NAME.
 *
 * Names, not Slack ids: the id of each agent is a fact the server already
 * holds (`state/slack-identity.json`, written by `aziz team link` from a real
 * `auth.test`), and letting a browser supply one would let it declare a peer
 * pointing at an arbitrary Slack account. Replaces the whole list, same
 * contract as `@aziz/core`'s `withPeerAgents`.
 */
export interface AdminSetPeerAgentsParams {
  agent: string;
  peers: string[];
  /** `slack.peer_exchange_limit`; omitted leaves the current value untouched. */
  exchangeLimit?: number | undefined;
}

/** `POST /api/admin/peers` result. `error` names the peer whose Slack id is unknown. */
export interface AdminSetPeerAgentsResult {
  ok: boolean;
  error?: string | undefined;
}

/**
 * Real, mutating (or vault-reading) actions the dashboard can perform when
 * injected by its caller. Every method reuses the exact same on-disk path as
 * its `aziz <command>` sibling -- no separate, divergent logic for the
 * dashboard.
 */
export interface AdminActions {
  createAgent(params: AdminCreateAgentParams): Promise<AdminCreateAgentResult>;
  connectSlack(params: AdminConnectSlackParams): Promise<AdminOkResult>;
  getAgentConfig(agent: string): Promise<AdminAgentConfigResult>;
  /**
   * Write `agent.yaml` wholesale.
   *
   * `role` is the role of the human behind the request (threat model H1). The
   * route is scored `operator`, but a full-document upload can EMPTY
   * `policy.deny`, widen `slack.allow_users`/`mail.allow_senders`, raise
   * budgets or `tier`, and turn capabilities on — all of them decisions
   * `admin` owns everywhere else. The implementation compares the two
   * documents and refuses a loosening below `admin`; tightening stays
   * `operator`, so an agent can always be reined in fast. Omitting `role`
   * means "no gate" and is reserved for the CLI, which already runs as the
   * machine's owner.
   */
  setAgentConfig(agent: string, yaml: string, role?: AdminUserRole): Promise<AdminSetConfigResult>;
  deployAgent(agent: string): Promise<AdminDeployResult>;
  stopAgent(agent: string): Promise<AdminOkResult>;
  resolveApproval(params: AdminResolveApprovalParams): Promise<AdminResolveApprovalResult>;
  getMemory(agent: string, query: AdminMemoryQuery): Promise<AdminMemoryResult>;
  /**
   * Mémoire v2 §8 — additive. A `scope` of `'team'` addresses the SHARED
   * team memory; anything else addresses the agent's own database.
   *
   * `forgetMemory` deletes for good and refuses a pinned note (unpin first);
   * `setMemoryPinned` is the human-only pin an agent's `memory_forget` cannot
   * override; `consolidateMemory` runs the same deterministic pass the
   * nightly retro does.
   */
  forgetMemory(params: AdminMemoryMutationParams): Promise<AdminMemoryMutationResult>;
  setMemoryPinned(
    params: AdminMemoryMutationParams & { pinned: boolean },
  ): Promise<AdminMemoryMutationResult>;
  consolidateMemory(agent: string): Promise<AdminConsolidateMemoryResult>;
  patchPolicy(agent: string, patch: AdminPolicyPatch): Promise<AdminPatchPolicyResult>;
  testPolicy(
    agent: string,
    tool: string,
    input: string | undefined,
  ): Promise<AdminTestPolicyResult>;
  getPersona(agent: string): Promise<AdminPersonaResult>;
  setPersona(agent: string, patch: AdminSetPersonaParams): Promise<AdminSetPersonaResult>;
  previewSystemPrompt(agent: string): Promise<AdminPreviewPromptResult>;
  restartAgent(agent: string): Promise<AdminRestartResult>;
  createGoal(params: AdminCreateGoalParams): Promise<AdminCreateGoalResult>;
  createProject(params: AdminCreateProjectParams): Promise<AdminCreateProjectResult>;
  createTask(params: AdminCreateTaskParams): Promise<AdminCreateTaskResult>;
  setTaskStatus(params: AdminSetTaskStatusParams): Promise<AdminSetTaskStatusResult>;
  assignTask(params: AdminAssignTaskParams): Promise<AdminAssignTaskResult>;
  setTaskPriority(params: AdminSetTaskPriorityParams): Promise<AdminSetTaskPriorityResult>;
  /** `Company.setTaskDueAt` -- humans only, same family as `setTaskPriority`. */
  setTaskDueAt(params: AdminSetTaskDueParams): Promise<AdminCompanyMutationResult>;
  /** `Company.blockTask` -- refuses an edge that would close a cycle. */
  blockTask(params: AdminTaskDependencyParams): Promise<AdminCompanyMutationResult>;
  /** `Company.unblockTask` -- removes one declared edge. */
  unblockTask(params: AdminTaskDependencyParams): Promise<AdminCompanyMutationResult>;
  /** `aziz report weekly --json`, verbatim. A READ: never journaled. */
  weeklyReport(): Promise<AdminWeeklyReportResult>;
  addTaskNote(params: AdminAddTaskNoteParams): Promise<AdminAddTaskNoteResult>;
  getTask(taskId: string): Promise<AdminTaskDetailResult>;
  updateGoal(params: AdminUpdateGoalParams): Promise<AdminCompanyMutationResult>;
  updateProject(params: AdminUpdateProjectParams): Promise<AdminCompanyMutationResult>;
  updateTask(params: AdminUpdateTaskParams): Promise<AdminCompanyMutationResult>;
  cancelGoal(params: AdminCancelParams): Promise<AdminCompanyMutationResult>;
  cancelProject(params: AdminCancelParams): Promise<AdminCompanyMutationResult>;
  cancelTask(params: AdminCancelParams): Promise<AdminCompanyMutationResult>;
  reopenGoal(params: AdminReopenParams): Promise<AdminCompanyMutationResult>;
  reopenProject(params: AdminReopenParams): Promise<AdminCompanyMutationResult>;
  reopenTask(params: AdminReopenParams): Promise<AdminCompanyMutationResult>;
  listSkills(agent: string): Promise<AdminListSkillsResult>;
  listSkillCatalog(): Promise<AdminListCatalogResult>;
  acquireSkill(params: AdminAcquireSkillParams): Promise<AdminAcquireSkillResult>;
  removeSkill(params: AdminRemoveSkillParams): Promise<AdminRemoveSkillResult>;
  setCapabilities(
    agent: string,
    patch: AdminCapabilitiesPatch,
  ): Promise<AdminSetCapabilitiesResult>;
  /** The per-agent MODEL choice, stored as `agent.yaml`'s `tier` / `tier_conversation`. */
  setTier(agent: string, patch: AdminTierPatch): Promise<AdminSetTierResult>;
  listIntegrations(agent: string): Promise<AdminListIntegrationsResult>;
  connectGitHub(params: AdminConnectGithubParams): Promise<AdminConnectGithubResult>;
  connectMail(params: AdminConnectMailParams): Promise<AdminConnectGithubResult>;
  disconnectIntegration(params: AdminDisconnectIntegrationParams): Promise<AdminOkResult>;
  checkIntegration(params: AdminCheckIntegrationParams): Promise<AdminCheckIntegrationResult>;
  archiveAgent(agent: string, params: AdminArchiveAgentParams): Promise<AdminArchiveAgentResult>;
  listArchived(): Promise<AdminArchivedAgentEntry[]>;
  restoreAgent(dir: string): Promise<AdminRestoreAgentResult>;
  duplicateAgent(
    source: string,
    params: AdminDuplicateAgentParams,
  ): Promise<AdminDuplicateAgentResult>;
  updateIdentity(agent: string, patch: AdminIdentityPatch): Promise<AdminUpdateIdentityResult>;
  regenerateAvatar(agent: string): Promise<AdminRegenerateAvatarResult>;

  // -- Lot « P1 produit » (additif) ----------------------------------------

  /** Create or replace one memory note by hand -- `aziz memory`'s own backend, as a human. */
  upsertMemoryNote(params: AdminUpsertMemoryNoteParams): Promise<AdminMemoryMutationResult>;

  /** Exactly `aziz budget set`'s path: writes the ENFORCED `budgets` row. */
  setBudget(params: AdminSetBudgetParams): Promise<AdminBudgetMutationResult>;
  /** Exactly `aziz budget sync <agent>`'s path: `agent.yaml`'s declared caps -> the `budgets` row. */
  syncBudget(agent: string): Promise<AdminBudgetMutationResult>;
  /** Exactly `aziz budget unset`'s path: removes the row, leaving the agent unconstrained. */
  unsetBudget(agent: string): Promise<AdminBudgetMutationResult>;

  listPersonaHistory(agent: string): Promise<AdminPersonaHistoryResult>;
  getPersonaVersion(agent: string, id: string): Promise<AdminPersonaVersionDetail>;
  diffPersonaVersion(
    agent: string,
    id: string,
    to: string | undefined,
  ): Promise<AdminPersonaDiffResult>;
  restorePersonaVersion(params: AdminRestorePersonaParams): Promise<AdminRestorePersonaResult>;

  /**
   * Exactly `aziz dashboard rotate-token`'s path. The dashboard server adopts
   * the new token IMMEDIATELY on success (it is the process that answers with
   * it), which is precisely why the UI confirms twice: the URL the operator
   * currently has open stops working the instant this returns.
   */
  rotateDashboardToken(): Promise<AdminRotateTokenResult>;

  /** Persist an acknowledgement for each alert id, as the human operator. */
  ackAlerts(params: AdminAckAlertsParams): Promise<AdminAckAlertsResult>;

  // -- Lot « P2/P3 » (additif) ---------------------------------------------

  /**
   * Start / stop / restart the resident supervisor, through EXACTLY the path
   * `aziz watch --start|--stop|--restart` takes (`@aziz/cli`'s
   * `commands/watch-control.ts`): launchd when the service is installed, the
   * detached `aziz watch` process otherwise.
   */
  startWatch(): Promise<AdminWatchControlResult>;
  stopWatch(): Promise<AdminWatchControlResult>;
  restartWatch(): Promise<AdminWatchControlResult>;
  /** Persist `watch.interval_ms` in `config.json`. Applies at the next boot only. */
  setWatchInterval(params: AdminSetWatchIntervalParams): Promise<AdminSetWatchIntervalResult>;

  /** Patch `agent.yaml`'s `mail:` block -- senders, send policy, poll interval. */
  setMailSettings(
    agent: string,
    patch: AdminMailSettingsPatch,
  ): Promise<AdminSetMailSettingsResult>;
  /** Replace `slack.peer_agents` (and optionally `slack.peer_exchange_limit`). */
  setPeerAgents(params: AdminSetPeerAgentsParams): Promise<AdminSetPeerAgentsResult>;

  // -------------------------------------------------------------------------
  // Utilisateurs & rôles -- additive, over `@aziz/core`'s `users.ts`.
  //
  // The dashboard READS `users.json` itself (authentication is a read, and
  // `packages/web` may read `$AZIZ_HOME`), but every WRITE goes through here,
  // like every other mutation. `createDashboardUser` and
  // `rotateDashboardUserToken` are the only two methods in this whole
  // interface that ever return a secret, and they return it exactly once.
  // -------------------------------------------------------------------------

  listDashboardUsers(): Promise<AdminDashboardUser[]>;
  createDashboardUser(params: AdminCreateUserParams): Promise<AdminUserMutationResult>;
  rotateDashboardUserToken(id: string): Promise<AdminUserMutationResult>;
  setDashboardUserDisabled(id: string, disabled: boolean): Promise<AdminUserMutationResult>;
  setDashboardUserRole(id: string, role: AdminUserRole): Promise<AdminUserMutationResult>;
  /** Best-effort `lastSeenAt` stamp; never throws, never fails a request. */
  touchDashboardUser(id: string): Promise<void>;

  // -------------------------------------------------------------------------
  // Workflows (lot 2 de `docs/plans/workflows-cron.md`) -- OPTIONAL.
  //
  // Optional, and not because the feature is: `packages/web` deliberately
  // does not depend on `@aziz/workflows`, exactly as it does not depend on
  // `@aziz/memory`. The definitions and the run database are read through the
  // injected implementation (`packages/cli/src/admin-actions.ts`), which
  // already owns both. A dashboard built without one answers 404 on these
  // routes rather than pretending there are no workflows.
  //
  // The READS are `viewer+` (they carry ids, statuses, costs and durations --
  // never a prompt or a task description); `run`/`cancel`/`retry` are
  // `operator+`; `enable`/`disable` are `admin`, like every other change to
  // what the fleet does on its own.
  // -------------------------------------------------------------------------

  listWorkflows?(): Promise<AdminWorkflowSummary[]>;
  listWorkflowRuns?(filter: AdminWorkflowRunFilter): Promise<AdminWorkflowRunsPage>;
  getWorkflowRun?(runId: string): Promise<AdminWorkflowRunDetail | null>;
  runWorkflow?(params: AdminRunWorkflowParams): Promise<AdminWorkflowMutationResult>;
  cancelWorkflowRun?(runId: string, actor: string): Promise<AdminWorkflowMutationResult>;
  retryWorkflowStep?(params: AdminRetryWorkflowParams): Promise<AdminWorkflowMutationResult>;
  setWorkflowEnabled?(name: string, enabled: boolean): Promise<AdminWorkflowMutationResult>;

  // ---- Lot 4 : la page Workflows (définition, versions, aperçu, journal). ----
  //
  // All additive, and all optional for the same reason as the lot-2 six: a
  // dashboard built without an implementation answers 404, and the UI renders
  // « fonction indisponible sur ce serveur » instead of an error.

  /** The YAML source, its parsed form and its validation, for one definition. */
  getWorkflowDefinition?(name: string): Promise<AdminWorkflowDefinition | null>;
  /** `$AZIZ_HOME/workflows/.history/<name>/` — newest first. */
  listWorkflowVersions?(name: string): Promise<AdminWorkflowVersionsResult>;
  /** One archived version, in full. */
  getWorkflowVersion?(name: string, at: string): Promise<AdminWorkflowVersionDetail | null>;
  /** That version's YAML against the CURRENT one — the pre-restore question. */
  diffWorkflowVersion?(name: string, at: string): Promise<AdminWorkflowDiffResult | null>;
  /** Every cron occurrence of every enabled workflow inside the window. */
  upcomingWorkflowRuns?(hours: number): Promise<AdminWorkflowUpcoming[]>;
  /** The definitions shipped in the repository's `workflows/examples/`. */
  listWorkflowExamples?(): Promise<AdminWorkflowExample[]>;
  /** The engine's own journal, filtered to one run. */
  listWorkflowRunEvents?(runId: string, limit: number): Promise<AdminWorkflowRunEventsResult>;

  // ---- Sauvegardes et version (ADR-0011). ----

  /** Archives on disk plus the `backup:` schedule, read-only. */
  listBackups?(): Promise<AdminBackupsResult>;
  /** « Sauvegarder maintenant » -- the exact `createBackup` the CLI runs. */
  createBackup?(params: AdminCreateBackupParams): Promise<AdminCreateBackupResult>;
  /** Verify one archive by path, with the exact `verifyBackup` the CLI runs. */
  verifyBackup?(path: string): Promise<AdminVerifyBackupResult>;
  /** Local version vs newest remote tag, cached one hour by the implementation. */
  checkVersion?(): Promise<AdminVersionResult>;

  /** Validate a YAML source WITHOUT writing anything. */
  validateWorkflowYaml?(yamlText: string): Promise<AdminWorkflowValidation>;
  /** Validate then write, snapshotting the previous content as a version. */
  saveWorkflow?(params: AdminSaveWorkflowParams): Promise<AdminWorkflowSaveResult>;
  /** Copy one `workflows/examples/<file>` into the registry. */
  importWorkflowExample?(file: string): Promise<AdminWorkflowSaveResult>;
  /** Re-save an archived version as the current one (itself a new version). */
  restoreWorkflowVersion?(name: string, at: string): Promise<AdminWorkflowSaveResult>;
  /** Build the plan `aziz workflow run --dry-run` prints. Creates nothing. */
  dryRunWorkflow?(name: string, vars: Record<string, string>): Promise<AdminWorkflowDryRunResult>;

  /**
   * « Décrire un workflow » : a real agent turns a sentence into a definition.
   *
   * `operator+` (writing the result is still `admin`, through `saveWorkflow`).
   * Nothing is installed by this call — it returns text, and the drafting turn
   * is booked against the agent's own budget like any other question.
   */
  draftWorkflow?(params: AdminWorkflowDraftParams): Promise<AdminWorkflowDraftResult>;
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

/**
 * One trigger, in the shape the page renders it.
 *
 * The RAW cron expression travels next to its French rendering rather than
 * instead of it: `lib/format.ts`'s `cronText` only translates the two shapes
 * it can translate without guessing, and an operator whose expression falls
 * outside them must still see what their workflow actually declares.
 */
export interface AdminWorkflowTrigger {
  kind: 'cron' | 'event' | 'manual';
  /** The cron expression, for `kind: 'cron'`. */
  cron?: string;
  /** The event name, for `kind: 'event'`. */
  event?: string;
  /** Event filters (`agent`, `repo`, …), for `kind: 'event'`. */
  filters?: Record<string, string>;
  /** Next occurrence of THIS cron trigger, in the workflow's timezone. */
  nextRunAt?: string | null;
}

/** One installed definition, as the dashboard lists it. */
export interface AdminWorkflowSummary {
  name: string;
  description: string;
  version: number;
  enabled: boolean;
  timezone: string;
  /** `cron 0 17 * * 5`, `event pr.merged`, `manual` — one entry per trigger. */
  triggers: string[];
  budgetUsd: number;
  /** ISO-8601 of the next cron occurrence, or `null`. */
  nextRunAt: string | null;

  /* ---- lot 4, all additive: an older server simply omits them. ---- */

  /** Structured triggers, each with its own next occurrence. */
  triggerDetails?: AdminWorkflowTrigger[];
  /** How many steps the definition declares. */
  stepCount?: number;
  /** The most recent run, whatever its status. */
  lastRun?: AdminWorkflowRun | null;
  /** Sum of every run's cost over the last 30 days. */
  cost30dUsd?: number;
  /**
   * The circuit breaker tripped: disabled, AND its last three terminal runs
   * all failed. Derived rather than stored — that is exactly the condition
   * `WorkflowEngine.maybeOpenCircuit` disables a workflow on, so a definition
   * an operator merely turned off is NOT reported as broken.
   */
  circuitOpen?: boolean;
}

export interface AdminWorkflowRunFilter {
  name?: string;
  status?: string;
  limit?: number;
  /** Lot 4: `Charger plus` pages by growing the window from a fixed offset. */
  offset?: number;
  /** ISO-8601 lower bound on `createdAt`. */
  since?: string;
}

/**
 * `GET /api/workflows/runs` — one page.
 *
 * An ENVELOPE, not a bare array (which is what lot 2 answered): without
 * `total`/`truncated` a « Charger plus » button cannot know whether it has
 * anything left to load. The UI accepts both shapes, so a bundle in front of
 * a lot-2 server keeps working.
 */
export interface AdminWorkflowRunsPage {
  runs: AdminWorkflowRun[];
  /** How many runs match the filter, ignoring `offset`/`limit`. */
  total: number;
  offset: number;
  limit: number;
  /** `true` when more rows match than this page carries. */
  truncated: boolean;
}

/** One run, without its steps. */
export interface AdminWorkflowRun {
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

/**
 * One step of a run.
 *
 * It carries the step's OUTCOME and, since lot 4, its structured `output` —
 * the JSON an `ask`/`fan_out` step produced, which is the whole point of
 * declaring an `output_schema` and the one thing an operator opens a run to
 * read. It still never carries the step's PROMPT or a task description: what
 * was asked stays in the agent's own journal, under the agent's own gate.
 */
export interface AdminWorkflowStepRun {
  id: string;
  status: string;
  attempt: number;
  costUsd: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;

  /* ---- lot 4, additive. ---- */

  /** The declared type (`task`, `ask`, `approval`, …), from the definition. */
  type?: string;
  /** The agent the step runs in, or `null` for the agentless types. */
  agent?: string | null;
  /** The step ids this one waits for — the DAG's edges. */
  needs?: string[];
  /** The step's `when:` condition, verbatim, when it declares one. */
  when?: string | null;
  /** The structured output, pretty-printed JSON, bounded to 20 KiB. */
  output?: string | null;
  /** `true` when `output` was cut at the bound. */
  outputTruncated?: boolean;
  /** The process (or supervisor) that claimed the step, when one did. */
  owner?: string | null;
}

/** One open wait of a run (`wait` step, or a step parked on an event). */
export interface AdminWorkflowWait {
  stepId: string;
  kind: 'event' | 'until';
  event: string | null;
  until: string | null;
  createdAt: string;
}

/** One fleet approval raised by this run, pending or already decided. */
export interface AdminWorkflowRunApproval {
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

export interface AdminWorkflowRunDetail extends AdminWorkflowRun {
  steps: AdminWorkflowStepRun[];

  /* ---- lot 4, additive. ---- */

  /** The run's budget ceiling, from the definition it was created with. */
  budgetUsd?: number;
  /**
   * The version of the definition currently ON DISK.
   *
   * When it differs from the run's own `version`, the YAML changed since:
   * the page says so, because the DAG's edges are then read from a definition
   * this run never executed.
   */
  currentVersion?: number | null;
  /** `true` when the definition changed since this run was created. */
  stale?: boolean;
  waits?: AdminWorkflowWait[];
  approvals?: AdminWorkflowRunApproval[];
}

export interface AdminRunWorkflowParams {
  name: string;
  vars?: Record<string, string>;
  actor: string;
}

export interface AdminRetryWorkflowParams {
  runId: string;
  stepId: string;
  force?: boolean;
}

export interface AdminWorkflowMutationResult {
  ok: boolean;
  /** The run created or moved, when there is one. */
  runId?: string;
  /** A French sentence when `ok` is false. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Workflows — lot 4 (définition, versions, exemples, aperçu, journal)
// ---------------------------------------------------------------------------

/** One thing wrong with a definition, at one place in it. Mirrors `WorkflowIssue`. */
export interface AdminWorkflowIssue {
  /** `steps[2].needs[0]`, or `<racine>`. */
  path: string;
  /** French, one sentence. */
  message: string;
}

/** One step, as the guided form and the DAG read it. Never the prompt body. */
export interface AdminWorkflowStepView {
  id: string;
  type: string;
  agent: string | null;
  needs: string[];
  when: string | null;
  onFailure: string;
  retries: number;
  timeout: string | null;
  /**
   * A one-line French summary of what the step does — the command it runs,
   * the task's title, who approves. Enough to read the graph without opening
   * the YAML, short enough not to be the YAML.
   */
  summary: string;
}

/** A definition, parsed. `null` fields when the source does not validate. */
export interface AdminWorkflowParsed {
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
  triggers: AdminWorkflowTrigger[];
  steps: AdminWorkflowStepView[];
  /** Step ids in topological order — the DAG's levels are derived from it. */
  order: string[];
}

/** `POST /api/admin/workflows/validate` result. */
export interface AdminWorkflowValidation {
  ok: boolean;
  issues: AdminWorkflowIssue[];
  /**
   * Problems that do NOT block a save but that an operator almost certainly
   * did not intend: a definition with no observable step, a mutual
   * `workflow.failed` subscription (threat model M6). Always an array, so a
   * caller never has to distinguish "no warnings" from "an older server".
   */
  warnings: AdminWorkflowIssue[];
  /** Present only when `ok`. */
  parsed?: AdminWorkflowParsed;
}

/** `GET /api/workflows/<name>` result. */
export interface AdminWorkflowDefinition {
  name: string;
  /** The file's exact bytes — what the YAML editor seeds itself with. */
  yaml: string;
  path: string;
  /** SHA-256 of `yaml`, hex. What the audit records instead of the source. */
  hash: string;
  validation: AdminWorkflowValidation;
  /** How many archived versions exist for this definition. */
  versionCount: number;
}

/**
 * `GET /api/workflows/<name>` as a **`viewer`** sees it (threat model M17).
 *
 * ADR-0010 §21 promises that reads serve "ids, statuts, coûts et durées —
 * jamais le texte d'une étape"; serving the raw source to the lowest role
 * broke that promise, because a definition carries prompts, `notify.mail.to`
 * addresses, Slack channel ids and approval targets. The shape below is the
 * DAG and its schedule with nothing written by a human in it: no `yaml`, no
 * on-disk `path`, no step `summary`, no `vars`.
 */
export interface AdminWorkflowDefinitionSummary {
  name: string;
  /** SHA-256 of the source — "is this the version I reviewed?" without it. */
  hash: string;
  /** Whether the source currently validates. Issues are NOT included. */
  valid: boolean;
  versionCount: number;
  description: string | null;
  version: number | null;
  enabled: boolean | null;
  timezone: string | null;
  budgetUsd: number | null;
  /** Trigger kinds and schedules; filters and event names are kept (no text). */
  triggers: AdminWorkflowTrigger[];
  /** Step ids, kinds, agent and dependencies. Never their summary. */
  steps: {
    id: string;
    type: string;
    agent: string | null;
    needs: string[];
  }[];
  order: string[];
}

/** One archived version of a definition. */
export interface AdminWorkflowVersion {
  /** The snapshot's instant, ISO-8601 — its identity in every other route. */
  at: string;
  bytes: number;
  lines: number;
}

export interface AdminWorkflowVersionsResult {
  versions: AdminWorkflowVersion[];
  /** Hard cap kept on disk; older versions are evicted past it. */
  cap: number;
}

export interface AdminWorkflowVersionDetail extends AdminWorkflowVersion {
  yaml: string;
}

/** `GET /api/workflows/<name>/history/<at>/diff` — version versus current. */
export interface AdminWorkflowDiffResult {
  from: string;
  to: 'current';
  yaml: { lines: AdminDiffLine[]; added: number; removed: number; tooLarge: boolean };
}

/** One cron occurrence inside the « prochains passages » window. */
export interface AdminWorkflowUpcoming {
  workflow: string;
  cron: string;
  timezone: string;
  at: string;
}

/** One definition shipped in the repository, importable in one click. */
export interface AdminWorkflowExample {
  /** The file name, e.g. `rapport-hebdo.yaml` — its identity for the import. */
  file: string;
  name: string;
  description: string;
  triggers: string[];
  stepCount: number;
  yaml: string;
  /** `true` when a definition of the same name is already installed. */
  installed: boolean;
}

/** One line of the engine's journal, filtered to a run. */
export interface AdminWorkflowRunEvent {
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface AdminWorkflowRunEventsResult {
  events: AdminWorkflowRunEvent[];
  /** `true` when the bounded tail read could not reach the run's first line. */
  truncated: boolean;
}

export interface AdminSaveWorkflowParams {
  name: string;
  yaml: string;
}

/** Every write to the registry answers this. */
export interface AdminWorkflowSaveResult {
  ok: boolean;
  name?: string;
  version?: number;
  /** SHA-256 of the bytes written, hex — what the audit line carries. */
  hash?: string;
  /** French, one sentence, when `ok` is false. */
  error?: string;
  /** Per-field validation errors, when the source did not validate. */
  issues?: AdminWorkflowIssue[];
}

/** `POST /api/admin/workflows/draft` — what the operator asked for. */
export interface AdminWorkflowDraftParams {
  /** The operator's own sentence. Travels to the agent fenced, as data. */
  prompt: string;
  /** Which agent writes it. Absent means "the configured one, else the first live one". */
  agent?: string;
  /** A previous draft to improve on (« Régénérer »). */
  previousYaml?: string;
  /** What the operator added when asking for another try. */
  complement?: string;
}

/**
 * `POST /api/admin/workflows/draft` — one definition, written by a real agent.
 *
 * `ok: true` means the agent ANSWERED, not that its document validates:
 * `validation` carries that verdict with the real validator's issues, because
 * a near-miss an operator fixes in the editor beats an empty refusal.
 */
export interface AdminWorkflowDraftResult {
  ok: boolean;
  /** French, one sentence, when `ok` is false. */
  error?: string;
  /**
   * Why it failed, when the reason is not "you asked for something wrong":
   * `indisponible` (no agent, host stopped, agent suspended) answers **503**,
   * `delai` answers **504**. Everything else is a 400.
   */
  reason?: 'indisponible' | 'delai';
  /** The agent that wrote it — never guessed by the caller. */
  agent?: string;
  yaml?: string;
  explanation?: string;
  /** What the agent had to assume, in its own words. Possibly empty. */
  questions?: string[];
  validation?: AdminWorkflowValidation;
  /** What the drafting turn cost, read from the ledger. Absent when unknown. */
  costUsd?: number;
  /** A second question was asked because the first document did not validate. */
  retried?: boolean;
}

/** `POST /api/admin/workflows/dry-run` — the plan, with nothing created. */
export interface AdminWorkflowDryRunResult {
  ok: boolean;
  error?: string;
  plan?: {
    workflow: string;
    version: number;
    budgetUsd: number;
    steps: {
      id: string;
      type: string;
      needs: string[];
      /** Fields whose `${{ }}` resolved, already substituted. */
      rendered: Record<string, string>;
      /** Fields that could not resolve yet — named, never guessed. */
      pending: string[];
    }[];
  };
}

// ---------------------------------------------------------------------------
// Utilisateurs & rôles (lot « Utilisateurs & rôles »).
// ---------------------------------------------------------------------------

/** The three dashboard roles. Mirrors `@aziz/core`'s `DashboardRole`. */
export type AdminUserRole = 'viewer' | 'operator' | 'admin';

/** One account as it leaves the process -- the token hash NEVER travels. */
export interface AdminDashboardUser {
  id: string;
  name: string;
  email?: string;
  role: AdminUserRole;
  createdAt: string;
  createdBy: string;
  disabledAt?: string;
  lastSeenAt?: string;
}

/** `POST /api/admin/users` input. */
export interface AdminCreateUserParams {
  name: string;
  email?: string | undefined;
  role: AdminUserRole;
  /** Principal id of the admin doing the creating -- recorded as `createdBy`. */
  createdBy: string;
}

/**
 * Result of every user mutation. `token` is present ONLY on create and
 * rotate, only in that one response, and is never persisted or journaled.
 */
export interface AdminUserMutationResult {
  ok: boolean;
  error?: string | undefined;
  user?: AdminDashboardUser | undefined;
  token?: string | undefined;
}

// ---------------------------------------------------------------------------
// Integrations (phase 8) -- dashboard-manageable GitHub/Slack/Claude
// connections, over `@aziz/cli`'s `commands/integrations.ts`.
// ---------------------------------------------------------------------------

/** One `lastCheck` summary, as persisted (minus secrets) by `checkIntegration`. */
export interface AdminIntegrationCheckSummary {
  ok: boolean;
  detail: string;
  at: string;
}

/** `GET /api/admin/integrations`'s GitHub block. `account` is only ever a login/app slug -- never a secret. */
export interface AdminGithubIntegration {
  connected: boolean;
  mode: 'pat' | 'app' | null;
  account?: string | undefined;
  lastCheck?: AdminIntegrationCheckSummary | undefined;
}

/** `GET /api/admin/integrations`'s Slack block. */
export interface AdminSlackIntegration {
  connected: boolean;
  botUserId?: string | undefined;
  team?: string | undefined;
  lastCheck?: AdminIntegrationCheckSummary | undefined;
}

/**
 * `GET /api/admin/integrations`'s mail block (phase 9). `address` comes from
 * `agent.yaml`, never from the vault: the mailbox address is public, the
 * application password never leaves the host.
 */
export interface AdminMailIntegration {
  connected: boolean;
  address?: string | undefined;
  provider?: string | undefined;
  sendPolicy?: 'ask' | 'auto' | undefined;
  /** Size of `mail.allow_senders`. Zero means the agent hears nobody. */
  allowedSenders?: number | undefined;
  lastCheck?: AdminIntegrationCheckSummary | undefined;
}

/** `GET /api/admin/integrations`'s Claude block -- no secret is ever stored for it, just the config dir path. */
export interface AdminClaudeIntegration {
  configDir: string | null;
}

/** `GET /api/admin/integrations?agent=` result. */
export interface AdminListIntegrationsResult {
  github: AdminGithubIntegration;
  slack: AdminSlackIntegration;
  mail: AdminMailIntegration;
  claude: AdminClaudeIntegration;
}

/** `POST /api/admin/integrations/github` input. `pat` never appears in any response, log, or audit entry. */
export interface AdminConnectGithubParams {
  agent: string;
  pat: string;
}

/** `POST /api/admin/integrations/github` result. */
export interface AdminConnectGithubResult {
  ok: boolean;
  error?: string | undefined;
}

/** The integrations that can be connected, checked, and disconnected from the dashboard. */
export type AdminIntegrationKind = 'github' | 'slack' | 'mail';

/**
 * `POST /api/admin/integrations/mail` input. `appPassword` never appears in
 * any response, log line or audit entry -- exactly like `pat` above.
 */
export interface AdminConnectMailParams {
  agent: string;
  provider: 'gmail' | 'yahoo' | 'outlook' | 'custom';
  address: string;
  appPassword: string;
  /** Replaces `mail.allow_senders` when given; omitted, the existing list survives. */
  allowSenders?: string[] | undefined;
}

/** `POST /api/admin/integrations/disconnect` input. */
export interface AdminDisconnectIntegrationParams {
  agent: string;
  kind: AdminIntegrationKind;
}

/** `POST /api/admin/integrations/check` input. */
export interface AdminCheckIntegrationParams {
  agent: string;
  kind: AdminIntegrationKind;
}

// ---------------------------------------------------------------------------
// Sauvegardes et version (ADR-0011) -- OPTIONAL, and read-mostly.
//
// The dashboard gets TWO read cards and ONE mutating button: « Sauvegarder
// maintenant ». There is deliberately no restore and no upgrade from the UI --
// both replace whole directories or stop every host, both need the machine in
// hand when they fail, and the page that launched an upgrade is served by a
// process the upgrade can make disappear. ADR-0011 §11 argues it in full; the
// card links to the RUNBOOK.
//
// Optional for the same reason as the workflow methods: `packages/web` does
// not depend on the backup implementation (it lives in `@aziz/cli`). A
// dashboard built without one answers 404 and the card says so.
// ---------------------------------------------------------------------------

/** One archive on disk, as listed by `GET /api/admin/backups`. */
export interface AdminBackupSummary {
  /** Absolute path. Shown so an operator can copy it into `aziz backup verify`. */
  path: string;
  /** Basename, for display. */
  name: string;
  createdAt: string | null;
  bytes: number;
  encrypted: boolean;
  azizVersion: string | null;
  agents: string[];
  files: number;
}

/** `GET /api/admin/backups` result. */
export interface AdminBackupsResult {
  /** Directory the archives were listed from (the configured `out`, or the default). */
  outDir: string;
  archives: AdminBackupSummary[];
  /** The `backup:` block of `config.json`, as the supervisor understood it. */
  schedule: {
    configured: boolean;
    cron?: string | undefined;
    keep?: number | undefined;
    out?: string | undefined;
    timezone?: string | undefined;
    encrypted?: boolean | undefined;
    /** Why a present block was ignored. Surfaced, never swallowed. */
    error?: string | undefined;
  };
}

/** `POST /api/admin/backup/create` input. */
export interface AdminCreateBackupParams {
  /** Include `host.log` / `watch.log`. */
  withLogs?: boolean | undefined;
}

/** `POST /api/admin/backup/create` result. */
export interface AdminCreateBackupResult {
  ok: boolean;
  error?: string | undefined;
  path?: string | undefined;
  bytes?: number | undefined;
  files?: number | undefined;
  encrypted?: boolean | undefined;
}

/** `POST /api/admin/backup/verify` result -- the same four checks `aziz backup verify` runs. */
export interface AdminVerifyBackupResult {
  ok: boolean;
  error?: string | undefined;
  filesChecked?: number | undefined;
  journalsChecked?: number | undefined;
  databasesChecked?: number | undefined;
  /** One line per failed check, already formatted: `[check] fichier : detail`. */
  problems?: string[] | undefined;
}

/** `GET /api/admin/version` -- local version vs newest known tag, cached one hour. */
export interface AdminVersionResult {
  localVersion: string;
  latestTag: string | null;
  /** Why `latestTag` is null (no network, no repository...). "Unknown" is a valid answer. */
  reason?: string | undefined;
  upgradeAvailable: boolean;
  /** When the remote was last actually queried -- the card shows the age of this answer. */
  checkedAt: string;
}

/** `POST /api/admin/integrations/check` result -- a REAL ping against the live provider, bounded to 10s. */
export interface AdminCheckIntegrationResult {
  ok: boolean;
  detail: string;
  at: string;
}
