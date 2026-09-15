/**
 * Alert bus (phase 8, monitoring 24/7): a single `emitAlert` entry point that
 * turns a supervision finding into (a) a durable, hash-chained journal
 * entry, and (b) a real Slack DM to the operator, when configured.
 *
 * Where this is called from: `aziz watch` (`packages/cli/src/commands/watch.ts`)
 * is the process that continuously calls `emitAlert` -- it is the SOLE
 * steady-state writer of `alerts.ndjson`, exactly like `watch-audit.ndjson`
 * is watch's own journal (`@aziz/core`'s `FileEventJournal` one-writer-per-file
 * invariant). Agent hosts do NOT call `emitAlert` themselves: they keep
 * journaling their own events (`task.circuit_opened`, `budget.exceeded`,
 * `agent.suspended`, ...) exactly as before, and it is watch's job to tail
 * those journals and translate what it finds into alerts. `aziz alerts test`
 * (a one-off manual CLI invocation, never run concurrently with a live
 * `aziz watch`) is the one other legitimate caller, to prove the Slack
 * delivery chain end to end.
 *
 * Delivery is DM-only, to `alerts.slack_user` in `$AZIZ_HOME/config.json`,
 * sent through the bot token of `alerts.agent` (an existing agent's own
 * vault) -- never a bot token displayed anywhere, never a new bot identity
 * minted just for alerting. Absent config: journal only, plus one console
 * line saying so.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  AgeFileVault,
  BUDGET_DEFAULT_ALERT_THRESHOLDS,
  FileEventJournal,
  readGlobalConfigSection,
  type AlertsConfig,
  type BudgetsConfig,
  createOplog,
} from '@aziz/core';

// The schemas of these two sections live in `@aziz/core`'s `global-config.ts`
// (ADR-0019, plan M5) with every other section of `config.json`; they stay
// exported from here so the CLI and the tests keep their import path.
export {
  alertsConfigSchema,
  budgetsConfigSchema,
  BUDGET_DEFAULT_ALERT_THRESHOLDS,
  type AlertsConfig,
  type BudgetsConfig,
} from '@aziz/core';
import { WebClient } from '@slack/web-api';

import { agentDirLayout } from './host-config.js';

/** The alerting pipeline's own operational log (it runs inside `aziz watch`). */
const log = createOplog('aziz alerts');

/** Severity ladder, low to high -- also the ordering `min_severity` gates on. */
export type AlertSeverity = 'info' | 'warn' | 'critical';

const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, critical: 2 };

/**
 * Read `$AZIZ_HOME/config.json`'s `budgets` section, falling back to
 * {@link BUDGET_DEFAULT_ALERT_THRESHOLDS}.
 *
 * Fails OPEN, unlike {@link readAlertsConfig}, and for the opposite reason: a
 * missing or malformed alerts block means "do not send DMs", which is safe;
 * a missing thresholds block must not mean "never warn about spend". So the
 * defaults are what an absent (or invalid, reported once on stderr) section
 * resolves to.
 */
export async function readBudgetsConfig(azizHome: string): Promise<BudgetsConfig> {
  const fallback: BudgetsConfig = { alert_thresholds: [...BUDGET_DEFAULT_ALERT_THRESHOLDS] };
  const read = await readGlobalConfigSection(azizHome, 'budgets');
  if (read.kind === 'invalid') {
    log.warn(`config.json 'budgets' invalide (${read.issues}) -- seuils par defaut appliques.`);
    return fallback;
  }
  return read.kind === 'ok' ? read.value : fallback;
}

/**
 * The thresholds crossed by moving spend from `before` to `after` against
 * `cap`, in ascending order. Pure, and the whole decision behind
 * `budget.threshold`: a threshold fires on the turn that CROSSES it, never
 * again on the turns that follow while spend stays above it.
 *
 * A cap of zero (or less) means "nothing is allowed": any spend at all is
 * past every threshold, so the highest one is reported rather than dividing
 * by zero.
 */
export function crossedBudgetThresholds(
  before: number,
  after: number,
  cap: number,
  thresholds: readonly number[],
): number[] {
  const sorted = [...new Set(thresholds)].sort((a, b) => a - b);
  if (!(cap > 0)) {
    return after > 0 ? sorted.slice(-1) : [];
  }
  const beforeRatio = before / cap;
  const afterRatio = after / cap;
  return sorted.filter((threshold) => beforeRatio < threshold && afterRatio >= threshold);
}

/**
 * Read (and validate) `$AZIZ_HOME/config.json`'s `alerts` section.
 *
 * Fails closed and silently, same contract as `host-config.ts`'s
 * `readOtelConfig`: a missing home, missing file, missing section, or a
 * section that fails `alertsConfigSchema` all yield `undefined` (no Slack
 * delivery) rather than throwing -- a malformed alerts block must never take
 * the supervisor down with it. An invalid (but present) section is reported
 * once on stderr so a typo doesn't silently disappear.
 */
export async function readAlertsConfig(azizHome: string): Promise<AlertsConfig | undefined> {
  const read = await readGlobalConfigSection(azizHome, 'alerts');
  if (read.kind === 'invalid') {
    log.warn(`config.json 'alerts' invalide (${read.issues}) -- alertes Slack desactivees.`);
    return undefined;
  }
  return read.kind === 'ok' ? read.value : undefined;
}

/** watch's OWN alert journal, next to `watch-audit.ndjson`. */
export const ALERTS_JOURNAL_FILE = 'alerts.ndjson';
/** 0600 file holding the 32-byte HMAC key of that journal. */
export const ALERTS_HMAC_KEY_FILE = 'alerts-hmac.key';
/** Persisted dedupe window, keyed by `dedupeKey`. */
const ALERTS_DEDUPE_FILE = join('state', 'alerts-dedupe.json');
/** No more than one delivered alert per `dedupeKey` within this window. */
export const ALERTS_DEDUPE_WINDOW_MS = 30 * 60 * 1000;

export function alertsJournalPath(azizHome: string): string {
  return join(azizHome, ALERTS_JOURNAL_FILE);
}

function alertsDedupePath(azizHome: string): string {
  return join(azizHome, ALERTS_DEDUPE_FILE);
}

/** Read (or create) the alerts journal's HMAC key. Same shape as watch's own. */
export async function ensureAlertsHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, ALERTS_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

// One journal object per `$AZIZ_HOME`, for the same reason `watch.ts` caches
// its own: `FileEventJournal` keeps the chain head in memory.
const journals = new Map<string, FileEventJournal>();

/** The alerts journal for `azizHome`, opened once per process. */
export async function alertsJournal(azizHome: string): Promise<FileEventJournal> {
  const cached = journals.get(azizHome);
  if (cached !== undefined) return cached;
  const journal = FileEventJournal.create({
    filePath: alertsJournalPath(azizHome),
    hmacKey: await ensureAlertsHmacKey(azizHome),
  });
  journals.set(azizHome, journal);
  return journal;
}

type DedupeState = Record<string, number>;

async function readDedupeState(azizHome: string): Promise<DedupeState> {
  try {
    const raw = await readFile(alertsDedupePath(azizHome), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: DedupeState = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number') out[key] = value;
    }
    return out;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return {};
  }
}

async function writeDedupeState(azizHome: string, state: DedupeState): Promise<void> {
  const path = alertsDedupePath(azizHome);
  await mkdir(join(azizHome, 'state'), { recursive: true, mode: 0o700 });
  const tmpPath = join(azizHome, 'state', `.${Math.random().toString(16).slice(2)}.dedupe.tmp`);
  await writeFile(tmpPath, JSON.stringify(state), { mode: 0o600 });
  await rename(tmpPath, path);
}

// Serializes dedupe-state read/write per `azizHome` so two overlapping
// `emitAlert` calls in the same process (a single watch tick can raise
// several alerts) never race a read-modify-write on the same file.
const dedupeMutex = new Map<string, Promise<unknown>>();

async function withDedupeLock<T>(azizHome: string, fn: () => Promise<T>): Promise<T> {
  const prior = dedupeMutex.get(azizHome) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  dedupeMutex.set(
    azizHome,
    run.catch(() => undefined),
  );
  return run;
}

/**
 * Claim delivery of `dedupeKey` at `now`, or refuse it if the same key was
 * already delivered within {@link ALERTS_DEDUPE_WINDOW_MS}. The window is
 * persisted (`state/alerts-dedupe.json`) so it survives a supervisor restart.
 */
async function claimDelivery(
  azizHome: string,
  dedupeKey: string,
  now: number,
  windowMs: number,
): Promise<boolean> {
  return withDedupeLock(azizHome, async () => {
    const state = await readDedupeState(azizHome);
    const last = state[dedupeKey];
    if (last !== undefined && now - last < windowMs) {
      return false;
    }
    state[dedupeKey] = now;
    await writeDedupeState(azizHome, state);
    return true;
  });
}

/** The slice of `Company` {@link journalBudgetThresholds} reads. Narrowed so the function is testable without a runtime. */
export interface BudgetLedgerReader {
  getBudget(agent: string): { per_day_usd: number; per_month_usd: number } | null;
  spentToday(agent: string): number;
  spentThisMonth(agent: string): number;
}

export interface JournalBudgetThresholdsOptions {
  azizHome: string;
  /** The agent's `state/` directory: where the "already announced" map lives. */
  stateDir: string;
  agent: string;
  ledger: BudgetLedgerReader;
  /** Day and month spend as they were BEFORE the write that just landed. */
  spentBeforeUsd: { day: number; month: number };
  /** The agent's own journal append, injected so this never opens a second writer. */
  append: (type: string, data: Record<string, unknown>) => Promise<void>;
  now?: Date;
}

/** Where the "already announced" map lives, relative to an agent's `state/`. */
export const BUDGET_THRESHOLDS_FILE = 'budget-thresholds.json';

/**
 * Journal `budget.threshold` for every day/month threshold the spend that just
 * landed pushed the agent past (lot « P1 produit » §1).
 *
 * WHY THIS JOURNALS RATHER THAN CALLING {@link emitAlert} DIRECTLY:
 * `alerts.ndjson` is a hash-chained `FileEventJournal`, and that class
 * supports exactly ONE writing process per file. `aziz watch` is that
 * process. A host writing alerts itself would race the supervisor and corrupt
 * the chain -- the very failure mode this module's own doc warns about. So
 * the host does what it already does for `budget.exceeded`,
 * `agent.suspended` and `task.circuit_opened`: it journals a structured event
 * in its OWN journal, and `watch.ts` translates it into a real alert (Slack
 * DM included), de-duplicated per agent, window, threshold and day.
 *
 * A threshold fires ONCE, on the crossing. The `<window>:<period>:<threshold>`
 * map persisted in `state/budget-thresholds.json` is keyed by the UTC day or
 * month the spend belongs to, so it resets on its own when the window does and
 * never needs pruning -- and a host restart mid-day does not re-announce a
 * threshold already crossed.
 *
 * Never throws: the spend it reports on is already booked, and a failure to
 * announce it must not be reported as a failed ledger write. A failure is
 * journaled as `budget.threshold.failed` and swallowed.
 */
export async function journalBudgetThresholds(
  options: JournalBudgetThresholdsOptions,
): Promise<void> {
  const { agent, ledger, append } = options;
  try {
    const budget = ledger.getBudget(agent);
    if (budget === null) return;
    const thresholds = (await readBudgetsConfig(options.azizHome)).alert_thresholds;
    const path = join(options.stateDir, BUDGET_THRESHOLDS_FILE);

    let announced: Record<string, string> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string') announced[key] = value;
        }
      }
    } catch {
      announced = {};
    }

    const now = options.now ?? new Date();
    const windows = [
      {
        window: 'day' as const,
        period: now.toISOString().slice(0, 10),
        cap: budget.per_day_usd,
        before: options.spentBeforeUsd.day,
        after: ledger.spentToday(agent),
      },
      {
        window: 'month' as const,
        period: now.toISOString().slice(0, 7),
        cap: budget.per_month_usd,
        before: options.spentBeforeUsd.month,
        after: ledger.spentThisMonth(agent),
      },
    ];

    let changed = false;
    for (const entry of windows) {
      for (const threshold of crossedBudgetThresholds(
        entry.before,
        entry.after,
        entry.cap,
        thresholds,
      )) {
        const key = `${entry.window}:${entry.period}:${String(threshold)}`;
        if (announced[key] !== undefined) continue;
        announced[key] = now.toISOString();
        changed = true;
        await append('budget.threshold', {
          window: entry.window,
          threshold,
          capUsd: entry.cap,
          spentUsd: entry.after,
        });
      }
    }
    if (changed) {
      await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify(announced), { mode: 0o600 });
    }
  } catch (error) {
    await append('budget.threshold.failed', {
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
  }
}

export interface EmitAlertOptions {
  azizHome: string;
  severity: AlertSeverity;
  kind: string;
  /** The supervised agent this alert concerns, when there is one. */
  agent?: string;
  title: string;
  detail: string;
  /** Delivery dedupe key -- distinct alerts must use distinct keys. */
  dedupeKey: string;
  /**
   * Override the default {@link ALERTS_DEDUPE_WINDOW_MS} (30 min) -- e.g.
   * `budget.exceeded` wants "once per window per day", so its caller passes
   * a 24h window instead.
   */
  dedupeWindowMs?: number;
  now?: number;
}

export interface EmitAlertResult {
  /** Always true: `emitAlert` only returns after the journal write settles. */
  journaled: boolean;
  /** True iff a Slack DM was actually sent. */
  delivered: boolean;
  /** True iff delivery was skipped because `dedupeKey` fired within the window. */
  deduped: boolean;
}

/**
 * Journal one alert, then attempt delivery (subject to dedupe and
 * `min_severity`). The journal write always happens, even when delivery is
 * deduped or unconfigured -- `alerts.ndjson` is the durable record of every
 * finding, delivery is a best-effort notification on top of it.
 */
export async function emitAlert(options: EmitAlertOptions): Promise<EmitAlertResult> {
  const now = options.now ?? Date.now();
  const journal = await alertsJournal(options.azizHome);
  await journal.append({
    ts: new Date(now).toISOString(),
    agent: 'alerts',
    type: 'alert.emitted',
    data: {
      severity: options.severity,
      kind: options.kind,
      agent: options.agent ?? null,
      title: options.title,
      detail: options.detail,
      dedupeKey: options.dedupeKey,
    },
  });

  const claimed = await claimDelivery(
    options.azizHome,
    options.dedupeKey,
    now,
    options.dedupeWindowMs ?? ALERTS_DEDUPE_WINDOW_MS,
  );
  if (!claimed) {
    return { journaled: true, delivered: false, deduped: true };
  }

  const config = await readAlertsConfig(options.azizHome);
  if (config === undefined) {
    log.info(
      "alertes Slack non configurees (config.json: pas de section 'alerts') -- journal seulement.",
    );
    return { journaled: true, delivered: false, deduped: false };
  }

  if (SEVERITY_RANK[options.severity] < SEVERITY_RANK[config.min_severity]) {
    return { journaled: true, delivered: false, deduped: false };
  }

  const delivered = await deliverSlackDm(options.azizHome, config, options);
  return { journaled: true, delivered, deduped: false };
}

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  info: ':information_source:',
  warn: ':warning:',
  critical: ':rotating_light:',
};

/**
 * Send the real Slack DM, through `alerts.agent`'s own bot token (read from
 * its vault, never displayed or journaled). Any failure (missing agent,
 * missing tokens, network) is caught, logged, and turned into `false` --
 * delivery is best-effort, and must never make `emitAlert`'s caller (a
 * supervision tick) throw. `true` means the DM was actually accepted by
 * Slack, not merely attempted.
 */
async function deliverSlackDm(
  azizHome: string,
  config: AlertsConfig,
  alert: Pick<EmitAlertOptions, 'severity' | 'kind' | 'agent' | 'title' | 'detail'>,
): Promise<boolean> {
  try {
    const layout = agentDirLayout(join(azizHome, 'agents', config.agent));
    const identity = (await readFile(layout.ageKey, 'utf8')).trim();
    const vault = AgeFileVault.create({ filePath: layout.secretsAge, identity });
    const botToken = await vault.get('SLACK_BOT_TOKEN');

    const client = new WebClient(botToken);
    const opened = await client.conversations.open({ users: config.slack_user });
    const channel = opened.channel;
    const channelId =
      typeof channel === 'object' && channel !== null && 'id' in channel
        ? (channel as { id?: unknown }).id
        : undefined;
    if (typeof channelId !== 'string' || channelId === '') {
      throw new Error('Slack conversations.open did not return a channel id');
    }

    const agentSuffix = alert.agent !== undefined ? ` (agent : ${alert.agent})` : '';
    const text =
      `${SEVERITY_EMOJI[alert.severity]} *${alert.title}*${agentSuffix}\n` +
      `${alert.detail}\n_${alert.kind} · ${alert.severity}_`;
    await client.chat.postMessage({ channel: channelId, text });
    return true;
  } catch (error) {
    log.error('echec de livraison Slack', { error });
    return false;
  }
}
