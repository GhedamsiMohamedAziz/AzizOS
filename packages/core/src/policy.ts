/**
 * AZIZ policy engine (phase 0).
 *
 * Security-critical, fail-closed decision function mapping a tool call to one
 * of three outcomes: `auto` (run it), `ask` (require human approval) or `deny`
 * (never run it). A `deny` is not bypassable: it is checked first, it wins over
 * every other tier, and for `Bash` it is checked against every decomposed shell
 * segment, including the bodies of command substitutions.
 *
 * Pattern syntax is compatible with Claude Code permission rules:
 *
 * - `ToolName` matches the tool name exactly (`Read`, `mcp__linear__issue_create`).
 * - `ToolName(pattern)` matches the tool name plus a glob applied to the tool's
 *   main argument: `input.command` for `Bash`, otherwise the first defined
 *   string among `command`, `file_path`, `notebook_path`, `path` and `url`,
 *   falling back to `JSON.stringify(input)`.
 * - A glob on the tool name itself is also accepted (`mcp__linear__*_delete`).
 * - A malformed rule (empty, or containing `(` without a well-formed
 *   `Tool(pattern)` shape) throws {@link PolicyRuleError} instead of silently
 *   degrading to a tool name that can never match.
 *
 * Glob semantics: `*` matches any sequence of characters, including the empty
 * one, and crosses every delimiter. `?` is NOT a wildcard, it is a literal.
 * Everything else is literal: the pattern is converted to a fully escaped
 * regular expression, so no regex metacharacter (`.`, `+`, `(`, `[`, `|`, ...)
 * inside a rule can ever be injected into the matcher.
 *
 * Precedence: `deny` > `ask` > `auto`; no match at all defaults to `ask`.
 * Within a tier, any matching rule is enough and declaration order is
 * irrelevant.
 *
 * For `Bash`, two shell constructs escalate the decision to at least `ask` even
 * when every segment is otherwise `auto`: command substitution and output
 * redirection (`>` / `>>`). A matching `deny` rule still wins over both.
 */

/**
 * Thrown when a rule string cannot be parsed as `ToolName` or
 * `ToolName(pattern)`.
 *
 * The engine is fail-closed *and loud*: a typo such as `Bash(rm -rf /` (missing
 * closing parenthesis) used to degrade to a literal tool name that matches
 * nothing, silently disarming a `deny` rule. Such a rule now aborts the
 * evaluation instead.
 */
export class PolicyRuleError extends Error {
  /** The offending rule string, verbatim. */
  readonly rule: string;

  constructor(rule: string, detail: string) {
    super(`malformed policy rule ${JSON.stringify(rule)}: ${detail}`);
    this.name = 'PolicyRuleError';
    this.rule = rule;
  }
}

/** Outcome of a policy evaluation. */
export type PolicyDecision = {
  /** What the runtime must do with the call. */
  decision: 'auto' | 'ask' | 'deny';
  /** The rule string that produced the decision, or `null` for defaults. */
  rule: string | null;
  /** Human-readable justification, safe to journal and to show in Slack. */
  reason: string;
};

/** The three rule tiers, as authored in the agent configuration. */
export interface PolicyRules {
  auto: string[];
  ask: string[];
  deny: string[];
}

type Tier = 'auto' | 'ask' | 'deny';

const RANK: Record<Tier, number> = { auto: 0, ask: 1, deny: 2 };

/** Result of decomposing a shell command line. */
interface ShellDecomposition {
  /** Every command segment, including substitution bodies. Never empty-only. */
  segments: string[];
  /** True when a `$(...)` or backtick substitution was found. */
  hasSubstitution: boolean;
  /** True when an output redirection (`>` or `>>`) was found. */
  hasRedirection: boolean;
  /** True when quoting or a substitution was left unterminated. */
  unparsable: boolean;
}

// ---------------------------------------------------------------------------
// Glob
// ---------------------------------------------------------------------------

const REGEXP_METACHARS = /[.*+?^${}()|[\]\\]/g;

/**
 * Compile a glob pattern into an anchored RegExp by escaping every character
 * and then re-enabling `*` only. Guarantees that a hostile rule string cannot
 * inject regex syntax.
 */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(REGEXP_METACHARS, '\\$&');
  // `*` was escaped to `\*` above; turn those back into `.*`.
  const source = escaped.split('\\*').join('.*');
  return new RegExp(`^${source}$`, 'u');
}

/**
 * Normalize a rule pattern. A trailing `:*` is the Claude Code prefix-match
 * marker (`Bash(npm test:*)` means "any command starting with `npm test`"), so
 * it is rewritten to a plain trailing `*`.
 *
 * Known sharp edge: prefix matching is textual, so `Bash(npm test:*)` also
 * matches `npm testify`. This is deliberately kept identical to Claude Code
 * rather than adding a word boundary, because a boundary would make `deny`
 * rules match *less* (`rm -rfx` would escape `Bash(rm -rf:*)`).
 */
function normalizePattern(pattern: string): string {
  return pattern.endsWith(':*') ? `${pattern.slice(0, -2)}*` : pattern;
}

function globMatch(pattern: string, value: string): boolean {
  return globToRegExp(normalizePattern(pattern)).test(value);
}

// ---------------------------------------------------------------------------
// Rule parsing
// ---------------------------------------------------------------------------

interface ParsedRule {
  raw: string;
  tool: string;
  /** Undefined for a bare `ToolName` rule. */
  pattern: string | undefined;
}

/**
 * Split `ToolName(pattern)` into its two parts. The pattern may itself contain
 * parentheses, so the first `(` and the last `)` delimit it.
 *
 * @throws {PolicyRuleError} when the rule is empty, or when it contains a `(`
 * without forming a valid `ToolName(pattern)` — a missing closing `)` or a
 * missing tool name. Returning a bare (never-matching) tool name there would
 * turn a typo in a `deny` list into a silent loss of protection.
 */
function parseRule(raw: string): ParsedRule {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PolicyRuleError(raw, 'the rule is empty');
  }
  const open = trimmed.indexOf('(');
  if (open === -1) {
    return { raw, tool: trimmed, pattern: undefined };
  }
  if (!trimmed.endsWith(')')) {
    throw new PolicyRuleError(raw, 'unbalanced "(": expected a closing ")" at the end');
  }
  if (open === 0) {
    throw new PolicyRuleError(raw, 'missing tool name before "("');
  }
  return {
    raw,
    tool: trimmed.slice(0, open).trim(),
    pattern: trimmed.slice(open + 1, -1),
  };
}

/**
 * Parse every rule of every tier so a malformed rule aborts the whole
 * evaluation, whatever the tool being evaluated and whatever the tier the typo
 * sits in.
 *
 * @throws {PolicyRuleError} on the first malformed rule encountered.
 */
function validateRules(rules: PolicyRules): void {
  for (const tier of [rules.deny, rules.ask, rules.auto]) {
    for (const raw of tier) parseRule(raw);
  }
}

/** Collapse runs of whitespace so `npm   test` matches `Bash(npm test:*)`. */
function normalizeCommand(command: string): string {
  return command.replace(/\s+/gu, ' ').trim();
}

// ---------------------------------------------------------------------------
// Shell decomposition
// ---------------------------------------------------------------------------

const SEPARATORS = new Set([';', '|', '&', '\n']);

/**
 * Split a shell command line into independently evaluated segments.
 *
 * Splits on `&&`, `||`, `;`, `|`, `&` and newlines, honouring `'` and `"`
 * quoting so that a separator inside quotes does not split (`git commit -m
 * "a && b"` stays one segment). The body of every `$(...)` and backtick
 * substitution is extracted, recursively decomposed, and appended as extra
 * segments; the substitution itself is replaced by a space in its host segment.
 *
 * Known limitations of this hand-written splitter (phase 0, documented on
 * purpose rather than silently accepted):
 *
 * - Word-splitting tricks are not resolved: `rm${IFS}-rf /`, `r''m -rf /`,
 *   `$(echo cm0= | base64 -d)`, aliases, `eval`, and variable expansion in
 *   general are matched textually, so a `deny` glob on the plain spelling does
 *   NOT catch the obfuscated form. Mitigation: such segments almost always fail
 *   to match any `auto` rule and therefore fall through to `ask`.
 * - Redirections do not split a segment, they only raise `hasRedirection`:
 *   `cat x > /etc/passwd` stays the single segment it textually is, but the
 *   caller escalates it to at least `ask` (see {@link evaluatePolicy}). Only
 *   *output* redirections count (`>`, `>>`); file-descriptor duplications
 *   (`2>&1`, `>&2`, `[n]>&m`) are not an escalation on their own, and neither
 *   is a `>` inside quotes.
 * - Process substitution `<(...)` / `>(...)` is not extracted (only `$(...)`
 *   and backticks are).
 * - Heredocs are not parsed as a unit: because newlines are separators, the
 *   `<<EOF` line, each body line and the terminator become separate segments.
 *   That is fail-closed (body lines rarely match an `auto` rule) and still lets
 *   a `deny` rule match a payload line.
 * - Grouping constructs (`(...)`, `{ ...; }`) are not unwrapped; their
 *   parentheses/braces stay glued to the neighbouring segment text.
 * - Whitespace-only segments (e.g. the tail of `npm test;`) are dropped rather
 *   than treated as unparsable; a command with no segment at all is `ask`.
 */
function decomposeShell(command: string): ShellDecomposition {
  const segments: string[] = [];
  const extra: string[] = [];
  let current = '';
  let hasSubstitution = false;
  let hasRedirection = false;
  let unparsable = false;

  const push = (): void => {
    if (current.trim().length > 0) segments.push(normalizeCommand(current));
    current = '';
  };

  let i = 0;
  let quote: "'" | '"' | null = null;

  while (i < command.length) {
    const ch = command[i] as string;

    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += ch + (command[i + 1] as string);
      i += 2;
      continue;
    }

    if (quote === "'") {
      // Single quotes are fully literal: no substitution, no separators.
      current += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      if (quote === ch) quote = null;
      else if (quote === null) quote = ch;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '$' && command[i + 1] === '(') {
      const body = readBalanced(command, i + 2, '(', ')');
      hasSubstitution = true;
      if (body === null) {
        unparsable = true;
        i = command.length;
      } else {
        const inner = decomposeShell(body.text);
        extra.push(...inner.segments);
        if (inner.unparsable) unparsable = true;
        if (inner.hasRedirection) hasRedirection = true;
        current += ' ';
        i = body.end;
      }
      continue;
    }

    if (ch === '`') {
      const body = readBacktick(command, i + 1);
      hasSubstitution = true;
      if (body === null) {
        unparsable = true;
        i = command.length;
      } else {
        const inner = decomposeShell(body.text);
        extra.push(...inner.segments);
        if (inner.unparsable) unparsable = true;
        if (inner.hasRedirection) hasRedirection = true;
        current += ' ';
        i = body.end;
      }
      continue;
    }

    if (quote === null && ch === '>' && command[i + 1] !== '&') {
      // Unquoted `>` or `>>` writing to a file (or to a process substitution).
      // `2>&1`, `>&2` and any `[n]>&m` are excluded by the `&` lookahead: they
      // duplicate a descriptor and create no new destination on their own.
      hasRedirection = true;
    }

    if (quote === null && SEPARATORS.has(ch)) {
      push();
      // Consume `&&` / `||` / `;;` as a single separator.
      i += command[i + 1] === ch && ch !== '\n' ? 2 : 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  push();
  if (quote !== null) unparsable = true;

  return { segments: [...segments, ...extra], hasSubstitution, hasRedirection, unparsable };
}

/** Read a `$( ... )` body starting at `start`, tracking nesting and quotes. */
function readBalanced(
  source: string,
  start: number,
  open: string,
  close: string,
): { text: string; end: number } | null {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let i = start;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '\\' && quote !== "'" && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return { text: source.slice(start, i), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

/** Read a backtick substitution body starting at `start`. */
function readBacktick(source: string, start: number): { text: string; end: number } | null {
  let i = start;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '\\' && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (ch === '`') return { text: source.slice(start, i), end: i + 1 };
    i += 1;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Git refspec normalization (threat model H8)
// ---------------------------------------------------------------------------

/**
 * Reduce one `git push` argument to the branch it ultimately writes.
 *
 * A refspec is `[+]<src>:<dst>`, and `<dst>` may be fully qualified. All of
 * `main`, `+main`, `HEAD:main`, `HEAD:refs/heads/main` and `+HEAD:heads/main`
 * name the same destination branch; only the first spelling was ever matched
 * by a rule such as `Bash(git push * main*)`.
 *
 * A remote name or URL goes through this function too (the caller cannot tell
 * a remote from a refspec without knowing git's own argument order), which is
 * harmless: the result is only ever used to produce an ADDITIONAL candidate
 * segment, never to replace the one the agent actually typed.
 */
function normalizeGitRef(token: string): string {
  let ref = token.startsWith('+') ? token.slice(1) : token;
  const colon = ref.lastIndexOf(':');
  if (colon !== -1) {
    ref = ref.slice(colon + 1);
  }
  for (const prefix of ['refs/heads/', 'refs/remotes/', 'heads/']) {
    if (ref.startsWith(prefix)) {
      return ref.slice(prefix.length);
    }
  }
  return ref;
}

/**
 * Rewrite a `git push` command line with every refspec reduced to its
 * destination branch, or `null` when the segment is not a `git push` or
 * already is in that canonical form.
 *
 * Why this exists (threat model H8): policy globs are fully anchored, so the
 * deny rule `Bash(git push * main*)` did NOT cover `git push origin HEAD:main`,
 * `git push origin +main` or `git push origin HEAD:refs/heads/main`. The
 * documented guarantee "an agent never pushes to main, the deny rule
 * guarantees it" was therefore false for three ordinary spellings.
 *
 * The returned string is evaluated IN ADDITION to the original segment and the
 * most restrictive of the two decisions wins ({@link evaluatePolicy}), so a
 * normalization that happens to match an `auto` rule can never weaken a
 * decision — it can only ever add a `ask`/`deny` match.
 *
 * Leading global flags are skipped so `git -C <path> push …` and
 * `git -c k=v push …` are normalized as well.
 */
export function normalizeGitPush(segment: string): string | null {
  const tokens = segment.split(' ').filter((token) => token.length > 0);
  if (tokens[0] !== 'git') {
    return null;
  }
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (token === '-C' || token === '-c' || token === '--git-dir' || token === '--work-tree') {
      index += 2;
      continue;
    }
    if (token.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  if (tokens[index] !== 'push') {
    return null;
  }
  const normalized = [
    ...tokens.slice(0, index + 1),
    ...tokens
      .slice(index + 1)
      .map((token) => (token.startsWith('-') ? token : normalizeGitRef(token))),
  ].join(' ');
  return normalized === segment ? null : normalized;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function matchTier(
  rules: readonly string[],
  tier: Tier,
  tool: string,
  argument: string | undefined,
): PolicyDecision | null {
  for (const raw of rules) {
    const rule = parseRule(raw);
    if (!globMatch(rule.tool, tool)) continue;
    if (rule.pattern === undefined) {
      return { decision: tier, rule: raw, reason: `matched ${tier} rule` };
    }
    if (argument === undefined) continue;
    if (globMatch(rule.pattern, argument)) {
      return { decision: tier, rule: raw, reason: `matched ${tier} rule` };
    }
  }
  return null;
}

/** Evaluate one (tool, argument) pair against all three tiers, deny first. */
function evaluateAtomic(
  rules: PolicyRules,
  tool: string,
  argument: string | undefined,
): PolicyDecision {
  return (
    matchTier(rules.deny, 'deny', tool, argument) ??
    matchTier(rules.ask, 'ask', tool, argument) ??
    matchTier(rules.auto, 'auto', tool, argument) ?? {
      decision: 'ask',
      rule: null,
      reason: 'no rule matched',
    }
  );
}

/** Keep the most restrictive of two decisions; ties keep the incumbent. */
function moreRestrictive(a: PolicyDecision, b: PolicyDecision): PolicyDecision {
  return RANK[b.decision] > RANK[a.decision] ? b : a;
}

/**
 * Keys probed, in order, to find the argument a `Tool(pattern)` rule globs
 * against. The order matters and is dictated by the real tool schemas:
 * `Bash` carries `command`, `Write`/`Edit`/`Read` carry `file_path`,
 * `NotebookEdit` carries `notebook_path`, MCP and legacy tools may carry
 * `path`, fetchers carry `url`.
 *
 * Reading only `path` (as phase 0 did) meant `deny: ['Write(/etc/*)']` never
 * saw `{ file_path: '/etc/passwd' }`: the argument fell back to the JSON blob,
 * the deny glob missed, and a bare `auto: ['Write']` rule let the write
 * through. Any new file-bearing tool must be added here.
 */
const ARGUMENT_KEYS = ['command', 'file_path', 'notebook_path', 'path', 'url'] as const;

/**
 * Extract the main argument a patterned rule is matched against.
 *
 * @param input - The tool input, or `undefined` when the backend reports none.
 * @returns The first string found among {@link ARGUMENT_KEYS}, else the JSON
 * serialization of the whole input, else `undefined` when there is no input.
 */
function mainArgument(input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) return undefined;
  for (const key of ARGUMENT_KEYS) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return JSON.stringify(input);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Decide whether a tool call runs automatically, needs human approval, or is
 * refused outright.
 *
 * The function is total and fail-closed: any input it cannot understand
 * resolves to `ask`, never to `auto`. For `Bash` the command line is
 * decomposed and every segment is evaluated, the final decision being the most
 * restrictive one; a command substitution and an output redirection each
 * additionally force at least `ask` even when every segment is otherwise
 * `auto`. A matching `deny` rule still outranks those escalations.
 *
 * @param rules - The three rule tiers for the calling agent.
 * @param tool - The tool name as reported by the execution backend.
 * @param input - The tool input; `undefined` when the backend reports none.
 * @returns The decision, the rule that produced it, and a journalable reason.
 * @throws {PolicyRuleError} when any rule in any tier is malformed. This is
 * deliberate: an unusable rule set must fail loudly rather than evaluate with a
 * silently disarmed `deny` list.
 */
export function evaluatePolicy(
  rules: PolicyRules,
  tool: string,
  input?: Record<string, unknown>,
): PolicyDecision {
  validateRules(rules);

  if (tool !== 'Bash') {
    return evaluateAtomic(rules, tool, mainArgument(input));
  }

  const command = input?.['command'];
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { decision: 'ask', rule: null, reason: 'no bash command provided' };
  }

  const shell = decomposeShell(command);
  if (shell.segments.length === 0) {
    return { decision: 'ask', rule: null, reason: 'no bash command provided' };
  }

  let result: PolicyDecision | null = null;
  for (const segment of shell.segments) {
    let decision = evaluateAtomic(rules, 'Bash', segment);
    // H8: `git push origin HEAD:refs/heads/main` and `git push origin main`
    // are the same act. Evaluate the canonical spelling too and keep the more
    // restrictive of the two, so a refspec decoration cannot walk past `deny`.
    const canonical = normalizeGitPush(segment);
    if (canonical !== null) {
      const alternative = evaluateAtomic(rules, 'Bash', canonical);
      // Only a RULE the canonical form matches counts. Without this, the
      // "no rule matched -> ask" default of the rewritten string would demote
      // a perfectly ordinary `git push origin HEAD:ma-branche` that the
      // authored `auto` rule covers: the normalization exists to catch a
      // disguised `deny`, not to second-guess the author's allowlist.
      if (alternative.rule !== null && RANK[alternative.decision] > RANK[decision.decision]) {
        decision = {
          ...alternative,
          reason: `${alternative.reason} (refspec git normalisee: ${canonical})`,
        };
      }
    }
    result = result === null ? decision : moreRestrictive(result, decision);
  }
  // `segments` is non-empty, so `result` is set.
  let decision = result as PolicyDecision;

  if (shell.unparsable) {
    decision = moreRestrictive(decision, {
      decision: 'ask',
      rule: null,
      reason: 'unparsable command',
    });
  }

  if (shell.hasSubstitution) {
    decision = moreRestrictive(decision, {
      decision: 'ask',
      rule: null,
      reason: 'command substitution',
    });
  }

  if (shell.hasRedirection) {
    decision = moreRestrictive(decision, {
      decision: 'ask',
      rule: null,
      reason: 'output redirection',
    });
  }

  return decision;
}

// ---------------------------------------------------------------------------
// Autonomy levels (phase 3, revision 2 §5)
// ---------------------------------------------------------------------------

/** The three autonomy levels of `agent.yaml`'s `autonomy.level`. */
export type AutonomyLevel = 'full' | 'guarded' | 'supervised';

/**
 * Tool patterns that survive the `supervised` demotion.
 *
 * Two families, and nothing else:
 *
 * - `mcp__aziz__*` — the agent's own bridge back to the host. It carries the
 *   approval prompt itself (`mcp__aziz__approve`), so demoting it to `ask`
 *   would mean answering an `ask` in order to answer an `ask`: every
 *   supervised run would deadlock. This is the same anti-recursion rule the
 *   generated CLI settings enforce (see `claude-settings.ts`).
 * - Read-only inspection (`Read`, `Grep`, `Glob`, `NotebookRead`). A
 *   supervised agent that cannot even look at the repository without a human
 *   click is not supervised, it is stopped — and reading changes nothing on
 *   its own. Note that the *paths* it may read are still bounded by the
 *   `deny` tier, which this function never touches.
 *
 * `mcp__azizco__*` is deliberately absent: those tools mutate the company
 * (task status, notes), so a supervised agent asks before using them.
 */
export const SAFE_READONLY: readonly string[] = [
  'mcp__aziz__*',
  'Read',
  'Grep',
  'Glob',
  'NotebookRead',
];

/** Remove duplicates while preserving the authored order. */
function dedupeRules(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * True when `pattern` (an `ask_only_for` entry) covers `rule` (an `auto`
 * entry), i.e. when leaving `rule` in `auto` would be redundant with the
 * forced `ask`.
 *
 * Matching is structural, not textual: the tool halves are glob-matched
 * against each other, and — when the pattern carries an argument glob — so are
 * the argument halves. `Bash(*)` therefore covers `Bash(gh:*)`, while
 * `Bash(gh pr merge:*)` does not cover the broader `Bash(gh:*)`.
 *
 * Not covering a broader rule is safe by construction: `ask` is matched
 * *before* `auto` in {@link evaluatePolicy}, so an `ask_only_for` entry forces
 * a prompt whether or not a wider `auto` rule survives. Pruning `auto` is
 * hygiene (a rule set that says what it means), never the enforcement point.
 */
function patternCoversRule(pattern: string, rule: string): boolean {
  if (pattern.trim() === rule.trim()) {
    return true;
  }
  const left = parseRule(pattern);
  const right = parseRule(rule);
  if (!globMatch(left.tool, right.tool)) {
    return false;
  }
  if (left.pattern === undefined) {
    return true;
  }
  if (right.pattern === undefined) {
    return false;
  }
  return globMatch(left.pattern, normalizePattern(right.pattern));
}

/** One `ask_only_for` motif neutralized by a strictly broader `auto` rule. */
export interface InertAskOnlyForEntry {
  /** The `autonomy.ask_only_for` motif that does not survive. */
  entry: string;
  /** The `policy.auto` rule that swallows it. */
  rule: string;
}

/**
 * List the `ask_only_for` motifs a `guarded` policy cannot actually enforce
 * (threat model H8, second half).
 *
 * `guarded` only removes from `auto` the rules an `ask_only_for` motif
 * *covers*. A strictly broader rule — `Bash(*)` against
 * `Bash(gh pr merge:*)` — is therefore untouched, and it is the one Claude
 * Code's own settings act on: `allow` outranks `ask` there, so the CLI never
 * prompts and the host only ever sees the call after the fact. The autonomy
 * level displayed in `agent.yaml` is then decorative.
 *
 * "Strictly broader" is the whole test: `rule` covers `entry` while `entry`
 * does not cover `rule`. Two spellings of the same scope (`Bash(gh pr merge*)`
 * in `auto`, `Bash(gh pr merge:*)` in `ask_only_for`) cover each other and are
 * correctly pruned by {@link effectivePolicy}, so they are not reported.
 *
 * @throws {PolicyRuleError} when a rule or a motif is malformed.
 */
export function inertAskOnlyFor(
  auto: readonly string[],
  askOnlyFor: readonly string[],
): InertAskOnlyForEntry[] {
  const found: InertAskOnlyForEntry[] = [];
  for (const raw of askOnlyFor) {
    const entry = raw.trim();
    if (entry.length === 0) continue;
    for (const rule of auto) {
      if (patternCoversRule(rule, entry) && !patternCoversRule(entry, rule)) {
        found.push({ entry, rule });
      }
    }
  }
  return found;
}

/** True when an `auto` rule targets a tool listed in {@link SAFE_READONLY}. */
function isSafeReadonly(rule: string): boolean {
  const parsed = parseRule(rule);
  return SAFE_READONLY.some((safe) => globMatch(safe, parsed.tool));
}

/**
 * Apply an agent's autonomy level to its policy (phase 3, revision 2 §5).
 *
 * This is the single place where `autonomy.level` acquires a meaning, so that
 * the generated CLI settings, the host-side re-evaluation and the approval
 * path can never drift apart: they all consume the result of this function
 * rather than `agent.yaml`'s raw `policy` block.
 *
 * - **`full`** — the policy as authored. The level says "trust the rules".
 * - **`guarded`** — every `ask_only_for` motif is added to `ask`, and any
 *   `auto` rule it covers is dropped from `auto`. A motif that is *also*
 *   listed in `auto` is therefore forced to `ask`, which is the whole point
 *   of the level (merge, deploy, delete, spend stay human decisions).
 * - **`supervised`** — every `auto` rule is demoted to `ask`, except the ones
 *   targeting a {@link SAFE_READONLY} tool. `ask_only_for` is not consulted:
 *   at this level everything already asks.
 *
 * In all three cases `deny` is returned untouched. A `deny` is not
 * negotiable — no level, and no `ask_only_for` entry, can weaken it, reorder
 * it, or move a rule out of it. Nothing is ever *promoted* here either: a
 * rule can only ever move towards more human involvement.
 *
 * @param policy - The three tiers, verbatim from `agent.yaml`.
 * @param level - `autonomy.level`.
 * @param askOnlyFor - `autonomy.ask_only_for`; only read for `guarded`.
 * @returns A fresh rule set; the input is never mutated.
 * @throws {PolicyRuleError} when any rule — in the policy or in
 * `askOnlyFor` — is malformed. Same fail-loud contract as
 * {@link evaluatePolicy}: an unusable rule set must not silently degrade.
 */
export function effectivePolicy(
  policy: PolicyRules,
  level: AutonomyLevel,
  askOnlyFor: readonly string[] = [],
): PolicyRules {
  validateRules(policy);
  const deny = [...policy.deny];

  if (level === 'full') {
    return { auto: [...policy.auto], ask: [...policy.ask], deny };
  }

  if (level === 'guarded') {
    const forced = askOnlyFor.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    for (const entry of forced) {
      parseRule(entry);
    }
    return {
      auto: policy.auto.filter((rule) => !forced.some((entry) => patternCoversRule(entry, rule))),
      ask: dedupeRules([...policy.ask, ...forced]),
      deny,
    };
  }

  return {
    auto: policy.auto.filter((rule) => isSafeReadonly(rule)),
    ask: dedupeRules([...policy.ask, ...policy.auto.filter((rule) => !isSafeReadonly(rule))]),
    deny,
  };
}
