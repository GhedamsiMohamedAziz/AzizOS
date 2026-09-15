/**
 * OpenTelemetry pass-through for the `claude` CLI child (phase 4, plan
 * decision 7 / revision 2 §6).
 *
 * {@link buildOtelEnv} is pure and deliberately does not read
 * `process.env` anywhere: revision 2 §6 requires the endpoint to be FIGÉ
 * (frozen) in the host's own config (`$AZIZ_HOME/config.json`'s `otel`
 * section), never inherited from the process environment a container or a
 * shell happens to carry. Reading that file and extracting the `otel`
 * section is the caller's job (the spawn wiring, a later lot) -- this
 * function only turns an already-parsed config into the env block a child
 * process receives, so it is testable without ever touching a real
 * `$AZIZ_HOME`.
 *
 * `OTEL_LOG_USER_PROMPTS` is never set to anything but `'0'` -- there is no
 * config knob for it at all, on purpose (revision 2 §6: "OTEL_LOG_USER_PROMPTS
 * jamais"). A prompt is exactly the kind of content this system otherwise
 * treats as secret-adjacent (see `SecretMaterialError` in `@aziz/core`'s
 * `events.ts`); shipping it to a metrics backend by config mistake would be
 * a silent, hard-to-notice leak.
 */

import { lstat, readFile } from 'node:fs/promises';

import { createOplog } from '@aziz/core';

/** What `buildOtelEnv` reads from `$AZIZ_HOME/config.json`'s `otel` section. */
export interface OtelConfig {
  /** OTLP collector endpoint (e.g. Langfuse, Grafana Alloy). Telemetry is off entirely when absent/blank. */
  endpoint?: string | undefined;
  /** Path to a 0600 file holding `OTEL_EXPORTER_OTLP_HEADERS`-shaped content (`key1=value1,key2=value2`). */
  headersFile?: string | undefined;
  /** When true, disable logs and traces exporters -- metrics only. */
  metricsOnly?: boolean | undefined;
}

/**
 * Thrown when `headersFile` is not a plain, private (`0600`) regular file.
 * Refuses to read it.
 */
export class InsecureHeadersFileError extends Error {
  constructor(path: string, detail: string) {
    super(`refusing to read OTel headers from ${path}: ${detail}`);
    this.name = 'InsecureHeadersFileError';
  }
}

/**
 * Read an OTLP headers file, requiring it to be a REGULAR file with mode
 * `0600` (owner read/write only). The content is passed through verbatim
 * (trimmed), and is expected to already be in `OTEL_EXPORTER_OTLP_HEADERS`
 * syntax (`key1=value1,key2=value2`) -- this function does not parse or
 * validate that syntax, only the file's shape and permissions.
 *
 * `lstat`, never `stat` (phase 4 review, minor 13): `stat` follows the link,
 * so a symlink at `headersFile` reported the *target's* mode. A `0600` file
 * pointed at by a world-writable symlink passed the check, and whoever could
 * rewrite that symlink chose which file's content got shipped into the child's
 * environment as authorization headers. A symlink here is refused outright
 * rather than resolved: the config names a file, and the operator who wrote it
 * meant that file.
 *
 * The refusal is also warned about on stderr. Telemetry failing closed is
 * correct, but it is the kind of failure that otherwise shows up as "the
 * dashboards are empty" days later, with no clue why.
 *
 * @throws {InsecureHeadersFileError} when the path is a symlink, is not a
 * regular file, or its mode is not `0600`.
 */
async function readOtelHeaders(path: string): Promise<string> {
  const stats = await lstat(path);
  const refuse = (detail: string): never => {
    createOplog('aziz-agent-host').warn(`otel ${path}: ${detail} -- telemetry headers NOT sent`);
    throw new InsecureHeadersFileError(path, detail);
  };
  if (stats.isSymbolicLink()) {
    refuse('symlinks are refused (the mode of the target proves nothing about the link)');
  }
  if (!stats.isFile()) {
    refuse('not a regular file');
  }
  const mode = stats.mode & 0o777;
  if (mode !== 0o600) {
    refuse(`expected mode 0600, got 0${mode.toString(8)} -- fix with \`chmod 600 ${path}\``);
  }
  return (await readFile(path, 'utf8')).trim();
}

/**
 * Build the env block for a `claude` child, from an already-resolved
 * {@link OtelConfig}. Returns `{}` (telemetry entirely off) when `endpoint`
 * is absent or blank -- the safe default: a config with no `otel` section at
 * all must produce no telemetry env vars whatsoever, not an exporter
 * pointed at nothing.
 *
 * Nothing here reads `process.env`: every value in the returned object comes
 * from `config` or is a hard-coded constant (revision 2 §6).
 */
export async function buildOtelEnv(config: OtelConfig): Promise<Readonly<Record<string, string>>> {
  const endpoint = config.endpoint?.trim() ?? '';
  if (endpoint === '') {
    return {};
  }

  const metricsOnly = config.metricsOnly === true;
  const env: Record<string, string> = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_LOGS_EXPORTER: metricsOnly ? 'none' : 'otlp',
    OTEL_TRACES_EXPORTER: metricsOnly ? 'none' : 'otlp',
    // Hard-coded, never overridable from config: see module doc.
    OTEL_LOG_USER_PROMPTS: '0',
  };

  if (config.headersFile !== undefined && config.headersFile.trim() !== '') {
    const headers = await readOtelHeaders(config.headersFile);
    if (headers !== '') {
      env.OTEL_EXPORTER_OTLP_HEADERS = headers;
    }
  }

  return env;
}
