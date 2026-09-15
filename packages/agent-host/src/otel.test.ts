/**
 * `buildOtelEnv` (phase 4, plan decision 7 / revision 2 §6): pure tests plus
 * a real 0600/0644 headers file, a real symlink and a real directory on a
 * real tmpdir -- no mocks.
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildOtelEnv, InsecureHeadersFileError } from './otel.js';

describe('buildOtelEnv', () => {
  it('is entirely empty when no endpoint is configured', async () => {
    expect(await buildOtelEnv({})).toEqual({});
    expect(await buildOtelEnv({ endpoint: '' })).toEqual({});
    expect(await buildOtelEnv({ endpoint: '   ' })).toEqual({});
  });

  it('never reads process.env -- an inherited OTEL_* var never leaks through', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://inherited:4318';
    process.env.OTEL_LOG_USER_PROMPTS = '1';
    try {
      const env = await buildOtelEnv({ endpoint: 'https://collector.internal:4318' });
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://collector.internal:4318');
      expect(env.OTEL_LOG_USER_PROMPTS).toBe('0');
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      delete process.env.OTEL_LOG_USER_PROMPTS;
    }
  });

  it('builds the full env block for a configured endpoint, logs and traces on by default', async () => {
    const env = await buildOtelEnv({ endpoint: 'https://collector.internal:4318' });
    expect(env).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_METRICS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.internal:4318',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_LOG_USER_PROMPTS: '0',
    });
  });

  it('disables logs and traces exporters when metricsOnly is true', async () => {
    const env = await buildOtelEnv({
      endpoint: 'https://collector.internal:4318',
      metricsOnly: true,
    });
    expect(env.OTEL_LOGS_EXPORTER).toBe('none');
    expect(env.OTEL_TRACES_EXPORTER).toBe('none');
    expect(env.OTEL_METRICS_EXPORTER).toBe('otlp');
  });

  it('OTEL_LOG_USER_PROMPTS is always "0", with no config knob to override it', async () => {
    const env = await buildOtelEnv({
      endpoint: 'https://collector.internal:4318',
      // @ts-expect-error -- there is deliberately no such field on OtelConfig.
      logUserPrompts: true,
    });
    expect(env.OTEL_LOG_USER_PROMPTS).toBe('0');
  });
});

describe('buildOtelEnv headersFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-otel-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads a 0600 headers file verbatim, trimmed', async () => {
    const headersPath = join(dir, 'headers.txt');
    await writeFile(headersPath, 'Authorization=Bearer secret,X-Team=aziz\n', { mode: 0o600 });

    const env = await buildOtelEnv({
      endpoint: 'https://collector.internal:4318',
      headersFile: headersPath,
    });
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe('Authorization=Bearer secret,X-Team=aziz');
  });

  it('refuses a headers file that is not 0600', async () => {
    const headersPath = join(dir, 'headers.txt');
    await writeFile(headersPath, 'Authorization=Bearer secret', { mode: 0o644 });

    await expect(
      buildOtelEnv({ endpoint: 'https://collector.internal:4318', headersFile: headersPath }),
    ).rejects.toThrow(InsecureHeadersFileError);
  });

  it('refuses a SYMLINK to a 0600 file: the target mode proves nothing about the link', async () => {
    // Phase 4 review, minor 13. `stat` followed the link and reported the
    // target's 0600, so whoever could rewrite a world-writable symlink chose
    // which file's bytes became the collector's Authorization header.
    const realPath = join(dir, 'real-headers.txt');
    const linkPath = join(dir, 'headers-link.txt');
    await writeFile(realPath, 'Authorization=Bearer secret', { mode: 0o600 });
    await symlink(realPath, linkPath);

    await expect(
      buildOtelEnv({ endpoint: 'https://collector.internal:4318', headersFile: linkPath }),
    ).rejects.toThrow(InsecureHeadersFileError);
    await expect(
      buildOtelEnv({ endpoint: 'https://collector.internal:4318', headersFile: linkPath }),
    ).rejects.toThrow(/symlink/);
  });

  it('refuses a headers "file" that is a directory', async () => {
    const dirPath = join(dir, 'headers-dir');
    await mkdir(dirPath, { mode: 0o700 });
    await expect(
      buildOtelEnv({ endpoint: 'https://collector.internal:4318', headersFile: dirPath }),
    ).rejects.toThrow(/not a regular file/);
  });

  it('omits OTEL_EXPORTER_OTLP_HEADERS entirely when no headersFile is configured', async () => {
    const env = await buildOtelEnv({ endpoint: 'https://collector.internal:4318' });
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
  });
});
