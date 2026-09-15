/**
 * The minimal event bus of plan lot 2, point 4.
 *
 * The supervisor already tails every agent's journal (that is how
 * `alerts.ndjson` gets written at all). This reads the SAME files, read-only,
 * and normalises the handful of lines a workflow may subscribe to into
 * `{ type, at, agent, data }`.
 *
 * ## Sources, and what each one really produces
 *
 * | Workflow event     | Where it comes from                                            |
 * | ------------------ | -------------------------------------------------------------- |
 * | `host.stopped`     | the agent's own `audit.ndjson`, event `host.stopped`           |
 * | `budget.threshold` | the agent's own `audit.ndjson`, event `budget.threshold`       |
 * | `pr.merged`        | the agent's own `audit.ndjson`, event `task.completed_by_merge` |
 * | `task.done`        | `company-audit.ndjson`, `company.task.status` with `to: done`   |
 * | `task.blocked`     | `company-audit.ndjson`, `company.task.status` with `to: blocked`|
 * | `task.overdue`     | `company-audit.ndjson`, `company.task.overdue` (once per deadline) |
 * | `task.unblocked`   | `company-audit.ndjson`, `company.task.unblocked` (last dependency done) |
 * | `alert.critical`   | `alerts.ndjson`, `alert.emitted` with `severity: critical`      |
 * | `mail.received`    | the agent's own `audit.ndjson`, event `mail.received`          |
 * | `pr.ci_failed`     | the agent's own `audit.ndjson`, `autonomy.task.enqueued` with `source: ci_red` |
 * | `workflow.failed`  | `workflow-audit.ndjson`, event `workflow.run.failed`           |
 *
 * The last three are lot 3's additions, and each is an EXISTING line rather
 * than a new poller:
 *
 * - `mail.received` was already journaled by the host — the mail port's event
 *   sink writes it (`runtime.ts`, `setEventSink`) with `{ from, subject,
 *   messageId }` and no body. Lot 2 documented it as unwired because the
 *   `MailPort` event was mistaken for the whole story.
 * - `pr.ci_failed` has no dedicated emitter, and deliberately gets no `gh`
 *   poller either: polling GitHub from the supervisor would be a second,
 *   unauthenticated source of truth about CI, on a clock nobody controls. The
 *   agent's autonomy loop ALREADY probes check runs on its own PRs
 *   (`autonomy.ts`, `github_ci` source) and journals the result; that line is
 *   the event. It therefore only fires for agents with `autonomy.sources`
 *   including `github_ci`, which the RUNBOOK says.
 * - `workflow.failed` is the engine's own `workflow.run.failed`, read back
 *   from `workflow-audit.ndjson`. The engine refuses to let a workflow react
 *   to its OWN failure (`engine.ts`, `triggerOnEvent`), which is what makes
 *   subscribing to one's own journal safe.
 *
 * ## The cursor
 *
 * One `seq` per journal, persisted in `workflows.sqlite` (`engine_state`), so
 * a supervisor restart resumes where it stopped instead of replaying a week
 * of events into a week of duplicate runs.
 */

import { JOURNAL_HMAC_KEY, alertsJournalPath, ensureAlertsHmacKey } from '@aziz/agent-host';
import { FileEventJournal, type AuditEvent } from '@aziz/core';
import type { NormalisedEvent, WorkflowEventName } from '@aziz/workflows';
import type { WorkflowStore } from '@aziz/workflows';

import { COMPANY_JOURNAL_FILE, ensureCompanyHmacKey } from '../company-store.js';
import { agentPaths, listAgentNames, pathExists } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { workflowJournal, workflowJournalPath } from './journal.js';

import { join } from 'node:path';

/** How many lines are read from one journal in one poll. */
const READ_LIMIT = 500;

const CURSOR_PREFIX = 'events.cursor';

/**
 * Byte offset per journal (threat model H11).
 *
 * The `seq` cursor above says WHICH events have been handled; this one says
 * where in the file to start READING. Keeping both is deliberate: the offset
 * is what makes a poll cost O(new bytes) instead of O(file), and the seq
 * cursor stays the authority on "already seen" — so an offset that a
 * rotation, a restore or a manual edit invalidates can be thrown away and
 * rebuilt without replaying a month of events into duplicate runs.
 */
const OFFSET_PREFIX = 'events.offset';

/** Translate one agent journal event, or `null` when it is not a workflow event. */
export function normaliseAgentEvent(agent: string, event: AuditEvent): NormalisedEvent | null {
  const data = event.data;
  switch (event.type) {
    case 'host.stopped':
      return { type: 'host.stopped', at: event.ts, agent, data: { ...data } };
    case 'budget.threshold':
      return { type: 'budget.threshold', at: event.ts, agent, data: { ...data } };
    case 'task.completed_by_merge':
      // The only "a pull request landed" signal any journal carries today:
      // `PrMergeWatcher` writes it when the PR that closed a task merged.
      return {
        type: 'pr.merged',
        at: event.ts,
        agent,
        data: { ...data, task: data['taskId'] ?? data['task'] ?? null },
      };
    case 'mail.received':
      // Envelope only — `from`, `subject`, `messageId`. The host never
      // journals a mail BODY, and a workflow filter never needs one.
      return { type: 'mail.received', at: event.ts, agent, data: { ...data } };
    case 'autonomy.task.enqueued': {
      if (data['source'] !== 'ci_red') {
        return null;
      }
      const candidate = typeof data['candidate'] === 'string' ? data['candidate'] : '';
      const parsed = parseCiCandidate(candidate);
      if (parsed === null) {
        return null;
      }
      return {
        type: 'pr.ci_failed',
        at: event.ts,
        agent,
        data: { ...parsed, url: data['url'] ?? null, candidate },
      };
    }
    default:
      return null;
  }
}

/**
 * `ci:<owner>/<repo>#<number>:<sha>` — the candidate id `autonomy.ts` mints
 * for a red PR — split into the fields a `filters:` clause can compare
 * (`repo`, `pr`, `sha`). Anything else is not a CI candidate.
 */
export function parseCiCandidate(
  candidate: string,
): { repo: string; pr: number; sha: string } | null {
  const match = /^ci:(.+)#(\d+):(.+)$/.exec(candidate);
  const repo = match?.[1];
  const pr = match?.[2];
  const sha = match?.[3];
  if (repo === undefined || pr === undefined || sha === undefined) {
    return null;
  }
  return { repo, pr: Number(pr), sha };
}

/** Translate one `workflow-audit.ndjson` event, or `null`. */
export function normaliseWorkflowEvent(event: AuditEvent): NormalisedEvent | null {
  if (event.type !== 'workflow.run.failed') {
    return null;
  }
  return {
    type: 'workflow.failed',
    at: event.ts,
    agent: null,
    data: {
      workflow: event.data['workflow'] ?? null,
      run: event.data['run'] ?? null,
      error: event.data['error'] ?? null,
    },
  };
}

/** Translate one `company-audit.ndjson` event, or `null`. */
export function normaliseCompanyEvent(event: AuditEvent): NormalisedEvent | null {
  // Lot « Tâches ++ » : two events the company engine already emits exactly
  // once per cause, so the bus needs no dedupe of its own — `task.overdue` is
  // stamped on the task by `Company.markTaskOverdue`, `task.unblocked` is
  // raised only when the LAST dependency of a task settles.
  if (event.type === 'company.task.overdue') {
    return {
      type: 'task.overdue',
      at: event.ts,
      agent: typeof event.data['assignee'] === 'string' ? event.data['assignee'] : null,
      data: { ...event.data, task: event.data['task'] ?? null },
    };
  }
  if (event.type === 'company.task.unblocked') {
    return {
      type: 'task.unblocked',
      at: event.ts,
      agent: event.agent,
      data: { ...event.data, task: event.data['task'] ?? null },
    };
  }
  if (event.type !== 'company.task.status') {
    return null;
  }
  const to = event.data['to'];
  if (to !== 'done' && to !== 'blocked') {
    return null;
  }
  const type: WorkflowEventName = to === 'done' ? 'task.done' : 'task.blocked';
  return {
    type,
    at: event.ts,
    agent: event.agent,
    data: { ...event.data, task: event.data['task'] ?? null },
  };
}

/** Translate one `alerts.ndjson` event, or `null`. */
export function normaliseAlertEvent(event: AuditEvent): NormalisedEvent | null {
  if (event.type !== 'alert.emitted' || event.data['severity'] !== 'critical') {
    return null;
  }
  const agent = event.data['agent'];
  return {
    type: 'alert.critical',
    at: event.ts,
    agent: typeof agent === 'string' ? agent : null,
    data: { ...event.data },
  };
}

/**
 * Reads the fleet's journals and hands the engine what it has not seen yet.
 *
 * Deliberately read-only and best-effort per source: an agent whose vault is
 * not readable yet (never deployed) contributes nothing rather than aborting
 * the whole poll, exactly like `watch.ts`'s alert tailing.
 */
export class WorkflowEventBus {
  private readonly azizHome: string;
  private readonly store: WorkflowStore;
  /** An agent's journal HMAC key never changes once minted — cached per agent. */
  private readonly hmacKeys = new Map<string, Buffer>();
  /**
   * One {@link FileEventJournal} per source, kept across polls (threat model
   * H11).
   *
   * `FileEventJournal.create()` runs `init()`, which READS THE WHOLE FILE to
   * recover the chain head. Rebuilding one per agent per tick therefore meant
   * re-reading every journal in the fleet every thirty seconds, forever — the
   * dominant cost this bus had, and a self-inflicted denial of service on a
   * `$AZIZ_HOME` a few months old.
   */
  private readonly journalCache = new Map<string, FileEventJournal>();

  constructor(options: { azizHome: string; store: WorkflowStore }) {
    this.azizHome = options.azizHome;
    this.store = options.store;
  }

  private cursor(source: string): number {
    const raw = this.store.getState(`${CURSOR_PREFIX}:${source}`);
    const parsed = raw === null ? 0 : Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private setCursor(source: string, seq: number): void {
    this.store.setState(`${CURSOR_PREFIX}:${source}`, String(seq));
  }

  private offset(source: string): number {
    const raw = this.store.getState(`${OFFSET_PREFIX}:${source}`);
    const parsed = raw === null ? 0 : Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private setOffset(source: string, offset: number): void {
    this.store.setState(`${OFFSET_PREFIX}:${source}`, String(offset));
  }

  /** A cached journal for `source`, created once and reused across polls. */
  private cached(source: string, create: () => FileEventJournal): FileEventJournal {
    const existing = this.journalCache.get(source);
    if (existing !== undefined) return existing;
    const journal = create();
    this.journalCache.set(source, journal);
    return journal;
  }

  /**
   * Set every cursor to the current tail without emitting anything.
   *
   * Called the first time a `$AZIZ_HOME` runs the engine: the journals may
   * hold months of history, and a workflow installed today must not fire once
   * per PR merged since March.
   */
  async primeCursors(): Promise<void> {
    for (const [source, journal] of await this.journals()) {
      if (this.store.getState(`${CURSOR_PREFIX}:${source}`) !== null) {
        continue;
      }
      // Priming is the one place a FULL read is correct: it happens once per
      // `$AZIZ_HOME`, and its whole purpose is to find the current tail.
      const events = await journal.read();
      this.setCursor(source, events.at(-1)?.seq ?? 0);
      // Start the byte cursor at the end too, so the first real poll reads
      // nothing rather than the entire history it just decided to skip.
      const tail = await journal.readSince(0, { maxBytes: Number.MAX_SAFE_INTEGER });
      this.setOffset(source, tail.offset);
    }
  }

  /** Every readable journal, keyed by the cursor name it is tracked under. */
  private async journals(): Promise<[string, FileEventJournal][]> {
    const out: [string, FileEventJournal][] = [];

    const alertsPath = alertsJournalPath(this.azizHome);
    if (await pathExists(alertsPath)) {
      const hmacKey = await ensureAlertsHmacKey(this.azizHome);
      out.push([
        'alerts',
        this.cached('alerts', () => FileEventJournal.create({ filePath: alertsPath, hmacKey })),
      ]);
    }

    // The engine's OWN journal, so `workflow.failed` can be a trigger. It is
    // the very instance the engine appends through (`workflowJournal` caches
    // one per home): `FileEventJournal` keeps the chain head in memory, and a
    // second object on the same file would each believe it owns the tail.
    if (await pathExists(workflowJournalPath(this.azizHome))) {
      out.push(['workflows', await workflowJournal(this.azizHome)]);
    }

    const companyPath = join(this.azizHome, COMPANY_JOURNAL_FILE);
    if (await pathExists(companyPath)) {
      const hmacKey = await ensureCompanyHmacKey(this.azizHome);
      out.push([
        'company',
        this.cached('company', () => FileEventJournal.create({ filePath: companyPath, hmacKey })),
      ]);
    }

    for (const agent of await listAgentNames(this.azizHome)) {
      const paths = agentPaths(this.azizHome, agent);
      if (!(await pathExists(paths.journal))) {
        continue;
      }
      let key = this.hmacKeys.get(agent);
      if (key === undefined) {
        try {
          const vault = await loadAgentVault(paths);
          if (!(await vault.has(JOURNAL_HMAC_KEY))) {
            continue;
          }
          key = Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex');
          this.hmacKeys.set(agent, key);
        } catch {
          continue;
        }
      }
      const hmacKey = key;
      out.push([
        `agent:${agent}`,
        this.cached(`agent:${agent}`, () =>
          FileEventJournal.create({ filePath: paths.journal, hmacKey }),
        ),
      ]);
    }

    return out;
  }

  /** Everything new since the last poll, oldest first. Advances the cursors. */
  async poll(): Promise<NormalisedEvent[]> {
    const out: NormalisedEvent[] = [];
    for (const [source, journal] of await this.journals()) {
      // Incremental by BYTES (threat model H11): only what was appended since
      // the last poll is read and parsed. The `seq` cursor still decides what
      // counts as new, so a rotation — which resets the offset and restarts
      // the chain at seq 1 — cannot replay events, and cannot skip them
      // either.
      const cursor = this.cursor(source);
      let events: AuditEvent[];
      try {
        const tail = await journal.readSince(this.offset(source));
        this.setOffset(source, tail.offset);
        if (tail.rotated) {
          // A new chain numbers from 1 again, so the old cursor would hide
          // every event in it. The archive is what holds the history.
          this.setCursor(source, 0);
        }
        events = tail.events
          .filter((event) => event.seq > (tail.rotated ? 0 : cursor))
          .slice(0, READ_LIMIT);
      } catch {
        // A journal whose chain is broken is already `critical` through
        // watch's hourly verification; the bus simply has nothing to add.
        continue;
      }
      if (events.length === 0) {
        continue;
      }
      for (const event of events) {
        const normalised =
          source === 'alerts'
            ? normaliseAlertEvent(event)
            : source === 'company'
              ? normaliseCompanyEvent(event)
              : source === 'workflows'
                ? normaliseWorkflowEvent(event)
                : normaliseAgentEvent(source.slice('agent:'.length), event);
        if (normalised !== null) {
          out.push(normalised);
        }
      }
      this.setCursor(source, events[events.length - 1]?.seq ?? this.cursor(source));
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
}
