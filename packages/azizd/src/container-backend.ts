/**
 * `ContainerBackend` — the {@link DaemonBackend} azizd runs in production
 * (phase 2, integration lot): one agent = one container built from the agent
 * image, one named volume, supervised by {@link Supervisor}.
 *
 * Shape of a `start`:
 *   1. `ensureVolume` — the agent's single named volume (`aziz-<name>-data`).
 *   2. `syncAgentDirToVolume` — the host directory `$AZIZ_HOME/agents/<name>`
 *      (agent.yaml, voice.md, secrets.age, identity/, state/) is copied into
 *      that volume through a throwaway tar container (see volume-sync.ts).
 *      Re-run before every start so an edited agent.yaml takes effect.
 *   3. create + start the container: `OpenStdin: false` and `AZIZ_IDLE=1`.
 *      Idle mode is the container default until Slack is connected: a
 *      chat-mode agent-host reads stdin and would exit on the immediate EOF
 *      Docker hands a container started without `-i` (lot D's finding).
 *      `AZIZ_IDLE=1` needs no stdin at all — it stays alive, drains its
 *      inbox and refreshes `state/heartbeat` (which the image HEALTHCHECK
 *      reads).
 *
 * The supervisor is owned by this backend (started in {@link start}, stopped
 * in {@link stop}) and writes to azizd's OWN audit journal,
 * `$AZIZ_HOME/azizd-audit.ndjson`, hash-chained with a 32-byte HMAC key kept
 * in `$AZIZ_HOME/azizd-hmac.key` (mode 0600, generated on first run). agent
 * journals live in their own vaults; azizd has no vault of its own, hence the
 * plain key file — deliberately simple, and protected exactly like the admin
 * socket, by file permissions inside the 0700 `$AZIZ_HOME`.
 *
 * No secret ever reaches `Config.Env` (see container-manager.ts): everything
 * an agent needs comes from the vault inside its volume.
 */

import { randomBytes } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { assertAgentName, isValidAgentName, FileEventJournal, pathExists } from '@aziz/core';

import type {
  AgentSummary,
  DaemonHealth,
  LifecycleRequest,
  LifecycleResponse,
} from './api-types.js';
import { AgentContainerManager, AGENT_LABEL } from './container-manager.js';
import { DockerApiError, type DockerClient, type ImageInspect } from './docker-client.js';
import { AgentNotFoundError, HttpError, type DaemonBackend } from './server.js';
import { Supervisor } from './supervisor.js';
import { syncAgentDirToVolume } from './volume-sync.js';

/** Default image tag, overridable with `AZIZ_AGENT_IMAGE`. */
export const DEFAULT_AGENT_IMAGE = 'aziz-agent:dev';

/** azizd's own audit journal, next to the admin socket. */
export const AZIZD_JOURNAL_FILE = 'azizd-audit.ndjson';
/** 0600 file holding the 32-byte HMAC key of that journal. */
export const AZIZD_HMAC_KEY_FILE = 'azizd-hmac.key';

export interface ContainerBackendOptions {
  azizHome: string;
  docker: DockerClient;
  /** Agent image tag (default `$AZIZ_AGENT_IMAGE` or {@link DEFAULT_AGENT_IMAGE}). */
  image?: string;
  /** Extra labels put on every container/volume (tests scope their cleanup with them). */
  labels?: Record<string, string>;
  /** Extra label filters restricting what the supervisor watches (tests). */
  labelFilters?: string[];
  /** Supervisor scan interval, ms. */
  supervisorIntervalMs?: number;
  /** First supervisor backoff delay, ms. */
  supervisorBackoffMs?: number;
  /** Hard memory limit per agent container, bytes. */
  memoryBytes?: number;
  /** CPU limit per agent container, nano-CPUs (1e9 == 1 core). */
  nanoCpus?: number;
}

/**
 * Read (or create) azizd's journal HMAC key. Same contract as agent-host's
 * `ensureJournalHmacKey`, minus the vault: the key file is 0600 inside the
 * 0700 `$AZIZ_HOME`.
 */
export async function ensureAzizdHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, AZIZD_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

/** Name of an agent's named volume. */
export function volumeNameFor(agent: string): string {
  return `aziz-${agent}-data`;
}

/**
 * Pin `DEFAULT_AGENT_IMAGE` (or its `AZIZ_AGENT_IMAGE` override) to an
 * immutable reference at deploy time (B8, container-manager.ts's own
 * `docker inspect` note: the Dockerfile pins ITS base by digest, but azizd
 * itself started containers straight off the mutable tag -- a later
 * `docker build -t aziz-agent:dev` could silently swap what a freshly
 * created container runs).
 *
 * `RepoDigests[0]` wins when present (a pushed/pulled image, comparable
 * across hosts). A purely local build never gets one -- `docker build` sets
 * only `Id` -- so the image id (`sha256:<hex>`) is used instead: exactly as
 * immutable for a single host, and the Docker Engine API accepts an id
 * directly as `ContainerSpec.Image`, no repository name required.
 */
export function resolvePinnedImageRef(inspect: ImageInspect): string {
  const digest = (inspect.RepoDigests ?? []).find((d) => d !== '');
  return digest ?? inspect.Id;
}

export class ContainerBackend implements DaemonBackend {
  private readonly azizHome: string;
  private readonly docker: DockerClient;
  private readonly manager: AgentContainerManager;
  private readonly image: string;
  private readonly labels: Record<string, string>;
  private readonly options: ContainerBackendOptions;
  private supervisor: Supervisor | undefined;
  private journal: FileEventJournal | undefined;

  constructor(options: ContainerBackendOptions) {
    this.options = options;
    this.azizHome = options.azizHome;
    this.docker = options.docker;
    this.manager = new AgentContainerManager(options.docker);
    this.image = options.image ?? process.env['AZIZ_AGENT_IMAGE'] ?? DEFAULT_AGENT_IMAGE;
    this.labels = options.labels ?? {};
  }

  /** Open azizd's audit journal and start supervising. Idempotent. */
  async start(): Promise<void> {
    if (this.supervisor !== undefined) return;
    const journal = FileEventJournal.create({
      filePath: join(this.azizHome, AZIZD_JOURNAL_FILE),
      hmacKey: await ensureAzizdHmacKey(this.azizHome),
    });
    this.journal = journal;
    const supervisor = new Supervisor({
      docker: this.docker,
      journal,
      ...(this.options.supervisorIntervalMs === undefined
        ? {}
        : { intervalMs: this.options.supervisorIntervalMs }),
      ...(this.options.supervisorBackoffMs === undefined
        ? {}
        : { baseBackoffMs: this.options.supervisorBackoffMs }),
      ...(this.options.labelFilters === undefined
        ? {}
        : { labelFilters: this.options.labelFilters }),
    });
    supervisor.start();
    this.supervisor = supervisor;
  }

  /** Stop supervising. The containers themselves are left running. */
  async stop(): Promise<void> {
    await this.supervisor?.stop();
    this.supervisor = undefined;
    this.journal = undefined;
  }

  /** azizd's own audit journal, once {@link start} has run. */
  auditJournal(): FileEventJournal | undefined {
    return this.journal;
  }

  /**
   * The live supervisor, once {@link start} has run. Exposed (like
   * {@link auditJournal}) so the supervision invariants can be asserted
   * against the real object rather than inferred, and so a future admin route
   * can report supervision state.
   */
  supervision(): Supervisor | undefined {
    return this.supervisor;
  }

  async health(): Promise<{ docker: DaemonHealth['docker'] }> {
    try {
      const version = await this.docker.version();
      return { docker: { ok: true, version: version.Version } };
    } catch (error) {
      return {
        docker: { ok: false, error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  /**
   * Every agent azizd knows: the union of the on-disk agent directories and
   * the containers labelled `aziz.agent` (a container whose directory was
   * removed by hand still shows up, rather than silently disappearing).
   */
  async listAgents(): Promise<AgentSummary[]> {
    const names = new Set(await this.agentNames());
    for (const container of await this.manager.listManaged(this.labelFilters())) {
      const agent = container.Labels[AGENT_LABEL];
      if (agent !== undefined && agent !== '') names.add(agent);
    }
    return Promise.all([...names].sort().map((name) => this.manager.agentSummary(name)));
  }

  async lifecycle(name: string, request: LifecycleRequest): Promise<LifecycleResponse> {
    const agentDir = this.agentDir(name);
    if (!(await pathExists(join(agentDir, 'agent.yaml')))) {
      throw new AgentNotFoundError(name);
    }
    switch (request.action) {
      case 'start':
        return this.startAgent(name, agentDir);
      case 'stop':
        return this.stopAgent(name);
      case 'restart':
        await this.stopAgent(name);
        return this.startAgent(name, agentDir);
      case 'freeze':
        return this.pauseAgent(name, 'freeze');
      case 'thaw':
        return this.pauseAgent(name, 'thaw');
    }
  }

  async logs(name: string, tail: number): Promise<string> {
    // Existence is a question about the disk, so it is answered before Docker
    // is even contacted: an unknown agent must 404 rather than surface a
    // daemon connection error.
    if (!(await pathExists(join(this.agentDir(name), 'agent.yaml')))) {
      throw new AgentNotFoundError(name);
    }
    const container = await this.manager.findByAgent(name);
    if (container === null) return '';
    const lines: string[] = [];
    for await (const entry of this.docker.logs(container.Id, { tail })) {
      lines.push(entry.line);
    }
    return lines.join('\n');
  }

  // -- internals ------------------------------------------------------------

  /**
   * The directory of agent `name`. The name comes from an HTTP path, so it is
   * validated before being joined: an unchecked `../..` would make the daemon
   * mount, sync and run a directory outside `$AZIZ_HOME` entirely.
   *
   * @throws {InvalidAgentNameError} when `name` is not `^[a-z][a-z0-9-]{0,31}$`.
   */
  private agentDir(name: string): string {
    return join(this.azizHome, 'agents', assertAgentName(name));
  }

  private labelFilters(): string[] {
    return Object.entries(this.labels).map(([key, value]) => `${key}=${value}`);
  }

  private async agentNames(): Promise<string[]> {
    try {
      const entries = await readdir(join(this.azizHome, 'agents'), { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && isValidAgentName(entry.name))
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  private async startAgent(name: string, agentDir: string): Promise<LifecycleResponse> {
    const volumeName = volumeNameFor(name);
    await this.manager.ensureVolume(volumeName, this.labels);
    await syncAgentDirToVolume(this.docker, {
      agentDir,
      volumeName,
      labels: this.labels,
    });

    const existing = await this.manager.findByAgent(name);
    let containerId: string;
    if (existing !== null) {
      // A manual start is the human intervention that clears a crash loop and
      // un-does the "intentionally stopped" mark a previous `stop` left. It
      // MUST happen before the early returns below (thaw / already running):
      // otherwise an agent whose `stop` failed half-way stays in the
      // supervisor's ignore set forever and is never restarted again.
      this.supervisor?.reset(existing.Id);
      const state = (await this.docker.inspectContainer(existing.Id)).State;
      if (state.Paused) {
        // A frozen agent is thawed rather than started: `start` on a paused
        // container is a Docker error, and the operator's intent is "run it".
        await this.manager.thaw(existing.Id);
        return { name, state: 'running' };
      }
      if (state.Running) return { name, state: 'running' };
      containerId = existing.Id;
    } else {
      // Pin at the moment the container is actually created (B8): resolving
      // the tag once here, rather than caching it on the backend, means a
      // `docker build` between two agent starts is picked up by the NEXT
      // start rather than requiring azizd to be restarted.
      const pinnedImage = resolvePinnedImageRef(await this.docker.inspectImage(this.image));
      containerId = await this.manager.createAgentContainer({
        name,
        image: pinnedImage,
        volumeName,
        labels: this.labels,
        // Idle mode: no Slack channel, no stdin loop (see the file header).
        env: { AZIZ_IDLE: '1' },
        openStdin: false,
        // Explicit, and deliberately NOT 'none': the agent needs egress for
        // the `claude` CLI and Slack Socket Mode (see container-manager.ts).
        networkMode: 'bridge',
        ...(this.options.memoryBytes === undefined
          ? {}
          : { memoryBytes: this.options.memoryBytes }),
        ...(this.options.nanoCpus === undefined ? {} : { nanoCpus: this.options.nanoCpus }),
      });
    }

    // Same clearing for the freshly created container (the existing-container
    // branch already did it above, before its early returns).
    this.supervisor?.reset(containerId);
    await this.manager.start(containerId);
    return { name, state: await this.manager.agentState(name) };
  }

  private async stopAgent(name: string): Promise<LifecycleResponse> {
    const container = await this.manager.findByAgent(name);
    if (container === null) return { name, state: 'stopped' };
    // Tell the supervisor first: without this it would see the container go
    // down mid-`stop` and dutifully restart it (it is doing its job).
    this.supervisor?.ignore(container.Id);
    let removed = false;
    try {
      const inspect = await this.docker.inspectContainer(container.Id);
      // A paused container cannot be stopped: unpause first, then stop.
      if (inspect.State.Paused) await this.manager.thaw(container.Id);
      try {
        await this.manager.stop(container.Id);
      } catch (error) {
        // 304 == already stopped.
        if (!(error instanceof DockerApiError) || error.statusCode !== 304) throw error;
      }
      // Removing (not just stopping) keeps `start` a clean create: the volume,
      // which holds every bit of state, survives.
      await this.manager.remove(container.Id);
      removed = true;
      return { name, state: 'stopped' };
    } finally {
      // The ignore mark above is only ever correct while the stop is on its
      // way to succeeding. If ANY step failed the container is still there,
      // and leaving it ignored would take it out of supervision for good
      // (the ignore set is only pruned when the container disappears): the
      // agent would silently never be restarted again. Failing loudly with a
      // supervised container is strictly better than a silent orphan.
      if (!removed) this.supervisor?.reset(container.Id);
    }
  }

  private async pauseAgent(name: string, action: 'freeze' | 'thaw'): Promise<LifecycleResponse> {
    const container = await this.manager.findByAgent(name);
    if (container === null) {
      throw new HttpError(409, `agent "${name}" : aucun conteneur (demarrez-le d'abord)`);
    }
    if (action === 'freeze') {
      await this.manager.freeze(container.Id);
    } else {
      await this.manager.thaw(container.Id);
    }
    return { name, state: await this.manager.agentState(name) };
  }
}
