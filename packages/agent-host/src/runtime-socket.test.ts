/**
 * Host socket contract, exercised end-to-end against a running
 * {@link AgentRuntime}.
 *
 * The client here is the production {@link HostClient} — the very code the
 * MCP stdio server runs inside a `claude` session — connected to the real
 * Unix socket with the real session token, obtained the same way the MCP
 * server obtains it ({@link AgentRuntime.mcpServerEnv}). Nothing is
 * substituted: the policy engine, the approval gate, the allowlist, the
 * voice lint and the hash-chained journal are all the real ones.
 *
 * What this suite buys over the `claude`-driven suites is determinism: it
 * can force a `deny`, an `auto` and an `ask` on demand, and it can answer an
 * approval as an authorized and as an unauthorized human, without hoping a
 * model chooses to call the right tool.
 *
 * `start()` smoke-tests the CLI's hidden flags, so the suite is still gated
 * on the `claude` binary — but no session is ever created, so it costs
 * nothing.
 */

import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  ApprovalRequest,
  AuditEvent,
  FileEventJournal,
  InboundMessage,
  Vault,
} from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeVersion, makeAgent, testAgentYaml } from '../test/fixtures.js';
import { buildClaudeArgs } from './claude-cli-backend.js';
import { HostClient } from './mcp/socket-client.js';
import { AgentRuntime, MAX_JOURNALED_TEXT, PERMISSION_PROMPT_TOOL } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[runtime-socket.test] SKIPPED (loud): the `claude` binary is not on PATH, so the ' +
      "host's start-up smoke test cannot pass. No mock is substituted.",
  );
}

/** A Block Kit approval click, as the Slack port would deliver it. */
function approvalClick(requestId: string, userId: string, approve: boolean): InboundMessage {
  return {
    channelId: 'local',
    threadId: 'local',
    messageId: `click-${requestId}-${userId}-${String(approve)}`,
    userId,
    text: '',
    kind: 'action',
    action: { actionId: approve ? 'aziz_approve' : 'aziz_deny', value: requestId },
  };
}

/**
 * Poll until the gate really holds a pending approval, rather than inferring
 * it from the `approval.requested` journal line: the host journals the
 * request just BEFORE registering it, so a test that reads the file and
 * immediately asks for the pending list can legitimately see zero. Polling to
 * a wide deadline is the fix (lesson: never assert on a state a concurrent
 * writer is still reaching).
 */
async function waitForPendingApproval(host: AgentRuntime): Promise<ApprovalRequest> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [request] = await host.pendingApprovals();
    if (request !== undefined) return request;
    if (Date.now() >= deadline) throw new Error('no approval ever became pending');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForEvent(journal: FileEventJournal, type: string): Promise<AuditEvent> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = (await journal.read()).find((event) => event.type === type);
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error(`journal never recorded a ${type} event`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.skipIf(CLI_VERSION === null)('host socket contract', () => {
  let dir = '';
  let runtime: AgentRuntime;
  let journal: FileEventJournal;
  let client: HostClient;
  /** The agent's REAL age vault — what `aziz connect` writes into. */
  let vault: Vault;
  /** The running host's `state/` directory, for asserting persisted state. */
  let runtimeStateDir = '';

  /** Start a host with the given policy and connect the real MCP-side client. */
  async function startHost(policy: Parameters<typeof testAgentYaml>[0]): Promise<void> {
    const agent = await makeAgent(testAgentYaml(policy));
    dir = agent.dir;
    journal = agent.journal;
    vault = agent.options.vault;
    runtimeStateDir = agent.options.stateDir;
    runtime = new AgentRuntime(agent.options);
    await runtime.start();
    const env = runtime.mcpServerEnv('local', 'local');
    client = new HostClient({
      socketPath: env['AZIZ_HOST_SOCKET'] ?? '',
      token: env['AZIZ_HOST_TOKEN'] ?? '',
      approveTimeoutMs: 60_000,
    });
  }

  beforeEach(() => {
    dir = '';
  });

  afterEach(async () => {
    client.close();
    await runtime.shutdown();
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  });

  it('refuses a denied tool without ever asking a human', async () => {
    await startHost({ auto: [], ask: [], deny: ['Bash(*)'], ask_timeout: '30m' });

    const result = await client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'rm -rf /' },
      reason: 'claude permission prompt',
    });

    expect(result).toMatchObject({ behavior: 'deny' });
    const events = await journal.read();
    expect(events.map((event) => event.type)).toContain('policy.denied');
    expect(events.map((event) => event.type)).not.toContain('approval.requested');
    // The command line itself must never reach the audit trail.
    expect(JSON.stringify(events)).not.toContain('rm -rf /');
  }, 30_000);

  it('allows an auto tool and journals the decision', async () => {
    await startHost({ auto: ['Read'], ask: [], deny: [], ask_timeout: '30m' });

    const result = await client.send({
      kind: 'approve',
      tool: 'Read',
      input: { file_path: '/etc/hosts' },
      reason: 'claude permission prompt',
    });

    expect(result).toEqual({ behavior: 'allow' });
    const auto = (await journal.read()).find((event) => event.type === 'policy.auto');
    expect(auto?.data['tool']).toBe('Read');
  }, 30_000);

  it('denies an ask nobody answers, once the timeout expires', async () => {
    await startHost({ auto: [], ask: ['Bash(*)'], deny: [], ask_timeout: '2s' });

    const result = await client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });

    expect(result).toMatchObject({ behavior: 'deny', message: 'approbation expirée' });
    const types = (await journal.read()).map((event) => event.type);
    expect(types).toContain('approval.requested');
    expect(types).toContain('approval.expired');
  }, 30_000);

  it('uses a matching policy.ask_timeouts override instead of the default ask_timeout', async () => {
    // The default (30m) would never expire inside this test's own deadline:
    // the request only resolving at all proves the exact-match override (2s)
    // won, not the default.
    await startHost({
      auto: [],
      ask: ['Bash(*)'],
      deny: [],
      ask_timeout: '30m',
      askTimeouts: [{ match: 'Bash(*)', timeout: '2s' }],
    });

    const result = await client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });

    expect(result).toMatchObject({ behavior: 'deny', message: 'approbation expirée' });
    const types = (await journal.read()).map((event) => event.type);
    expect(types).toContain('approval.expired');
  }, 30_000);

  it('falls back to the default ask_timeout when no ask_timeouts entry matches the rule', async () => {
    // The override here targets a DIFFERENT rule string: if it were applied
    // regardless of match, the request would sit for 30m and the test's own
    // deadline would fail it instead.
    await startHost({
      auto: [],
      ask: ['Bash(*)'],
      deny: [],
      ask_timeout: '2s',
      askTimeouts: [{ match: 'Bash(other:*)', timeout: '30m' }],
    });

    const result = await client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });

    expect(result).toMatchObject({ behavior: 'deny', message: 'approbation expirée' });
    const types = (await journal.read()).map((event) => event.type);
    expect(types).toContain('approval.expired');
  }, 30_000);

  it('ignores a click from an unauthorized user and honours an authorized one', async () => {
    await startHost({
      auto: [],
      ask: ['Bash(*)'],
      deny: [],
      ask_timeout: '30m',
      allowUsers: ['U_BOSS'],
    });

    const pending = client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });

    // NOT `waitForEvent('approval.requested')` followed by a bare read: the
    // host journals the request just BEFORE registering it in the gate (see
    // `waitForPendingApproval`), so that line is not proof the gate holds it
    // yet -- and reading the list right after it legitimately saw zero, which
    // is what made this test fail under load.
    const request = await waitForPendingApproval(runtime);
    const id = request.id;

    // `allow_users` is `['U_BOSS']`, so this click is unauthorized: it must
    // be journaled and ignored, leaving the request pending.
    await runtime.handleInbound(approvalClick(id, 'U_INTRUDER', true));
    await waitForEvent(journal, 'approval.unauthorized_click');
    expect(await runtime.pendingApprovals()).toHaveLength(1);

    // A click carrying an action id that is not ours is not an answer either.
    await runtime.handleInbound({
      ...approvalClick(id, 'U_INTRUDER', true),
      messageId: 'click-other',
      action: { actionId: 'something_else', value: id },
    });
    expect(await runtime.pendingApprovals()).toHaveLength(1);

    // Now answer as the human the gate does trust.
    await runtime.handleInbound({
      ...approvalClick(id, 'U_BOSS', false),
      userId: 'U_BOSS',
    });
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
    // The socket answers the caller before the gate's own `approval.denied`
    // line has necessarily reached the file: wait for the line itself rather
    // than reading the journal once and hoping.
    await waitForEvent(journal, 'approval.denied');
  }, 30_000);

  it('refuses an approval click from a declared PEER, even when its id also sits in allow_users (findings review §8)', async () => {
    const PEER_ID = 'U0PEERCLK';
    await startHost({
      auto: [],
      ask: ['Bash(*)'],
      deny: [],
      ask_timeout: '30m',
      // The tolerated legacy overlap (phase 5, volet CTO §1): the peer id
      // is ALSO in allow_users. Before this fix, that alone authorized the
      // click.
      allowUsers: ['U_BOSS', PEER_ID],
      peerAgents: [{ name: 'colleague', user_id: PEER_ID }],
    });

    const pending = client.send({
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'echo hi' },
      reason: 'claude permission prompt',
    });

    // Same reasoning as above: the gate's own state, not the journal line,
    // is what this test needs to exist before it clicks.
    const request = await waitForPendingApproval(runtime);
    const id = request.id;

    await runtime.handleInbound(approvalClick(id, PEER_ID, true));
    await waitForEvent(journal, 'approval.unauthorized_click');
    expect(await runtime.pendingApprovals()).toHaveLength(1);

    await runtime.handleInbound({ ...approvalClick(id, 'U_BOSS', true), userId: 'U_BOSS' });
    await expect(pending).resolves.toMatchObject({ behavior: 'allow' });
    await waitForEvent(journal, 'approval.granted');
  }, 30_000);

  it('blocks a reply outside the allowlist and posts one to a listed channel', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m', channels: ['C_OK'] });

    await expect(
      client.send({ kind: 'slack_reply', channelId: 'C_INTERDIT', text: 'coucou' }),
    ).rejects.toThrow(/interdit/);

    const blocked = (await journal.read()).find((event) => event.type === 'slack.reply.blocked');
    expect(blocked?.data['channelId']).toBe('C_INTERDIT');
    // Only the length is journaled for a blocked reply, never the text.
    expect(blocked?.data['textLength']).toBe(6);

    await expect(
      client.send({ kind: 'slack_reply', channelId: 'C_OK', threadId: '17.5', text: 'coucou' }),
    ).resolves.toEqual({ ok: true });

    const out = (await journal.read()).find((event) => event.type === 'slack.message.out');
    expect(out?.data).toMatchObject({
      channelId: 'C_OK',
      threadId: '17.5',
      text: 'coucou',
      length: 6,
    });
  }, 30_000);

  it('bounds the outbound text it journals and keeps the real length', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m', channels: ['C_OK'] });

    // Long enough to be truncated, and voice-lint clean so no annotation is
    // appended to it.
    const text = `Voici le detail demande. ${'contenu '.repeat(200)}`.trim();
    await client.send({ kind: 'slack_reply', channelId: 'C_OK', text });

    const out = (await journal.read()).find((event) => event.type === 'slack.message.out');
    expect(out?.data['length']).toBe(text.length);
    expect(String(out?.data['text']).length).toBeLessThanOrEqual(MAX_JOURNALED_TEXT + 1);
  }, 30_000);

  it('annotates a reply that breaks the voice guide instead of paying to rewrite it', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m', channels: ['C_OK'] });

    await client.send({
      kind: 'slack_reply',
      channelId: 'C_OK',
      text: "# Rapport\nEn tant qu'IA, voici le resume.",
    });

    const events = await journal.read();
    const out = events.find((event) => event.type === 'slack.message.out');
    expect(String(out?.data['text'])).toContain('[voice-lint]');
    expect(String(out?.data['text'])).toContain('no-markdown-headings');
    expect(String(out?.data['text'])).toContain('no-ai-disclaimer');
    // Chat mode never spends a second session on a rewrite.
    expect(out?.data['voicePasses']).toBe(0);

    const failed = events.find((event) => event.type === 'voice.lint.failed');
    expect(failed?.data['rules']).toEqual(['no-ai-disclaimer', 'no-markdown-headings']);
  }, 30_000);

  it('relays reactions and status changes, and journals them', async () => {
    // `slack_react` is gated by the same channel allowlist as `slack_reply`,
    // so the reacted-to channel must be a listed one.
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m', channels: ['local'] });

    await expect(
      client.send({ kind: 'slack_react', channelId: 'local', messageId: '1.0', emoji: 'eyes' }),
    ).resolves.toEqual({ ok: true });
    // `slack_status` names no channel: nothing to gate, unchanged.
    await expect(
      client.send({ kind: 'slack_status', text: 'au travail', emoji: ':hammer:' }),
    ).resolves.toEqual({ ok: true });

    const types = (await journal.read()).map((event) => event.type);
    expect(types).toContain('slack.react');
    expect(types).toContain('slack.status');
  }, 30_000);

  it('blocks a reaction in a channel outside the allowlist', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m', channels: ['C_OK'] });

    await expect(
      client.send({
        kind: 'slack_react',
        channelId: 'C_INTERDIT',
        messageId: '1.0',
        emoji: 'eyes',
      }),
    ).rejects.toThrow(/interdit/);

    const events = await journal.read();
    const blocked = events.find((event) => event.type === 'slack.react.blocked');
    expect(blocked?.data['channelId']).toBe('C_INTERDIT');
    expect(events.filter((event) => event.type === 'slack.react')).toEqual([]);

    // A listed channel still works.
    await expect(
      client.send({ kind: 'slack_react', channelId: 'C_OK', messageId: '1.0', emoji: 'eyes' }),
    ).resolves.toEqual({ ok: true });
  }, 30_000);

  it('keeps the session token out of the CLI argument vector', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m' });

    const token = runtime.mcpServerEnv('local', 'local')['AZIZ_HOST_TOKEN'] ?? '';
    expect(token).toHaveLength(64);

    // The real file the runtime hands to `--mcp-config`.
    const path = await runtime.writeMcpConfig('local', 'local');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    // It really is the token-bearing configuration...
    expect(await readFile(path, 'utf8')).toContain(token);

    // ...and the real argument vector built from it mentions only the path.
    // `ps` is readable by every local process, the agent's own Bash included.
    const args = buildClaudeArgs(
      { prompt: 'x', cwd: '/tmp', tier: 'standard' },
      {
        configDir: '',
        cwd: '/tmp',
        settings: {},
        mcpConfigPath: path,
        permissionPromptTool: PERMISSION_PROMPT_TOOL,
      },
      'session-id',
      false,
    );
    expect(args).toContain(path);
    for (const arg of args) {
      expect(arg).not.toContain(token);
    }
  }, 30_000);

  it('starts on its defaults alone, and tolerates a missing voice guide', async () => {
    const agent = await makeAgent(
      testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
    );
    dir = agent.dir;
    journal = agent.journal;
    // Only the required options: default binary (`claude` on PATH), inherited
    // login, default MCP entry point, default stdout printer, and a voice
    // guide that is not there.
    runtime = new AgentRuntime({
      config: agent.options.config,
      stateDir: agent.options.stateDir,
      vault: agent.options.vault,
      journal: agent.options.journal,
      channel: null,
      workspaceCwd: agent.options.workspaceCwd,
      voicePath: `${agent.dir}/voice-does-not-exist.md`,
    });
    await runtime.start();
    client = new HostClient({
      socketPath: runtime.mcpServerEnv('local', 'local')['AZIZ_HOST_SOCKET'] ?? '',
      token: runtime.mcpServerEnv('local', 'local')['AZIZ_HOST_TOKEN'] ?? '',
    });

    const started = (await journal.read()).find((event) => event.type === 'host.started');
    expect(started?.data['mode']).toBe('chat');
    expect(started?.data['requeued']).toBe(0);

    // shutdown() is idempotent: afterEach calls it again.
    await runtime.shutdown();
  }, 30_000);

  // -------------------------------------------------------------------------
  // account_request (phase 4, decision 3) — no `claude` session is spent here
  // either: the frame is sent by the very client the MCP server uses.
  // -------------------------------------------------------------------------

  it('refuses an account request outright when the capability is off', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m' });

    await expect(client.send({ kind: 'account_request', app: 'linear' })).rejects.toThrow(
      /pas le droit de demander/,
    );

    const events = await journal.read();
    const rejected = events.find((event) => event.type === 'account.rejected');
    expect(rejected?.data).toMatchObject({ app: 'linear' });
    // Nothing was asked of a human, and nothing was requested.
    expect(events.map((event) => event.type)).not.toContain('account.requested');
    expect(events.map((event) => event.type)).not.toContain('approval.requested');
  }, 30_000);

  it('refuses an app name that could not be a vault key, before asking anyone', async () => {
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'ask',
      allowUsers: ['U_BOSS'],
    });

    await expect(client.send({ kind: 'account_request', app: 'linear; rm -rf /' })).rejects.toThrow(
      /nom d'application invalide/,
    );

    const types = (await journal.read()).map((event) => event.type);
    expect(types).toContain('account.rejected');
    expect(types).not.toContain('approval.requested');
  }, 30_000);

  it('asks a human, then answers with the `aziz connect` instructions', async () => {
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'ask',
      allowUsers: ['U_BOSS'],
    });

    const pending = client.send({ kind: 'account_request', app: 'linear' });
    const request = await waitForPendingApproval(runtime);
    expect(request.tool).toBe('account_request');
    // What the human reads must say that approving connects nothing.
    expect(request.reason).toContain('aziz connect account <agent> linear');

    await runtime.handleInbound({
      ...approvalClick(request.id, 'U_BOSS', true),
      userId: 'U_BOSS',
    });

    const result = (await pending) as {
      ok: boolean;
      app: string;
      connected: boolean;
      connectedApps: string[];
      instructions: string;
    };
    expect(result.ok).toBe(true);
    expect(result.app).toBe('linear');
    // The vault holds no ACCOUNT_LINEAR_TOKEN, so the broker reports it unconnected
    // and the model is told to ask a human — not handed anything.
    expect(result.connected).toBe(false);
    expect(result.connectedApps).toEqual([]);
    expect(result.instructions).toContain('aziz connect account');
    expect(JSON.stringify(result)).not.toContain('lin_api_');

    const approved = (await journal.read()).find((event) => event.type === 'account.approved');
    expect(approved?.data).toMatchObject({ app: 'linear', connected: false });
  }, 30_000);

  it('reads the vault through the broker: an already-connected app says so', async () => {
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'ask',
      allowUsers: ['U_BOSS'],
    });
    // Exactly what `aziz connect account leo linear` writes: the real vault,
    // the real key, under the ACCOUNT_ namespace the broker enumerates.
    await vault.set('ACCOUNT_LINEAR_TOKEN', 'lin_api_notarealtoken');

    const pending = client.send({ kind: 'account_request', app: 'linear' });
    const request = await waitForPendingApproval(runtime);
    expect(request.reason).toContain('DÉJÀ');

    await runtime.handleInbound({
      ...approvalClick(request.id, 'U_BOSS', true),
      userId: 'U_BOSS',
    });

    const result = (await pending) as { connected: boolean; connectedApps: string[] };
    expect(result.connected).toBe(true);
    expect(result.connectedApps).toContain('linear');
  }, 30_000);

  it("denies a refused request, and never lets 'auto' skip the human", async () => {
    // `auto` does not exist for a direct broker (there is no hosted broker to
    // provision anything): it must behave exactly like `ask`, and say so.
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'auto',
      allowUsers: ['U_BOSS'],
    });

    const pending = client.send({ kind: 'account_request', app: 'notion' });
    const request = await waitForPendingApproval(runtime);

    await runtime.handleInbound({
      ...approvalClick(request.id, 'U_BOSS', false),
      userId: 'U_BOSS',
    });
    await expect(pending).rejects.toThrow(/refusée/);

    const events = await journal.read();
    const downgraded = events.find((event) => event.type === 'account.mode.downgraded');
    expect(downgraded?.data).toMatchObject({ app: 'notion', from: 'auto', to: 'ask' });
    expect(events.map((event) => event.type)).toContain('account.denied');
  }, 30_000);

  it('refuses a SECOND request for the same app while the first is still pending', async () => {
    // Phase 4 review, major 8: one pending approval per app. The second ask
    // carries no new information and costs a second notification.
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'ask',
      allowUsers: ['U_BOSS'],
    });

    const first = client.send({ kind: 'account_request', app: 'linear' });
    const request = await waitForPendingApproval(runtime);

    await expect(client.send({ kind: 'account_request', app: 'linear' })).rejects.toThrow(
      /déjà en attente/,
    );
    const duplicate = (await journal.read()).find(
      (event) => event.type === 'account.request.duplicate',
    );
    expect(duplicate?.data).toMatchObject({ app: 'linear' });

    // Only ONE approval was ever raised.
    expect(await runtime.pendingApprovals()).toHaveLength(1);

    // And once the first is answered, the app is askable again.
    await runtime.handleInbound({ ...approvalClick(request.id, 'U_BOSS', true), userId: 'U_BOSS' });
    await first;

    const second = client.send({ kind: 'account_request', app: 'linear' });
    const again = await waitForPendingApproval(runtime);
    await runtime.handleInbound({ ...approvalClick(again.id, 'U_BOSS', true), userId: 'U_BOSS' });
    await expect(second).resolves.toMatchObject({ ok: true });
  }, 60_000);

  it('throttles past three requests an hour, all apps confounded, and journals the refusal', async () => {
    await startHost({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      accountRequest: 'ask',
      allowUsers: ['U_BOSS'],
    });

    // Three DIFFERENT apps, so dedup is not what stops the fourth.
    for (const app of ['linear', 'notion', 'figma']) {
      const pending = client.send({ kind: 'account_request', app });
      const request = await waitForPendingApproval(runtime);
      await runtime.handleInbound({
        ...approvalClick(request.id, 'U_BOSS', true),
        userId: 'U_BOSS',
      });
      await pending;
    }

    await expect(client.send({ kind: 'account_request', app: 'stripe' })).rejects.toThrow(
      /trop de demandes/,
    );

    const events = await journal.read();
    const throttled = events.find((event) => event.type === 'account.request.throttled');
    expect(throttled?.data).toMatchObject({ app: 'stripe', recent: 3, max: 3 });
    // The fourth never reached a human.
    expect(await runtime.pendingApprovals()).toHaveLength(0);
    // ...and it is not counted as a request either.
    expect(events.filter((event) => event.type === 'account.requested')).toHaveLength(3);

    // The window is on disk, so a restart is not a way to reset it.
    const persisted: unknown = JSON.parse(
      await readFile(join(runtimeStateDir, 'account-requests.json'), 'utf8'),
    );
    expect((persisted as { times: number[] }).times).toHaveLength(3);
  }, 90_000);

  it('rejects a frame carrying the wrong session token', async () => {
    await startHost({ auto: [], ask: [], deny: [], ask_timeout: '30m' });

    const env = runtime.mcpServerEnv('local', 'local');
    const impostor = new HostClient({
      socketPath: env['AZIZ_HOST_SOCKET'] ?? '',
      token: 'not-the-session-token',
    });
    await expect(
      impostor.send({ kind: 'slack_reply', channelId: 'local', text: 'coucou' }),
    ).rejects.toThrow(/unauthorized/);
    impostor.close();
  }, 30_000);
});
