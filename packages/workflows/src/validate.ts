/**
 * Semantic validation: everything about a definition that cannot be decided
 * by looking at one field (`schema.ts`'s job) — the shape of the graph, and
 * whether each `${{ … }}` / `when` reference can actually be resolved when
 * the step runs.
 *
 * Three properties are enforced here, and they are the ones that make a
 * definition safe to hand to the engine in lot 2:
 *
 * 1. **The graph is a DAG.** Ids are unique, every `needs` names an existing
 *    step, and there is no cycle. Plan §6 is explicit that loops are
 *    forbidden rather than bounded — a run must have an end.
 * 2. **Every reference is to an ANCESTOR.** `steps.x.output` in step `y` is
 *    only legal when `x` is reachable from `y` through `needs`. Otherwise the
 *    two steps are concurrent and the reference is a race that would resolve
 *    to "nothing" on some runs and to a value on others.
 * 3. **Every expression parses.** A typo in `${{ steps.cout.ouput.total }}`
 *    is found by `aziz workflow validate`, not at 17:00 on a Friday.
 *
 * The topological order is computed while checking for cycles and returned:
 * it costs nothing extra, and it is what the CLI prints to show an operator
 * the order their steps will actually be considered in.
 */

import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';

import { formatIssuePath, WorkflowValidationError, type WorkflowIssue } from './errors.js';
import {
  invalidCronTriggers,
  isEventTrigger,
  workflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowStep,
} from './schema.js';
import {
  parseTemplate,
  parseWhen,
  referencedStepIds,
  TemplateError,
  whenStepIds,
  WhenSyntaxError,
} from './template.js';

/** A definition that passed both the schema and the semantic checks. */
export interface ValidatedWorkflow {
  readonly definition: WorkflowDefinition;
  /**
   * Problems that do not make the definition invalid, but that an operator
   * almost certainly did not intend. They never throw — a warning that blocks
   * a save is an error wearing a disguise — and the dashboard surfaces them
   * next to the editor.
   */
  readonly warnings: readonly WorkflowIssue[];
  /**
   * Step ids in a topological order (dependencies first). Ties are broken by
   * declaration order, so the order is stable across runs and machines — an
   * operator reading `aziz workflow validate` twice sees the same list.
   */
  readonly order: readonly string[];
}

/** Turn a zod issue into a French sentence. */
function frenchMessage(issue: z.ZodError['issues'][number]): string {
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined
        ? 'champ obligatoire manquant'
        : `type invalide (attendu : ${issue.expected})`;
    case 'unrecognized_keys':
      return `clé(s) inconnue(s) : ${issue.keys.join(', ')}`;
    case 'invalid_union':
      return 'ne correspond à aucune des formes autorisées';
    case 'invalid_value':
      return `valeur non autorisée (attendu : ${issue.values.map((value) => String(value)).join(', ')})`;
    default:
      return issue.message;
  }
}

/** Every step id reachable from `stepId` by walking `needs` transitively. */
function ancestorsOf(
  stepId: string,
  needsById: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const seen = new Set<string>();
  const queue = [...(needsById.get(stepId) ?? [])];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);
    queue.push(...(needsById.get(current) ?? []));
  }
  return seen;
}

/** The strings of `step` that may carry `${{ … }}`, each with its YAML path. */
function templatedFields(step: WorkflowStep, index: number): { path: string; text: string }[] {
  const base = `steps[${String(index)}]`;
  switch (step.type) {
    case 'task':
      return [
        { path: `${base}.title`, text: step.title },
        { path: `${base}.description`, text: step.description },
      ];
    case 'ask':
      return [{ path: `${base}.prompt`, text: step.prompt }];
    case 'approval':
      return [
        { path: `${base}.summary`, text: step.summary },
        { path: `${base}.body`, text: step.body },
      ];
    case 'notify': {
      // `mail.to` and `slack.channel` are deliberately absent -- see
      // `checkNotifyDestinations`: a DESTINATION is never templated.
      const fields: { path: string; text: string }[] = [];
      if (step.mail !== undefined) {
        fields.push(
          { path: `${base}.mail.subject`, text: step.mail.subject },
          { path: `${base}.mail.body`, text: step.mail.body },
        );
      }
      if (step.slack !== undefined) {
        fields.push({ path: `${base}.slack.text`, text: step.slack.text });
      }
      return fields;
    }
    case 'fan_out':
      return [
        { path: `${base}.for_each`, text: step.for_each },
        { path: `${base}.prompt`, text: step.prompt },
      ];
    case 'wait':
      return Object.entries(step.filters ?? {}).map(([key, value]) => ({
        path: `${base}.filters.${key}`,
        text: value,
      }));
    case 'branch':
    case 'command':
      // `command.run` is deliberately NOT templated -- see `checkCommandRun`.
      return [];
  }
}

/**
 * Refuse `${{ … }}` inside `command.run`.
 *
 * The allowlist is checked against the literal string in the definition. If a
 * substitution could rewrite the command afterwards, the check would be
 * verifying a prefix while the engine spawns something else — the argument
 * `--json` and the argument `; curl …` are the same kind of thing to a
 * template. v1 therefore takes the simple, provable position: a `command`
 * step runs exactly what is written. Anything that needs a computed argument
 * is an `ask` step, where the agent decides under its own policy.
 */
function checkCommandRun(step: WorkflowStep, index: number, issues: WorkflowIssue[]): void {
  if (step.type !== 'command' || !step.run.includes('${{')) {
    return;
  }
  issues.push({
    path: `steps[${String(index)}].run`,
    message:
      'une commande ne peut pas contenir de substitution ${{ … }} : la liste blanche porte sur le texte écrit',
  });
}

/**
 * Refuse a MODEL- or ATTACKER-controlled value in a notification's
 * DESTINATION (threat model M5).
 *
 * Same reasoning as `checkCommandRun`, one step further out. A `notify` BODY
 * may legitimately quote a step's output; a `notify` RECIPIENT may not,
 * because that output is exactly what a hostile issue title or a forged mail
 * gets to influence. Templating `mail.to` from `steps.*` turns "tell the
 * team" into "mail whatever the model wrote" — an exfiltration channel with
 * an approval nobody reads twice. `trigger.*` is the same problem one step
 * earlier: the sender of the mail that started the run is not the person the
 * report should go to. The channel id is the same act on Slack.
 *
 * WHAT IS STILL ALLOWED, and why. `${{ vars.* }}` stays legal. A `vars` entry
 * is written in the definition — an `admin`-only file — or supplied when a
 * run is triggered, which is `operator`. It is an operator naming a
 * recipient, which is precisely the decision this check exists to keep in
 * human hands; refusing it would break the shipped `rapport-hebdo` example
 * without closing anything. The line is not "is it a template" but "whose
 * value is it".
 */
function checkNotifyDestinations(step: WorkflowStep, index: number, issues: WorkflowIssue[]): void {
  if (step.type !== 'notify') {
    return;
  }
  const base = `steps[${String(index)}]`;
  const check = (path: string, text: string, what: string): void => {
    if (!text.includes('${{')) return;
    let referencesUntrusted: boolean;
    try {
      const parts = parseTemplate(text);
      referencesUntrusted = referencedStepIds(parts).length > 0 || /\$\{\{\s*trigger\b/.test(text);
    } catch {
      // Unparseable: the expression check below reports it on its own path.
      return;
    }
    if (!referencesUntrusted) return;
    issues.push({
      path,
      message: `${what} ne peut pas provenir de « steps.… » ni de « trigger.… » : ces valeurs sont écrites par un modèle ou par un tiers. Utilisez une valeur littérale ou « vars.… »`,
    });
  };
  if (step.mail !== undefined) {
    check(`${base}.mail.to`, step.mail.to, 'un destinataire de mail');
  }
  if (step.slack !== undefined) {
    check(`${base}.slack.channel`, step.slack.channel, 'un canal Slack');
  }
}

/**
 * Step types that DO something an operator can observe.
 *
 * A definition made only of `command`, `branch` and `wait` steps runs, costs
 * time, and produces nothing anyone will ever see — the most common shape of
 * a workflow written half-way and saved. It is not an error (a `command`
 * step's side effects are real), so it is a warning.
 */
const EFFECTFUL_STEP_TYPES = new Set(['notify', 'task', 'ask', 'approval', 'fan_out']);

/**
 * Run every semantic check on a shape-valid definition.
 *
 * @throws {WorkflowValidationError} listing every problem found, not just the
 *   first: an operator fixing a definition wants the whole list.
 */
export function validateWorkflow(definition: WorkflowDefinition): ValidatedWorkflow {
  const issues: WorkflowIssue[] = [];

  // --- triggers ------------------------------------------------------------
  for (const index of invalidCronTriggers(definition)) {
    issues.push({
      path: `triggers[${String(index)}].cron`,
      message: `expression cron invalide dans le fuseau "${definition.timezone}"`,
    });
  }
  definition.triggers.forEach((trigger, index) => {
    if (!isEventTrigger(trigger) || trigger.event !== 'workflow.failed') {
      return;
    }
    // Plan §6: « un workflow ne peut pas se déclencher lui-même ». Without a
    // `workflow` filter the subscription matches every workflow, this one
    // included, so the absent filter is exactly as self-referential as the
    // explicit one.
    const target = trigger.filters?.['workflow'];
    if (target === undefined || target === definition.name) {
      issues.push({
        path: `triggers[${String(index)}]`,
        message:
          'un workflow ne peut pas s\'abonner à "workflow.failed" pour lui-même : ajoutez un filtre "workflow" désignant un autre workflow',
      });
    }
  });

  // --- ids and needs -------------------------------------------------------
  const ids = new Set<string>();
  const needsById = new Map<string, readonly string[]>();
  definition.steps.forEach((step, index) => {
    if (ids.has(step.id)) {
      issues.push({
        path: `steps[${String(index)}].id`,
        message: `identifiant en double : "${step.id}"`,
      });
    }
    ids.add(step.id);
    needsById.set(step.id, step.needs);
  });

  definition.steps.forEach((step, index) => {
    step.needs.forEach((need, needIndex) => {
      const path = `steps[${String(index)}].needs[${String(needIndex)}]`;
      if (need === step.id) {
        issues.push({ path, message: `une étape ne peut pas dépendre d'elle-même ("${need}")` });
        return;
      }
      if (!ids.has(need)) {
        issues.push({ path, message: `dépendance inconnue : "${need}"` });
      }
    });
  });

  // --- cycles + topological order -----------------------------------------
  const order: string[] = [];
  const remaining = new Map<string, Set<string>>();
  for (const step of definition.steps) {
    remaining.set(step.id, new Set(step.needs.filter((need) => ids.has(need) && need !== step.id)));
  }
  let progressed = true;
  while (progressed && remaining.size > 0) {
    progressed = false;
    for (const step of definition.steps) {
      const pending = remaining.get(step.id);
      if (pending === undefined || pending.size > 0) {
        continue;
      }
      remaining.delete(step.id);
      order.push(step.id);
      for (const set of remaining.values()) {
        set.delete(step.id);
      }
      progressed = true;
      break;
    }
  }
  const cyclic = [...remaining.keys()];
  if (cyclic.length > 0) {
    issues.push({
      path: 'steps',
      message: `cycle de dépendances entre les étapes : ${cyclic.join(', ')}`,
    });
  }

  // --- expressions ---------------------------------------------------------
  definition.steps.forEach((step, index) => {
    checkCommandRun(step, index, issues);
    checkNotifyDestinations(step, index, issues);
    const ancestors = ancestorsOf(step.id, needsById);

    const reportReference = (path: string, referenced: readonly string[]): void => {
      for (const id of referenced) {
        if (!ids.has(id)) {
          issues.push({ path, message: `référence à une étape inconnue : "${id}"` });
          continue;
        }
        if (!ancestors.has(id)) {
          issues.push({
            path,
            message: `référence à une étape non atteinte : "${id}" n'est pas une dépendance (directe ou transitive) de "${step.id}"`,
          });
        }
      }
    };

    for (const field of templatedFields(step, index)) {
      try {
        reportReference(field.path, referencedStepIds(parseTemplate(field.text)));
      } catch (caught) {
        issues.push({
          path: field.path,
          message: caught instanceof TemplateError ? caught.message : String(caught),
        });
      }
    }

    if (step.when !== undefined) {
      const path = `steps[${String(index)}].when`;
      try {
        reportReference(path, whenStepIds(parseWhen(step.when)));
      } catch (caught) {
        issues.push({
          path,
          message: caught instanceof WhenSyntaxError ? caught.message : String(caught),
        });
      }
    }

    if (step.type === 'fan_out' && !step.for_each.includes('${{')) {
      issues.push({
        path: `steps[${String(index)}].for_each`,
        message: 'attendu une substitution ${{ … }} désignant la liste à parcourir',
      });
    }
  });

  if (issues.length > 0) {
    throw new WorkflowValidationError(issues);
  }

  const warnings: WorkflowIssue[] = [];
  if (!definition.steps.some((step) => EFFECTFUL_STEP_TYPES.has(step.type))) {
    warnings.push({
      path: 'steps',
      message:
        "ce workflow n'a aucune étape « notify », « task », « ask », « approval » ou « fan_out » : il s'exécutera sans que personne ne le voie",
    });
  }
  return { definition, order, warnings };
}

/**
 * Mutual `workflow.failed` subscriptions (threat model M6).
 *
 * `validateWorkflow` refuses a SELF-reference, because one definition is all
 * it can see. A cycle needs the others: A fails and triggers B, B fails and
 * triggers A. The circuit breaker (three consecutive failures) keeps that
 * from running for ever, which is why this is a warning and not a refusal —
 * but an operator who wired it did not mean to, and the breaker tripping at
 * three in the morning is a poor way to find out.
 *
 * @param definition the definition being saved.
 * @param others every OTHER definition already in the registry.
 */
export function workflowFailureCycles(
  definition: WorkflowDefinition,
  others: readonly WorkflowDefinition[],
): WorkflowIssue[] {
  const failureTargets = (source: WorkflowDefinition): Set<string> => {
    const targets = new Set<string>();
    for (const trigger of source.triggers) {
      if (!isEventTrigger(trigger) || trigger.event !== 'workflow.failed') continue;
      const target = trigger.filters?.['workflow'];
      if (typeof target === 'string' && target !== '') targets.add(target);
    }
    return targets;
  };

  // Reachability over "X's failure starts Y", from the definition being
  // saved back to itself. Two hops covers A↔B; the walk covers longer rings
  // (A→B→C→A) for the same price.
  const byName = new Map<string, WorkflowDefinition>();
  for (const other of others) {
    if (other.name !== definition.name) byName.set(other.name, other);
  }
  byName.set(definition.name, definition);

  // `definition` subscribes to the failures of the names in its own filters:
  // an edge goes FROM the failing workflow TO the one it starts.
  const edges = new Map<string, Set<string>>();
  for (const source of byName.values()) {
    for (const failing of failureTargets(source)) {
      const set = edges.get(failing) ?? new Set<string>();
      set.add(source.name);
      edges.set(failing, set);
    }
  }

  const seen = new Set<string>();
  const path: string[] = [];
  const walk = (name: string): string[] | null => {
    if (name === definition.name && path.length > 0) return [...path, name];
    if (seen.has(name)) return null;
    seen.add(name);
    for (const next of edges.get(name) ?? []) {
      path.push(name);
      const found = walk(next);
      path.pop();
      if (found !== null) return found;
    }
    return null;
  };
  const cycle = walk(definition.name);
  if (cycle === null) return [];
  return [
    {
      path: 'triggers',
      message: `boucle « workflow.failed » : ${cycle.join(' → ')} — l'échec de l'un relance l'autre`,
    },
  ];
}

/**
 * Validate an already-parsed value (the object a YAML or JSON document
 * produced) as a workflow definition.
 *
 * @throws {WorkflowValidationError}
 */
export function validateWorkflowValue(raw: unknown): ValidatedWorkflow {
  const result = workflowDefinitionSchema.safeParse(raw);
  if (!result.success) {
    throw new WorkflowValidationError(
      result.error.issues.map((issue) => ({
        path: formatIssuePath(issue.path),
        message: frenchMessage(issue),
      })),
    );
  }
  return validateWorkflow(result.data);
}

/**
 * Parse and fully validate a workflow definition document.
 *
 * @param yamlText Raw YAML source.
 * @throws {WorkflowValidationError} on unparseable YAML, an invalid shape, or
 *   an invalid graph.
 */
export function parseWorkflowDefinition(yamlText: string): ValidatedWorkflow {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    throw new WorkflowValidationError(
      [
        {
          path: '<racine>',
          message: `document YAML illisible : ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      { cause: error },
    );
  }
  return validateWorkflowValue(raw);
}
