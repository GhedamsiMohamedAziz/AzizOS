/**
 * `${{ … }}` substitution and the `when` comparison grammar (plan §3,
 * decision 4: « Pas de code exécutable dans les définitions »).
 *
 * Both grammars are closed and both are evaluated by walking data, never by
 * building a function. There is no `eval`, no `new Function`, no template
 * engine, and no way to reach a property that is not an own property of a
 * plain object or an element of an array: `constructor`, `prototype` and
 * `__proto__` are rejected as path segments, so the classic
 * `${{ constructor.constructor('…')() }}` escape does not parse, let alone
 * resolve.
 *
 * ## The path grammar
 *
 * ```
 * ${{ <root>(.<segment>)* ( | <filter> )* }}
 *
 * <root>    ::= vars.<key> | trigger.event | steps.<id>.output | item
 * <segment> ::= [A-Za-z_][A-Za-z0-9_-]* | [0-9]+
 * <filter>  ::= json | lines | upper | default('<text>')
 * ```
 *
 * `item` is the loop variable of a `fan_out` step, and only means anything
 * inside one — it is in the grammar because a `fan_out` prompt has no other
 * way to name the element it is running on.
 *
 * ## Missing values are errors
 *
 * A path that resolves to nothing raises {@link TemplateError}. It does NOT
 * quietly render as an empty string: a report mailed to a human with a blank
 * where the total should be is worse than a run that fails loudly. The single
 * escape is `| default('…')`, which is an explicit statement that blank is
 * acceptable here.
 *
 * ## The output is always a string
 *
 * Strings pass through; numbers and booleans are stringified; an object or an
 * array must be spelled out with `| json` or `| lines`, so nobody
 * accidentally interpolates `[object Object]` into a Slack message.
 */

/** A `${{ … }}` expression that cannot be parsed, or cannot be resolved. */
export class TemplateError extends Error {
  /** The offending expression, verbatim, without its `${{ }}` wrapper. */
  readonly expression: string;

  constructor(expression: string, message: string) {
    super(`${message} (dans "\${{ ${expression} }}")`);
    this.name = 'TemplateError';
    this.expression = expression;
  }
}

/** What a template may be resolved against. Every field is optional. */
export interface TemplateContext {
  readonly vars?: Readonly<Record<string, string>>;
  readonly trigger?: { readonly event?: unknown };
  readonly steps?: Readonly<Record<string, { readonly output?: unknown }>>;
  /** The current element of a `fan_out` step. */
  readonly item?: unknown;
}

/** Path segments that are never resolved, whatever the data looks like. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const SEGMENT_PATTERN = /^([A-Za-z_][A-Za-z0-9_-]*|[0-9]+)$/;

/** `${{ … }}`, non-greedy so two placeholders on one line stay two. */
const PLACEHOLDER_PATTERN = /\$\{\{([\s\S]*?)\}\}/g;

/** One filter applied to a resolved value, left to right. */
type Filter =
  | { readonly kind: 'json' }
  | { readonly kind: 'lines' }
  | { readonly kind: 'upper' }
  | { readonly kind: 'default'; readonly value: string };

/** A parsed `${{ … }}` expression. */
export interface ParsedExpression {
  readonly path: readonly string[];
  readonly filters: readonly Filter[];
}

/** The sentinel a path resolves to when there is nothing there. */
const MISSING = Symbol('missing');

/**
 * Split `source` on `|`, ignoring pipes inside a quoted literal — so
 * `default('a|b')` stays one piece.
 */
function splitOnPipes(expression: string, source: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (const char of source) {
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '|') {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote !== null) {
    throw new TemplateError(expression, 'guillemet non fermé');
  }
  parts.push(current);
  return parts;
}

function parseFilter(expression: string, source: string): Filter {
  const text = source.trim();
  if (text === 'json') {
    return { kind: 'json' };
  }
  if (text === 'lines') {
    return { kind: 'lines' };
  }
  if (text === 'upper') {
    return { kind: 'upper' };
  }
  const defaultMatch = /^default\(\s*(['"])([\s\S]*)\1\s*\)$/.exec(text);
  const literal = defaultMatch?.[2];
  if (literal !== undefined) {
    return { kind: 'default', value: literal };
  }
  throw new TemplateError(
    expression,
    `filtre inconnu ${JSON.stringify(text)} (autorisés : json, lines, upper, default('…'))`,
  );
}

/**
 * Validate a dotted path against the closed root grammar.
 *
 * @throws {TemplateError} on an unknown root, a malformed segment, or a
 *   segment that could reach the prototype chain.
 */
export function parsePath(expression: string, source: string): readonly string[] {
  const text = source.trim();
  if (text === '') {
    throw new TemplateError(expression, 'expression vide');
  }
  const segments = text.split('.');
  for (const segment of segments) {
    if (!SEGMENT_PATTERN.test(segment)) {
      throw new TemplateError(expression, `segment de chemin invalide ${JSON.stringify(segment)}`);
    }
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new TemplateError(expression, `segment de chemin interdit ${JSON.stringify(segment)}`);
    }
  }
  const [root, second, third] = segments;
  if (root === 'item') {
    return segments;
  }
  if (root === 'vars') {
    if (segments.length !== 2) {
      throw new TemplateError(expression, 'attendu "vars.<clé>"');
    }
    return segments;
  }
  if (root === 'trigger') {
    if (second !== 'event') {
      throw new TemplateError(expression, 'attendu "trigger.event.<champ>"');
    }
    return segments;
  }
  if (root === 'steps') {
    if (second === undefined || third !== 'output') {
      throw new TemplateError(expression, 'attendu "steps.<id>.output.<champ>"');
    }
    return segments;
  }
  throw new TemplateError(
    expression,
    `racine inconnue ${JSON.stringify(root ?? '')} (autorisées : vars, trigger, steps, item)`,
  );
}

/** Parse one `${{ … }}` body into a path plus its filters. */
export function parseExpression(source: string): ParsedExpression {
  const expression = source.trim();
  const parts = splitOnPipes(expression, expression);
  const [pathPart, ...filterParts] = parts;
  const path = parsePath(expression, pathPart ?? '');
  return { path, filters: filterParts.map((part) => parseFilter(expression, part)) };
}

/** Read one own property of a plain object, or one element of an array. */
function step(value: unknown, segment: string): unknown {
  if (Array.isArray(value)) {
    if (!/^[0-9]+$/.test(segment)) {
      return MISSING;
    }
    const index = Number(segment);
    return index < value.length ? value[index] : MISSING;
  }
  if (typeof value !== 'object' || value === null) {
    return MISSING;
  }
  if (!Object.hasOwn(value, segment)) {
    return MISSING;
  }
  return (value as Record<string, unknown>)[segment];
}

/** Walk `path` through `context`, returning {@link MISSING} rather than throwing. */
function resolve(path: readonly string[], context: TemplateContext): unknown {
  const [root] = path;
  let current: unknown;
  let rest: readonly string[];
  if (root === 'item') {
    current = context.item;
    rest = path.slice(1);
  } else if (root === 'vars') {
    current = context.vars;
    rest = path.slice(1);
  } else if (root === 'trigger') {
    current = context.trigger?.event;
    rest = path.slice(2);
  } else if (root === 'steps') {
    const stepId = path[1];
    current = stepId === undefined ? undefined : context.steps?.[stepId]?.output;
    rest = path.slice(3);
  } else {
    return MISSING;
  }
  if (current === undefined || current === null) {
    return MISSING;
  }
  for (const segment of rest) {
    const next = step(current, segment);
    if (next === MISSING || next === undefined || next === null) {
      return MISSING;
    }
    current = next;
  }
  return current;
}

function stringify(expression: string, value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  throw new TemplateError(
    expression,
    'valeur non textuelle : ajoutez "| json" (ou "| lines" pour une liste)',
  );
}

function applyFilters(expression: string, initial: unknown, filters: readonly Filter[]): string {
  let value = initial;
  for (const filter of filters) {
    if (filter.kind === 'default') {
      if (value === MISSING) {
        value = filter.value;
      }
      continue;
    }
    if (value === MISSING) {
      // Leave it missing: the final check below is the single place that
      // decides what a missing value means, so `| upper` on nothing is
      // reported as "valeur absente", not as "upper attend une chaîne".
      continue;
    }
    if (filter.kind === 'json') {
      value = JSON.stringify(value);
      continue;
    }
    if (filter.kind === 'lines') {
      if (!Array.isArray(value)) {
        throw new TemplateError(expression, '"| lines" attend une liste');
      }
      value = value.map((entry) => stringify(expression, entry)).join('\n');
      continue;
    }
    value = stringify(expression, value).toUpperCase();
  }
  if (value === MISSING) {
    throw new TemplateError(
      expression,
      "valeur absente : aucune donnée à ce chemin (utilisez \"| default('…')\" si c'est acceptable)",
    );
  }
  return stringify(expression, value);
}

/**
 * Substitute every `${{ … }}` in `template` from `context`.
 *
 * @returns `template` with each placeholder replaced by a string.
 * @throws {TemplateError} on a malformed expression, an unknown root, a
 *   forbidden segment, a missing value without `| default('…')`, or a value
 *   that is neither textual nor spelled out with `| json` / `| lines`.
 */
export function render(template: string, context: TemplateContext): string {
  // Built by hand rather than with `String.replace(fn)`: a callback swallows
  // the stack of a TemplateError thrown inside it, and the first bad
  // expression must stop the whole render -- half a substituted mail is worse
  // than none.
  let out = '';
  let cursor = 0;
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const body = match[1] ?? '';
    const parsed = parseExpression(body);
    out += template.slice(cursor, match.index);
    out += applyFilters(body.trim(), resolve(parsed.path, context), parsed.filters);
    cursor = match.index + match[0].length;
  }
  return out + template.slice(cursor);
}

/**
 * Resolve a `for_each:` expression to the LIST it names (plan lot 3, point 4).
 *
 * Deliberately not built on {@link render}: rendering turns everything into
 * text, and a `fan_out` needs the array itself. So `for_each` must be exactly
 * one `${{ … }}` and nothing else — no prefix, no suffix, no filter pipeline —
 * which is also what makes "what am I iterating over?" answerable by reading
 * the definition.
 *
 * @throws {TemplateError} when the expression is not a single placeholder,
 *   resolves to nothing, or resolves to something that is not an array.
 */
export function resolveList(source: string, context: TemplateContext): unknown[] {
  const trimmed = source.trim();
  const matches = [...trimmed.matchAll(PLACEHOLDER_PATTERN)];
  const only = matches[0];
  if (
    matches.length !== 1 ||
    only === undefined ||
    only.index !== 0 ||
    only[0].length !== trimmed.length
  ) {
    throw new TemplateError(
      trimmed,
      'attendu exactement une expression ${{ … }} désignant une liste',
    );
  }
  const parsed = parseExpression(only[1] ?? '');
  if (parsed.filters.length > 0) {
    throw new TemplateError(trimmed, '"for_each" n\'accepte aucun filtre');
  }
  const value = resolve(parsed.path, context);
  if (value === MISSING) {
    throw new TemplateError(trimmed, 'valeur absente : aucune donnée à ce chemin');
  }
  if (!Array.isArray(value)) {
    throw new TemplateError(trimmed, 'attendu une liste');
  }
  return value;
}

/**
 * Parse (without resolving) every `${{ … }}` in `text`.
 *
 * This is what `validate.ts` calls to reject a bad expression at definition
 * time rather than at 17:00 on a Friday.
 *
 * @throws {TemplateError} on the first malformed expression.
 */
export function parseTemplate(text: string): ParsedExpression[] {
  const out: ParsedExpression[] = [];
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    out.push(parseExpression(match[1] ?? ''));
  }
  return out;
}

/** Every `steps.<id>` a set of parsed expressions refers to, in order, deduplicated. */
export function referencedStepIds(expressions: readonly ParsedExpression[]): string[] {
  const seen = new Set<string>();
  for (const expression of expressions) {
    if (expression.path[0] === 'steps') {
      const id = expression.path[1];
      if (id !== undefined) {
        seen.add(id);
      }
    }
  }
  return [...seen];
}

// ---------------------------------------------------------------------------
// `when`
// ---------------------------------------------------------------------------

/**
 * The `when` grammar (plan §3, decision 4: « `when` est une comparaison
 * simple »):
 *
 * ```
 * when    ::= <operand> ('==' | '!=' | 'contains') <operand>
 *           | <operand> 'empty'
 *           | <operand> 'not empty'
 * operand ::= <path> | ${{ <path> }} | '<literal>' | "<literal>"
 * ```
 *
 * Unlike `${{ }}`, a path that resolves to nothing here is the empty string
 * rather than an error. That is the whole point of `empty` / `not empty`:
 * "did the previous step produce anything?" is the most common condition
 * there is, and it must be askable without the asking itself failing.
 */
export type WhenComparator = '==' | '!=' | 'contains';

export type WhenExpression =
  | {
      readonly kind: 'binary';
      readonly comparator: WhenComparator;
      readonly left: WhenOperand;
      readonly right: WhenOperand;
    }
  | { readonly kind: 'empty'; readonly negated: boolean; readonly operand: WhenOperand };

export type WhenOperand =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'path'; readonly path: readonly string[] };

/** A `when:` condition that cannot be parsed. */
export class WhenSyntaxError extends Error {
  readonly source: string;

  constructor(source: string, message: string) {
    super(`${message} (dans "when: ${source}")`);
    this.name = 'WhenSyntaxError';
    this.source = source;
  }
}

function parseOperand(source: string, raw: string): WhenOperand {
  const text = raw.trim();
  if (text === '') {
    throw new WhenSyntaxError(source, 'opérande vide');
  }
  const quoted = /^(['"])([\s\S]*)\1$/.exec(text);
  const literal = quoted?.[2];
  if (literal !== undefined) {
    return { kind: 'literal', value: literal };
  }
  const unwrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  const inner = unwrapped?.[1] ?? text;
  try {
    return { kind: 'path', path: parsePath(inner.trim(), inner) };
  } catch (caught) {
    throw new WhenSyntaxError(source, caught instanceof Error ? caught.message : String(caught));
  }
}

/**
 * Parse a `when:` condition.
 *
 * @throws {WhenSyntaxError} when the condition is not one of the three
 *   supported shapes.
 */
export function parseWhen(source: string): WhenExpression {
  const text = source.trim();
  const notEmpty = /^([\s\S]+?)\s+not\s+empty$/.exec(text);
  if (notEmpty?.[1] !== undefined) {
    return { kind: 'empty', negated: true, operand: parseOperand(source, notEmpty[1]) };
  }
  const empty = /^([\s\S]+?)\s+empty$/.exec(text);
  if (empty?.[1] !== undefined) {
    return { kind: 'empty', negated: false, operand: parseOperand(source, empty[1]) };
  }
  for (const comparator of ['==', '!='] as const) {
    const index = text.indexOf(comparator);
    if (index > 0) {
      return {
        kind: 'binary',
        comparator,
        left: parseOperand(source, text.slice(0, index)),
        right: parseOperand(source, text.slice(index + comparator.length)),
      };
    }
  }
  const contains = /^([\s\S]+?)\s+contains\s+([\s\S]+)$/.exec(text);
  if (contains?.[1] !== undefined && contains[2] !== undefined) {
    return {
      kind: 'binary',
      comparator: 'contains',
      left: parseOperand(source, contains[1]),
      right: parseOperand(source, contains[2]),
    };
  }
  throw new WhenSyntaxError(
    source,
    'attendu "<chemin> == <valeur>", "!=", "contains", "<chemin> empty" ou "<chemin> not empty"',
  );
}

/** Every `steps.<id>` a parsed condition refers to. */
export function whenStepIds(expression: WhenExpression): string[] {
  const operands: WhenOperand[] =
    expression.kind === 'binary' ? [expression.left, expression.right] : [expression.operand];
  const seen = new Set<string>();
  for (const operand of operands) {
    if (operand.kind === 'path' && operand.path[0] === 'steps') {
      const id = operand.path[1];
      if (id !== undefined) {
        seen.add(id);
      }
    }
  }
  return [...seen];
}

/** Resolve an operand to a raw value; a missing path resolves to `undefined`. */
function operandValue(operand: WhenOperand, context: TemplateContext): unknown {
  if (operand.kind === 'literal') {
    return operand.value;
  }
  const resolved = resolve(operand.path, context);
  return resolved === MISSING ? undefined : resolved;
}

/** Textual view of an operand: a missing value is the empty string. */
function operandText(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value) ?? '';
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length === 0;
  }
  return false;
}

/** Evaluate a parsed `when:` condition against a run context. */
export function evaluateWhen(expression: WhenExpression, context: TemplateContext): boolean {
  if (expression.kind === 'empty') {
    const empty = isEmptyValue(operandValue(expression.operand, context));
    return expression.negated ? !empty : empty;
  }
  const left = operandValue(expression.left, context);
  const right = operandValue(expression.right, context);
  if (expression.comparator === 'contains') {
    if (Array.isArray(left)) {
      return left.some((entry) => operandText(entry) === operandText(right));
    }
    return operandText(left).includes(operandText(right));
  }
  const equal = operandText(left) === operandText(right);
  return expression.comparator === '==' ? equal : !equal;
}
