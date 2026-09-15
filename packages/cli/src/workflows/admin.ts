/**
 * Everything the dashboard's Workflows page (plan lot 4) asks of the engine,
 * implemented against the real registry, the real `workflows.sqlite` and the
 * real fleet approval file.
 *
 * WHY A SEPARATE MODULE. `packages/cli/src/admin-actions.ts` already carries
 * every other admin action of the product; the lot-4 surface is a dozen more
 * of them, all about ONE subsystem, all needing the same three helpers
 * (open a session, read the history directory, project a definition). Keeping
 * them here means `admin-actions.ts` stays a wiring table, and this file can
 * be read on its own by somebody who only cares about workflows.
 *
 * WHAT NEVER LEAVES THIS MODULE. A step's `prompt`, a task's `description`
 * and a notification's body are the agent's own material: they live in the
 * agent's journal, under the agent's gate, and the dashboard's step view
 * summarises them ({@link summariseStep}) rather than reproducing them. The
 * YAML source IS served — an admin who may edit a definition may read it —
 * but it is never what an audit line records: the audit gets the name, the
 * version and the hash (plan lot 4, point 1).
 */

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readWorkflowApprovals, type WorkflowApproval } from '@aziz/core';
import {
  definitionPath,
  HISTORY_CAP,
  historyDir,
  importDefinition,
  isCronTrigger,
  isEventTrigger,
  listDefinitions,
  loadDefinition,
  nextRun,
  saveDefinition,
  WorkflowValidationError,
  parseWorkflowDefinition,
  workflowFailureCycles,
  type RunStatus,
  type ValidatedWorkflow,
  type WorkflowDefinition,
  type WorkflowRun,
  type WorkflowStep,
} from '@aziz/workflows';

import type {
  AdminWorkflowDefinition,
  AdminWorkflowDiffResult,
  AdminWorkflowDryRunResult,
  AdminWorkflowExample,
  AdminWorkflowIssue,
  AdminWorkflowParsed,
  AdminWorkflowRun,
  AdminWorkflowRunApproval,
  AdminWorkflowRunDetail,
  AdminWorkflowRunEventsResult,
  AdminWorkflowRunFilter,
  AdminWorkflowRunsPage,
  AdminWorkflowSaveResult,
  AdminWorkflowStepRun,
  AdminWorkflowStepView,
  AdminWorkflowSummary,
  AdminWorkflowTrigger,
  AdminWorkflowUpcoming,
  AdminWorkflowValidation,
  AdminWorkflowVersion,
  AdminWorkflowVersionDetail,
  AdminWorkflowVersionsResult,
  AdminWorkflowWait,
} from '@aziz/web';

import { diffLines } from '@aziz/web';

import { openWorkflowSession } from './engine.js';
import { workflowJournal, workflowJournalPath } from './journal.js';

/**
 * How much of a step's structured output the run view carries, in bytes.
 *
 * An `ask` answers under a declared schema, so its output is small by
 * construction — but `fan_out` aggregates N of them into one `items[]`, and a
 * definition with `max: 25` can produce a payload no browser panel wants in
 * one go. 20 KiB is generous for anything an operator reads and small enough
 * that a run detail stays one modest response.
 */
export const STEP_OUTPUT_MAX_BYTES = 20 * 1024;

/** How many journal lines the run timeline reads back through. */
export const RUN_EVENTS_TAIL = 2000;

/** Highest `?hours=` the « prochains passages » window accepts. */
export const UPCOMING_MAX_HOURS = 24 * 30;

/** Cap on the occurrences one call may return, however wide the window. */
const UPCOMING_MAX_OCCURRENCES = 200;

/** Runs older than this do not count towards the 30-day cost of a workflow. */
const COST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Consecutive failed terminal runs that mean the engine opened the circuit. */
const CIRCUIT_FAILURE_THRESHOLD = 3;

/** Terminal run statuses, in the same order `state.ts` defines them. */
const TERMINAL_RUN_STATUSES: readonly string[] = [
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
  'skipped',
];

// ---------------------------------------------------------------------------
// Small shared conversions
// ---------------------------------------------------------------------------

/** One persisted run, in the shape the dashboard's JSON contract declares. */
export function toAdminRun(run: WorkflowRun): AdminWorkflowRun {
  return {
    id: run.id,
    workflow: run.workflow,
    version: run.version,
    status: run.status,
    trigger: run.trigger_kind,
    costUsd: run.cost_usd,
    error: run.error,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    finishedAt: run.finished_at,
  };
}

/** `2026-09-08T12:30:00.000Z` -> `2026-09-08T12-30-00-000Z`, the history file's stem. */
function isoToSlug(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

/** The inverse. `null` when the stem is not one this registry wrote. */
function slugToIso(slug: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(slug);
  if (match === null) return null;
  return `${match[1]!}T${match[2]!}:${match[3]!}:${match[4]!}.${match[5]!}Z`;
}

/** SHA-256, hex — what an audit line carries instead of the YAML itself. */
export function yamlHash(yamlText: string): string {
  return createHash('sha256').update(yamlText, 'utf8').digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A validation failure as per-field issues; anything else as one root issue. */
function toIssues(error: unknown): AdminWorkflowIssue[] {
  if (error instanceof WorkflowValidationError) {
    return error.issues.map((issue) => ({ path: issue.path, message: issue.message }));
  }
  return [{ path: '<racine>', message: errorMessage(error) }];
}

/** `cron 0 17 * * 5` / `event pr.merged` / `manual`, the lot-2 wording. */
function triggerLabels(definition: WorkflowDefinition): string[] {
  return definition.triggers.map((trigger) =>
    isCronTrigger(trigger)
      ? `cron ${trigger.cron}`
      : isEventTrigger(trigger)
        ? `event ${trigger.event}`
        : 'manual',
  );
}

/** The same triggers, structured, each cron carrying its own next occurrence. */
function triggerDetails(definition: WorkflowDefinition, from: Date): AdminWorkflowTrigger[] {
  return definition.triggers.map((trigger): AdminWorkflowTrigger => {
    if (isCronTrigger(trigger)) {
      return {
        kind: 'cron',
        cron: trigger.cron,
        nextRunAt: nextRun(trigger.cron, definition.timezone, from)?.toISOString() ?? null,
      };
    }
    if (isEventTrigger(trigger)) {
      return {
        kind: 'event',
        event: trigger.event,
        ...(trigger.filters === undefined ? {} : { filters: trigger.filters }),
      };
    }
    return { kind: 'manual' };
  });
}

/**
 * One line saying what a step DOES, without reproducing what it says.
 *
 * A `command` shows its whitelisted command (it is already a closed list, and
 * it is the one field an operator checks before enabling a workflow); a
 * `task` shows its title (a heading, not the description); an `ask` shows the
 * agent and the declared output keys, never the prompt.
 */
export function summariseStep(step: WorkflowStep): string {
  switch (step.type) {
    case 'command':
      return step.run;
    case 'task':
      return `tâche « ${step.title} » pour ${step.agent}`;
    case 'ask': {
      const keys = Object.keys(step.output_schema?.properties ?? {});
      return keys.length > 0
        ? `question à ${step.agent} → ${keys.join(', ')}`
        : `question à ${step.agent}`;
    }
    case 'approval':
      return `approbation de ${step.to}${step.via === undefined ? '' : ` via ${step.via}`}`;
    case 'notify': {
      const channels: string[] = [];
      if (step.slack !== undefined) channels.push('Slack');
      if (step.mail !== undefined) channels.push('mail');
      return `${channels.join(' et ')} par ${step.agent}`;
    }
    case 'branch':
      return `bifurcation si ${step.when}`;
    case 'wait':
      return step.duration !== undefined
        ? `attente de ${step.duration}`
        : `attente de l'événement ${String(step.event)}`;
    case 'fan_out':
      return `${String(step.max)} questions au plus à ${step.agent}`;
    default:
      return '';
  }
}

/** The `agent` a step runs in, or `null` for the agentless types. */
function stepAgent(step: WorkflowStep): string | null {
  return 'agent' in step ? step.agent : null;
}

function toStepView(step: WorkflowStep): AdminWorkflowStepView {
  return {
    id: step.id,
    type: step.type,
    agent: stepAgent(step),
    needs: [...step.needs],
    when: step.when ?? null,
    onFailure: step.on_failure,
    retries: step.retries,
    timeout: step.timeout ?? null,
    summary: summariseStep(step),
  };
}

/** A validated definition, in the shape the guided form and the DAG read. */
export function toParsed(validated: ValidatedWorkflow, from: Date): AdminWorkflowParsed {
  const definition = validated.definition;
  return {
    name: definition.name,
    description: definition.description,
    version: definition.version,
    enabled: definition.enabled,
    timezone: definition.timezone,
    budgetUsd: definition.limits.budget_usd,
    timeout: definition.limits.timeout ?? '',
    concurrency: definition.limits.concurrency,
    onConcurrent: definition.limits.on_concurrent,
    missed: definition.limits.missed,
    vars: { ...definition.vars },
    triggers: triggerDetails(definition, from),
    steps: definition.steps.map(toStepView),
    order: [...validated.order],
  };
}

/**
 * Validate a source without touching the disk. Never throws.
 *
 * `others` — the definitions already installed — is what makes the mutual
 * `workflow.failed` check possible (threat model M6): a cycle is a property
 * of the registry, not of one document. Omit it and only the single-document
 * checks run, which is the right behaviour for a caller that has no registry
 * (a `--dry-run` on a file, a unit test).
 */
export function validateYaml(
  yamlText: string,
  from: Date = new Date(),
  others: readonly WorkflowDefinition[] = [],
): AdminWorkflowValidation {
  try {
    const validated = parseWorkflowDefinition(yamlText);
    const warnings = [
      ...validated.warnings,
      ...workflowFailureCycles(validated.definition, others),
    ];
    return {
      ok: true,
      issues: [],
      warnings: warnings.map((warning) => ({ path: warning.path, message: warning.message })),
      parsed: toParsed(validated, from),
    };
  } catch (error) {
    return { ok: false, issues: toIssues(error), warnings: [] };
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The installed definitions, each with what the list column needs: its next
 * passage per cron trigger, its last run, its 30-day cost, and whether the
 * circuit breaker is what turned it off.
 *
 * ONE session for the whole list, not one per workflow: `openWorkflowSession`
 * opens `workflows.sqlite` AND `company.sqlite`, and a fleet of a dozen
 * definitions must not mean two dozen database handles per poll.
 */
export async function listWorkflows(
  azizHome: string,
  now: Date = new Date(),
): Promise<AdminWorkflowSummary[]> {
  const session = await openWorkflowSession({ azizHome });
  try {
    const since = new Date(now.getTime() - COST_WINDOW_MS).toISOString();
    return session.engine.loaded().map(({ definition }) => {
      // 200 is comfortably more than the cost window can hold for one
      // workflow at any sane cadence, and it bounds the query either way.
      const recent = session.store.listRuns({ workflow: definition.name, limit: 200 });
      const terminal = recent.filter((run) => TERMINAL_RUN_STATUSES.includes(run.status));
      const details = triggerDetails(definition, now);
      const nextRunAt = details
        .map((trigger) => trigger.nextRunAt)
        .filter((at): at is string => typeof at === 'string')
        .sort()[0];
      return {
        name: definition.name,
        description: definition.description,
        version: definition.version,
        enabled: definition.enabled,
        timezone: definition.timezone,
        triggers: triggerLabels(definition),
        budgetUsd: definition.limits.budget_usd,
        nextRunAt: nextRunAt ?? null,
        triggerDetails: details,
        stepCount: definition.steps.length,
        lastRun: recent[0] === undefined ? null : toAdminRun(recent[0]),
        cost30dUsd: recent
          .filter((run) => run.created_at >= since)
          .reduce((sum, run) => sum + run.cost_usd, 0),
        // The engine opens a circuit by DISABLING the definition, so the two
        // are indistinguishable on disk. What tells them apart is why: three
        // consecutive failures is the condition `maybeOpenCircuit` acts on.
        circuitOpen:
          !definition.enabled &&
          terminal.length >= CIRCUIT_FAILURE_THRESHOLD &&
          terminal
            .slice(0, CIRCUIT_FAILURE_THRESHOLD)
            .every((run) => run.status === ('failed' as RunStatus)),
      };
    });
  } finally {
    await session.close();
  }
}

/** One page of runs, with the total the « Charger plus » button needs. */
export async function listWorkflowRuns(
  azizHome: string,
  filter: AdminWorkflowRunFilter,
): Promise<AdminWorkflowRunsPage> {
  const session = await openWorkflowSession({ azizHome });
  try {
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;
    // `WorkflowStore.listRuns` has no offset and no time bound, so the window
    // is applied here. It is bounded by `offset + limit + 1`: one row beyond
    // the page is all it takes to answer « is there more? » honestly, and the
    // total is then computed from a second, wider read only when needed.
    const all = session.store
      .listRuns({
        ...(filter.name === undefined ? {} : { workflow: filter.name }),
        ...(filter.status === undefined ? {} : { status: filter.status as RunStatus }),
        limit: 1000,
      })
      .filter((run) => filter.since === undefined || run.created_at >= filter.since);
    return {
      runs: all.slice(offset, offset + limit).map(toAdminRun),
      total: all.length,
      offset,
      limit,
      truncated: all.length > offset + limit,
    };
  } finally {
    await session.close();
  }
}

/** A step's structured output, pretty-printed and bounded. */
function boundedOutput(raw: string | null): { output: string | null; truncated: boolean } {
  if (raw === null || raw === '') return { output: null, truncated: false };
  let text = raw;
  try {
    text = JSON.stringify(JSON.parse(raw), null, 2) ?? raw;
  } catch {
    // Not JSON (an engine that stored a plain string): show it as it is.
  }
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= STEP_OUTPUT_MAX_BYTES) return { output: text, truncated: false };
  // Cut on a byte boundary, then let `toString` drop a split code point
  // rather than emitting a replacement character mid-word.
  return {
    output: bytes.subarray(0, STEP_OUTPUT_MAX_BYTES).toString('utf8'),
    truncated: true,
  };
}

function toRunApproval(entry: WorkflowApproval): AdminWorkflowRunApproval {
  return {
    id: entry.id,
    stepId: entry.stepId,
    to: entry.to,
    summary: entry.summary,
    body: entry.body,
    status: entry.status,
    requestedAt: entry.requestedAt,
    expiresAt: entry.expiresAt,
    by: entry.by,
  };
}

/**
 * One run, its steps, its open waits and the approvals it raised.
 *
 * The step's `type`/`agent`/`needs` come from the definition CURRENTLY on
 * disk, matched by step id. When the YAML changed since, `stale` says so:
 * the graph is then drawn from a definition this run never executed, and an
 * operator reading a DAG must be told that rather than left to notice.
 */
export async function getWorkflowRun(
  azizHome: string,
  runId: string,
): Promise<AdminWorkflowRunDetail | null> {
  const session = await openWorkflowSession({ azizHome });
  try {
    const run = session.store.getRun(runId);
    if (run === null) return null;
    const definition = session.engine
      .loaded()
      .find((entry) => entry.definition.name === run.workflow)?.definition;
    const byId = new Map(definition?.steps.map((step) => [step.id, step]) ?? []);

    const steps: AdminWorkflowStepRun[] = session.store.listStepRuns(run.id).map((step) => {
      const declared = byId.get(step.step_id);
      const { output, truncated } = boundedOutput(step.output);
      return {
        id: step.step_id,
        status: step.status,
        attempt: step.attempt,
        costUsd: step.cost_usd,
        error: step.error,
        createdAt: step.created_at,
        updatedAt: step.updated_at,
        type: declared?.type ?? 'inconnu',
        agent: declared === undefined ? null : stepAgent(declared),
        needs: declared === undefined ? [] : [...declared.needs],
        when: declared?.when ?? null,
        output,
        outputTruncated: truncated,
        owner: step.owner,
      };
    });

    const waits: AdminWorkflowWait[] = session.store.openWaits({ runId: run.id }).map((wait) => ({
      stepId: wait.step_id,
      kind: wait.kind,
      event: wait.event,
      until: wait.until,
      createdAt: wait.created_at,
    }));

    const file = await readWorkflowApprovals(azizHome);
    const approvals = file.approvals
      .filter((entry) => entry.runId === run.id)
      .map(toRunApproval)
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));

    return {
      ...toAdminRun(run),
      steps,
      budgetUsd: definition?.limits.budget_usd ?? 0,
      currentVersion: definition?.version ?? null,
      stale: definition !== undefined && definition.version !== run.version,
      waits,
      approvals,
    };
  } finally {
    await session.close();
  }
}

/** The YAML source, its parse and its validation, for one installed definition. */
export async function getWorkflowDefinition(
  azizHome: string,
  name: string,
  now: Date = new Date(),
): Promise<AdminWorkflowDefinition | null> {
  let path: string;
  let yamlText: string;
  try {
    const stored = await loadDefinition(azizHome, name);
    path = stored.path;
    yamlText = await readFile(stored.path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    // A file that no longer validates must still be EDITABLE — refusing to
    // serve it would leave an operator with a broken workflow and no way to
    // fix it from the dashboard, which is the one case the editor exists for.
    if (!(error instanceof WorkflowValidationError)) throw error;
    path = definitionPath(azizHome, name);
    yamlText = await readFile(path, 'utf8').catch(() => '');
    if (yamlText === '') return null;
  }
  return {
    name,
    yaml: yamlText,
    path,
    hash: yamlHash(yamlText),
    validation: validateYaml(yamlText, now),
    versionCount: (await historyEntries(azizHome, name)).length,
  };
}

/** The archived versions of one definition, newest first. */
async function historyEntries(
  azizHome: string,
  name: string,
): Promise<{ at: string; file: string }[]> {
  let files: string[];
  try {
    files = (await readdir(historyDir(azizHome, name))).filter((entry) => entry.endsWith('.yaml'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return files
    .map((file) => ({ file, at: slugToIso(file.slice(0, -'.yaml'.length)) }))
    .filter((entry): entry is { at: string; file: string } => entry.at !== null)
    .sort((a, b) => b.at.localeCompare(a.at));
}

export async function listWorkflowVersions(
  azizHome: string,
  name: string,
): Promise<AdminWorkflowVersionsResult> {
  const entries = await historyEntries(azizHome, name);
  const versions: AdminWorkflowVersion[] = [];
  for (const entry of entries) {
    const path = join(historyDir(azizHome, name), entry.file);
    const text = await readFile(path, 'utf8').catch(() => '');
    versions.push({
      at: entry.at,
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: text === '' ? 0 : text.replace(/\n$/, '').split('\n').length,
    });
  }
  return { versions, cap: HISTORY_CAP };
}

/**
 * Read one archived version, addressed by its ISO instant.
 *
 * `at` reaches this function from a URL path segment (`/api/workflows/<name>/
 * history/<iso>`), so it is a second, independent traversal vector next to the
 * name (threat model H2, `/history` variants). `isoToSlug` only rewrites `:`
 * and `.`, which leaves `/` and `..` intact — so the instant is re-parsed
 * through `slugToIso` and refused unless it round-trips into exactly the
 * `YYYY-MM-DDTHH-MM-SS-mmmZ` stem this registry writes. `historyDir` itself
 * validates the name.
 */
async function readVersion(azizHome: string, name: string, at: string): Promise<string | null> {
  const slug = isoToSlug(at);
  if (slugToIso(slug) === null) return null;
  const path = join(historyDir(azizHome, name), `${slug}.yaml`);
  return readFile(path, 'utf8').catch(() => null);
}

export async function getWorkflowVersion(
  azizHome: string,
  name: string,
  at: string,
): Promise<AdminWorkflowVersionDetail | null> {
  const yamlText = await readVersion(azizHome, name, at);
  if (yamlText === null) return null;
  return {
    at,
    bytes: Buffer.byteLength(yamlText, 'utf8'),
    lines: yamlText === '' ? 0 : yamlText.replace(/\n$/, '').split('\n').length,
    yaml: yamlText,
  };
}

/**
 * That version against the CURRENT file — « what would change if I clicked
 * Restaurer », which is the operator's real question, exactly as the system
 * prompt's history answers it.
 */
export async function diffWorkflowVersion(
  azizHome: string,
  name: string,
  at: string,
): Promise<AdminWorkflowDiffResult | null> {
  const before = await readVersion(azizHome, name, at);
  if (before === null) return null;
  const after = await readFile(definitionPath(azizHome, name), 'utf8').catch(() => '');
  return { from: at, to: 'current', yaml: diffLines(before, after) };
}

/**
 * Every cron occurrence of every ENABLED workflow inside the next `hours`.
 *
 * Disabled definitions are absent on purpose: this card answers « what is the
 * fleet about to do on its own », and a disabled workflow is going to do
 * nothing at all.
 */
export async function upcomingWorkflowRuns(
  azizHome: string,
  hours: number,
  now: Date = new Date(),
): Promise<AdminWorkflowUpcoming[]> {
  const windowMs = Math.min(Math.max(1, hours), UPCOMING_MAX_HOURS) * 60 * 60 * 1000;
  const until = new Date(now.getTime() + windowMs);
  const definitions = await listDefinitions(azizHome).catch(() => []);
  const out: AdminWorkflowUpcoming[] = [];
  for (const { definition } of definitions) {
    if (!definition.enabled) continue;
    for (const trigger of definition.triggers) {
      if (!isCronTrigger(trigger)) continue;
      let cursor = now;
      for (let i = 0; i < UPCOMING_MAX_OCCURRENCES; i += 1) {
        const at = nextRun(trigger.cron, definition.timezone, cursor);
        if (at === null || at.getTime() > until.getTime()) break;
        out.push({
          workflow: definition.name,
          cron: trigger.cron,
          timezone: definition.timezone,
          at: at.toISOString(),
        });
        cursor = at;
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, UPCOMING_MAX_OCCURRENCES);
}

/**
 * `<repo>/workflows/examples`, from a checkout or from the built package —
 * the same two candidates `resolveTemplateFile` tries, and for the same
 * reason: `src/` and `dist/` both sit three levels under the repo root.
 */
export async function examplesDir(): Promise<string | null> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, '..', '..', '..', '..', 'workflows', 'examples'),
    join(here, '..', '..', '..', 'workflows', 'examples'),
  ]) {
    try {
      if ((await stat(candidate)).isDirectory()) return candidate;
    } catch {
      // Next candidate.
    }
  }
  return null;
}

/** The definitions shipped in the repository, importable in one click. */
export async function listWorkflowExamples(azizHome: string): Promise<AdminWorkflowExample[]> {
  const dir = await examplesDir();
  if (dir === null) return [];
  const installed = new Set(
    (await listDefinitions(azizHome).catch(() => [])).map((entry) => entry.definition.name),
  );
  const files = (await readdir(dir).catch(() => []))
    .filter((file) => file.endsWith('.yaml'))
    .sort();
  const out: AdminWorkflowExample[] = [];
  for (const file of files) {
    const yamlText = await readFile(join(dir, file), 'utf8').catch(() => null);
    if (yamlText === null) continue;
    try {
      const { definition } = parseWorkflowDefinition(yamlText);
      out.push({
        file,
        name: definition.name,
        description: definition.description,
        triggers: triggerLabels(definition),
        stepCount: definition.steps.length,
        yaml: yamlText,
        installed: installed.has(definition.name),
      });
    } catch {
      // An example that stopped validating is a build failure
      // (`examples.test.ts`), not something to show an operator here.
    }
  }
  return out;
}

/**
 * The engine's own journal, filtered to one run.
 *
 * A bounded TAIL read, never the whole file: `workflow-audit.ndjson` grows
 * for the life of the installation, and this panel shows the story of one
 * run. `truncated` says when the window did not reach far enough back —
 * silently showing the last four lines of a long run would read as « nothing
 * happened before that », which is the opposite of the truth.
 */
export async function listWorkflowRunEvents(
  azizHome: string,
  runId: string,
  limit: number,
): Promise<AdminWorkflowRunEventsResult> {
  try {
    await stat(workflowJournalPath(azizHome));
  } catch {
    return { events: [], truncated: false };
  }
  const journal = await workflowJournal(azizHome);
  const tail = await journal.readTail(RUN_EVENTS_TAIL);
  const matching = tail.filter((event) => {
    const data = event.data as Record<string, unknown> | undefined;
    return data !== undefined && (data['runId'] === runId || data['run'] === runId);
  });
  const kept = matching.slice(Math.max(0, matching.length - limit));
  return {
    events: kept.map((event) => ({
      ts: event.ts,
      type: event.type,
      data: event.data ?? {},
    })),
    // Two ways to be short of the whole story: the page cut the matches, or
    // the tail window itself was full and may have stopped mid-run.
    truncated: kept.length < matching.length || tail.length >= RUN_EVENTS_TAIL,
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Turn a thrown validation failure into the contract's refusal shape. */
function refuse(error: unknown): AdminWorkflowSaveResult {
  return { ok: false, error: errorMessage(error), issues: toIssues(error) };
}

/**
 * Validate `yaml` and write it as `<name>.yaml`, snapshotting the previous
 * content as a version.
 *
 * `name` is checked against the source's own `name:` here rather than left to
 * the registry: the registry decides the file from the DOCUMENT, so a save
 * posted to `demo` carrying `name: autre` would silently write a different
 * workflow. That is a rename by accident, and it must be a refusal.
 */
export async function saveWorkflow(
  azizHome: string,
  name: string,
  yamlText: string,
): Promise<AdminWorkflowSaveResult> {
  try {
    const parsed = parseWorkflowDefinition(yamlText);
    if (parsed.definition.name !== name) {
      return {
        ok: false,
        error: `le nom déclaré ("${parsed.definition.name}") ne correspond pas à "${name}"`,
        issues: [
          {
            path: 'name',
            message: `attendu "${name}" ; renommez le workflow depuis un nouveau fichier pour en créer un autre`,
          },
        ],
      };
    }
    const stored = await saveDefinition(azizHome, yamlText);
    return {
      ok: true,
      name: stored.definition.name,
      version: stored.definition.version,
      hash: yamlHash(yamlText),
    };
  } catch (error) {
    return refuse(error);
  }
}

/** Copy one repository example into the registry, validating it on the way in. */
export async function importWorkflowExample(
  azizHome: string,
  file: string,
): Promise<AdminWorkflowSaveResult> {
  // The example is chosen from a closed, server-side list: a caller cannot
  // name a path, only a file this directory actually holds.
  const dir = await examplesDir();
  if (dir === null) {
    return { ok: false, error: 'les exemples ne sont pas disponibles sur ce serveur' };
  }
  const available = (await readdir(dir).catch(() => [])).filter((entry) => entry.endsWith('.yaml'));
  if (!available.includes(file)) {
    return { ok: false, error: `exemple inconnu : ${file}` };
  }
  try {
    const stored = await importDefinition(azizHome, join(dir, file));
    return {
      ok: true,
      name: stored.definition.name,
      version: stored.definition.version,
      hash: yamlHash(await readFile(stored.path, 'utf8')),
    };
  } catch (error) {
    return refuse(error);
  }
}

/**
 * Re-save an archived version as the current definition.
 *
 * A restore is a NEW save, exactly like the system prompt's: the current
 * content is snapshotted first, so going back is itself reversible and the
 * trail is never rewritten.
 */
export async function restoreWorkflowVersion(
  azizHome: string,
  name: string,
  at: string,
): Promise<AdminWorkflowSaveResult> {
  const yamlText = await readVersion(azizHome, name, at);
  if (yamlText === null) {
    return { ok: false, error: `version inconnue : ${at}` };
  }
  return saveWorkflow(azizHome, name, yamlText);
}

/** The plan `aziz workflow run --dry-run` prints. Creates nothing. */
export async function dryRunWorkflow(
  azizHome: string,
  name: string,
  vars: Record<string, string>,
): Promise<AdminWorkflowDryRunResult> {
  const session = await openWorkflowSession({ azizHome });
  try {
    const plan = session.engine.dryRun(name, vars);
    return {
      ok: true,
      plan: {
        workflow: plan.workflow,
        version: plan.version,
        budgetUsd: plan.budgetUsd,
        steps: plan.steps.map((step) => ({
          id: step.id,
          type: step.type,
          needs: [...step.needs],
          rendered: { ...step.rendered },
          pending: [...step.pending],
        })),
      },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    await session.close();
  }
}
