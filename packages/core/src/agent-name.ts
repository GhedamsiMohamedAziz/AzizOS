/**
 * The one definition of a valid agent name, and the guard every path
 * resolution goes through.
 *
 * An agent name is a **path segment**: `$AZIZ_HOME/agents/<name>` is the whole
 * of an agent's existence — its vault, its age identity, its journal, its
 * workspace. Every command takes that name from an untrusted-ish place (an
 * argv, an HTTP path, a label) and joins it onto `$AZIZ_HOME`. Without a
 * guard, `aziz revise ../../etc` resolves outside the home entirely, and
 * `aziz approvals list ../other-agent` reads a colleague's host token — the
 * ACL that keeps agents apart is a set of `deny` globs on *specific*
 * directories, and a traversed path is simply a different directory.
 *
 * So the name is constrained to a shape that cannot traverse and cannot
 * surprise a shell or a container runtime:
 *
 * ```
 * ^[a-z][a-z0-9-]{0,31}$
 * ```
 *
 * Lowercase only (macOS and Linux disagree about case-insensitive paths,
 * and `Sara` vs `sara` must never be two agents on one machine and one on
 * another); starts with a letter (a leading `-` is an option to half the
 * tools this name is interpolated into, a leading `.` is a hidden directory);
 * 32 characters at most (it becomes a Docker container name, a volume name and
 * a Slack handle). `.`, `/`, `\`, `:` and whitespace are all excluded, which
 * is what makes traversal impossible rather than merely unlikely.
 */

/** The only shape an agent name may take. */
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** A name that cannot be used to address an agent. */
export class InvalidAgentNameError extends Error {
  /** The offending value, verbatim — journaled, never interpolated into a path. */
  readonly value: string;

  constructor(value: string) {
    super(
      `invalid agent name ${JSON.stringify(value)}: ` +
        `expected ${String(AGENT_NAME_PATTERN)} (lowercase, starts with a letter, max 32 chars)`,
    );
    this.name = 'InvalidAgentNameError';
    this.value = value;
  }
}

/** Whether `name` is a usable agent name. */
export function isValidAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name);
}

/**
 * Return `name` when it is a valid agent name, throw otherwise.
 *
 * Call this *before* joining a name onto any filesystem path, and before using
 * it as a container, volume or label value.
 *
 * @throws {InvalidAgentNameError}
 */
export function assertAgentName(name: string): string {
  if (!isValidAgentName(name)) {
    throw new InvalidAgentNameError(name);
  }
  return name;
}
