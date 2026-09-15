/**
 * The one error type every rejection in this package raises (plan §3,
 * decision 4: a definition is data, and bad data must be reported with the
 * exact place it is wrong, never swallowed).
 *
 * Messages are French — a workflow definition is written by an operator, and
 * every operator-facing string in this product is French (`docs/` and the CLI
 * are; the code and the comments are English).
 */

/** One thing wrong with a definition, at one place in it. */
export interface WorkflowIssue {
  /** Dotted/bracketed path into the YAML document, e.g. `steps[2].needs[0]`. */
  readonly path: string;
  /** French, one sentence, says what is wrong AND what was expected. */
  readonly message: string;
}

/** A definition that this package refuses to load or to run. */
export class WorkflowValidationError extends Error {
  readonly issues: readonly WorkflowIssue[];

  constructor(issues: readonly WorkflowIssue[], options?: { cause?: unknown }) {
    const rendered = issues.map((issue) => `  ${issue.path} : ${issue.message}`).join('\n');
    super(`Workflow invalide :\n${rendered}`, options);
    this.name = 'WorkflowValidationError';
    this.issues = issues;
  }
}

/**
 * Build a `path` string from a zod issue path (`['steps', 2, 'needs', 0]` ->
 * `steps[2].needs[0]`). The root (empty path) is rendered as `<racine>` so a
 * message never starts with a bare colon.
 */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return '<racine>';
  }
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') {
      out += `[${String(segment)}]`;
    } else {
      out += out === '' ? String(segment) : `.${String(segment)}`;
    }
  }
  return out;
}
