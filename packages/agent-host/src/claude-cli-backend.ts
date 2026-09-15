/**
 * {@link ExecutionBackend} driving the real `claude` CLI in headless mode
 * (ADR-0003 rev. 2). Subscription authentication only: the child process gets a
 * minimal environment with an agent-private `CLAUDE_CONFIG_DIR`, and
 * `ANTHROPIC_API_KEY` is never propagated even when the host has one.
 *
 * Invocation shape, verified against CLI 2.1.261:
 *
 * ```
 * claude -p --output-format stream-json --verbose --input-format text \
 *   --session-id <uuid> | --resume <uuid> \
 *   --settings <inline json> --setting-sources '' --permission-mode default \
 *   [--strict-mcp-config --mcp-config <path to a 0600 json file>] \
 *   [--permission-prompt-tool <tool>] [--max-turns n] [--max-budget-usd n] \
 *   [--model <model>] [--append-system-prompt <text>]
 * ```
 *
 * Notes on the flags, all checked empirically because several are absent from
 * `claude --help`:
 *
 * - `--verbose` is mandatory: without it the CLI refuses
 *   `--output-format=stream-json` under `--print`.
 * - `--setting-sources ''` (the empty list) is accepted and is the most
 *   restrictive value: a real run with it loads no user/project/local settings,
 *   no hooks and no MCP server, so a workspace the agent itself writes to
 *   cannot widen its own permissions through `.claude/settings.local.json`.
 * - `--permission-mode default` is accepted although `default` is not listed in
 *   the help's choices; the `system/init` line reports `permissionMode:
 *   "default"` back.
 * - `--permission-prompt-tool` and `--max-turns` are accepted but hidden from
 *   the help, hence the host's start-up smoke test.
 *
 * The event stream is observability only. Approvals travel out-of-band through
 * the MCP `aziz_approve` tool and the host socket; nothing here enforces
 * policy.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  buildConsoleLine,
  SessionConsoleWriter,
  type ConsoleLine,
  type ExecutionBackend,
  type ExecutionEvent,
  type ExecutionTask,
} from '@aziz/core';
import { inputPreview } from './approval-gate.js';
import { assertNoForbiddenFlags, assertNoForbiddenSettingKeys } from './claude-settings.js';
import {
  claudeTokenFdEnv,
  CLAUDE_TOKEN_FD,
  CLAUDE_TOKEN_FD_ENV,
  CLAUDE_TOKEN_STDIO,
  pipedChild,
  serveClaudeToken,
  type ClaudeTokenDelivery,
} from './token-broker.js';

/** Model name per requested tier, used to resolve `task.tier` into `--model`. */
export type ModelTierMap = Partial<Record<ExecutionTask['tier'], string>>;

export interface ClaudeCliBackendOptions {
  /** Binary to spawn. Defaults to `claude` (resolved through PATH). */
  claudeBinary?: string | undefined;
  /**
   * `CLAUDE_CONFIG_DIR` of the agent — where its subscription login lives.
   * `''` leaves the variable unset, so the child uses the host user's own
   * login (see {@link buildChildEnv}).
   */
  configDir: string;
  /** Default working directory, used when a task carries none. */
  cwd: string;
  /** Settings object, serialized inline into `--settings`. */
  settings: object;
  /**
   * Path to a JSON file describing the MCP servers; when present,
   * `--strict-mcp-config --mcp-config <path>`.
   *
   * A path, never inline JSON: that configuration carries the host session
   * token, and every argument vector on the machine is world-readable through
   * `ps` — including to the agent's own `Bash` tool. The file must live in the
   * agent's 0700 state directory and be 0600 (see `AgentRuntime`).
   */
  mcpConfigPath?: string | undefined;
  /** Tool answering permission prompts, e.g. `mcp__aziz__aziz_approve`. */
  permissionPromptTool?: string | undefined;
  /** A fixed model, or one model per tier. Omitted entirely when unset. */
  model?: string | ModelTierMap | undefined;
  /**
   * Value of `--setting-sources`. Defaults to `''` (load nothing). Widen only
   * with a written reason: every source listed here can grant permissions.
   */
  settingSources?: string | undefined;
  /** Wall-clock budget for one run before it is interrupted. Default 10 min. */
  timeoutMs?: number | undefined;
  /** Delay between SIGINT and SIGKILL in {@link ClaudeCliBackend.interrupt}. */
  killGraceMs?: number | undefined;
  /**
   * Consulted on every watchdog tick; while it returns true, the run-timeout
   * countdown is SUSPENDED (elapsed wait time is not charged against
   * `timeoutMs`) and resumes with whatever budget remained once it returns
   * false again.
   *
   * This is how a session blocked on `HostApprovalGate.pending()` (waiting on
   * a human, `policy.ask_timeout` can be up to 30 min) survives a much
   * shorter `timeoutMs` (default 10 min): the wait for a human answer must
   * never be mistaken for a stuck run. Pass
   * `() => hostApprovalGate.hasPending()` from the caller that owns the gate.
   */
  isPaused?: (() => boolean) | undefined;
  /**
   * Watchdog polling interval used to evaluate {@link isPaused}. Default
   * 250 ms; only ever widened in tests that want fewer ticks to reason about.
   */
  timeoutTickMs?: number | undefined;
  /**
   * Plugin directories to load for this run, one `--plugin-dir` each
   * (phase 4, revision 2 §1).
   *
   * This is how an acquired skill reaches a session: `--setting-sources ''`
   * deliberately loads nothing, `CLAUDE_CONFIG_DIR/skills` included (measured
   * on CLI 2.1.261: 13 skills with the empty source list against 104 without
   * it), so `--plugin-dir` is the only loading path left under lockdown.
   *
   * Every path here MUST be a plugin the host built itself
   * (`buildSkillPlugin`). A plugin directory can carry `hooks/hooks.json`, and
   * a plugin hook executes shell OUTSIDE the permission engine — passing a
   * third-party clone straight to this option would hand the agent an
   * unpoliced execution channel. The runtime therefore only ever passes
   * directories under `<agentDir>/plugins` whose hash matches
   * `skills.lock.json`.
   */
  pluginDirs?: readonly string[] | undefined;
  /**
   * Directory receiving one `<sessionId>.ndjson` console file per run (lot
   * « Console temps réel »), in practice `<agentDir>/state/console`. Unset
   * means no console is recorded, which is what every non-interactive caller
   * (the ambient judge's one-shot fast pass, say) wants.
   *
   * This is the ONLY place the readable half of a session is written down.
   * The journal records `session.text` as a LENGTH and `tool.call` as a name
   * plus input KEYS -- deliberately, since it is permanent and hash-chained --
   * so an operator watching an agent work has nothing to read there. See
   * `@aziz/core`'s `console-log.ts` for the retention and redaction contract.
   */
  consoleDir?: string | undefined;
}

const DEFAULT_BINARY = 'claude';
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 5000;
const DEFAULT_TIMEOUT_TICK_MS = 250;
/** Keep the tail of stderr for error messages without unbounded growth. */
const MAX_STDERR_CHARS = 4000;

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/**
 * Variables that must never reach the child by name, whatever a caller passes
 * in `extraEnv` (threat model C1, and B4 before it).
 *
 * Two families, for two different reasons.
 *
 * **`ANTHROPIC_*`** — any of them moves the CLI off the subscription and onto
 * API billing, which this project forbids. The rule is the WHOLE prefix, not
 * the one name: blocking `ANTHROPIC_API_KEY` alone stopped the variable
 * everyone remembers and none of its siblings (`ANTHROPIC_AUTH_TOKEN` and
 * `ANTHROPIC_BASE_URL` reroute the CLI just as effectively — the second one
 * silently, to a third-party endpoint).
 *
 * **The four names below** — added with the token-descriptor lot:
 *
 * - `CLAUDE_CODE_OAUTH_TOKEN` is the C1 vector itself. It used to be put here
 *   deliberately; it is now delivered on a pipe (`token-broker.ts`), and the
 *   name is refused so no caller can quietly restore the fallback. There is no
 *   automatic fallback, by design: a fallback is the hole, available on
 *   request.
 * - `CLAUDE_CODE_REMOTE` makes the CLI PERSIST the descriptor-borne token to
 *   `~/.claude/remote/.oauth_token`. Setting it would undo the whole lot by
 *   writing the secret to a file the model can read.
 * - `CLAUDE_BG_AUTH_SNAPSHOT_PATH` is the Windows fallback of the same
 *   mechanism: a 0600 file holding the token. Same reason.
 * - `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` is set by {@link ClaudeCliBackend}
 *   itself, at the one place that also opens the pipe. A caller setting it
 *   through `extraEnv` would point the CLI at a descriptor nobody feeds — or
 *   at one it should not read.
 *
 * The allow-list construction in {@link buildChildEnv} already prevents
 * INHERITING any of these; this closes the door a caller could open on purpose.
 */
export function isForbiddenChildEnv(key: string): boolean {
  const upper = key.toUpperCase();
  return upper.startsWith('ANTHROPIC_') || FORBIDDEN_CHILD_ENV.has(upper);
}

/** Exact variable names {@link isForbiddenChildEnv} refuses, upper-cased. */
export const FORBIDDEN_CHILD_ENV: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_REMOTE',
  'CLAUDE_BG_AUTH_SNAPSHOT_PATH',
  CLAUDE_TOKEN_FD_ENV,
]);

/** Thrown when {@link buildChildEnv} is handed a forbidden variable. */
export class ForbiddenChildEnvError extends Error {
  constructor(key: string) {
    super(`variable interdite dans l'environnement enfant : ${key}`);
    this.name = 'ForbiddenChildEnvError';
  }
}

/**
 * Build the child's environment: PATH, HOME, USER and CLAUDE_CONFIG_DIR,
 * plus whatever per-run secrets the caller injects, and nothing else.
 * Inheriting `process.env` would leak an `ANTHROPIC_API_KEY` and
 * switch the CLI to API billing, which this project forbids.
 *
 * `USER` is not cosmetic: it is required for the subscription login to be
 * found. Measured on macOS with CLI 2.1.261, `env -i PATH=… HOME=… claude -p`
 * answers "Not logged in · Please run /login", and adding `USER` alone fixes
 * it (the OAuth credentials live in the login keychain). `LOGNAME`, `SHELL` and
 * `TMPDIR` make no difference and are therefore not passed.
 *
 * An empty `configDir` leaves `CLAUDE_CONFIG_DIR` unset. That is not the same
 * as setting it to `~/.claude`: on macOS the CLI namespaces its keychain entry
 * by config dir (`Claude Code-credentials` by default, `…-<hash>` as soon as
 * the variable is set, even to the default path), so an explicit value means
 * "this agent has its own login" and requires its own `claude auth`. Per-agent
 * config dirs are the production shape; the empty value exists so a run can
 * deliberately use the host user's own subscription login.
 *
 * Contract: `ANTHROPIC_API_KEY` never reaches the child. The allow-list above
 * builds the environment literally, and `extraEnv` — the one door through
 * which a caller *can* merge variables in — is filtered through
 * {@link isForbiddenChildEnv} before anything is copied, then the sweep below
 * closes the case a second time. The rule covers the whole `ANTHROPIC_`
 * prefix, not just the API key (threat model B4).
 *
 * Contract, second half: **no GitHub identity is ever inherited**. The
 * environment is built literally from four names, so `GH_TOKEN`,
 * `GITHUB_TOKEN`, `GH_CONFIG_DIR` and `GIT_CONFIG_*` present in `source`
 * simply do not exist for the child (`github-identity.ts`'s
 * `MACHINE_GITHUB_ENV` names them, and the tests assert it). What the child
 * DOES get is what the runtime puts
 * in `extraEnv`: the agent's own token from its vault, its own
 * `GH_CONFIG_DIR` and its own `GIT_CONFIG_GLOBAL` (see `github-identity.ts`).
 * `HOME` is still passed — Claude Code needs it — which is exactly why those
 * two variables have to be set: without them `git` and `gh` would read the
 * operator's `~/.gitconfig` and `~/.config/gh/hosts.yml`.
 *
 * Contract, third half — **and this one is new**: `extraEnv` is no longer a
 * secret channel at all. It used to carry the agent's `GITHUB_TOKEN`/`GH_TOKEN`
 * and its `CLAUDE_CODE_OAUTH_TOKEN`, which is precisely what made every `Bash`
 * call of the model a credential read (threat model C1). Since the
 * token-descriptor lot:
 *
 * - the Claude subscription token travels on a PIPE (`token-broker.ts`); the
 *   environment carries only the string `"3"`;
 * - the GitHub token is written to the agent's own `gh` configuration
 *   (`github-identity.ts`, `state/gh/hosts.yml` at 0600) and served to `git`
 *   by the credential helper; neither name is in the environment any more.
 *
 * So what an `env`, a `/proc/self/environ`, a `ps -E` or a `docker inspect`
 * yields is now PATH, HOME, USER, the config dirs and a descriptor number.
 * That is a closure, not a mitigation: there is nothing left to read. The
 * `deny` rules of `secretEnvDenyRules()` stay as defence in depth.
 *
 * @param configDir - The agent's private `CLAUDE_CONFIG_DIR`, or `''` to inherit.
 * @param source - Environment to read PATH/HOME/USER from; defaults to the host's.
 * @param extraEnv - Per-run variables to add (secrets included).
 * @throws {ForbiddenChildEnvError} When `extraEnv` carries a forbidden key.
 */
export function buildChildEnv(
  configDir: string,
  source: NodeJS.ProcessEnv = process.env,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: source['PATH'] ?? '',
    HOME: source['HOME'] ?? '',
    USER: source['USER'] ?? '',
  };
  if (configDir.length > 0) {
    env['CLAUDE_CONFIG_DIR'] = configDir;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (isForbiddenChildEnv(key)) {
      throw new ForbiddenChildEnvError(key);
    }
    env[key] = value;
  }
  // Second close on the same case: whatever route added a key, nothing under
  // the `ANTHROPIC_` prefix leaves this function.
  for (const key of Object.keys(env)) {
    if (isForbiddenChildEnv(key)) {
      delete env[key];
    }
  }
  return env;
}

// ---------------------------------------------------------------------------
// Argument construction
// ---------------------------------------------------------------------------

function resolveModel(
  model: string | ModelTierMap | undefined,
  tier: ExecutionTask['tier'],
): string | undefined {
  if (model === undefined) return undefined;
  return typeof model === 'string' ? model : model[tier];
}

/**
 * Build the full argument vector for one run.
 *
 * @param task - The task to run.
 * @param options - Backend configuration.
 * @param sessionId - Session UUID: created for a new run, or the one to resume.
 * @param resume - True when `sessionId` designates an existing session.
 */
export function buildClaudeArgs(
  task: ExecutionTask,
  options: ClaudeCliBackendOptions,
  sessionId: string,
  resume: boolean,
): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    // Mandatory: the CLI rejects stream-json under --print without it.
    '--verbose',
    '--input-format',
    'text',
    resume ? '--resume' : '--session-id',
    sessionId,
    '--settings',
    JSON.stringify(options.settings),
    '--setting-sources',
    options.settingSources ?? '',
    '--permission-mode',
    'default',
  ];

  if (options.mcpConfigPath !== undefined) {
    args.push('--strict-mcp-config', '--mcp-config', options.mcpConfigPath);
  }
  if (options.permissionPromptTool !== undefined) {
    args.push('--permission-prompt-tool', options.permissionPromptTool);
  }
  for (const dir of options.pluginDirs ?? []) {
    args.push('--plugin-dir', dir);
  }
  if (task.maxTurns !== undefined) {
    args.push('--max-turns', String(task.maxTurns));
  }
  if (task.budgetUsd !== undefined) {
    args.push('--max-budget-usd', String(task.budgetUsd));
  }

  const model = resolveModel(options.model, task.tier);
  if (model !== undefined) {
    args.push('--model', model);
  }
  if (task.systemPrompt !== undefined) {
    // Append rather than replace: the agent persona adds to the CLI's own
    // system prompt instead of discarding its tool documentation.
    args.push('--append-system-prompt', task.systemPrompt);
  }

  return args;
}

// ---------------------------------------------------------------------------
// stream-json parsing
// ---------------------------------------------------------------------------

interface AssistantContentBlock {
  type?: unknown;
  text?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
  /** A `tool_result`'s payload: a string, or the same `{type,text}` parts an assistant message uses. */
  content?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The readable text of a `tool_result` block.
 *
 * The CLI sends `content` either as a plain string or as the same array of
 * `{type:"text",text}` parts an assistant message uses (a `Read` of a file
 * arrives that way), so both shapes are flattened here. Anything else is
 * rendered as JSON rather than dropped: an operator watching a console is
 * better served by an odd-looking payload than by a silent gap.
 */
function toolResultText(block: AssistantContentBlock): string {
  const content: unknown = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        isRecord(part) && typeof part['text'] === 'string' ? part['text'] : JSON.stringify(part),
      )
      .join('\n');
  }
  return content === undefined ? '' : JSON.stringify(content);
}

function contentBlocks(payload: Record<string, unknown>): AssistantContentBlock[] {
  const message = payload['message'];
  if (!isRecord(message)) return [];
  const content = message['content'];
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord);
}

/**
 * Incremental parser for the CLI's `--output-format stream-json` output.
 *
 * Real line shapes observed on CLI 2.1.261 (one JSON object per line):
 *
 * - `{"type":"system","subtype":"init",...}` and other `system` lines (hooks),
 *   plus `{"type":"rate_limit_event",...}` — ignored.
 * - `{"type":"assistant","message":{"content":[{"type":"text","text":"pong"}]},...}`
 * - `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_…","name":"Bash","input":{…}}]},...}`
 * - `{"type":"user","message":{"content":[{"tool_use_id":"toolu_…","type":"tool_result","content":"pong","is_error":false}]},...}`
 * - `{"type":"result","subtype":"success","is_error":false,"session_id":"…","total_cost_usd":0.047,"num_turns":2,"result":"pong",…}`
 *
 * `tool_result` blocks carry no tool name, only `tool_use_id`, so the parser
 * remembers the id -> name mapping from the preceding `tool_use`.
 */
export class StreamJsonParser {
  private buffer = '';
  private readonly toolNames = new Map<string, string>();
  /** Lines that were not valid JSON. Ignored, but counted for the journal. */
  private skipped = 0;
  private sawResult = false;
  private readonly onConsole: ((line: ConsoleLine) => void) | undefined;

  /**
   * @param onConsole - Optional sink for the READABLE rendering of the same
   *   stream (lot « Console temps réel »). It is a second output rather than a
   *   richer `ExecutionEvent` because the two have opposite contracts: the
   *   event stream is what the permanent journal is built from and must stay
   *   content-free, while a console line is the content and is bounded,
   *   redacted and rotated instead. `tool_result` text, in particular, exists
   *   ONLY here -- `ExecutionEvent`'s `tool_result` deliberately carries no
   *   payload at all.
   */
  constructor(onConsole?: (line: ConsoleLine) => void) {
    this.onConsole = onConsole;
  }

  private console(
    kind: ConsoleLine['kind'],
    text: string,
    extra: { tool?: string | undefined; ok?: boolean | undefined } = {},
  ): void {
    this.onConsole?.(buildConsoleLine(kind, text, extra));
  }

  /** Number of non-JSON lines dropped so far. */
  get skippedLines(): number {
    return this.skipped;
  }

  /** True once a `type: "result"` line has been parsed. */
  get completed(): boolean {
    return this.sawResult;
  }

  /** Feed a stdout chunk; returns the events it completes. */
  push(chunk: string): ExecutionEvent[] {
    this.buffer += chunk;
    const events: ExecutionEvent[] = [];
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      events.push(...this.line(this.buffer.slice(0, newline)));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
    }
    return events;
  }

  /** Flush a trailing line that was not newline-terminated. */
  flush(): ExecutionEvent[] {
    const rest = this.buffer;
    this.buffer = '';
    return this.line(rest);
  }

  private line(raw: string): ExecutionEvent[] {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return [];

    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.skipped += 1;
      return [];
    }
    if (!isRecord(payload)) {
      this.skipped += 1;
      return [];
    }

    switch (payload['type']) {
      case 'assistant':
        return this.assistant(payload);
      case 'user':
        return this.user(payload);
      case 'result':
        return this.result(payload);
      default:
        return [];
    }
  }

  private assistant(payload: Record<string, unknown>): ExecutionEvent[] {
    const events: ExecutionEvent[] = [];
    for (const block of contentBlocks(payload)) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        events.push({ kind: 'text', text: block.text });
        this.console('text', block.text);
        continue;
      }
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        if (typeof block.id === 'string') this.toolNames.set(block.id, block.name);
        const input = isRecord(block.input) ? block.input : {};
        events.push({ kind: 'tool_use', tool: block.name, input });
        // `inputPreview`, not a bespoke rendering: the console shows an
        // operator the same redacted, bounded projection of a tool's
        // arguments that an approval already shows them, so the two surfaces
        // cannot disagree about what is safe to display.
        this.console('tool_use', inputPreview(input), { tool: block.name });
      }
    }
    return events;
  }

  private user(payload: Record<string, unknown>): ExecutionEvent[] {
    const events: ExecutionEvent[] = [];
    for (const block of contentBlocks(payload)) {
      if (block.type !== 'tool_result') continue;
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
      const tool = (id === undefined ? undefined : this.toolNames.get(id)) ?? 'unknown';
      const ok = block.is_error !== true;
      events.push({ kind: 'tool_result', tool, ok });
      this.console('tool_result', toolResultText(block), { tool, ok });
    }
    return events;
  }

  private result(payload: Record<string, unknown>): ExecutionEvent[] {
    this.sawResult = true;
    const events: ExecutionEvent[] = [];

    const subtype = typeof payload['subtype'] === 'string' ? payload['subtype'] : 'unknown';
    if (payload['is_error'] === true || subtype !== 'success') {
      const detail = typeof payload['result'] === 'string' ? `: ${payload['result']}` : '';
      const message = `claude run failed (${subtype})${detail}`;
      events.push({ kind: 'error', message });
      this.console('error', message);
    }

    // `done` is emitted even after an error so the caller always learns the
    // session id (needed to resume the thread) and what the run cost.
    events.push({
      kind: 'done',
      sessionId: typeof payload['session_id'] === 'string' ? payload['session_id'] : '',
      costUsd: typeof payload['total_cost_usd'] === 'number' ? payload['total_cost_usd'] : 0,
      turns: typeof payload['num_turns'] === 'number' ? payload['num_turns'] : 0,
    });
    return events;
  }
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export class ClaudeCliBackend implements ExecutionBackend {
  private readonly options: ClaudeCliBackendOptions;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly isPaused: () => boolean;
  private readonly timeoutTickMs: number;
  private readonly children = new Map<string, ChildProcessWithoutNullStreams>();

  constructor(options: ClaudeCliBackendOptions) {
    this.options = options;
    this.binary = options.claudeBinary ?? DEFAULT_BINARY;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.isPaused = options.isPaused ?? (() => false);
    this.timeoutTickMs = options.timeoutTickMs ?? DEFAULT_TIMEOUT_TICK_MS;
    assertNoForbiddenFlags(
      [this.binary, options.settingSources ?? '', options.permissionPromptTool ?? ''],
      'backend options',
    );
    // `apiKeyHelper` is the API-key path (plan §1.4: the same fake token is
    // rejected as "OAuth access token" by the descriptor and as "API key" by
    // the helper). A settings object carrying it would take the CLI off the
    // subscription, which this project forbids as absolutely as `--bare`.
    assertNoForbiddenSettingKeys(options.settings, 'backend settings');
  }

  /**
   * Run one task, streaming events as the CLI produces them.
   *
   * Resolves when the child process has exited and its output is fully parsed;
   * failures are reported as `error` events rather than rejections, except for
   * configuration errors (forbidden flag, leaked API key), which throw before
   * anything is spawned.
   *
   * @param extraEnv - Per-run environment for the child: the agent's isolation
   *   variables (`GH_CONFIG_DIR`, `GIT_CONFIG_*`) and, when the operator
   *   configured one, the OTel block. Deliberately a *run* argument rather
   *   than a constructor option: the values are recomputed each turn. It
   *   never reaches the argument vector — see {@link buildChildEnv} — and
   *   since the token-descriptor lot it carries **no credential at all**.
   * @param delivery - The Claude subscription token for this spawn, handed to
   *   the child on file descriptor 3 (`token-broker.ts`). Omitted for a child
   *   that authenticates through its own `CLAUDE_CONFIG_DIR` login.
   *   **Fail-closed**: if the token cannot be delivered, the child is killed,
   *   an `error` event is emitted and the run ends without a result. There is
   *   no fallback to `CLAUDE_CODE_OAUTH_TOKEN`.
   */
  async run(
    task: ExecutionTask,
    onEvent: (event: ExecutionEvent) => void,
    extraEnv: Record<string, string> = {},
    delivery?: ClaudeTokenDelivery,
  ): Promise<void> {
    const resume = task.sessionId !== undefined;
    const sessionId = task.sessionId ?? randomUUID();
    const args = buildClaudeArgs(task, this.options, sessionId, resume);
    assertNoForbiddenFlags([this.binary, ...args], 'claude CLI invocation');
    // The descriptor NUMBER is merged after `extraEnv` and outside it: the
    // variable is on `isForbiddenChildEnv`'s list precisely so that no caller
    // can set it, and this is the one place that both sets it and opens the
    // pipe it names.
    const env = buildChildEnv(this.options.configDir, process.env, extraEnv);
    if (delivery !== undefined) {
      Object.assign(env, claudeTokenFdEnv());
    }

    // Opened BEFORE the spawn so the very first line of the stream already has
    // somewhere to go; `null` (no `consoleDir`, or a state directory that
    // could not be prepared) simply means this run records no console.
    const consoleWriter =
      this.options.consoleDir === undefined
        ? null
        : await SessionConsoleWriter.open(this.options.consoleDir, sessionId);

    const child = pipedChild(
      spawn(this.binary, args, {
        cwd: task.cwd.length > 0 ? task.cwd : this.options.cwd,
        env,
        // Four pipes when a token is delivered, so `child.stdio[3]` is a PIPE on
        // the child's fd 3. A pipe and never a regular file: handed a file, the
        // CLI reads it non-destructively and keeps the variable, leaving the
        // secret readable for the whole session (plan §2.4, point 3).
        stdio: delivery === undefined ? ['pipe', 'pipe', 'pipe'] : CLAUDE_TOKEN_STDIO,
      }),
    );
    this.children.set(sessionId, child);

    // Immediately after the spawn, before anything is written on stdin: the
    // CLI consumes the descriptor during its own bootstrap, long before the
    // first tool of the model exists.
    let tokenFailure: string | null = null;
    if (delivery !== undefined) {
      try {
        await serveClaudeToken(child, delivery.token);
        await delivery.onServed?.({ ok: true });
      } catch (error) {
        tokenFailure = error instanceof Error ? error.message : String(error);
        await delivery.onServed?.({ ok: false, error: tokenFailure });
      }
    }

    // FAIL-CLOSED. The token could not be handed over, so this session cannot
    // be authenticated by the descriptor — and there is no second way in. The
    // child is killed rather than left to run: unauthenticated, it would
    // answer "Not logged in", which reads like a configuration mistake and
    // invites exactly the wrong fix (putting the secret back in the
    // environment). The `close` handler below then reports the run as failed,
    // as it does for any child that dies without a result.
    if (tokenFailure !== null) {
      const message = `claude token delivery failed (fd ${String(CLAUDE_TOKEN_FD)}): ${tokenFailure}`;
      onEvent({ kind: 'error', message });
      consoleWriter?.append(buildConsoleLine('error', message));
      child.kill('SIGKILL');
    }

    const parser = new StreamJsonParser(
      consoleWriter === null
        ? undefined
        : (line) => {
            consoleWriter.append(line);
          },
    );
    let stderr = '';

    const timer = this.startWatchdog(sessionId, onEvent);

    try {
      await new Promise<void>((resolve) => {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          for (const event of parser.push(chunk)) onEvent(event);
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
        });
        child.on('error', (error: Error) => {
          const message = `failed to spawn ${this.binary}: ${error.message}`;
          onEvent({ kind: 'error', message });
          consoleWriter?.append(buildConsoleLine('error', message));
          resolve();
        });
        child.on('close', (code: number | null) => {
          for (const event of parser.flush()) onEvent(event);
          if (!parser.completed) {
            // The stderr tail is the ONLY place a crash explains itself, and
            // it is exactly what an operator opens the console for. It goes
            // through `buildConsoleLine`, so the secret gate applies to it
            // like to everything else.
            const message = `claude exited with code ${String(code)} without a result${
              stderr.trim().length > 0 ? `: ${stderr.trim()}` : ''
            }`;
            onEvent({ kind: 'error', message });
            consoleWriter?.append(buildConsoleLine('error', message));
          }
          resolve();
        });

        child.stdin.on('error', () => {
          // The child may exit before the prompt is fully written (e.g. bad
          // flag). The close handler reports the real failure.
        });
        child.stdin.end(task.prompt);
      });
    } finally {
      timer.clear();
      this.children.delete(sessionId);
      // Appends are queued, not awaited, so `run` must not resolve before the
      // last one has landed: a caller that reads the console file straight
      // after the turn (the dashboard does, and so do the tests) would
      // otherwise race the final write.
      await consoleWriter?.flush();
    }
  }

  /**
   * Pausable run-timeout watchdog (DÉFAUT 1): a plain `setTimeout` cannot be
   * suspended, so the countdown is driven by a tick every {@link timeoutTickMs}
   * instead. Elapsed time is only charged against the budget on ticks where
   * {@link isPaused} answers false; a tick where it answers true is a no-op
   * except for the `timeout_paused` / `timeout_resumed` transition events,
   * which the caller journals as `session.timeout.paused` / `.resumed`.
   */
  private startWatchdog(
    sessionId: string,
    onEvent: (event: ExecutionEvent) => void,
  ): { clear: () => void } {
    let remainingMs = this.timeoutMs;
    let paused = false;
    let pausedSinceMs = 0;

    const interval = setInterval(() => {
      if (this.isPaused()) {
        if (!paused) {
          paused = true;
          pausedSinceMs = Date.now();
          onEvent({ kind: 'timeout_paused' });
        }
        return;
      }
      if (paused) {
        paused = false;
        onEvent({ kind: 'timeout_resumed', waitedMs: Date.now() - pausedSinceMs });
      }

      remainingMs -= this.timeoutTickMs;
      if (remainingMs <= 0) {
        onEvent({ kind: 'error', message: `run timed out after ${this.timeoutMs} ms` });
        void this.interrupt(sessionId);
        clearInterval(interval);
      }
    }, this.timeoutTickMs);
    // A watchdog must not, by itself, keep the process alive.
    interval.unref?.();

    return {
      clear: () => clearInterval(interval),
    };
  }

  /**
   * Interrupt a running session: SIGINT, then SIGKILL after the grace delay.
   * A session that is not running is a no-op.
   */
  /**
   * Interrupt every session this backend currently has running.
   *
   * The session id of a new run is minted by the CLI and only reported in its
   * `done` event, so a caller reacting to something seen mid-stream (a policy
   * violation, say) has no id to pass to {@link interrupt}. One backend
   * instance drives one run, so "all of them" is the run in question.
   */
  async interruptAll(): Promise<void> {
    await Promise.all([...this.children.keys()].map((id) => this.interrupt(id)));
  }

  async interrupt(sessionId: string): Promise<void> {
    const child = this.children.get(sessionId);
    if (child === undefined) return;
    child.kill('SIGINT');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, this.killGraceMs);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
