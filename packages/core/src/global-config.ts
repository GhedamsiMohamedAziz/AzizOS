/**
 * `$AZIZ_HOME/config.json` -- ONE schema, ONE file reader (ADR-0019, plan M5).
 *
 * Before this module the file had four readers in three packages, each with
 * its own `JSON.parse`, its own idea of a section's shape and its own
 * tolerance. The shape now lives here, in the lowest package every reader can
 * reach; what stays with each reader is its POLICY when a section is missing
 * or wrong, because the right answer differs: telemetry off (`otel`), no
 * Slack alerts (`alerts`), default thresholds (`budgets`), no schedule plus
 * an error out loud (`backup`), default interval (`watch`).
 *
 * The root is LOOSE on purpose: an operator's `config.json` may carry a key
 * this version does not know (an older or newer AZIZ wrote it). Each section
 * is a plain object schema, so an unknown key inside a section is dropped from
 * a PARSED section value -- which is why `readGlobalConfig` (`@aziz/fleet`)
 * returns the document as read, never the parsed value: a read-modify-write
 * through it keeps every key, known or not.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

/** Name of the global configuration file, relative to `$AZIZ_HOME`. */
export const GLOBAL_CONFIG_FILE = 'config.json';

/** Where an agent's spend starts being worth telling a human about, as fractions of its enforced cap. */
export const BUDGET_DEFAULT_ALERT_THRESHOLDS: readonly number[] = [0.8, 1.0];

/** `alerts`: where `aziz watch` sends a real Slack DM (phase 8, monitoring 24/7). */
export const alertsConfigSchema = z.object({
  /** Slack user id (`U…`) of the human operator to DM. */
  slack_user: z.string().min(1),
  /** Name of the agent whose Slack bot token is borrowed to send the DM. */
  agent: z.string().min(1),
  /** Alerts below this severity are journaled but never delivered to Slack. */
  min_severity: z.enum(['info', 'warn', 'critical']).default('info'),
});
export type AlertsConfig = z.infer<typeof alertsConfigSchema>;

/** `budgets`: spend thresholds (lot « P1 produit » §1) and the fleet-wide workflow ceiling (workflows plan §6). */
export const budgetsConfigSchema = z.object({
  /**
   * Fractions of the cap, each in `(0, 2]`. Duplicates and ordering do not
   * matter -- the runtime sorts and de-duplicates, and fires at most one
   * alert per window, per threshold, per period.
   */
  alert_thresholds: z
    .array(z.number().positive().max(2))
    .min(1)
    .default([...BUDGET_DEFAULT_ALERT_THRESHOLDS]),
  /**
   * Monthly ceiling for every workflow run together; absent means no global
   * ceiling. Tolerant: a wrong type reads as absent and never invalidates the
   * thresholds next to it (`readWorkflowsMonthCap` applies its own rule).
   */
  workflows_month_usd: z.number().optional().catch(undefined),
});
export type BudgetsConfig = z.infer<typeof budgetsConfigSchema>;

/** `otel`: opt-in OpenTelemetry pass-through of the `claude` CLI (phase 4, revision 2 §6). */
/**
 * Tolerant PER FIELD, exactly as the reader was before the schema existed: a
 * `metricsOnly: "true"` typed as a string must not switch a valid `endpoint`
 * off. A wrong-typed field reads as absent.
 */
export const otelConfigSchema = z.object({
  endpoint: z.string().optional().catch(undefined),
  headersFile: z.string().optional().catch(undefined),
  metricsOnly: z.boolean().optional().catch(undefined),
});
export type OtelConfigSection = z.infer<typeof otelConfigSchema>;

/** `backup`: scheduled backups run by `aziz watch` (ADR-0011 §5). Shape only; the cron is validated by the reader. */
export const backupConfigSchema = z.object({
  cron: z.string().optional(),
  out: z.string().optional(),
  keep: z.number().optional(),
  encrypt_to: z.string().optional(),
  timezone: z.string().optional(),
});
export type BackupConfigSection = z.infer<typeof backupConfigSchema>;

/** `workflows`: fleet-wide workflow settings (lot « Prompt → Workflow »). */
export const workflowsConfigSchema = z.object({
  drafting_agent: z.string().optional(),
});
export type WorkflowsConfigSection = z.infer<typeof workflowsConfigSchema>;

/** `watch`: the resident supervisor's tick (see `watch-config.ts` for the bounds). */
export const watchConfigSectionSchema = z.object({
  interval_ms: z.number().optional(),
});
export type WatchConfigSection = z.infer<typeof watchConfigSectionSchema>;

/** The whole document. Loose root (see the module doc); every section optional. */
export const globalConfigSchema = z.looseObject({
  version: z.literal(1),
  createdAt: z.string(),
  alerts: alertsConfigSchema.optional(),
  budgets: budgetsConfigSchema.optional(),
  backup: backupConfigSchema.optional(),
  workflows: workflowsConfigSchema.optional(),
  otel: otelConfigSchema.optional(),
  watch: watchConfigSectionSchema.optional(),
});
export type GlobalConfig = z.infer<typeof globalConfigSchema>;

/** The sections a reader may ask for. */
export type GlobalConfigSection = 'alerts' | 'budgets' | 'backup' | 'workflows' | 'otel' | 'watch';

const SECTION_SCHEMAS = {
  alerts: alertsConfigSchema,
  budgets: budgetsConfigSchema,
  backup: backupConfigSchema,
  workflows: workflowsConfigSchema,
  otel: otelConfigSchema,
  watch: watchConfigSectionSchema,
} as const;

/** What reading the file yielded, before any section is looked at. */
export type GlobalConfigDocumentRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly error: string; readonly cause: unknown }
  | { readonly kind: 'document'; readonly value: unknown };

/**
 * Read and JSON-parse `config.json`. Never throws: a missing file is
 * `absent`; an unreadable or malformed one is `unreadable` with the reason.
 */
export async function readGlobalConfigDocument(
  azizHome: string,
): Promise<GlobalConfigDocumentRead> {
  let raw: string;
  try {
    raw = await readFile(join(azizHome, GLOBAL_CONFIG_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return {
      kind: 'unreadable',
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
  try {
    return { kind: 'document', value: JSON.parse(raw) as unknown };
  } catch (error) {
    return {
      kind: 'unreadable',
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

/** One section, read and validated. `absent` covers a missing file, a non-object document and a missing key alike. */
export type GlobalConfigSectionRead<K extends GlobalConfigSection> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly error: string; readonly cause: unknown }
  | { readonly kind: 'invalid'; readonly issues: string }
  | { readonly kind: 'ok'; readonly value: z.infer<(typeof SECTION_SCHEMAS)[K]> };

/** `path: message; path: message`, the form every reader printed before this module. */
export function formatConfigIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
}

/**
 * Read one section of `config.json`, validated against its schema. Never
 * throws; the caller decides what each outcome means for it.
 */
export async function readGlobalConfigSection<K extends GlobalConfigSection>(
  azizHome: string,
  key: K,
): Promise<GlobalConfigSectionRead<K>> {
  const document = await readGlobalConfigDocument(azizHome);
  if (document.kind !== 'document') return document;
  const value = document.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { kind: 'absent' };
  const section = (value as Record<string, unknown>)[key];
  if (section === undefined) return { kind: 'absent' };
  const result = SECTION_SCHEMAS[key].safeParse(section);
  if (!result.success) return { kind: 'invalid', issues: formatConfigIssues(result.error) };
  return { kind: 'ok', value: result.data as z.infer<(typeof SECTION_SCHEMAS)[K]> };
}
