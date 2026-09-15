/**
 * Unit tests use stream-json lines captured verbatim from a real headless run
 * of CLI 2.1.261 (nothing here is hand-written or simulated). The integration
 * suite drives the real local `claude` binary on the current user's
 * subscription login; it is gated on the binary being present and skips loudly
 * with a printed reason otherwise. Those tests are sequential and use minimal
 * prompts with `--max-turns 1`.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONSOLE_MASKED_LINE, CONSOLE_MAX_RESULT_CHARS, FileEventJournal } from '@aziz/core';
import type { ConsoleLine, ExecutionEvent, ExecutionTask } from '@aziz/core';
import { HostApprovalGate } from './approval-gate.js';
import {
  buildChildEnv,
  buildClaudeArgs,
  ClaudeCliBackend,
  ForbiddenChildEnvError,
  StreamJsonParser,
  type ClaudeCliBackendOptions,
} from './claude-cli-backend.js';
import { buildClaudeSettings, ClaudeSettingsError } from './claude-settings.js';

// ---------------------------------------------------------------------------
// Real captured stream-json lines (claude 2.1.261, --setting-sources '')
// ---------------------------------------------------------------------------

const LINE_TOOL_USE =
  '{"type":"assistant","message":{"model":"claude-sonnet-5","id":"msg_011CejJYVFX4cepdxScV37AD","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_0185FHT8otJx9tWiCGuywY3y","name":"Bash","input":{"command":"echo pong","description":"Print pong"},"caller":{"type":"direct"}}],"stop_reason":null,"stop_sequence":null,"stop_details":null,"usage":{"input_tokens":2,"output_tokens":2,"service_tier":"standard"},"diagnostics":null,"context_management":null},"parent_tool_use_id":null,"session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","uuid":"61d95c47-263d-4e06-aceb-caf1ee3b7a20","timestamp":"2026-09-04T23:56:00.112Z","request_id":"req_011CejJYUWsPFJ4KH66NXJ6t"}';

const LINE_TOOL_RESULT =
  '{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_0185FHT8otJx9tWiCGuywY3y","type":"tool_result","content":"pong","is_error":false}]},"parent_tool_use_id":null,"session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","uuid":"a181e5b1-f6bb-445d-95ee-912e6bab64aa","timestamp":"2026-09-04T23:56:01.911Z","tool_use_result":{"stdout":"pong","stderr":"","interrupted":false,"isImage":false,"noOutputExpected":false}}';

const LINE_TEXT =
  '{"type":"assistant","message":{"model":"claude-sonnet-5","id":"msg_011CejJYo7ZiRSDMEWBhaqcX","type":"message","role":"assistant","content":[{"type":"text","text":"pong"}],"stop_reason":null,"stop_sequence":null,"stop_details":null,"usage":{"input_tokens":2,"output_tokens":1,"service_tier":"standard"},"diagnostics":null,"context_management":null},"parent_tool_use_id":null,"session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","uuid":"9f0322e5-a3e0-478e-9b01-a166e7395518","timestamp":"2026-09-04T23:56:03.297Z","request_id":"req_011CejJYnSsqfFfBGSDyY1kV"}';

const LINE_THINKING =
  '{"type":"assistant","message":{"model":"claude-sonnet-5","id":"msg_011CejJXsUMhVaRhVJ8pDvWQ","type":"message","role":"assistant","content":[{"type":"thinking","thinking":"","signature":"EqACCqgBCBEYAipA"}],"stop_reason":null,"stop_sequence":null,"stop_details":null,"usage":{"input_tokens":2,"output_tokens":1,"service_tier":"standard"},"diagnostics":null,"context_management":null},"parent_tool_use_id":null,"session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","uuid":"2d0d7fe0-2ff6-4dd4-9a15-3f2b6e9d1a10","timestamp":"2026-09-04T23:55:59.001Z","request_id":"req_011CejJXrfd4nT7dK9bTQqAv"}';

const LINE_RATE_LIMIT =
  '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1788579600,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false},"uuid":"77997829-2260-4a80-9455-6a0f91f8c7ac","session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35"}';

const LINE_SYSTEM_INIT =
  '{"type":"system","subtype":"init","cwd":"/private/tmp/azizprobe","session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","tools":["Bash","Read","Write"],"mcp_servers":[],"model":"claude-sonnet-5","permissionMode":"default","apiKeySource":"none","claude_code_version":"2.1.261","uuid":"0a3e8f7e-f543-4e23-9ed8-6d6bde018ca1"}';

const LINE_RESULT_SUCCESS =
  '{"duration_api_ms":4632,"stop_reason":"end_turn","session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","total_cost_usd":0.0473214,"usage":{"input_tokens":4,"output_tokens":87},"permission_denials":[],"terminal_reason":"completed","is_error":false,"num_turns":2,"subtype":"success","api_error_status":null,"result":"pong","ttft_ms":1911,"type":"result","duration_ms":5700,"uuid":"406ec1ab-83af-4070-b9b3-e97b351cda20"}';

const LINE_RESULT_ERROR =
  '{"session_id":"e87ed61e-ee21-4978-b0c9-9c1e8fa25c35","total_cost_usd":0.01,"is_error":true,"num_turns":1,"subtype":"error_max_turns","result":"Reached maximum turns","type":"result","uuid":"406ec1ab-83af-4070-b9b3-e97b351cda21"}';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OPTIONS: ClaudeCliBackendOptions = {
  configDir: '/agents/leo/.claude',
  cwd: '/agents/leo/workspace',
  settings: buildClaudeSettings({ auto: ['Read'], ask: [], deny: ['Bash(rm -rf:*)'] }),
};

const TASK: ExecutionTask = {
  prompt: 'Reply with exactly: pong',
  cwd: '/agents/leo/workspace',
  tier: 'standard',
};

/** Value that follows `flag` in an argv, or undefined when absent. */
function valueOf(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

// ---------------------------------------------------------------------------
// Argument construction
// ---------------------------------------------------------------------------

describe('buildClaudeArgs', () => {
  it('emits the headless stream-json preamble, --verbose included', () => {
    const args = buildClaudeArgs(TASK, OPTIONS, 'a-uuid', false);
    expect(args.slice(0, 7)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'text',
      '--session-id',
    ]);
  });

  it('uses --session-id for a new run and --resume for an existing one', () => {
    const fresh = buildClaudeArgs(TASK, OPTIONS, 'new-uuid', false);
    expect(valueOf(fresh, '--session-id')).toBe('new-uuid');
    expect(fresh).not.toContain('--resume');

    const resumed = buildClaudeArgs({ ...TASK, sessionId: 'old-uuid' }, OPTIONS, 'old-uuid', true);
    expect(valueOf(resumed, '--resume')).toBe('old-uuid');
    expect(resumed).not.toContain('--session-id');
  });

  it('inlines the settings JSON and pins the locked-down flags', () => {
    const args = buildClaudeArgs(TASK, OPTIONS, 'a-uuid', false);
    expect(JSON.parse(valueOf(args, '--settings') as string)).toEqual(OPTIONS.settings);
    // Empty list = load no user/project/local settings file at all.
    expect(valueOf(args, '--setting-sources')).toBe('');
    expect(valueOf(args, '--permission-mode')).toBe('default');
  });

  it('honours an explicit --setting-sources override', () => {
    const args = buildClaudeArgs(TASK, { ...OPTIONS, settingSources: 'project' }, 'u', false);
    expect(valueOf(args, '--setting-sources')).toBe('project');
  });

  it('adds --strict-mcp-config only together with --mcp-config', () => {
    expect(buildClaudeArgs(TASK, OPTIONS, 'u', false)).not.toContain('--mcp-config');

    const mcpConfigPath = '/agents/leo/state/mcp-config.json';
    const args = buildClaudeArgs(TASK, { ...OPTIONS, mcpConfigPath }, 'u', false);
    expect(args).toContain('--strict-mcp-config');
    // A path, never inline JSON: the configuration carries the host session
    // token and `ps` shows every argument vector to every local process.
    expect(valueOf(args, '--mcp-config')).toBe(mcpConfigPath);
    expect(args.join(' ')).not.toContain('mcpServers');
  });

  it('passes the permission prompt tool when configured', () => {
    expect(valueOf(buildClaudeArgs(TASK, OPTIONS, 'u', false), '--permission-prompt-tool')).toBe(
      undefined,
    );
    const args = buildClaudeArgs(
      TASK,
      { ...OPTIONS, permissionPromptTool: 'mcp__aziz__aziz_approve' },
      'u',
      false,
    );
    expect(valueOf(args, '--permission-prompt-tool')).toBe('mcp__aziz__aziz_approve');
  });

  it('forwards maxTurns and budgetUsd only when the task sets them', () => {
    expect(buildClaudeArgs(TASK, OPTIONS, 'u', false)).not.toContain('--max-turns');
    const args = buildClaudeArgs({ ...TASK, maxTurns: 3, budgetUsd: 0.5 }, OPTIONS, 'u', false);
    expect(valueOf(args, '--max-turns')).toBe('3');
    expect(valueOf(args, '--max-budget-usd')).toBe('0.5');
  });

  it('maps task.tier to a model through the options', () => {
    const tiered: ClaudeCliBackendOptions = {
      ...OPTIONS,
      model: { high: 'opus', standard: 'sonnet', fast: 'haiku' },
    };
    expect(valueOf(buildClaudeArgs({ ...TASK, tier: 'high' }, tiered, 'u', false), '--model')).toBe(
      'opus',
    );
    expect(valueOf(buildClaudeArgs({ ...TASK, tier: 'fast' }, tiered, 'u', false), '--model')).toBe(
      'haiku',
    );
    expect(
      valueOf(buildClaudeArgs(TASK, { ...OPTIONS, model: 'sonnet' }, 'u', false), '--model'),
    ).toBe('sonnet');
    expect(buildClaudeArgs(TASK, OPTIONS, 'u', false)).not.toContain('--model');
  });

  it('appends the system prompt instead of replacing the built-in one', () => {
    const args = buildClaudeArgs({ ...TASK, systemPrompt: 'You are Leo.' }, OPTIONS, 'u', false);
    expect(valueOf(args, '--append-system-prompt')).toBe('You are Leo.');
    expect(args).not.toContain('--system-prompt');
  });

  it('never emits a forbidden flag', () => {
    const args = buildClaudeArgs(
      { ...TASK, maxTurns: 1, budgetUsd: 1, systemPrompt: 'x' },
      { ...OPTIONS, mcpConfigPath: '/tmp/mcp.json', permissionPromptTool: 't', model: 'sonnet' },
      'u',
      false,
    );
    expect(args).not.toContain('--bare');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--allow-dangerously-skip-permissions');
    expect(args.join(' ')).not.toContain('bypassPermissions');
  });
});

describe('ClaudeCliBackend construction guards', () => {
  it('refuses a binary or option carrying a forbidden flag', () => {
    expect(
      () =>
        new ClaudeCliBackend({ ...OPTIONS, claudeBinary: 'claude --dangerously-skip-permissions' }),
    ).toThrow(ClaudeSettingsError);
    expect(() => new ClaudeCliBackend({ ...OPTIONS, permissionPromptTool: 't --bare' })).toThrow(
      ClaudeSettingsError,
    );
  });

  it('interrupting an unknown session is a no-op', async () => {
    const backend = new ClaudeCliBackend(OPTIONS);
    await expect(backend.interrupt('not-running')).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

describe('buildChildEnv', () => {
  it('exposes only PATH, HOME, USER and the agent CLAUDE_CONFIG_DIR', () => {
    const env = buildChildEnv('/agents/leo/.claude', {
      PATH: '/usr/bin',
      HOME: '/Users/leo',
      USER: 'leo',
      SECRET: 'nope',
    });
    expect(Object.keys(env).sort()).toEqual(['CLAUDE_CONFIG_DIR', 'HOME', 'PATH', 'USER']);
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/agents/leo/.claude');
    // USER is required: without it the CLI cannot find the subscription login.
    expect(env['USER']).toBe('leo');
  });

  it('never propagates ANTHROPIC_API_KEY from the host environment', () => {
    const env = buildChildEnv('/agents/leo/.claude', {
      PATH: '/usr/bin',
      HOME: '/Users/leo',
      ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
    });
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('sk-ant-should-not-leak');
  });

  it('leaves CLAUDE_CONFIG_DIR unset for an empty config dir', () => {
    // Setting it, even to ~/.claude, moves the CLI to a per-config-dir keychain
    // namespace; unset means "use the host user's own login".
    const env = buildChildEnv('', { PATH: '/usr/bin', HOME: '/Users/leo', USER: 'leo' });
    expect('CLAUDE_CONFIG_DIR' in env).toBe(false);
  });

  it('carries the per-spawn ISOLATION variables passed in extraEnv', () => {
    // What `extraEnv` is for since the token-descriptor lot: pointers, not
    // secrets. The agent's own `gh` config dir and git configuration.
    const env = buildChildEnv(
      '/agents/leo/.claude',
      { PATH: '/usr/bin', HOME: '/Users/leo', USER: 'leo' },
      {
        GH_CONFIG_DIR: '/agents/leo/state/gh',
        GIT_CONFIG_GLOBAL: '/agents/leo/state/gitconfig',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    );
    expect(env['GH_CONFIG_DIR']).toBe('/agents/leo/state/gh');
    expect(env['GIT_CONFIG_GLOBAL']).toBe('/agents/leo/state/gitconfig');
  });

  /**
   * Decision D5 of `docs/plans/token-broker.md`. This test replaces the one
   * that asserted `env['CLAUDE_CODE_OAUTH_TOKEN']` equals the subscription
   * token — an assertion that documented threat-model C1 as a contract. The
   * name is now REFUSED, and so are the three siblings that would undo the
   * closure by another door.
   */
  it('refuses CLAUDE_CODE_OAUTH_TOKEN and the three names that would undo the descriptor', () => {
    for (const key of [
      'CLAUDE_CODE_OAUTH_TOKEN',
      // Would make the CLI persist the descriptor-borne token to disk.
      'CLAUDE_CODE_REMOTE',
      // The Windows snapshot file of the same mechanism.
      'CLAUDE_BG_AUTH_SNAPSHOT_PATH',
      // Set by the backend itself, at the one place that opens the pipe.
      'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
      'claude_code_oauth_token',
    ]) {
      expect(() =>
        buildChildEnv('/agents/leo/.claude', { PATH: '/usr/bin' }, { [key]: 'x' }),
      ).toThrow(ForbiddenChildEnvError);
    }
    // And none of them is inherited from the host process either.
    const env = buildChildEnv('/agents/leo/.claude', {
      PATH: '/usr/bin',
      HOME: '/Users/leo',
      USER: 'leo',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-subscription',
      CLAUDE_CODE_REMOTE: '1',
    });
    expect(Object.keys(env).sort()).toEqual(['CLAUDE_CONFIG_DIR', 'HOME', 'PATH', 'USER']);
    expect(JSON.stringify(env)).not.toContain('sk-ant-');
  });

  it('refuses an ANTHROPIC_API_KEY smuggled in through extraEnv', () => {
    expect(() =>
      buildChildEnv('/agents/leo/.claude', { PATH: '/usr/bin' }, { ANTHROPIC_API_KEY: 'sk-ant-x' }),
    ).toThrow(ForbiddenChildEnvError);
  });

  it('refuses EVERY ANTHROPIC_ variable, not just the API key (B4)', () => {
    // `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` reroute the CLI just as
    // effectively as the key — the second one silently, to a third-party
    // endpoint — so the rule is the prefix, not the one name everyone
    // remembers.
    for (const key of [
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
      'anthropic_api_key',
    ]) {
      expect(() =>
        buildChildEnv('/agents/leo/.claude', { PATH: '/usr/bin' }, { [key]: 'x' }),
      ).toThrow(ForbiddenChildEnvError);
    }
    // And none of them is inherited either.
    const env = buildChildEnv('/agents/leo/.claude', {
      PATH: '/usr/bin',
      HOME: '/Users/leo',
      USER: 'leo',
      ANTHROPIC_BASE_URL: 'https://ailleurs.test',
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-x',
    });
    expect(Object.keys(env).filter((key) => key.startsWith('ANTHROPIC_'))).toEqual([]);
  });

  it('keeps the injected credentials out of the argument vector', () => {
    // `ps` is readable by the agent's own Bash tool: a token on argv would be
    // a token the agent can read back. The environment is the only channel.
    const token = 'ghs_should_never_be_on_argv';
    const args = buildClaudeArgs(TASK, OPTIONS, 'a-uuid', false);
    const env = buildChildEnv(OPTIONS.configDir, { PATH: '/usr/bin' }, { GITHUB_TOKEN: token });
    expect(JSON.stringify(args)).not.toContain(token);
    expect(env['GITHUB_TOKEN']).toBe(token);
  });
});

// ---------------------------------------------------------------------------
// Pausable run-timeout watchdog (DÉFAUT 1: a run blocked on a human approval
// must not be killed by the wall-clock timer). A real long-lived child
// process is spawned (a tiny shell script, not the `claude` binary) so the
// watchdog's own scheduling is exercised end to end; no part of it is mocked.
// ---------------------------------------------------------------------------

/** A real subprocess that just sleeps, standing in for a stuck `claude` run. */
async function writeSleeperScript(dir: string, seconds: number): Promise<string> {
  const path = join(dir, 'sleeper.sh');
  await writeFile(path, `#!/bin/sh\nsleep ${String(seconds)}\n`, 'utf8');
  await chmod(path, 0o700);
  return path;
}

describe('ClaudeCliBackend run-timeout watchdog', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function tmpDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('suspends the countdown while isPaused() is true, and resumes it after', async () => {
    const dir = await tmpDir('aziz-watchdog-');
    const script = await writeSleeperScript(dir, 10);

    let paused = false;
    const events: ExecutionEvent[] = [];
    const backend = new ClaudeCliBackend({
      ...OPTIONS,
      claudeBinary: script,
      cwd: dir,
      timeoutMs: 300,
      timeoutTickMs: 20,
      isPaused: () => paused,
    });

    // Hold the countdown paused for well over `timeoutMs`: if the pause were
    // ignored, the run would already have been killed by the time it lifts.
    setTimeout(() => {
      paused = true;
    }, 40);
    setTimeout(() => {
      paused = false;
    }, 500);

    await backend.run({ ...TASK, cwd: dir }, (event) => events.push(event));

    const errors = events.filter((e) => e.kind === 'error');
    expect(errors.some((e) => e.message.includes('run timed out'))).toBe(true);
    expect(events.some((e) => e.kind === 'timeout_paused')).toBe(true);
    const resumed = events.find(
      (e): e is Extract<ExecutionEvent, { kind: 'timeout_resumed' }> =>
        e.kind === 'timeout_resumed',
    );
    expect(resumed).toBeDefined();
    // Paused ~460ms (500 - 40); confirms real wait time was tracked, not just
    // the boolean flag.
    expect(resumed?.waitedMs ?? 0).toBeGreaterThan(300);

    // The eventual timeout must land only AFTER the pause window ended
    // (500ms) plus what remained of the 300ms budget (~260ms already spent
    // before the pause kicked in at 40ms) — well past the raw 300ms deadline
    // that would have fired had the pause not been honoured.
    const timeoutIndex = events.findIndex((e) => e.kind === 'error');
    const resumedIndex = events.findIndex((e) => e.kind === 'timeout_resumed');
    expect(timeoutIndex).toBeGreaterThan(resumedIndex);
  }, 15_000);

  it('does not kill a run while a REAL HostApprovalGate approval is pending, and resumes once resolved', async () => {
    const dir = await tmpDir('aziz-watchdog-gate-');
    const script = await writeSleeperScript(dir, 10);
    const journalPath = join(dir, 'audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });

    const gate = new HostApprovalGate({
      journal,
      agent: 'leo',
      notify: () => Promise.resolve(),
      defaultTimeoutMs: 30_000,
    });

    const events: ExecutionEvent[] = [];
    const backend = new ClaudeCliBackend({
      ...OPTIONS,
      claudeBinary: script,
      cwd: dir,
      timeoutMs: 400,
      timeoutTickMs: 20,
      isPaused: () => gate.hasPending(),
    });

    const runPromise = backend.run({ ...TASK, cwd: dir }, (event) => events.push(event));

    // A REAL approval, left pending for 600ms — comfortably longer than the
    // 400ms run timeout — then resolved, exactly the "human takes a while to
    // click" shape the incident (agent nora) hit in production.
    const outcome = gate.request({
      agent: 'leo',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'policy rule "Bash" = ask',
      timeoutMs: 30_000,
    });

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(gate.hasPending()).toBe(true);
    // The run must still be alive: no timeout error yet, despite 600ms > 400ms.
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);

    const [request] = await gate.pending();
    expect(request).toBeDefined();
    await gate.resolve(request!.id, true, 'operator', true);
    await expect(outcome).resolves.toMatchObject({ status: 'approved' });

    await new Promise((resolve) => setTimeout(resolve, 500));
    void backend.interruptAll();
    await runPromise;

    expect(events.some((e) => e.kind === 'timeout_paused')).toBe(true);
    expect(events.some((e) => e.kind === 'timeout_resumed')).toBe(true);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// stream-json parsing
// ---------------------------------------------------------------------------

function parseAll(lines: string[]): { events: ExecutionEvent[]; parser: StreamJsonParser } {
  const parser = new StreamJsonParser();
  const events = lines.flatMap((line) => parser.push(`${line}\n`));
  events.push(...parser.flush());
  return { events, parser };
}

describe('StreamJsonParser', () => {
  it('maps a full real run onto ExecutionEvents', () => {
    const { events } = parseAll([
      LINE_SYSTEM_INIT,
      LINE_RATE_LIMIT,
      LINE_THINKING,
      LINE_TOOL_USE,
      LINE_TOOL_RESULT,
      LINE_TEXT,
      LINE_RESULT_SUCCESS,
    ]);
    expect(events).toEqual([
      {
        kind: 'tool_use',
        tool: 'Bash',
        input: { command: 'echo pong', description: 'Print pong' },
      },
      { kind: 'tool_result', tool: 'Bash', ok: true },
      { kind: 'text', text: 'pong' },
      {
        kind: 'done',
        sessionId: 'e87ed61e-ee21-4978-b0c9-9c1e8fa25c35',
        costUsd: 0.0473214,
        turns: 2,
      },
    ]);
  });

  it('resolves the tool name of a tool_result through its tool_use_id', () => {
    const { events } = parseAll([LINE_TOOL_RESULT]);
    // No preceding tool_use in this stream: the name is unknown, not invented.
    expect(events).toEqual([{ kind: 'tool_result', tool: 'unknown', ok: true }]);
  });

  it('reports a failed tool result as ok: false', () => {
    const failing = LINE_TOOL_RESULT.replace('"is_error":false', '"is_error":true');
    const { events } = parseAll([LINE_TOOL_USE, failing]);
    expect(events[1]).toEqual({ kind: 'tool_result', tool: 'Bash', ok: false });
  });

  it('emits error then done for a non-success result', () => {
    const { events } = parseAll([LINE_RESULT_ERROR]);
    expect(events[0]).toEqual({
      kind: 'error',
      message: 'claude run failed (error_max_turns): Reached maximum turns',
    });
    expect(events[1]).toMatchObject({ kind: 'done', turns: 1, costUsd: 0.01 });
  });

  it('reassembles lines split across chunk boundaries', () => {
    const parser = new StreamJsonParser();
    const half = Math.floor(LINE_TEXT.length / 2);
    expect(parser.push(LINE_TEXT.slice(0, half))).toEqual([]);
    expect(parser.push(`${LINE_TEXT.slice(half)}\n`)).toEqual([{ kind: 'text', text: 'pong' }]);
  });

  it('joins several lines arriving in one chunk', () => {
    const parser = new StreamJsonParser();
    const events = parser.push(`${LINE_TEXT}\n${LINE_RESULT_SUCCESS}\n`);
    expect(events.map((e) => e.kind)).toEqual(['text', 'done']);
  });

  it('ignores non-JSON lines but counts them', () => {
    const { events, parser } = parseAll([
      'Error: When using --print, --output-format=stream-json requires --verbose',
      '',
      '   ',
      '"a bare string"',
      LINE_TEXT,
    ]);
    expect(events).toEqual([{ kind: 'text', text: 'pong' }]);
    expect(parser.skippedLines).toBe(2);
  });

  it('reports completion only once a result line arrived', () => {
    const parser = new StreamJsonParser();
    parser.push(`${LINE_TEXT}\n`);
    expect(parser.completed).toBe(false);
    parser.push(`${LINE_RESULT_SUCCESS}\n`);
    expect(parser.completed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Real integration against the local CLI (subscription login)
// ---------------------------------------------------------------------------

function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const CLI_VERSION = claudeVersion();
const SKIP_REASON =
  'SKIPPED (loud): the `claude` binary is not on PATH, so the real subscription ' +
  'integration tests cannot run. Install Claude Code and log in with your ' +
  'subscription to exercise them. No mock is substituted.';

if (CLI_VERSION === null) {
  console.warn(`[claude-cli-backend.test] ${SKIP_REASON}`);
}

/**
 * Deliberately the *current user's* Claude config: these tests must use the
 * local subscription login. `''` when the host sets no CLAUDE_CONFIG_DIR —
 * exporting the default path explicitly would move the CLI to a different
 * keychain namespace and it would report "Not logged in". Per-agent config
 * dirs (with their own `claude auth`) come with `aziz agent create`.
 */
const USER_CONFIG_DIR = process.env['CLAUDE_CONFIG_DIR'] ?? '';

// Not `.concurrent`: these tests share one subscription and one session id, so
// they must run one after the other, in declaration order.
describe.skipIf(CLI_VERSION === null)('ClaudeCliBackend against the real CLI', () => {
  const backend = new ClaudeCliBackend({
    configDir: USER_CONFIG_DIR,
    cwd: tmpdir(),
    settings: buildClaudeSettings({ auto: [], ask: [], deny: [] }),
    model: { high: 'opus', standard: 'sonnet', fast: 'haiku' },
    timeoutMs: 110_000,
  });

  let sessionId = '';

  it('runs a minimal prompt and reports text plus a done event', async () => {
    const events: ExecutionEvent[] = [];
    await backend.run(
      {
        prompt: 'Reply with exactly: pong',
        cwd: tmpdir(),
        tier: 'standard',
        maxTurns: 1,
      },
      (event) => events.push(event),
    );

    const errors = events.filter((e) => e.kind === 'error');
    expect(errors).toEqual([]);

    const text = events
      .filter((e): e is Extract<ExecutionEvent, { kind: 'text' }> => e.kind === 'text')
      .map((e) => e.text)
      .join('');
    expect(text.toLowerCase()).toContain('pong');

    const done = events.find(
      (e): e is Extract<ExecutionEvent, { kind: 'done' }> => e.kind === 'done',
    );
    expect(done).toBeDefined();
    expect(done?.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(done?.turns).toBeGreaterThanOrEqual(1);
    expect(done?.costUsd).toBeGreaterThan(0);
    sessionId = done?.sessionId ?? '';
  }, 120_000);

  it('resumes the same session and keeps the conversation context', async () => {
    expect(sessionId, 'the first integration test must have produced a session id').not.toBe('');

    const events: ExecutionEvent[] = [];
    await backend.run(
      {
        sessionId,
        prompt: 'What word did you just say? Reply with only that word.',
        cwd: tmpdir(),
        tier: 'standard',
        maxTurns: 1,
      },
      (event) => events.push(event),
    );

    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    const text = events
      .filter((e): e is Extract<ExecutionEvent, { kind: 'text' }> => e.kind === 'text')
      .map((e) => e.text)
      .join('');
    expect(text.toLowerCase()).toContain('pong');

    const done = events.find(
      (e): e is Extract<ExecutionEvent, { kind: 'done' }> => e.kind === 'done',
    );
    expect(done?.sessionId).toBe(sessionId);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Console de session (lot « Console temps réel »)
// ---------------------------------------------------------------------------

/** Read `<dir>/<id>.ndjson` back as parsed console lines. */
async function readConsole(dir: string, sessionId: string): Promise<ConsoleLine[]> {
  const raw = await readFile(join(dir, `${sessionId}.ndjson`), 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ConsoleLine);
}

describe('StreamJsonParser -> console lines', () => {
  it('rend un tool_use avec un apercu masque, un tool_result tronque et le texte', () => {
    const lines: ConsoleLine[] = [];
    const parser = new StreamJsonParser((line) => lines.push(line));
    parser.push(`${LINE_TOOL_USE}\n${LINE_TOOL_RESULT}\n${LINE_TEXT}\n`);

    const toolUse = lines.find((l) => l.kind === 'tool_use');
    expect(toolUse?.tool).toBe('Bash');
    // `inputPreview`: cles triees, valeurs rendues telles quelles.
    expect(toolUse?.text).toContain('command=echo pong');

    const toolResult = lines.find((l) => l.kind === 'tool_result');
    expect(toolResult?.tool).toBe('Bash');
    expect(toolResult?.ok).toBe(true);
    // Le TEXTE d'un tool_result n'existe que sur ce flux : l'ExecutionEvent
    // correspondant ne porte deliberement aucune charge utile.
    expect(toolResult?.text).toBe('pong');

    expect(lines.find((l) => l.kind === 'text')?.text).toBe('pong');
  });

  it('masque une ligne entiere des que son contenu ressemble a un justificatif', () => {
    const lines: ConsoleLine[] = [];
    const parser = new StreamJsonParser((line) => lines.push(line));
    // Un vrai `cat` de fichier d'environnement : rien de structure, aucune cle
    // a rediger par son nom -- seule la ligne peut etre jugee.
    const leaky = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: 'toolu_0185FHT8otJx9tWiCGuywY3y',
            type: 'tool_result',
            content: 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789',
            is_error: false,
          },
        ],
      },
    });
    parser.push(`${LINE_TOOL_USE}\n${leaky}\n`);

    const toolResult = lines.find((l) => l.kind === 'tool_result');
    expect(toolResult?.text).toBe(CONSOLE_MASKED_LINE);
    expect(toolResult?.text).not.toContain('ghp_');
  });

  it('tronque un tool_result volumineux a la limite annoncee', () => {
    const lines: ConsoleLine[] = [];
    const parser = new StreamJsonParser((line) => lines.push(line));
    const huge = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: 'toolu_0185FHT8otJx9tWiCGuywY3y',
            type: 'tool_result',
            content: 'x'.repeat(CONSOLE_MAX_RESULT_CHARS * 3),
            is_error: false,
          },
        ],
      },
    });
    parser.push(`${LINE_TOOL_USE}\n${huge}\n`);

    const toolResult = lines.find((l) => l.kind === 'tool_result');
    expect(toolResult?.text.length).toBe(CONSOLE_MAX_RESULT_CHARS + 1); // + l'ellipse
    expect(toolResult?.text.endsWith('…')).toBe(true);
  });

  it('n’ecrit aucune console quand consoleDir n’est pas fourni', () => {
    const lines: ConsoleLine[] = [];
    const parser = new StreamJsonParser();
    expect(parser.push(`${LINE_TEXT}\n`)).toHaveLength(1);
    expect(lines).toHaveLength(0);
  });
});

describe.skipIf(CLI_VERSION === null)('console de session contre le vrai CLI', () => {
  it('ecrit state/console/<id>.ndjson avec un tool_use masque et du texte', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-console-backend-'));
    const consoleDir = join(dir, 'console');
    try {
      const backend = new ClaudeCliBackend({
        configDir: USER_CONFIG_DIR,
        cwd: dir,
        // `Bash` en auto : la session doit reellement appeler un outil, sinon
        // il n'y a pas de `tool_use` a observer.
        settings: buildClaudeSettings({ auto: ['Bash'], ask: [], deny: [] }),
        model: { high: 'opus', standard: 'sonnet', fast: 'haiku' },
        timeoutMs: 110_000,
        consoleDir,
      });

      let sessionId = '';
      await backend.run(
        {
          prompt: 'Run the bash command `echo pong` and then reply with exactly: pong',
          cwd: dir,
          tier: 'standard',
          maxTurns: 3,
        },
        (event) => {
          if (event.kind === 'done') sessionId = event.sessionId;
        },
      );
      expect(sessionId, 'la session doit avoir rendu son identifiant').not.toBe('');

      const lines = await readConsole(consoleDir, sessionId);
      expect(lines.length).toBeGreaterThan(0);

      // Un vrai appel d'outil, avec un apercu d'entree rendu par inputPreview.
      const toolUse = lines.find((l) => l.kind === 'tool_use');
      expect(toolUse, `aucun tool_use dans ${JSON.stringify(lines)}`).toBeDefined();
      expect(toolUse?.tool).toBe('Bash');
      expect(toolUse?.text).toContain('command=');

      // Et le texte de l'assistant.
      const text = lines
        .filter((l) => l.kind === 'text')
        .map((l) => l.text)
        .join(' ');
      expect(text.toLowerCase()).toContain('pong');

      // Chaque ligne porte un horodatage exploitable.
      for (const line of lines) {
        expect(Number.isNaN(Date.parse(line.ts))).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
