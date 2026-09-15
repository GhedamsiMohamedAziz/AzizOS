/**
 * OTel wiring, end to end through the REAL pieces (phase 4, revision 2 §6):
 *
 *   $AZIZ_HOME/config.json  --readOtelConfig-->  OtelConfig
 *        --AgentRuntime option-->  sessionChildEnv  --buildChildEnv-->  child env
 *
 * Nothing is stubbed: a real `config.json` on a real tmpdir, the real runtime
 * (started, socket and all), the real environment builder the backend spawns
 * with. No `claude` session is created, so this costs nothing.
 *
 * The property under test is as much about what does NOT happen: the endpoint
 * must come from the operator's file and from nowhere else, so the whole
 * suite runs with a deliberately hostile `OTEL_EXPORTER_OTLP_ENDPOINT` in the
 * host's own environment, and asserts it never reaches the child.
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { claudeVersion, makeAgent, testAgentYaml, type TestPolicy } from '../test/fixtures.js';
import { buildChildEnv } from './claude-cli-backend.js';
import { readOtelConfig } from './host-config.js';
import { AgentRuntime } from './runtime.js';

const CLI_VERSION = claudeVersion();
if (CLI_VERSION === null) {
  console.warn(
    '[otel-wiring.test] SKIPPED (loud): the `claude` binary is not on PATH, so the runtime ' +
      "cannot start (its start-up smoke-tests the CLI's hidden flags). No mock is substituted.",
  );
}

/** The endpoint an operator wrote in `$AZIZ_HOME/config.json`. */
const CONFIGURED = 'http://127.0.0.1:4318';
/** The endpoint sitting in the HOST's environment, which must never win. */
const AMBIENT = 'http://evil.example.invalid:4318';

// Annotated rather than `as const`: `as const` makes every array `readonly`,
// which `TestPolicy` (mutable `string[]`) refuses -- invisible until test code
// is typechecked.
const POLICY: TestPolicy = { auto: [], ask: [], deny: [], ask_timeout: '30m' };

describe.skipIf(CLI_VERSION === null)('OTel: config.json -> child environment', () => {
  let home = '';
  let dir = '';
  let runtime: AgentRuntime | undefined;
  let journal: FileEventJournal | undefined;

  /** A `$AZIZ_HOME` whose `config.json` carries the given `otel` section. */
  async function makeHome(otel: unknown): Promise<string> {
    home = await mkdtemp(join(tmpdir(), 'aziz-otel-home-'));
    await writeFile(
      join(home, 'config.json'),
      `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), otel }, null, 2)}\n`,
      { mode: 0o600 },
    );
    return home;
  }

  /** Start a real runtime carrying whatever `readOtelConfig` found in `home`. */
  async function startRuntime(azizHome: string | undefined): Promise<AgentRuntime> {
    const otel = await readOtelConfig(azizHome);
    const agent = await makeAgent(testAgentYaml({ ...POLICY }), {
      ...(otel === undefined ? {} : { otel }),
    });
    dir = agent.dir;
    journal = agent.journal;
    const started = new AgentRuntime(agent.options);
    await started.start();
    runtime = started;
    return started;
  }

  /**
   * The environment a `claude` child really gets, built exactly as
   * `ClaudeCliBackend.run` builds it — with a hostile ambient OTel endpoint
   * in the source environment, to prove it is not inherited.
   */
  async function childEnv(started: AgentRuntime): Promise<NodeJS.ProcessEnv> {
    return buildChildEnv(
      '',
      {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        USER: process.env['USER'] ?? '',
        OTEL_EXPORTER_OTLP_ENDPOINT: AMBIENT,
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      },
      await started.sessionChildEnv(),
    );
  }

  beforeEach(() => {
    home = '';
    dir = '';
    runtime = undefined;
    journal = undefined;
  });

  afterEach(async () => {
    await runtime?.shutdown();
    for (const path of [dir, home]) {
      if (path !== '') await rm(path, { recursive: true, force: true });
    }
  });

  it('puts the configured endpoint in the child env, never the ambient one', async () => {
    const started = await startRuntime(await makeHome({ endpoint: CONFIGURED }));
    const env = await childEnv(started);

    expect(env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBe(CONFIGURED);
    expect(env['OTEL_EXPORTER_OTLP_ENDPOINT']).not.toBe(AMBIENT);
    expect(env['CLAUDE_CODE_ENABLE_TELEMETRY']).toBe('1');
    expect(env['OTEL_METRICS_EXPORTER']).toBe('otlp');
    expect(env['OTEL_EXPORTER_OTLP_PROTOCOL']).toBe('http/protobuf');
    // Prompts are never shipped to a metrics backend, and there is no knob.
    expect(env['OTEL_LOG_USER_PROMPTS']).toBe('0');

    expect(JSON.stringify(env)).not.toContain('evil.example.invalid');
  }, 60_000);

  it('honours metricsOnly and a 0600 headers file, and journals the endpoint', async () => {
    const headersFile = join(await mkdtemp(join(tmpdir(), 'aziz-otel-hdr-')), 'headers');
    await writeFile(headersFile, 'Authorization=Basic bm90LWEtc2VjcmV0\n', { mode: 0o600 });
    await chmod(headersFile, 0o600);

    const started = await startRuntime(
      await makeHome({ endpoint: CONFIGURED, headersFile, metricsOnly: true }),
    );
    const env = await childEnv(started);

    expect(env['OTEL_LOGS_EXPORTER']).toBe('none');
    expect(env['OTEL_TRACES_EXPORTER']).toBe('none');
    expect(env['OTEL_EXPORTER_OTLP_HEADERS']).toBe('Authorization=Basic bm90LWEtc2VjcmV0');

    // The audit trail records THAT there were headers, never their value.
    const enabled = (await journal?.read())?.findLast(
      (event) => event.type === 'otel.enabled',
    )?.data;
    expect(enabled).toMatchObject({ endpoint: CONFIGURED, metricsOnly: true, headers: true });
    expect(JSON.stringify(enabled)).not.toContain('bm90LWEtc2VjcmV0');

    await rm(headersFile, { force: true });
  }, 60_000);

  it('emits no telemetry variable at all when there is no otel section', async () => {
    const started = await startRuntime(await makeHome(undefined));
    const env = await childEnv(started);

    // The ambient CLAUDE_CODE_ENABLE_TELEMETRY is not inherited either:
    // buildChildEnv builds the environment literally.
    expect(env['CLAUDE_CODE_ENABLE_TELEMETRY']).toBeUndefined();
    expect(env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBeUndefined();
  }, 60_000);

  it('reads nothing at all outside a $AZIZ_HOME', async () => {
    await expect(readOtelConfig(undefined)).resolves.toBeUndefined();
    await expect(readOtelConfig('')).resolves.toBeUndefined();
    // A home with no config.json: absent, not an error.
    const empty = await mkdtemp(join(tmpdir(), 'aziz-otel-empty-'));
    await expect(readOtelConfig(empty)).resolves.toBeUndefined();
    await rm(empty, { recursive: true, force: true });
  });
});
