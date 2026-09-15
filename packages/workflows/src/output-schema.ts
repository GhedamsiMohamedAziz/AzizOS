/**
 * Validation of an agent's structured answer against an `ask` step's
 * `output_schema` (plan lot 3, point 1).
 *
 * The schema subset is the one `schema.ts` already defines: an object with
 * named properties that are strings, numbers, booleans, or arrays of strings.
 * Validating it is therefore twenty lines of `typeof`, and that is the point —
 * plan §3 decision 4 forbids running a general schema engine over model
 * output, because a workflow definition must never be able to describe
 * arbitrary computation.
 *
 * Two rules the engine leans on:
 *
 * - **Unknown properties are allowed.** A model that answers more than it was
 *   asked is not a failure; `${{ }}` only reads what the definition names.
 * - **Every failure is a SENTENCE.** The message goes back to the agent in the
 *   retry prompt, so "attendu un nombre pour \"total\", reçu une chaîne" is
 *   the whole mechanism by which a second attempt does better than the first.
 */

import type { WorkflowOutputSchema } from './schema.js';

/** What a validation concluded. */
export type OutputValidation =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly errors: readonly string[] };

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'un tableau';
  switch (typeof value) {
    case 'string':
      return 'une chaîne';
    case 'number':
      return 'un nombre';
    case 'boolean':
      return 'un booléen';
    case 'object':
      return 'un objet';
    default:
      return typeof value;
  }
}

/**
 * Check `value` against `schema`. With no schema, any JSON object passes —
 * `ask` without `output_schema` still demands an object, because
 * `steps.<id>.output.<key>` has to mean something.
 */
export function validateOutput(
  value: unknown,
  schema: WorkflowOutputSchema | undefined,
): OutputValidation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, errors: [`attendu un objet JSON, reçu ${describe(value)}`] };
  }
  const record = value as Record<string, unknown>;
  if (schema === undefined) {
    return { ok: true, value: record };
  }
  const errors: string[] = [];
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(record, key) || record[key] === undefined) {
      errors.push(`propriété obligatoire absente : "${key}"`);
    }
  }
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(record, key) || record[key] === undefined) {
      continue;
    }
    const actual = record[key];
    if (property.type === 'array') {
      if (!Array.isArray(actual)) {
        errors.push(`attendu un tableau pour "${key}", reçu ${describe(actual)}`);
        continue;
      }
      const bad = actual.findIndex((entry) => typeof entry !== 'string');
      if (bad !== -1) {
        errors.push(
          `attendu un tableau de chaînes pour "${key}" : l'élément ${String(bad)} est ${describe(
            actual[bad],
          )}`,
        );
      }
      continue;
    }
    const expected =
      property.type === 'string' ? 'string' : property.type === 'number' ? 'number' : 'boolean';
    if (typeof actual !== expected) {
      const label =
        expected === 'string' ? 'une chaîne' : expected === 'number' ? 'un nombre' : 'un booléen';
      errors.push(`attendu ${label} pour "${key}", reçu ${describe(actual)}`);
      continue;
    }
    if (expected === 'number' && !Number.isFinite(actual)) {
      errors.push(`attendu un nombre fini pour "${key}"`);
    }
  }
  return errors.length === 0 ? { ok: true, value: record } : { ok: false, errors };
}

/**
 * The human-readable contract sent to the agent alongside the prompt: which
 * keys are expected, of which type, and which ones are mandatory.
 *
 * It is generated from the schema rather than written by hand in the
 * definition, so the text an agent reads and the check its answer goes
 * through can never drift apart.
 */
export function describeOutputSchema(schema: WorkflowOutputSchema | undefined): string {
  if (schema === undefined || schema.properties === undefined) {
    return 'Un objet JSON quelconque (aucun schéma déclaré).';
  }
  const required = new Set(schema.required ?? []);
  const lines = Object.entries(schema.properties).map(([key, property]) => {
    const type = property.type === 'array' ? 'array<string>' : property.type;
    return `- ${key} : ${type}${required.has(key) ? ' (obligatoire)' : ''}`;
  });
  return lines.join('\n');
}
