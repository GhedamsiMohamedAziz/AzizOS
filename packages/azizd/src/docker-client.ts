/**
 * Minimal Docker Engine API client over the local UNIX socket (phase 2, lot B).
 *
 * Zero npm dependencies: plain `node:http` with `socketPath`. The API version
 * is pinned to `/v1.44` (plan phase-2 rev. 2, recommendation 10) so a daemon
 * upgrade cannot silently change payload shapes under us.
 *
 * Socket resolution order (first existing wins):
 *   1. `DOCKER_HOST` — `unix://` only; anything else (tcp://, ssh://) is refused,
 *      because a TCP daemon is out of the threat model for phase 2.
 *   2. `/var/run/docker.sock`
 *   3. `~/.docker/run/docker.sock` (Docker Desktop's per-user socket)
 *
 * The daemon socket is root-equivalent: it is never mounted into an agent
 * container (plan decision 2).
 */

import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Docker Engine API version this client speaks. Pinned on purpose. */
export const DOCKER_API_VERSION = 'v1.44';

const DEFAULT_SOCKET_CANDIDATES = [
  '/var/run/docker.sock',
  join(homedir(), '.docker/run/docker.sock'),
];

/** A non-2xx reply from the Docker Engine API. */
export class DockerApiError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(`docker api ${statusCode}: ${message}`);
    this.name = 'DockerApiError';
    this.statusCode = statusCode;
  }
}

/** Thrown when no usable Docker socket can be found (or DOCKER_HOST is not unix://). */
export class DockerSocketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DockerSocketError';
  }
}

/**
 * Resolve the Docker socket path, or return null when none exists.
 * Exported so test suites can gate loudly instead of mocking a daemon.
 */
export function resolveDockerSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const host = env['DOCKER_HOST'];
  if (host !== undefined && host !== '') {
    if (!host.startsWith('unix://')) {
      throw new DockerSocketError(
        `DOCKER_HOST=${host} is not supported: azizd talks to the Docker daemon over a unix socket only`,
      );
    }
    const path = host.slice('unix://'.length);
    return existsSync(path) ? path : null;
  }
  for (const candidate of DEFAULT_SOCKET_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Wire types (only the fields azizd actually reads)
// ---------------------------------------------------------------------------

export interface DockerVersion {
  Version: string;
  ApiVersion: string;
  Os: string;
  Arch: string;
}

export interface HostConfigSpec {
  Binds?: string[];
  CapDrop?: string[];
  /** Capabilities added back after `CapDrop: ['ALL']` (least privilege). */
  CapAdd?: string[];
  SecurityOpt?: string[];
  /** Read-only container root filesystem (the mounted volumes stay writable). */
  ReadonlyRootfs?: boolean;
  RestartPolicy?: {
    Name: 'no' | 'always' | 'on-failure' | 'unless-stopped';
    MaximumRetryCount?: number;
  };
  Memory?: number;
  NanoCpus?: number;
  NetworkMode?: string;
  AutoRemove?: boolean;
}

export interface ContainerSpec {
  Image: string;
  Cmd?: string[];
  Entrypoint?: string[];
  Env?: string[];
  Labels?: Record<string, string>;
  User?: string;
  WorkingDir?: string;
  Tty?: boolean;
  /**
   * Keep the container's stdin open. Without it Docker hands the process an
   * immediate EOF: an agent-host in chat mode (no Slack tokens) then exits 0
   * a few milliseconds after start (verified empirically in
   * `agent-image.test.ts`). azizd starts agents in `AZIZ_IDLE=1` mode, which
   * needs no stdin at all, so this stays opt-in.
   */
  OpenStdin?: boolean;
  HostConfig?: HostConfigSpec;
}

export interface CreateContainerResult {
  Id: string;
  Warnings: string[];
}

export interface ContainerState {
  Status: 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
  Running: boolean;
  Paused: boolean;
  Restarting: boolean;
  ExitCode: number;
  StartedAt: string;
  FinishedAt: string;
  /** Present only for an image that declares a HEALTHCHECK (the agent image does). */
  Health?: { Status: 'starting' | 'healthy' | 'unhealthy'; FailingStreak: number };
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  Created: string;
  RestartCount: number;
  State: ContainerState;
  Config: {
    Image: string;
    Env: string[] | null;
    Labels: Record<string, string> | null;
    User: string;
  };
  HostConfig: HostConfigSpec;
}

export interface ContainerListItem {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
}

export interface ImageInspect {
  Id: string;
  /** `null`/empty for a purely local build (`docker build` never sets it -- only a registry push/pull does). */
  RepoDigests: string[] | null;
}

export interface VolumeInfo {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Labels: Record<string, string> | null;
}

/** One demultiplexed line of container output. */
export interface DockerLogLine {
  stream: 'stdout' | 'stderr';
  line: string;
}

interface RawResponse {
  statusCode: number;
  body: Buffer;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface DockerClientOptions {
  /** Explicit socket path; defaults to {@link resolveDockerSocketPath}. */
  socketPath?: string;
}

export class DockerClient {
  readonly socketPath: string;

  constructor(options: DockerClientOptions = {}) {
    const socketPath = options.socketPath ?? resolveDockerSocketPath();
    if (socketPath === null) {
      throw new DockerSocketError(
        'no Docker socket found (tried DOCKER_HOST, /var/run/docker.sock, ~/.docker/run/docker.sock)',
      );
    }
    this.socketPath = socketPath;
  }

  // -- transport -----------------------------------------------------------

  /** Issue a request and hand back the live response stream (no buffering). */
  private send(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ res: IncomingMessage; destroy: () => void }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path: `/${DOCKER_API_VERSION}${path}`,
          headers: {
            Host: 'docker',
            ...(payload === undefined
              ? {}
              : { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }),
          },
        },
        (res) => {
          resolve({ res, destroy: () => req.destroy() });
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private async raw(method: string, path: string, body?: unknown): Promise<RawResponse> {
    const { res } = await this.send(method, path, body);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    return { statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks) };
  }

  /** Request expecting a 2xx; throws {@link DockerApiError} otherwise. */
  private async call(method: string, path: string, body?: unknown): Promise<Buffer> {
    const { statusCode, body: out } = await this.raw(method, path, body);
    if (statusCode < 200 || statusCode >= 300) {
      throw new DockerApiError(statusCode, errorMessage(out));
    }
    return out;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const out = await this.call(method, path, body);
    return JSON.parse(out.toString('utf8')) as T;
  }

  // -- daemon --------------------------------------------------------------

  /** GET /_ping — resolves to the daemon's reply body ("OK"). */
  async ping(): Promise<string> {
    const out = await this.call('GET', '/_ping');
    return out.toString('utf8');
  }

  version(): Promise<DockerVersion> {
    return this.json<DockerVersion>('GET', '/version');
  }

  // -- images --------------------------------------------------------------

  /**
   * Pull `tag` (e.g. `node:24-slim`) and wait for the progress stream to end.
   * A `{"error": ...}` line anywhere in the stream fails the pull.
   */
  async pullImage(tag: string): Promise<void> {
    const [image, ref = 'latest'] = splitTag(tag);
    const query = new URLSearchParams({ fromImage: image, tag: ref });
    const { res } = await this.send('POST', `/images/create?${query.toString()}`);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300)
      throw new DockerApiError(status, errorMessage(Buffer.from(text)));
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const parsed = safeParse(line);
      const err = parsed?.['error'];
      if (typeof err === 'string') throw new DockerApiError(500, `pull ${tag} failed: ${err}`);
    }
  }

  /** GET /images/{name}/json — `Id` and `RepoDigests`, used to pin a mutable tag at deploy time (B8). */
  inspectImage(name: string): Promise<ImageInspect> {
    return this.json<ImageInspect>('GET', `/images/${encodeURIComponent(name)}/json`);
  }

  // -- containers ----------------------------------------------------------

  createContainer(spec: ContainerSpec, name?: string): Promise<CreateContainerResult> {
    const query = name === undefined ? '' : `?${new URLSearchParams({ name }).toString()}`;
    return this.json<CreateContainerResult>('POST', `/containers/create${query}`, spec);
  }

  async startContainer(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/start`);
  }

  async stopContainer(id: string, timeoutSeconds = 10): Promise<void> {
    await this.call('POST', `/containers/${id}/stop?t=${timeoutSeconds}`);
  }

  async killContainer(id: string, signal = 'SIGKILL'): Promise<void> {
    await this.call('POST', `/containers/${id}/kill?${new URLSearchParams({ signal }).toString()}`);
  }

  async removeContainer(
    id: string,
    options: { force?: boolean; volumes?: boolean } = {},
  ): Promise<void> {
    const query = new URLSearchParams({
      force: options.force === true ? 'true' : 'false',
      v: options.volumes === true ? 'true' : 'false',
    });
    await this.call('DELETE', `/containers/${id}?${query.toString()}`);
  }

  async pauseContainer(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/pause`);
  }

  async unpauseContainer(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/unpause`);
  }

  inspectContainer(id: string): Promise<ContainerInspect> {
    return this.json<ContainerInspect>('GET', `/containers/${id}/json`);
  }

  /** List containers; `labels` are `key=value` (or bare `key`) label filters. */
  listContainers(options: { all?: boolean; labels?: string[] } = {}): Promise<ContainerListItem[]> {
    const query = new URLSearchParams({ all: options.all === false ? 'false' : 'true' });
    if (options.labels !== undefined && options.labels.length > 0) {
      query.set('filters', JSON.stringify({ label: options.labels }));
    }
    return this.json<ContainerListItem[]>('GET', `/containers/json?${query.toString()}`);
  }

  // -- volumes -------------------------------------------------------------

  createVolume(name: string, labels: Record<string, string> = {}): Promise<VolumeInfo> {
    return this.json<VolumeInfo>('POST', '/volumes/create', { Name: name, Labels: labels });
  }

  inspectVolume(name: string): Promise<VolumeInfo> {
    return this.json<VolumeInfo>('GET', `/volumes/${name}`);
  }

  async removeVolume(name: string, force = false): Promise<void> {
    await this.call('DELETE', `/volumes/${name}?force=${force ? 'true' : 'false'}`);
  }

  async listVolumes(labels: string[] = []): Promise<VolumeInfo[]> {
    const query = new URLSearchParams();
    if (labels.length > 0) query.set('filters', JSON.stringify({ label: labels }));
    const out = await this.json<{ Volumes: VolumeInfo[] | null }>(
      'GET',
      `/volumes?${query.toString()}`,
    );
    return out.Volumes ?? [];
  }

  // -- logs ----------------------------------------------------------------

  /**
   * Stream container output, demultiplexing Docker's framed format
   * (8-byte header: `[stream(1), 0, 0, 0, size(4, big-endian)]`) into lines.
   *
   * Only valid for containers created with `Tty: false` (azizd always does).
   * Breaking out of the iteration destroys the underlying request, so
   * `{ follow: true }` is safe to abandon.
   */
  async *logs(
    id: string,
    options: { tail?: number; follow?: boolean } = {},
  ): AsyncIterable<DockerLogLine> {
    const query = new URLSearchParams({
      stdout: 'true',
      stderr: 'true',
      follow: options.follow === true ? 'true' : 'false',
      tail: options.tail === undefined ? 'all' : String(options.tail),
    });
    const { res, destroy } = await this.send('GET', `/containers/${id}/logs?${query.toString()}`);
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      throw new DockerApiError(status, errorMessage(Buffer.concat(chunks)));
    }

    let buffer = Buffer.alloc(0);
    const partial: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
    try {
      for await (const chunk of res) {
        buffer = Buffer.concat([buffer, chunk as Buffer]);
        while (buffer.length >= 8) {
          const size = buffer.readUInt32BE(4);
          if (buffer.length < 8 + size) break;
          const stream = buffer[0] === 2 ? 'stderr' : 'stdout';
          const payload = buffer.subarray(8, 8 + size).toString('utf8');
          buffer = buffer.subarray(8 + size);
          const combined = partial[stream] + payload;
          const lines = combined.split('\n');
          partial[stream] = lines.pop() ?? '';
          for (const line of lines) yield { stream, line };
        }
      }
      for (const stream of ['stdout', 'stderr'] as const) {
        if (partial[stream] !== '') yield { stream, line: partial[stream] };
      }
    } finally {
      destroy();
    }
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function splitTag(tag: string): [string, string | undefined] {
  const slash = tag.lastIndexOf('/');
  const colon = tag.lastIndexOf(':');
  if (colon > slash) return [tag.slice(0, colon), tag.slice(colon + 1)];
  return [tag, undefined];
}

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function errorMessage(body: Buffer): string {
  const text = body.toString('utf8').trim();
  const parsed = safeParse(text);
  const message = parsed?.['message'];
  return typeof message === 'string' ? message : text;
}
