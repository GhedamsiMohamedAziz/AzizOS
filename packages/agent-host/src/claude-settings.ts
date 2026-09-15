/**
 * Translation of an agent's `policy` block (`agent.yaml`) into a Claude Code
 * settings object passed to the CLI through `--settings <json>`.
 *
 * The rule strings are already authored in Claude Code's own permission syntax
 * (`Bash(npm test:*)`, `mcp__linear__*`), so the translation is a rename of the
 * three tiers — `auto` -> `allow`, `ask` -> `ask`, `deny` -> `deny` — plus
 * three security-driven additions (ADR-0003 rev. 2):
 *
 * 1. **Anti-recursion**: `mcp__aziz__*` is always added to `allow`. AZIZ's own
 *    MCP tools (`approve`, `slack_reply`, ...) are the transport for
 *    approvals; if they were themselves subject to approval, answering an `ask`
 *    would require answering an `ask`, and every run would deadlock.
 * 2. **`defaultMode: 'default'`**: never `bypassPermissions`, never
 *    `acceptEdits`. An unmatched tool call must prompt (and therefore reach the
 *    host through `--permission-prompt-tool`), not run.
 * 3. **Protected paths**: {@link protectedDenyRules} for every directory in
 *    `protectedPaths` are appended to `deny`, so the agent cannot read its own
 *    age identity, vault or audit journal from the workspace that sits right
 *    next to them.
 *
 * This is defence in depth, not the enforcement point: {@link evaluatePolicy}
 * re-evaluates every observed `tool_use` host-side. Both layers read the same
 * rule strings, so a rule that {@link evaluatePolicy} rejects as malformed is
 * rejected here too, before the CLI is ever spawned.
 */

import { homedir } from 'node:os';

import { evaluatePolicy, type PolicyRules } from '@aziz/core';

/**
 * CLI flags that would defeat the whole permission model and are therefore
 * refused wherever they appear in a backend's configuration.
 *
 * - `--bare` switches authentication to `ANTHROPIC_API_KEY`/`apiKeyHelper`
 *   only, breaking the subscription-only rule.
 * - `--dangerously-skip-permissions` bypasses every permission check.
 * - `--allow-dangerously-skip-permissions` makes that bypass available.
 */
export const FORBIDDEN_FLAGS = [
  '--bare',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
] as const;

/**
 * Settings KEYS refused wherever they appear, on exactly the same footing as
 * {@link FORBIDDEN_FLAGS} — because they have exactly the same effect.
 *
 * `apiKeyHelper` names a shell script whose output the CLI sends in BOTH the
 * `Authorization` and the `x-api-key` headers. Measured on this machine
 * against CLI 2.1.261 (plan `docs/plans/token-broker.md` §1.4): the SAME fake
 * token yields `401 OAuth access token is invalid` through the token
 * descriptor and `401 API key is invalid` through the helper, and the run
 * reports `"apiKeySource":"apiKeyHelper"`. It is structurally the API-billing
 * path, and this project is subscription-only, absolutely.
 *
 * It is refused in two places, because there are two doors:
 *
 * - the settings OBJECT a backend is configured with
 *   ({@link assertNoForbiddenSettingKeys}, called by the backend's
 *   constructor and by {@link buildClaudeSettings});
 * - any CLI argument mentioning it ({@link assertNoForbiddenFlags}), which is
 *   what stops a `--settings '{"apiKeyHelper":…}'` assembled anywhere else —
 *   an agent that talked the host into passing one included.
 */
export const FORBIDDEN_SETTING_KEYS = ['apiKeyHelper'] as const;

/** Permission pattern covering every tool of AZIZ's own MCP server. */
export const AZIZ_MCP_ALLOW_PATTERN = 'mcp__aziz__*';

/**
 * The AZIZ MCP tool answering `--permission-prompt-tool`, used to prove that
 * the generated settings cannot lock the agent out of its own approval
 * bridge. The name must be the real one: the MCP server registers the tool as
 * `approve` under the server name `aziz`, so the CLI sees
 * `mcp__aziz__approve`. Probing a name that does not exist would make the
 * guard pass for a `deny` rule that really does sever the bridge.
 */
export const AZIZ_APPROVE_TOOL = 'mcp__aziz__approve';

/**
 * Deny rules protecting the agent's own secrets from the agent itself.
 *
 * The workspace is a subdirectory of the agent directory, so a plain `Read`
 * (auto-allowed for most agents) or an approved `Bash` would otherwise reach
 * the age identity that opens the vault, the encrypted vault itself, and the
 * audit journal the agent must not be able to read or rewrite. These rules
 * are added to `deny`, which outranks every `allow`/`ask` in both Claude Code
 * and {@link evaluatePolicy}, and they are not configurable from
 * `agent.yaml`.
 *
 * The `Bash` patterns are substring-shaped (`*…*`) because a command line is
 * matched as a whole: `cat <dir>/secrets.age` must match wherever the path
 * appears in it.
 */
export function protectedDenyRules(agentDir: string): string[] {
  return [
    `Read(${agentDir}/identity/**)`,
    `Read(${agentDir}/secrets.age)`,
    `Read(${agentDir}/state/**)`,
    // `state/` also holds host-managed WRITABLE state (the memory database,
    // the retro's improvement proposals, the heartbeat, the account-request
    // throttle window). Denying only `Read` left it writable through the
    // tool-level verbs: an agent could not read its own memory database but
    // could truncate it, or plant an `improvements/<day>.json` for a human to
    // `aziz improve apply`. Nothing legitimate writes there through a tool —
    // the HOST writes `state/` directly, never the CLI child.
    `Write(${agentDir}/state/**)`,
    `Edit(${agentDir}/state/**)`,
    `NotebookEdit(${agentDir}/state/**)`,
    `Bash(*${agentDir}/identity*)`,
    `Bash(*secrets.age*)`,
    `Bash(*${agentDir}/state*)`,
  ];
}

/**
 * Non-negotiable WRITE deny on the agent's built skill plugins (phase 4,
 * revision 2 §1).
 *
 * `<agentDir>/plugins/**` holds plugins the HOST built from an allowlisted
 * copy, and their directories are passed to the CLI as `--plugin-dir`. The CLI
 * reads them at spawn with no policy in between, so anything an agent could
 * write there would be loaded on the next turn — including, if it recreated
 * `hooks/hooks.json`, shell that runs outside the permission engine entirely.
 * The whole point of the host building the plugin is lost if the agent can
 * edit the result afterwards.
 *
 * Read is deliberately NOT denied: the agent must be able to read its own
 * skills, and a skill's `scripts/**` is meant to be runnable through `Bash`,
 * which is exactly where the ordinary policy applies. So the `Bash` patterns
 * here name *writing* verbs rather than the path alone — denying every command
 * mentioning `plugins/` would deny running the skills the plugins exist for.
 *
 * These `Bash` rules are a bounded, honest guard and nothing more: they catch
 * the ordinary ways of overwriting a file — and, since the phase-4 review, the
 * obvious one-liner variants too (`dd of=`, `tee`, `python -c open(...,'w')`,
 * `node -e`) — but they make **no claim to exhaustiveness**. A shell is not a
 * grammar this list can close.
 *
 * What is actually load-bearing, and what changed:
 *
 * 1. **The per-spawn re-hash** (`SkillAcquirer.pluginDirs`). Every single
 *    spawn re-hashes each installed plugin against `skills.lock.json` before
 *    handing it to `--plugin-dir`. A tree edited by ANY means — one of these
 *    patterns or one nobody thought of — is quarantined and excluded from that
 *    very spawn, not from some later restart. This is the enforcement point.
 * 2. **The lock itself is write-protected** ({@link skillsLockDenyRules}).
 *    Without that, the re-hash was a chain an agent could break at its last
 *    link: edit the plugin, then rewrite the `sha256` in the lock to match.
 *
 * The tool-level rules (`Write`, `Edit`, `NotebookEdit`) remain the cheap,
 * reliable half of the layered defence; the `Bash` patterns are the best-effort
 * half. Neither is trusted on its own.
 */
export function pluginWriteDenyRules(agentDir: string): string[] {
  const plugins = `${agentDir}/plugins`;
  return [
    `Write(${plugins}/**)`,
    `Edit(${plugins}/**)`,
    `NotebookEdit(${plugins}/**)`,
    `Bash(*rm *${plugins}*)`,
    `Bash(*mv *${plugins}*)`,
    `Bash(*cp *${plugins}*)`,
    `Bash(*ln *${plugins}*)`,
    `Bash(*tee *${plugins}*)`,
    `Bash(*dd *${plugins}*)`,
    `Bash(*chmod *${plugins}*)`,
    `Bash(*sed -i*${plugins}*)`,
    `Bash(*truncate *${plugins}*)`,
    `Bash(*>*${plugins}*)`,
    // Inline-code forms only (`-c` / `-e`): denying `python *plugins*` outright
    // would also deny RUNNING a skill's own `scripts/*.py`, which is the whole
    // point of shipping one.
    `Bash(*python -c*${plugins}*)`,
    `Bash(*python3 -c*${plugins}*)`,
    `Bash(*node -e*${plugins}*)`,
    `Bash(*perl -e*${plugins}*)`,
    `Bash(*ruby -e*${plugins}*)`,
  ];
}

/**
 * Non-negotiable WRITE deny on `<agentDir>/skills.lock.json` (phase 4 review,
 * blocker 1).
 *
 * The lock is the reference every integrity check compares against: it holds
 * the `sha256` of each built plugin tree, and `SkillAcquirer` re-hashes the
 * installed plugins against it before EVERY spawn. Leaving it writable made
 * that a three-link chain an agent could break at the third link — edit a
 * plugin, then rewrite its recorded hash, and the verification passes on a
 * tampered tree. {@link pluginWriteDenyRules} closed the first link; this
 * closes the last one.
 *
 * ## Why the lock stays in `<agentDir>/` rather than moving into `state/`
 *
 * Moving it was the reviewer's preferred option, on the premise that `state/`
 * is "already protected". It was not: {@link protectedDenyRules} only denied
 * `Read` and `Bash` there, never `Write`/`Edit`/`NotebookEdit`, so the move
 * would have bought no write protection at all. The migration also touches the
 * documented on-disk contract (`docs/RUNBOOK.md`, the e2e suites, every
 * operator who has run `cat ~/.aziz/agents/<x>/skills.lock.json`).
 *
 * So both halves were done the other way round: `state/` gained the missing
 * write denies (see {@link protectedDenyRules}), and the lock — which stays
 * where it is documented to be — gained its own explicit ones here.
 *
 * `Read` is deliberately NOT denied: the lock is an inventory, not a secret,
 * and an agent that can see what it has installed is easier to debug. The
 * `Bash` rule is path-mention-shaped rather than verb-shaped: unlike
 * `plugins/`, there is no legitimate command an agent runs that names its own
 * lock file, so the broad form costs nothing.
 */
export function skillsLockDenyRules(agentDir: string): string[] {
  const lock = `${agentDir}/skills.lock.json`;
  return [
    `Write(${lock})`,
    `Edit(${lock})`,
    `NotebookEdit(${lock})`,
    `Bash(*${lock}*)`,
    `Bash(*skills.lock.json*)`,
  ];
}

/**
 * Deny rules protecting the shared `$AZIZ_HOME` from one agent (phase 3,
 * revision 2 §3).
 *
 * `protectedDenyRules` only covers the agent's *own* directory. Three things
 * next to it are just as dangerous and were not covered:
 *
 * - `company.sqlite` — the company OS itself. An agent that could write it
 *   would reassign its own tasks, raise its own budget and rewrite the org
 *   chart, straight past `Company`'s actor checks (revision 2 §2).
 * - `azizd-audit.ndjson` / `azizd-hmac.key` (and anything else `azizd-*`) —
 *   the daemon's audit trail and the key that signs it. Reading the key
 *   makes the chain forgeable.
 * - `$AZIZ_HOME/agents/**` *except this agent's own directory* — every other
 *   agent's vault, age identity and journal. There is no "all but one" glob,
 *   so this is expressed as a deny on the siblings, enumerated by the caller.
 *
 * The `Read(...*)` variants cover SQLite's `-wal` / `-shm` companions, which
 * hold data the main file has not checkpointed yet.
 *
 * @param azizHome - `$AZIZ_HOME`.
 */
export function azizHomeDenyRules(azizHome: string): string[] {
  /** Every verb, for one path glob directly under `$AZIZ_HOME`. */
  const seal = (relative: string): string[] => [
    `Read(${azizHome}/${relative})`,
    `Write(${azizHome}/${relative})`,
    `Edit(${azizHome}/${relative})`,
    `NotebookEdit(${azizHome}/${relative})`,
    `Bash(*${azizHome}/${relative}*)`,
  ];
  return [
    ...seal('company.sqlite*'),
    ...seal('azizd-*'),
    // Closed on 2026-09-09 with C1/H6. `$AZIZ_HOME` is NOT "~/.aziz minus the
    // agents directory" by accident: everything below is either an
    // authorization database, a signing key or another agent's business, and
    // none of it was covered before. A blanket `Read(<home>/**)` was rejected
    // on purpose — the agent's own workspace lives at
    // `<home>/agents/<name>/workspace`, and denying it would deny the job.
    // The agent's own directory keeps its narrower, existing treatment
    // (`protectedDenyRules`), and its peers keep theirs
    // (`foreignAgentDenyRules`).
    //
    // `dashboard.token` is the root (implicitly admin) bearer token;
    // `users.json` IS the authorization database; `*-hmac.key` signs the audit
    // trails, and reading one makes the chain forgeable; the `*audit.ndjson`
    // files are the only account of what the fleet did; `memory/team.sqlite`
    // is read by every agent at the start of every session (maximum fan-out
    // injection channel); the workflow files carry other agents' prompts,
    // notify addresses and approval targets.
    ...seal('dashboard.token*'),
    ...seal('users.json*'),
    ...seal('config.json*'),
    ...seal('*-hmac.key'),
    ...seal('*audit.ndjson*'),
    ...seal('alerts.ndjson*'),
    ...seal('memory/**'),
    ...seal('workflows/**'),
    ...seal('workflows.sqlite*'),
    ...seal('workflows-approvals.json*'),
  ];
}

/**
 * Deny rules keeping the model away from its OWN environment block
 * (threat model C1).
 *
 * **These rules no longer protect anything that is there.** They were written
 * when the `claude` child really did run with `CLAUDE_CODE_OAUTH_TOKEN` and
 * `GITHUB_TOKEN`/`GH_TOKEN` in its environment; every `Bash` call inherited
 * them and `env` printed them in one line. Since the token-descriptor lot the
 * environment carries no credential at all: the subscription token arrives on
 * a pipe (`token-broker.ts`) and the GitHub token lives in the agent's own
 * `state/gh/hosts.yml` at 0600 (`github-identity.ts`).
 *
 * They are KEPT, on purpose, as defence in depth — and the distinction matters
 * when reading them:
 *
 * - what closes the vector is that there is nothing to read; that is a
 *   property of the spawn, proved by `token-fd.test.ts` (the constructed
 *   environment) and by a real `claude` turn whose `env` output is searched
 *   for the token;
 * - what these rules do is refuse the ATTEMPT, which keeps an exfiltration
 *   attempt visible in the journal (`policy.violation.detected`) instead of
 *   silent, and keeps the guard standing if a future change ever puts a secret
 *   back in the block.
 *
 * Removing them would trade an audit signal for nothing.
 *
 * The patterns are deliberately narrow rather than `Bash(*env*)`: that
 * spelling also denies `venv`, `environment`, `NODE_ENV`, `.env.example` and
 * a hundred legitimate command lines, and a guard that fires on ordinary work
 * gets widened back out by the first operator it annoys.
 *
 * - `env` / `printenv` are matched as a COMMAND, at the start of a segment or
 *   right after a word boundary, never as a substring of a longer word.
 * - the token names are matched as substrings, because that is exactly the
 *   shape of an exfiltration (`curl -d "$GITHUB_TOKEN" …`, `echo
 *   $CLAUDE_CODE_OAUTH_TOKEN`) and no legitimate command needs to spell them.
 * - `process.env` covers the inline-interpreter form (`node -e
 *   'console.log(process.env)'`), which no allowlisted prefix reaches anyway
 *   but which must not become reachable by a future widening of `auto`.
 * - `/proc/<pid>/environ` is the same read by another door.
 *
 * This is a bounded guard and it says so: a shell is not a grammar a list can
 * close. What is load-bearing is the *pairing* with a narrow `auto` allowlist
 * in the templates — anything not named there already needs a human.
 *
 * Accepted cost: an agent working on AZIZ's OWN source cannot `grep -rn
 * GITHUB_TOKEN packages/` any more. That is a real annoyance and it is the
 * right side of the trade — the same string in a command line is how the token
 * leaves the machine, and the tool-level `Grep` (which carries a pattern, not
 * a command line) is unaffected.
 */
export function secretEnvDenyRules(): string[] {
  return [
    'Bash(env)',
    'Bash(env *)',
    'Bash(* env)',
    'Bash(* env *)',
    'Bash(*/usr/bin/env)',
    'Bash(*/usr/bin/env *)',
    'Bash(printenv*)',
    'Bash(* printenv*)',
    'Bash(*declare -x*)',
    'Bash(*CLAUDE_CODE_OAUTH_TOKEN*)',
    'Bash(*ANTHROPIC_API_KEY*)',
    'Bash(*ANTHROPIC_AUTH_TOKEN*)',
    'Bash(*GITHUB_TOKEN*)',
    'Bash(*GH_TOKEN*)',
    'Bash(*AZIZ_HOST_TOKEN*)',
    'Bash(*JOURNAL_HMAC_KEY*)',
    'Bash(*process.env*)',
    'Bash(*os.environ*)',
    'Bash(*/proc/self/environ*)',
    'Bash(*/proc/*/environ*)',
  ];
}

/**
 * Deny rules on the debuggers, i.e. on the ONE vector the token descriptor
 * does not close (plan §2.4, "non fermé", point 1).
 *
 * The subscription token still lives in the heap of the `claude` process, and
 * the model's `Bash` runs under the same uid, as a descendant of that very
 * process. `lldb -p <ppid>` (macOS), `gdb -p` / `cat /proc/<pid>/mem` (Linux,
 * depending on `ptrace_scope`) and `dtrace` are therefore theoretically
 * possible. The cost to the attacker is high and the act is loud, and these
 * rules make it louder still — a denied `lldb` is a line in the journal.
 *
 * They are honest about what they are: a textual guard on a command line, the
 * same class as everything else here (H8). The real closure of the memory
 * vector is one uid — or one container — per agent, which is phase 7 (decision
 * D3 of the plan). Nothing in this list should be read as closing it.
 *
 * `/proc/*&#47;mem` only: `process.memoryUsage` and friends report SIZES, never
 * content, and denying them would cost legitimate work for no security.
 */
export function debuggerDenyRules(): string[] {
  return [
    'Bash(lldb*)',
    'Bash(* lldb*)',
    'Bash(gdb*)',
    'Bash(* gdb*)',
    'Bash(dtrace*)',
    'Bash(* dtrace*)',
    'Bash(*/proc/self/mem*)',
    'Bash(*/proc/*/mem*)',
  ];
}

/**
 * Deny rules covering the OPERATOR's credentials, which sit in the agent's
 * `HOME` (threat model H6).
 *
 * `claude-cli-backend.ts` hands the child the operator's real `HOME` — a known
 * gap, but a wider one than was documented: `protectedDenyRules` covers the
 * agent's own directory, `azizHomeDenyRules` the shared state, and
 * `foreignAgentDenyRules` the peers, while `~/.ssh`, `~/.config/gh`, `~/.aws`
 * and `~/.netrc` were covered by nothing at all. `~/.config/gh/hosts.yml`
 * holds the operator's PERSONAL GitHub token, whose scope dwarfs the one-hour
 * installation token the product mints.
 *
 * Both spellings are emitted: the literal `~/…` (what an agent types) and the
 * expanded `<home>/…` (what a `Read` tool call carries as `file_path`). The
 * `Bash` forms are substring-shaped because a command line is matched whole.
 *
 * @param home The child's `HOME`. Defaults to this process's, which is what
 * the backend passes down.
 */
export function machineCredentialDenyRules(home: string = homedir()): string[] {
  const dirs = ['.ssh', '.config/gh', '.aws', '.gnupg', '.docker'];
  const files = ['.netrc', '.npmrc', '.pypirc', '.git-credentials'];
  const rules: string[] = [];
  for (const dir of dirs) {
    rules.push(`Read(~/${dir}/**)`, `Read(${home}/${dir}/**)`);
    rules.push(`Bash(*~/${dir}*)`, `Bash(*${home}/${dir}*)`);
  }
  for (const file of files) {
    rules.push(`Read(~/${file})`, `Read(${home}/${file})`);
    rules.push(`Bash(*~/${file}*)`, `Bash(*${home}/${file}*)`);
  }
  // A path typed relative to `$HOME`, or reached through a variable, keeps the
  // directory name; these catch `cat .ssh/id_ed25519` from the home itself.
  rules.push('Bash(*/.ssh/*)', 'Bash(*/.config/gh*)', 'Bash(*/.aws/*)', 'Bash(*/.netrc*)');
  return rules;
}

/**
 * Deny rules keeping one agent out of ANOTHER agent's directory
 * (`$AZIZ_HOME/agents/<other>`), revision 2 §3.
 *
 * Broader than {@link protectedDenyRules}, which protects the *secrets* of
 * the agent's own directory while leaving its workspace usable: nothing in a
 * colleague's directory — workspace included — is any of this agent's
 * business.
 */
export function foreignAgentDenyRules(agentDir: string): string[] {
  return [
    `Read(${agentDir}/**)`,
    `Write(${agentDir}/**)`,
    `Edit(${agentDir}/**)`,
    `Bash(*${agentDir}*)`,
  ];
}

/**
 * The governance subcommands of the `aziz` CLI, denied unconditionally.
 *
 * `aziz` is a **human** tool. Its company commands run as
 * `{ kind: 'human' }` by construction (`humanActor()` in
 * `packages/cli/src/company-store.ts`), which is exactly what
 * `Company.authorize` lets through unchecked: creating goals, reassigning
 * tasks, raising budgets, rewriting `agent.yaml`, rolling config back,
 * connecting accounts. Every one of those is a decision revision 2 §2 reserves
 * for a human, and every one of them is reachable from a single approved
 * `Bash` call if nothing stops it.
 *
 * These patterns are substring-shaped (`*…*`) because a command line is
 * matched as a whole, so `cd /tmp && aziz task assign … ` matches too.
 *
 * This is a *narrow* guard and it is honest about being one: it names the
 * governance verbs, not the binary, because denying `aziz` outright (or
 * `Bash(*aziz *)`) would also deny `aziz status` and `aziz logs` — legitimate
 * things for an agent to run — while still being trivially bypassable by any
 * agent that can write and execute a script. The real boundary is the
 * container mode (phase 2), where the `aziz` binary does not exist in the
 * image at all. See `docs/SECURITY.md`, "Périmètre de confiance du poste
 * opérateur".
 */
export function azizCliDenyRules(): string[] {
  return [
    'Bash(*aziz task*)',
    'Bash(*aziz goal*)',
    'Bash(*aziz project*)',
    'Bash(*aziz member*)',
    'Bash(*aziz budget*)',
    'Bash(*aziz revise*)',
    'Bash(*aziz rollback*)',
    'Bash(*aziz connect*)',
    'Bash(*aziz approvals*)',
  ];
}

/**
 * Merge {@link protectedDenyRules} for every protected directory into a rule
 * set, plus the always-on {@link azizCliDenyRules}. Used both for the
 * generated CLI settings and for the host-side policy, so the two layers
 * evaluate exactly the same rules.
 *
 * {@link secretEnvDenyRules} and {@link machineCredentialDenyRules} are merged
 * in unconditionally: they depend on nothing a caller could get wrong, and a
 * caller that forgot them would silently reopen C1/H6.
 *
 * @param extraDeny - Additional non-negotiable deny rules (see
 * {@link azizHomeDenyRules}). They are appended verbatim.
 */
export function withProtectedPaths(
  rules: PolicyRules,
  protectedPaths: readonly string[],
  extraDeny: readonly string[] = [],
): PolicyRules {
  return {
    auto: rules.auto,
    ask: rules.ask,
    deny: [
      ...rules.deny,
      ...protectedPaths.flatMap((path) => protectedDenyRules(path)),
      ...protectedPaths.flatMap((path) => pluginWriteDenyRules(path)),
      ...protectedPaths.flatMap((path) => skillsLockDenyRules(path)),
      ...azizCliDenyRules(),
      // C1 / H6: never negotiable, never argument-dependent, so they are
      // merged here rather than passed by every caller.
      ...secretEnvDenyRules(),
      ...machineCredentialDenyRules(),
      // The memory vector the descriptor does NOT close: loud, expensive, and
      // now refused by name. Merged here for the same reason as the two above.
      ...debuggerDenyRules(),
      ...extraDeny,
    ],
  };
}

/** The subset of Claude Code's settings file that AZIZ generates. */
export interface ClaudeSettings {
  permissions: {
    allow: string[];
    ask: string[];
    deny: string[];
    /** Always `'default'`: unmatched calls prompt, they never auto-run. */
    defaultMode: 'default';
  };
}

/** Thrown when a rule set cannot be translated into safe CLI settings. */
export class ClaudeSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeSettingsError';
  }
}

/** Remove duplicates while preserving the authored order. */
function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Build the settings object handed to `claude --settings`.
 *
 * @param rules - The agent's three policy tiers, verbatim from `agent.yaml`.
 * @param protectedPaths - Agent directories whose secrets the agent must
 * never read. Each contributes {@link protectedDenyRules} to `deny`; these
 * are absolute and cannot be disabled from `agent.yaml`.
 * @returns A settings object with `mcp__aziz__*` allowed and
 * `defaultMode: 'default'`.
 * @throws {PolicyRuleError} when any rule in any tier is malformed — the same
 * fail-loud behaviour as the host-side engine, raised before spawning the CLI.
 * @throws {ClaudeSettingsError} when a `deny` rule would block AZIZ's own MCP
 * namespace. Claude Code's `deny` outranks `allow`, so such a rule would
 * silently sever the approval bridge and make every `ask` unanswerable.
 */
export function buildClaudeSettings(
  rules: PolicyRules,
  protectedPaths: readonly string[] = [],
  extraDeny: readonly string[] = [],
): ClaudeSettings {
  assertNoForbiddenSettingKeys(rules, 'agent policy');
  const merged = withProtectedPaths(rules, protectedPaths, extraDeny);
  // Also validates every rule of every tier (throws PolicyRuleError).
  const azizDecision = evaluatePolicy(merged, AZIZ_APPROVE_TOOL);
  if (azizDecision.decision === 'deny') {
    throw new ClaudeSettingsError(
      `deny rule ${JSON.stringify(azizDecision.rule)} blocks AZIZ's own MCP namespace ` +
        `(${AZIZ_MCP_ALLOW_PATTERN}); approvals would be unanswerable`,
    );
  }

  const allow = dedupe(merged.auto);
  if (!allow.includes(AZIZ_MCP_ALLOW_PATTERN)) {
    allow.push(AZIZ_MCP_ALLOW_PATTERN);
  }

  return {
    permissions: {
      allow,
      ask: dedupe(merged.ask),
      deny: dedupe(merged.deny),
      defaultMode: 'default',
    },
  };
}

/**
 * Fail-closed guard: refuse any CLI argument that mentions a forbidden flag.
 *
 * Matching is by substring so that a flag smuggled inside a joined argument
 * (`--settings=...--bare`) is caught as well.
 *
 * @throws {ClaudeSettingsError} on the first offending value.
 */
export function assertNoForbiddenFlags(values: readonly string[], context: string): void {
  for (const value of values) {
    for (const flag of FORBIDDEN_FLAGS) {
      if (value.includes(flag)) {
        throw new ClaudeSettingsError(`${context} contains the forbidden flag ${flag}`);
      }
    }
    // The argument vector carries `--settings <inline json>`, so the same
    // substring sweep catches an `apiKeyHelper` smuggled inside it.
    for (const key of FORBIDDEN_SETTING_KEYS) {
      if (value.includes(key)) {
        throw new ClaudeSettingsError(`${context} contains the forbidden setting key ${key}`);
      }
    }
  }
}

/**
 * Fail-closed guard on a settings OBJECT: refuse any {@link FORBIDDEN_SETTING_KEYS}
 * anywhere in it, at any depth.
 *
 * Recursive rather than top-level-only: Claude Code merges nested settings
 * documents, and a key buried under an object is still a key the CLI reads.
 *
 * @throws {ClaudeSettingsError} on the first offending key.
 */
export function assertNoForbiddenSettingKeys(value: unknown, context: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenSettingKeys(item, context);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    for (const forbidden of FORBIDDEN_SETTING_KEYS) {
      if (key === forbidden) {
        throw new ClaudeSettingsError(`${context} contains the forbidden setting key ${forbidden}`);
      }
    }
    assertNoForbiddenSettingKeys(child, context);
  }
}
