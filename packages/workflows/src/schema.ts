/**
 * The workflow definition format (plan §2), as a strict zod schema.
 *
 * Same posture as `agent.yaml` (`packages/core/src/schema.ts`): every object
 * is `.strict()`, so a typo is a refusal and never a silently ignored key.
 * Two things are stricter here, because a workflow definition is the only
 * file in this product that describes *actions across several agents*:
 *
 * 1. **No executable anything.** `${{ }}` is a closed path grammar
 *    (`template.ts`), `when` is a closed comparison grammar, and a `command`
 *    step may only run a prefix of {@link COMMAND_ALLOWLIST}. There is no
 *    shell, no expression language, no plugin (plan §3, decision 4).
 * 2. **A budget is mandatory.** `limits.budget_usd` has no default: a run
 *    that spends money without a declared ceiling is exactly what plan §3
 *    decision 5 forbids, and "forgot the key" must not mean "unlimited".
 *
 * Validation stops at *shape* here. Everything that needs to look at the
 * graph as a whole (unknown `needs`, cycles, a `${{ steps.x }}` reference to
 * a step that is not an ancestor) lives in `validate.ts`, and
 * `parseWorkflowDefinition` runs both.
 */

import { AGENT_NAME_PATTERN } from '@aziz/core';
import { z } from 'zod';

import { isValidCronExpression, isValidTimezone } from './cron.js';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** `30s`, `15m`, `2h`, `7d`. The same shape as `agent.yaml`'s durations, plus days. */
export const DURATION_PATTERN = /^\d+(s|m|h|d)$/;

/** Milliseconds in one unit of a {@link DURATION_PATTERN} duration. */
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parse a validated duration string into milliseconds.
 *
 * @throws {Error} when `value` does not match {@link DURATION_PATTERN} —
 *   unreachable for a parsed definition, present so a caller that builds a
 *   duration by hand cannot get a silent `NaN`.
 */
export function durationToMs(value: string): number {
  const match = DURATION_PATTERN.exec(value);
  const unit = match?.[1];
  if (unit === undefined) {
    throw new Error(`durée invalide : ${JSON.stringify(value)}`);
  }
  const amount = Number(value.slice(0, -1));
  const factor = DURATION_UNIT_MS[unit];
  if (factor === undefined) {
    throw new Error(`durée invalide : ${JSON.stringify(value)}`);
  }
  return amount * factor;
}

const durationSchema = z.string().regex(DURATION_PATTERN, 'attendu une durée comme "30m" ou "2h"');

/** A step id: same shape as an agent name, so it is safe in a path and in a key. */
export const STEP_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const stepIdSchema = z
  .string()
  .regex(STEP_ID_PATTERN, 'attendu un identifiant en minuscules, 32 caractères au plus');

const agentNameSchema = z
  .string()
  .regex(AGENT_NAME_PATTERN, "attendu un nom d'agent en minuscules, 32 caractères au plus");

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/**
 * The fleet events a workflow may subscribe to in v1 (plan §3, « Événements
 * disponibles »). Closed on purpose: every name here is already produced by a
 * journal `aziz watch` reads, so a subscription can actually fire.
 */
export const WORKFLOW_EVENTS = [
  'pr.merged',
  'pr.ci_failed',
  'task.done',
  'task.blocked',
  // Lot « Tâches ++ » : both come from `company-audit.ndjson`, both are
  // emitted exactly once per cause -- `task.overdue` once per deadline (the
  // supervisor's CAS-guarded stamp), `task.unblocked` once per dependent when
  // its LAST dependency settles.
  'task.overdue',
  'task.unblocked',
  'mail.received',
  'alert.critical',
  'budget.threshold',
  'host.stopped',
  'workflow.failed',
] as const;

export type WorkflowEventName = (typeof WORKFLOW_EVENTS)[number];

const cronTriggerSchema = z
  .object({ cron: z.string().min(1, 'attendu une expression cron non vide') })
  .strict();

const eventTriggerSchema = z
  .object({
    event: z.enum(WORKFLOW_EVENTS),
    filters: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const manualTriggerSchema = z
  .object({ manual: z.literal(true, 'attendu "manual: true"') })
  .strict();

const triggerSchema = z.union([cronTriggerSchema, eventTriggerSchema, manualTriggerSchema]);

/** One declared trigger. */
export type WorkflowTrigger = z.infer<typeof triggerSchema>;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Highest `concurrency` a definition may ask for. Five simultaneous runs of
 * one workflow is already more parallel agent work than a single-operator
 * fleet wants; the point of the cap is that "concurrency: 100" cannot be a
 * typo that empties a budget.
 */
export const MAX_CONCURRENCY = 5;

const limitsSchema = z
  .object({
    budget_usd: z.number().positive('attendu un plafond strictement positif, en dollars'),
    timeout: durationSchema.optional(),
    concurrency: z
      .int('attendu un entier')
      .min(1, 'attendu au moins 1')
      .max(MAX_CONCURRENCY, `attendu ${String(MAX_CONCURRENCY)} au plus`)
      .default(1),
    missed: z.enum(['skip', 'catch_up']).default('skip'),
    on_concurrent: z.enum(['queue', 'skip']).default('queue'),
  })
  .strict();

export type WorkflowLimits = z.infer<typeof limitsSchema>;

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/**
 * The `aziz …` command prefixes a `command` step may run (plan §2: « liste
 * fermée, jamais de shell libre »).
 *
 * These are the *real* subcommands of this CLI, read-mostly or explicitly
 * work-creating, each of which already enforces its own access rules. A
 * `run:` must start with one of these prefixes AND with `aziz ` — the second
 * check is not redundant: it is what makes "the engine only ever spawns our
 * own binary" true by reading the string, not by trusting the list.
 */
export const COMMAND_ALLOWLIST = [
  'aziz cost',
  // Lot « Tâches ++ » §4 : le bilan de la semaine, en lecture seule, agrégé
  // depuis les journaux et le ledger que `aziz cost` lit déjà.
  'aziz report weekly',
  'aziz status',
  'aziz standup',
  'aziz goal list',
  'aziz project list',
  'aziz task list',
  'aziz task add',
  'aziz alerts list',
  'aziz audit verify',
  'aziz journal verify',
  'aziz memory consolidate',
] as const;

/** Whether `run` is a command a `command` step is allowed to spawn. */
export function isAllowedCommand(run: string): boolean {
  if (!run.startsWith('aziz ')) {
    return false;
  }
  return COMMAND_ALLOWLIST.some(
    (prefix) => run === prefix || run.startsWith(`${prefix} `) || run.startsWith(`${prefix}\t`),
  );
}

/** Highest `fan_out.max` a definition may ask for; the default is 10 (plan §2). */
export const MAX_FAN_OUT = 25;

/** Highest `retries` an `on_failure: retry` step may ask for. */
export const MAX_RETRIES = 3;

/**
 * `ask.output_schema` — a deliberately tiny subset of JSON Schema: an object
 * with named properties that are strings, numbers, booleans, or arrays of
 * strings. Enough to make an agent's answer machine-readable, small enough
 * that validating it can never become "run a schema engine on model output".
 */
const outputPropertySchema = z.union([
  z.object({ type: z.enum(['string', 'number', 'boolean']) }).strict(),
  z
    .object({
      type: z.literal('array'),
      items: z.object({ type: z.literal('string') }).strict(),
    })
    .strict(),
]);

const outputSchemaSchema = z
  .object({
    type: z.literal('object', 'attendu "type: object"'),
    required: z.array(z.string().min(1)).optional(),
    properties: z.record(z.string(), outputPropertySchema).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.required === undefined ||
      value.properties === undefined ||
      value.required.every((key) => Object.hasOwn(value.properties ?? {}, key)),
    { error: 'chaque clé de "required" doit exister dans "properties"' },
  );

export type WorkflowOutputSchema = z.infer<typeof outputSchemaSchema>;

/**
 * `admin` / `operator` (a dashboard role), `user:<id>`, `slack:<Uxxxx>`, or
 * `mail:<adresse>`.
 *
 * `mail:` is a lot-3 addition: the plan's §2 table says an `approval` may ask
 * "dashboard / Slack / mail", and until now the target grammar could not name
 * a mailbox at all. It is additive — no definition that validated before
 * stops validating.
 */
export const APPROVAL_TARGET_PATTERN =
  /^(admin|operator|user:[A-Za-z0-9_-]{1,64}|slack:U[A-Z0-9]{2,32}|mail:[^\s@]+@[^\s@]+\.[^\s@]+)$/;

const approvalTargetSchema = z
  .string()
  .regex(
    APPROVAL_TARGET_PATTERN,
    'attendu "admin", "operator", "user:<id>", "slack:<Uxxxx>" ou "mail:<adresse>"',
  );

/** Whether `to` names a human the ENGINE cannot reach on its own (Slack or mail). */
export function approvalNeedsCarrier(to: string): boolean {
  return to.startsWith('slack:') || to.startsWith('mail:');
}

/** Fields every step carries, whatever its type. */
const baseStepShape = {
  id: stepIdSchema,
  needs: z.array(stepIdSchema).default([]),
  when: z.string().min(1, 'attendu une condition non vide').optional(),
  on_failure: z.enum(['fail', 'continue', 'retry']).default('fail'),
  retries: z
    .int('attendu un entier')
    .min(0, 'attendu 0 au moins')
    .max(MAX_RETRIES, `attendu ${String(MAX_RETRIES)} au plus`)
    .default(0),
  timeout: durationSchema.optional(),
};

const taskStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('task'),
    agent: agentNameSchema,
    title: z.string().min(1, 'attendu un titre non vide'),
    description: z.string().default(''),
    playbook: z.string().min(1).optional(),
  })
  .strict();

const askStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('ask'),
    agent: agentNameSchema,
    prompt: z.string().min(1, 'attendu un prompt non vide'),
    output_schema: outputSchemaSchema.optional(),
  })
  .strict();

const approvalStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('approval'),
    to: approvalTargetSchema,
    /**
     * The agent that CARRIES a `slack:`/`mail:` request. Mandatory for those
     * two targets and refused for the others: the engine owns no channel
     * (plan §3), so reaching a human on Slack or by mail is always an agent
     * speaking under its own policy, its own quota and its own approval gate.
     * A dashboard role needs no carrier — the fleet gate IS the surface.
     */
    via: agentNameSchema.optional(),
    summary: z.string().min(1, 'attendu un résumé non vide'),
    body: z.string().default(''),
    expire: durationSchema.optional(),
    on_expire: z.enum(['fail', 'continue']).default('fail'),
  })
  .strict()
  .refine((value) => !approvalNeedsCarrier(value.to) || value.via !== undefined, {
    error: 'une approbation "slack:" ou "mail:" doit déclarer "via: <agent>"',
  })
  .refine((value) => approvalNeedsCarrier(value.to) || value.via === undefined, {
    error: '"via" n\'a de sens que pour une approbation "slack:" ou "mail:"',
  });

const notifyMailSchema = z
  .object({
    to: z.string().min(1),
    subject: z.string().min(1),
    body: z.string().min(1),
  })
  .strict();

const notifySlackSchema = z
  .object({
    channel: z.string().min(1),
    text: z.string().min(1),
  })
  .strict();

const notifyStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('notify'),
    agent: agentNameSchema,
    mail: notifyMailSchema.optional(),
    slack: notifySlackSchema.optional(),
  })
  .strict()
  .refine((value) => value.mail !== undefined || value.slack !== undefined, {
    error: 'une étape "notify" doit déclarer au moins "mail" ou "slack"',
  });

const commandStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('command'),
    agent: agentNameSchema,
    run: z
      .string()
      .min(1)
      .refine((run) => run.startsWith('aziz '), {
        error: 'une commande doit commencer par "aziz "',
      })
      .refine(isAllowedCommand, {
        error: `commande hors liste blanche (préfixes autorisés : ${COMMAND_ALLOWLIST.join(', ')})`,
      }),
  })
  .strict();

const branchStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('branch'),
    when: z.string().min(1, 'une étape "branch" doit déclarer une condition "when"'),
  })
  .strict();

const waitStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('wait'),
    duration: durationSchema.optional(),
    event: z.enum(WORKFLOW_EVENTS).optional(),
    filters: z.record(z.string(), z.string()).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.duration !== undefined) !== (value.event !== undefined) &&
      (value.event !== undefined || value.filters === undefined),
    {
      error:
        'une étape "wait" doit déclarer exactement un de "duration" ou "event" ("filters" n\'a de sens qu\'avec "event")',
    },
  );

const fanOutStepSchema = z
  .object({
    ...baseStepShape,
    type: z.literal('fan_out'),
    agent: agentNameSchema,
    for_each: z.string().min(1, 'attendu une expression ${{ … }} désignant une liste'),
    prompt: z.string().min(1, 'attendu un prompt non vide'),
    output_schema: outputSchemaSchema.optional(),
    max: z
      .int('attendu un entier')
      .min(1, 'attendu au moins 1')
      .max(MAX_FAN_OUT, `attendu ${String(MAX_FAN_OUT)} au plus`)
      .default(10),
  })
  .strict();

const stepSchema = z.discriminatedUnion('type', [
  taskStepSchema,
  askStepSchema,
  approvalStepSchema,
  notifyStepSchema,
  commandStepSchema,
  branchStepSchema,
  waitStepSchema,
  fanOutStepSchema,
]);

/** One validated step. */
export type WorkflowStep = z.infer<typeof stepSchema>;
/** The `type` discriminant of a step. */
export type WorkflowStepType = WorkflowStep['type'];

/** The step types that do NOT run inside an agent, and therefore carry no `agent`. */
export const AGENTLESS_STEP_TYPES: readonly WorkflowStepType[] = ['approval', 'branch', 'wait'];

// ---------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------

export const workflowDefinitionSchema = z
  .object({
    name: z
      .string()
      .regex(AGENT_NAME_PATTERN, 'attendu un nom en minuscules, 32 caractères au plus'),
    description: z.string().min(1, 'attendu une description non vide'),
    version: z.int('attendu un entier').min(1, 'attendu 1 au moins'),
    enabled: z.boolean().default(true),
    timezone: z
      .string()
      .refine(isValidTimezone, { error: 'fuseau IANA inconnu (ex. "Africa/Tunis")' }),
    triggers: z.array(triggerSchema).min(1, 'attendu au moins un déclencheur'),
    limits: limitsSchema,
    vars: z.record(z.string(), z.string()).default({}),
    steps: z.array(stepSchema).min(1, 'attendu au moins une étape'),
  })
  .strict();

/** A definition whose *shape* is valid. Graph validity is `validate.ts`'s job. */
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

/**
 * Whether `trigger` is a cron trigger — a type guard, because the trigger
 * union is discriminated by "which key is present", which TypeScript cannot
 * narrow on its own.
 */
export function isCronTrigger(trigger: WorkflowTrigger): trigger is { cron: string } {
  return 'cron' in trigger;
}

/** Whether `trigger` is an event trigger. */
export function isEventTrigger(
  trigger: WorkflowTrigger,
): trigger is { event: WorkflowEventName; filters?: Record<string, string> } {
  return 'event' in trigger;
}

/** Whether `trigger` is the manual trigger. */
export function isManualTrigger(trigger: WorkflowTrigger): trigger is { manual: true } {
  return 'manual' in trigger;
}

/**
 * Whether the cron expressions of `definition` all parse in its timezone.
 * Separate from the zod schema because it needs `timezone` and `cron`
 * together, which a per-field check cannot see.
 */
export function invalidCronTriggers(definition: WorkflowDefinition): number[] {
  const out: number[] = [];
  definition.triggers.forEach((trigger, index) => {
    if (isCronTrigger(trigger) && !isValidCronExpression(trigger.cron, definition.timezone)) {
      out.push(index);
    }
  });
  return out;
}
