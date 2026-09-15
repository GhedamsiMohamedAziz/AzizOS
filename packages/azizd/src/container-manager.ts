/**
 * Agent -> container translation (phase 2, lot B).
 *
 * Hard rules encoded here, from docs/plans/phase-2.md (decision 9, rev. 2 §3, §8):
 *  - `RestartPolicy: { Name: 'no' }` — azizd is the ONLY supervisor. Docker
 *    must never race the backoff loop in supervisor.ts.
 *  - No secret ever reaches `Config.Env`: `docker inspect` returns it in clear
 *    to anyone who can read the socket. Secrets live in the vault on /data and
 *    only enter the env of the child processes agent-host spawns.
 *  - `CapDrop: ALL` + `no-new-privileges`, non-root uid 1000, one named volume
 *    mounted at /data, and no published port at all.
 *  - The Docker socket is NEVER bound into an agent container.
 */

import type { AgentSummary } from './api-types.js';
import type { ContainerInspect, ContainerListItem, ContainerSpec } from './docker-client.js';
import { DockerApiError, type DockerClient } from './docker-client.js';

/** Label carried by every container azizd owns. */
export const MANAGED_LABEL = 'aziz.managed';
/** Label carrying the agent name. */
export const AGENT_LABEL = 'aziz.agent';
/** Mount point of the agent's single named volume, inside the container. */
export const AGENT_DATA_DIR = '/data';

export interface CreateAgentContainerOptions {
  /** Agent name; becomes the container name (`aziz-<name>`) and the `aziz.agent` label. */
  name: string;
  /** Image tag, already present or pullable. */
  image: string;
  /** Named volume mounted at /data. */
  volumeName: string;
  /** Hard memory limit in bytes (agent.yaml `limits`). */
  memoryBytes?: number;
  /** CPU limit in nano-CPUs (1e9 == 1 core). */
  nanoCpus?: number;
  /** Override the image entrypoint/command (tests, lot D image later). */
  cmd?: string[];
  /** Extra labels (tests tag their containers `aziz.test=1`). */
  labels?: Record<string, string>;
  /** Non-secret environment only. Rejected if a value looks like a secret. */
  env?: Record<string, string>;
  /**
   * Keep stdin open (`docker run -i`). Only needed by a chat-mode agent-host,
   * which reads stdin in a loop and exits on EOF; the container mode azizd
   * starts (`AZIZ_IDLE=1`) never reads stdin, so this defaults to false.
   */
  openStdin?: boolean;
  /**
   * Docker network mode of the container. Left to the caller on purpose and
   * NOT defaulted to `'none'` here: a real agent needs egress (the `claude`
   * CLI talks to the Anthropic API, the Slack Socket Mode client opens a
   * websocket), so cutting the network by default would break every agent.
   * {@link ContainerBackend} passes `'bridge'`; an offline agent (a pure
   * local-tooling one) can be given `'none'` explicitly.
   */
  networkMode?: string;
  /**
   * Mount the container's root filesystem read-only. Defaults to `false`
   * (field omitted) because the `claude` CLI writes inside `$HOME`
   * (`~/.claude*`, its config and session cache) and npm/node write temp
   * files: a read-only rootfs would need a tmpfs for each of those and is not
   * worth the fragility while `/data` — the only place state must persist —
   * is already the single writable volume.
   */
  readonlyRootfs?: boolean;
}

/** Thrown when a caller tries to smuggle a secret into the container env. */
export class ContainerEnvSecretError extends Error {
  constructor(key: string) {
    super(
      `refusing to put ${key} in the container environment: docker inspect exposes Config.Env in clear`,
    );
    this.name = 'ContainerEnvSecretError';
  }
}

/**
 * Fragments that must never appear ANYWHERE in an env var name: they are long
 * and specific enough that a substring match cannot produce a false positive.
 */
const FORBIDDEN_ENV_SUBSTRINGS = [
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'PRIVATE_KEY',
  'API_KEY',
  'APIKEY',
  'OAUTH',
];

/**
 * Short words that are only meaningful as a WHOLE segment of the name
 * (`GITHUB_PAT`, `PAT`, `SIGNING_KEY`, `KEY`). Matching them as substrings
 * would reject innocent names such as `COMPATIBILITY_MODE` or `KEYBOARD`.
 */
const FORBIDDEN_ENV_WORDS = ['PAT', 'KEY'];

/** True when `key` is a name a secret would plausibly hide behind. */
export function isForbiddenEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_ENV_SUBSTRINGS.some((needle) => upper.includes(needle))) return true;
  return upper.split(/[^A-Z0-9]+/).some((segment) => FORBIDDEN_ENV_WORDS.includes(segment));
}

export function containerNameFor(agent: string): string {
  return `aziz-${agent}`;
}

/**
 * Build the container spec for an agent. Pure: exported so the security
 * properties above can be asserted without touching the daemon.
 */
export function buildAgentContainerSpec(options: CreateAgentContainerOptions): ContainerSpec {
  const env = options.env ?? {};
  for (const key of Object.keys(env)) {
    if (isForbiddenEnvKey(key)) throw new ContainerEnvSecretError(key);
  }

  const spec: ContainerSpec = {
    Image: options.image,
    Tty: false,
    User: '1000:1000',
    WorkingDir: AGENT_DATA_DIR,
    Env: [`AZIZ_AGENT_DIR=${AGENT_DATA_DIR}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`)],
    Labels: {
      [AGENT_LABEL]: options.name,
      [MANAGED_LABEL]: '1',
      ...(options.labels ?? {}),
    },
    HostConfig: {
      Binds: [`${options.volumeName}:${AGENT_DATA_DIR}`],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      // azizd is the only supervisor — see supervisor.ts.
      RestartPolicy: { Name: 'no' },
      ...(options.memoryBytes === undefined ? {} : { Memory: options.memoryBytes }),
      ...(options.nanoCpus === undefined ? {} : { NanoCpus: options.nanoCpus }),
      ...(options.networkMode === undefined ? {} : { NetworkMode: options.networkMode }),
      ...(options.readonlyRootfs === true ? { ReadonlyRootfs: true } : {}),
    },
  };
  if (options.cmd !== undefined) spec.Cmd = options.cmd;
  if (options.openStdin === true) spec.OpenStdin = true;
  return spec;
}

/** Map a container inspect payload to the admin API's agent state. */
export function stateFromInspect(inspect: ContainerInspect): AgentSummary['state'] {
  const state = inspect.State;
  if (state.Paused) return 'frozen';
  if (state.Restarting) return 'restarting';
  if (state.Running) return 'running';
  switch (state.Status) {
    case 'exited':
    case 'created':
      return 'stopped';
    case 'dead':
      return 'unhealthy';
    default:
      return 'unknown';
  }
}

export class AgentContainerManager {
  constructor(private readonly docker: DockerClient) {}

  /** Create the agent's named volume if it does not exist yet. Idempotent. */
  async ensureVolume(name: string, labels: Record<string, string> = {}): Promise<void> {
    // POST /volumes/create is itself idempotent for an existing name, but it
    // would not re-apply labels; inspect first so the call stays a no-op.
    try {
      await this.docker.inspectVolume(name);
      return;
    } catch (error) {
      if (!(error instanceof DockerApiError) || error.statusCode !== 404) throw error;
    }
    await this.docker.createVolume(name, { [MANAGED_LABEL]: '1', ...labels });
  }

  /** Create (not start) the agent container. Returns its id. */
  async createAgentContainer(options: CreateAgentContainerOptions): Promise<string> {
    await this.ensureVolume(options.volumeName, options.labels ?? {});
    const created = await this.docker.createContainer(
      buildAgentContainerSpec(options),
      containerNameFor(options.name),
    );
    return created.Id;
  }

  /** Every container azizd manages, running or not. */
  listManaged(extraLabels: string[] = []): Promise<ContainerListItem[]> {
    return this.docker.listContainers({
      all: true,
      labels: [`${MANAGED_LABEL}=1`, ...extraLabels],
    });
  }

  /** Find the container of an agent by label, or null. */
  async findByAgent(name: string): Promise<ContainerListItem | null> {
    const found = await this.docker.listContainers({
      all: true,
      labels: [`${MANAGED_LABEL}=1`, `${AGENT_LABEL}=${name}`],
    });
    return found[0] ?? null;
  }

  /** Current admin-API state of an agent; `unknown` when it has no container. */
  async agentState(name: string): Promise<AgentSummary['state']> {
    const container = await this.findByAgent(name);
    if (container === null) return 'unknown';
    return stateFromInspect(await this.docker.inspectContainer(container.Id));
  }

  /** Full summary for the admin API. */
  async agentSummary(name: string): Promise<AgentSummary> {
    const container = await this.findByAgent(name);
    if (container === null) {
      return { name, containerId: null, state: 'unknown', startedAt: null, restarts: 0 };
    }
    const inspect = await this.docker.inspectContainer(container.Id);
    return {
      name,
      containerId: inspect.Id,
      state: stateFromInspect(inspect),
      startedAt: inspect.State.Running ? inspect.State.StartedAt : null,
      restarts: inspect.RestartCount,
    };
  }

  start(id: string): Promise<void> {
    return this.docker.startContainer(id);
  }

  stop(id: string, timeoutSeconds = 10): Promise<void> {
    return this.docker.stopContainer(id, timeoutSeconds);
  }

  /** freeze == docker pause (plan rev. 2, recommendation 10). */
  freeze(id: string): Promise<void> {
    return this.docker.pauseContainer(id);
  }

  /** thaw == docker unpause. */
  thaw(id: string): Promise<void> {
    return this.docker.unpauseContainer(id);
  }

  remove(id: string, force = true): Promise<void> {
    return this.docker.removeContainer(id, { force });
  }
}
