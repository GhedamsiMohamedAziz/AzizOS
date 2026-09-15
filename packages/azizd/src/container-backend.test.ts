/**
 * PHASE 2 END CRITERION, end to end, against the REAL Docker daemon and the
 * REAL admin API. No mock anywhere:
 *
 *  - two agents with distinct identities (`leo`, `sara`), built by the real
 *    `@aziz/cli` primitives into a real `$AZIZ_HOME` (different agent.yaml,
 *    different age identity, different vault);
 *  - a real {@link ContainerBackend} on the real image `aziz-agent:dev`
 *    (built by the real script if the tag is missing — the layer cache makes
 *    a warm run fast), driven through a real {@link AdminServer} on a real
 *    unix socket in a tmpdir;
 *  - `docker kill` on leo's container, and the real {@link Supervisor}
 *    restarts it — proven by a `container.restarted` event in azizd's own
 *    hash-chained audit journal and by the container being up again;
 *  - freeze/thaw on sara (real `docker pause`/`unpause`), real log read
 *    (real 8-byte demux), real stop of both, real cleanup.
 *
 * Every container and volume this file creates carries
 * `aziz.test.suite=container-backend` so its `afterAll` sweep cannot touch
 * the other real-Docker suites running in parallel (lesson from lot B).
 */

import { request } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIdentityKit, ensureAgentLayout, renderAgentYaml, renderVoiceMd } from '@aziz/cli';
import { parseAgentConfig, type AuditEvent } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AGENT_IMAGE_TAG, ensureAgentImage } from './agent-image-build.js';
import type { AgentSummary, LifecycleResponse } from './api-types.js';
import {
  AZIZD_HMAC_KEY_FILE,
  ContainerBackend,
  ensureAzizdHmacKey,
  resolvePinnedImageRef,
  volumeNameFor,
} from './container-backend.js';
import { DockerApiError, DockerClient, resolveDockerSocketPath } from './docker-client.js';
import { AdminServer, AgentNotFoundError } from './server.js';
import { SYNC_IMAGE, syncAgentDirToVolume, VolumeSyncError } from './volume-sync.js';

const IMAGE_TAG = AGENT_IMAGE_TAG;

const TEST_LABEL = 'aziz.test';
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'container-backend';
const LABELS: Record<string, string> = { [TEST_LABEL]: '1', [SUITE_LABEL]: SUITE };
const FILTERS = [`${TEST_LABEL}=1`, `${SUITE_LABEL}=${SUITE}`];

const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[container-backend.test] SKIPPED (loud): no Docker socket found. The two-agent ' +
      'container end-to-end test (phase 2 end criterion) cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;
/** Same gate, for the secondary real-Docker describes below. */
const suiteDocker = suite;

/** One HTTP call against the real admin socket. */
async function api(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: payload === undefined ? {} : { 'content-type': 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function apiJson<T>(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const { status, text } = await api(socketPath, method, path, body);
  if (status < 200 || status >= 300) {
    throw new Error(`${method} ${path} -> ${String(status)}: ${text}`);
  }
  return JSON.parse(text) as T;
}

/** Poll until `probe` resolves truthy, or fail with what was last seen. */
async function waitUntil<T>(
  probe: () => Promise<T | null>,
  { timeoutMs, what, intervalMs = 500 }: { timeoutMs: number; what: string; intervalMs?: number },
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

suite('ContainerBackend: two real agents under real supervision', () => {
  const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
  let azizHome: string;
  let socketPath: string;
  let backend: ContainerBackend;
  let server: AdminServer;

  /** Real agent directory, produced by the exact functions `aziz agent create` uses. */
  async function createAgent(name: string, firstName: string): Promise<void> {
    const paths = await ensureAgentLayout(azizHome, name);
    await createIdentityKit({ name, firstName, paths });
    const agentYaml = renderAgentYaml({
      name,
      role: 'senior-engineer',
      firstName,
      displayName: firstName,
      handle: name,
      title: 'senior-engineer',
      email: `${name}@example.invalid`,
      timezone: 'Europe/Paris',
      gitName: `${firstName} (AZIZ)`,
      // Container mode: the config dir is the volume's own (plan rev. 2 §6).
      configDir: '/data/claude-config',
    });
    parseAgentConfig(agentYaml);
    await writeFile(paths.agentYaml, agentYaml, { mode: 0o600 });
    await writeFile(
      paths.voiceMd,
      renderVoiceMd({ firstName, displayName: firstName, role: 'senior-engineer' }),
      'utf8',
    );
  }

  function summaryOf(agents: AgentSummary[], name: string): AgentSummary {
    const found = agents.find((agent) => agent.name === name);
    if (found === undefined) throw new Error(`agent ${name} absent from /agents`);
    return found;
  }

  /** Live facts about an agent's container, straight from the daemon. */
  async function containerFacts(
    name: string,
  ): Promise<{ state: string; startedAt: string; health: string | undefined }> {
    const found = await docker.listContainers({
      all: true,
      labels: [...FILTERS, `aziz.agent=${name}`],
    });
    const id = found[0]?.Id;
    if (id === undefined) throw new Error(`no container for ${name}`);
    const state = (await docker.inspectContainer(id)).State;
    return { state: state.Status, startedAt: state.StartedAt, health: state.Health?.Status };
  }

  /** azizd's own audit journal (the supervisor's), read through the backend. */
  async function azizdEvents(): Promise<AuditEvent[]> {
    const journal = backend.auditJournal();
    if (journal === undefined) throw new Error('backend not started');
    return journal.read();
  }

  beforeAll(
    async () => {
      // L'image est construite pour de vrai quand les sources suivies ont
      // change, reutilisee sinon, et jamais en meme temps que la construction
      // de `agent-image.test.ts` (voir `agent-image-build.ts`). Plus strict
      // que l'ancien « l'etiquette existe » : celui-ci acceptait une image
      // d'un commit precedent.
      await ensureAgentImage();

      azizHome = await mkdtemp(join(tmpdir(), 'aziz-container-backend-'));
      await createAgent('leo', 'Leo');
      await createAgent('sara', 'Sara');

      backend = new ContainerBackend({
        azizHome,
        docker,
        image: IMAGE_TAG,
        labels: LABELS,
        labelFilters: FILTERS,
        // Tight loop: the whole point is to see a restart inside the test.
        supervisorIntervalMs: 1_000,
        supervisorBackoffMs: 500,
      });
      await backend.start();

      socketPath = join(azizHome, 'azizd.sock');
      server = new AdminServer({
        socketPath,
        backend,
        agentDir: (name: string) => join(azizHome, 'agents', name),
      });
      await server.start();
    },
    15 * 60 * 1000,
  );

  afterAll(async () => {
    await server?.stop().catch(() => undefined);
    await backend?.stop().catch(() => undefined);
    for (const container of await docker.listContainers({ all: true, labels: FILTERS })) {
      await docker.removeContainer(container.Id, { force: true }).catch(() => undefined);
    }
    for (const volume of await docker.listVolumes(FILTERS)) {
      await docker.removeVolume(volume.Name, true).catch(() => undefined);
    }
    // Belt and braces: the named volumes are addressed by name too, in case a
    // label was lost on an interrupted run.
    for (const name of ['leo', 'sara']) {
      await docker.removeVolume(volumeNameFor(name), true).catch(() => undefined);
    }
    if (azizHome !== undefined) await rm(azizHome, { recursive: true, force: true });
  }, 180_000);

  it('starts both agents as two real running containers, reported by the real admin API', async () => {
    for (const name of ['leo', 'sara']) {
      const result = await apiJson<LifecycleResponse>(
        socketPath,
        'POST',
        `/agents/${name}/lifecycle`,
        { action: 'start' },
      );
      expect(result.name).toBe(name);
    }

    const agents = await waitUntil(
      async () => {
        const list = await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents');
        const running = list.filter((agent) => agent.state === 'running');
        return running.length === 2 ? list : null;
      },
      { timeoutMs: 120_000, what: 'both agents running' },
    );

    const leo = summaryOf(agents, 'leo');
    const sara = summaryOf(agents, 'sara');
    expect(leo.containerId).not.toBeNull();
    expect(sara.containerId).not.toBeNull();
    expect(leo.containerId).not.toBe(sara.containerId);

    // Two distinct identities, each living in its own volume: the agent
    // name each container reports is its own.
    for (const name of ['leo', 'sara']) {
      const container = await docker.listContainers({
        all: true,
        labels: [...FILTERS, `aziz.agent=${name}`],
      });
      expect(container).toHaveLength(1);
      const inspect = await docker.inspectContainer(container[0]?.Id ?? '');
      // B8: the container was created off a resolved digest/id, not the
      // mutable tag `aziz-agent:dev` -- proven without a daemon round-trip by
      // `resolvePinnedImageRef (B8)` above (pure logic); here it is only
      // enough to see that the recorded image is NOT the bare tag.
      expect(inspect.Config.Image).not.toBe(IMAGE_TAG);
      expect(inspect.Config.Env).toContain('AZIZ_IDLE=1');
      // No stdin: idle mode must not depend on it (lot D's finding).
      expect(inspect.HostConfig.Binds).toContain(`${volumeNameFor(name)}:/data`);
      // No secret ever reaches Config.Env.
      expect((inspect.Config.Env ?? []).join('\n')).not.toMatch(/TOKEN|SECRET|KEY=/i);
    }

    // The daemon's health goes through the real Docker version call.
    const health = await apiJson<{ ok: boolean; docker: { ok: boolean } }>(
      socketPath,
      'GET',
      '/health',
    );
    expect(health.docker.ok).toBe(true);
  }, 240_000);

  it(
    'both agents survive without stdin: idle mode keeps the heartbeat fresh, ' +
      'so the image HEALTHCHECK reports healthy and nothing restarts',
    async () => {
      // The HEALTHCHECK is `host.pid exists` AND `heartbeat younger than
      // 90 s` — the second clause can only pass if the idle loop is really
      // ticking, which is what makes this the proof that AZIZ_IDLE=1 works
      // (a chat-mode host would already have exited on stdin EOF).
      for (const name of ['leo', 'sara']) {
        await waitUntil(
          async () => {
            const summary = await containerFacts(name);
            return summary.health === 'healthy' ? summary : null;
          },
          { timeoutMs: 120_000, what: `${name} reporting healthy`, intervalMs: 1_000 },
        );
      }

      // And it holds: no restart, same start time, across two heartbeat ticks.
      const startedAt = new Map<string, string>();
      for (const name of ['leo', 'sara']) {
        startedAt.set(name, (await containerFacts(name)).startedAt);
      }
      const until = Date.now() + 35_000;
      while (Date.now() < until) {
        for (const name of ['leo', 'sara']) {
          const summary = await containerFacts(name);
          expect(summary.state).toBe('running');
          expect(summary.startedAt).toBe(startedAt.get(name));
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      for (const name of ['leo', 'sara']) {
        expect((await containerFacts(name)).health).toBe('healthy');
      }
    },
    180_000,
  );

  it('restarts leo after a real `docker kill`, and journals container.restarted in azizd audit', async () => {
    const before = await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents');
    const leo = summaryOf(before, 'leo');
    expect(leo.state).toBe('running');
    const containerId = leo.containerId as string;
    const startedAt = (await docker.inspectContainer(containerId)).State.StartedAt;

    const killedAt = Date.now();
    await docker.killContainer(containerId);

    const event = await waitUntil(
      async () => {
        const events = await azizdEvents();
        return (
          events.find((e) => e.type === 'container.restarted' && e.agent === 'leo') ??
          (null as AuditEvent | null)
        );
      },
      { timeoutMs: 60_000, what: 'container.restarted for leo in azizd audit', intervalMs: 250 },
    );
    expect(event.data['containerId']).toBe(containerId);
    expect(Date.now() - killedAt).toBeLessThan(60_000);

    // Really back up, with a strictly later start time.
    const summary = await waitUntil(
      async () => {
        const list = await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents');
        const found = summaryOf(list, 'leo');
        return found.state === 'running' ? found : null;
      },
      { timeoutMs: 60_000, what: 'leo running again', intervalMs: 250 },
    );
    expect(summary.containerId).toBe(containerId);
    const restartedAt = (await docker.inspectContainer(containerId)).State.StartedAt;
    expect(Date.parse(restartedAt)).toBeGreaterThan(Date.parse(startedAt));

    // The azizd journal is hash-chained and intact.
    const journal = backend.auditJournal();
    expect(await journal?.verify()).toBeNull();

    // sara was not touched by leo's incident.
    const sara = summaryOf(await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents'), 'sara');
    expect(sara.state).toBe('running');
  }, 180_000);

  it('freezes and thaws sara through the admin API (real docker pause/unpause)', async () => {
    const frozen = await apiJson<LifecycleResponse>(socketPath, 'POST', '/agents/sara/lifecycle', {
      action: 'freeze',
    });
    expect(frozen.state).toBe('frozen');
    expect(
      summaryOf(await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents'), 'sara').state,
    ).toBe('frozen');

    // A frozen container is never restarted by the supervisor.
    await waitUntil(
      async () => {
        const events = await azizdEvents();
        return events.some((e) => e.type === 'container.frozen' && e.agent === 'sara')
          ? true
          : null;
      },
      { timeoutMs: 30_000, what: 'container.frozen for sara', intervalMs: 250 },
    );

    const thawed = await apiJson<LifecycleResponse>(socketPath, 'POST', '/agents/sara/lifecycle', {
      action: 'thaw',
    });
    expect(thawed.state).toBe('running');
  }, 120_000);

  it('start is idempotent, thaws a frozen agent, and restart gives a brand new container', async () => {
    // Already running: no second container, no churn.
    const runningId = summaryOf(
      await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents'),
      'sara',
    ).containerId;
    const again = await apiJson<LifecycleResponse>(socketPath, 'POST', '/agents/sara/lifecycle', {
      action: 'start',
    });
    expect(again.state).toBe('running');
    expect(
      summaryOf(await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents'), 'sara').containerId,
    ).toBe(runningId);

    // Frozen: `start` means "run it", i.e. unpause rather than a Docker error.
    await apiJson<LifecycleResponse>(socketPath, 'POST', '/agents/sara/lifecycle', {
      action: 'freeze',
    });
    const unfrozen = await apiJson<LifecycleResponse>(
      socketPath,
      'POST',
      '/agents/sara/lifecycle',
      { action: 'start' },
    );
    expect(unfrozen.state).toBe('running');
    expect((await containerFacts('sara')).state).toBe('running');

    // Restart: stop (container removed) then start (new container, same volume).
    const restarted = await apiJson<LifecycleResponse>(
      socketPath,
      'POST',
      '/agents/sara/lifecycle',
      { action: 'restart' },
    );
    expect(restarted.state).toBe('running');
    const newId = summaryOf(
      await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents'),
      'sara',
    ).containerId;
    expect(newId).not.toBe(runningId);
  }, 240_000);

  it('serves readable, demultiplexed container logs through the admin API', async () => {
    const { status, text } = await api(socketPath, 'GET', '/agents/leo/logs?tail=50');
    expect(status).toBe(200);
    // Demultiplexed: Docker's raw stream would carry the 8-byte frame headers
    // (a NUL-padded stream byte plus a binary length) inline. Readable text
    // has no such control bytes.
    const controlBytes = [...text].filter((char) => {
      const code = char.charCodeAt(0);
      return code < 9 || (code > 13 && code < 32);
    });
    expect(controlBytes).toEqual([]);
  }, 60_000);

  it('stops both agents: no container left, volumes (the state) kept', async () => {
    for (const name of ['leo', 'sara']) {
      const result = await apiJson<LifecycleResponse>(
        socketPath,
        'POST',
        `/agents/${name}/lifecycle`,
        { action: 'stop' },
      );
      expect(result.state).toBe('stopped');
    }

    // `stop` returns as soon as the daemon has ACCEPTED the removal; the
    // container leaves the list a moment later. Asserting on the list right
    // here is the classic "assert on a state a concurrent writer is still
    // reaching" flake (lesson from lot B, and the one this test used to hit
    // on a loaded machine), so this polls to a wide deadline instead. The
    // label filter is this suite's own (`aziz.test.suite=container-backend`),
    // so a container another real-Docker suite is running in parallel can
    // neither satisfy nor break this wait.
    await waitUntil(
      async () =>
        (await docker.listContainers({ all: true, labels: FILTERS })).length === 0 ? true : null,
      { timeoutMs: 120_000, what: "every container of this suite to be gone after 'stop'" },
    );

    const agents = await waitUntil(
      async () => {
        const listed = await apiJson<AgentSummary[]>(socketPath, 'GET', '/agents');
        return listed.every((agent) => agent.state === 'unknown') ? listed : null;
      },
      { timeoutMs: 60_000, what: 'the admin API to report both agents as stopped' },
    );
    expect(agents.map((agent) => agent.name).sort()).toEqual(['leo', 'sara']);

    // The supervisor did not resurrect them (it was told they were stopped on
    // purpose). This is a NEGATIVE assertion, so it cannot be polled *for*:
    // it is observed over a window instead — several supervisor scans wide
    // (interval 1 s), checked continuously so a resurrection fails fast
    // rather than being missed between two sleeps.
    const settleDeadline = Date.now() + 5_000;
    while (Date.now() < settleDeadline) {
      expect(await docker.listContainers({ all: true, labels: FILTERS })).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    // The state survives the containers: the named volumes are still there.
    // Polled too — volume bookkeeping is asynchronous on the daemon side.
    const volumes = await waitUntil(
      async () => {
        const listed = await docker.listVolumes(FILTERS);
        return listed.length === 2 ? listed : null;
      },
      { timeoutMs: 60_000, what: "both agent volumes to still be listed after 'stop'" },
    );
    expect(volumes.map((volume) => volume.Name).sort()).toEqual(
      [volumeNameFor('leo'), volumeNameFor('sara')].sort(),
    );
    // Suite isolation is what makes every assertion above safe next to the
    // other real-Docker suites: prove the label is really on the artefacts,
    // not merely in the query that found them.
    for (const volume of volumes) {
      expect(volume.Labels?.[SUITE_LABEL]).toBe(SUITE);
    }
  }, 300_000);
});

/**
 * Paths that need no agent image (and, for the first group, no Docker daemon
 * at all): a real backend pointed at a real-but-dead socket path, real
 * tmpdirs, real files. Still no mock — a socket that does not exist is
 * exactly what azizd meets on a machine without Docker.
 */
describe('ContainerBackend: error and edge paths', () => {
  const DEAD_SOCKET = '/nonexistent/aziz-no-docker.sock';
  let home: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'aziz-backend-edge-'));
  });

  afterAll(async () => {
    if (home !== undefined) await rm(home, { recursive: true, force: true });
  });

  function deadBackend(azizHome: string): ContainerBackend {
    return new ContainerBackend({
      azizHome,
      docker: new DockerClient({ socketPath: DEAD_SOCKET }),
    });
  }

  it('names an agent volume after the agent', () => {
    expect(volumeNameFor('leo')).toBe('aziz-leo-data');
  });

  describe('resolvePinnedImageRef (B8)', () => {
    // Real `docker image inspect --format '{{json .}}'` output, trimmed to
    // the two fields this function reads -- captured against a real local
    // daemon (`docker pull busybox:latest && docker image inspect
    // busybox:latest`), not hand-invented.
    it('prefers the first RepoDigests entry, real output from a pulled image', () => {
      const inspect = {
        Id: 'sha256:dc2d74b28e4cf8984fa52af1f39bc7c3d9c73760b41a74d629f5d11b1ab28616',
        RepoDigests: [
          'busybox@sha256:dc2d74b28e4cf8984fa52af1f39bc7c3d9c73760b41a74d629f5d11b1ab28616',
        ],
      };
      expect(resolvePinnedImageRef(inspect)).toBe(
        'busybox@sha256:dc2d74b28e4cf8984fa52af1f39bc7c3d9c73760b41a74d629f5d11b1ab28616',
      );
    });

    // A purely local build with the classic (non-containerd) storage driver
    // never gets pushed or pulled, so the daemon leaves RepoDigests `null` --
    // the documented shape of `docker image inspect` for that case. The image
    // id alone is what B8 falls back to, and it is exactly as immutable for
    // local use: it is the content hash of the image, and the Docker Engine
    // API accepts it directly as `ContainerSpec.Image`.
    it('falls back to the image Id when RepoDigests is null (local build, no push)', () => {
      const inspect = {
        Id: 'sha256:26641f03d6a79ba58a993384f94ede1dea3b73edb1077fabc6bfcecbc1fadb34',
        RepoDigests: null,
      };
      expect(resolvePinnedImageRef(inspect)).toBe(
        'sha256:26641f03d6a79ba58a993384f94ede1dea3b73edb1077fabc6bfcecbc1fadb34',
      );
    });

    it('falls back to the image Id when RepoDigests is an empty array', () => {
      const inspect = { Id: 'sha256:deadbeef', RepoDigests: [] };
      expect(resolvePinnedImageRef(inspect)).toBe('sha256:deadbeef');
    });

    it('skips a blank RepoDigests entry rather than pinning to an empty reference', () => {
      const inspect = {
        Id: 'sha256:deadbeef',
        RepoDigests: ['', 'aziz-agent@sha256:cafef00d'],
      };
      expect(resolvePinnedImageRef(inspect)).toBe('aziz-agent@sha256:cafef00d');
    });
  });

  it('generates a 32-byte 0600 HMAC key once, then reuses it', async () => {
    const dir = await mkdtemp(join(home, 'hmac-'));
    const first = await ensureAzizdHmacKey(dir);
    expect(first).toHaveLength(32);
    const mode = (await stat(join(dir, AZIZD_HMAC_KEY_FILE))).mode & 0o777;
    expect(mode).toBe(0o600);
    expect((await ensureAzizdHmacKey(dir)).toString('hex')).toBe(first.toString('hex'));
  });

  it('replaces a truncated HMAC key file rather than signing with a short key', async () => {
    const dir = await mkdtemp(join(home, 'hmac-bad-'));
    await writeFile(join(dir, AZIZD_HMAC_KEY_FILE), 'deadbeef\n', { mode: 0o600 });
    const key = await ensureAzizdHmacKey(dir);
    expect(key).toHaveLength(32);
    expect(key.toString('hex')).not.toBe('deadbeef');
  });

  it('reports docker KO (with the real error) instead of throwing, when the socket is dead', async () => {
    const health = await deadBackend(home).health();
    expect(health.docker.ok).toBe(false);
    expect(health.docker.error).toBeTruthy();
  });

  it('404s an unknown agent on lifecycle and logs before touching Docker', async () => {
    const backend = deadBackend(home);
    await expect(backend.lifecycle('ghost', { action: 'start' })).rejects.toBeInstanceOf(
      AgentNotFoundError,
    );
    await expect(backend.logs('ghost', 10)).rejects.toBeInstanceOf(AgentNotFoundError);
  });

  suiteDocker('against the real daemon, without any agent image', () => {
    const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
    let backend: ContainerBackend;
    let edgeHome: string;

    beforeAll(async () => {
      edgeHome = await mkdtemp(join(tmpdir(), 'aziz-backend-edge-docker-'));
      await mkdir(join(edgeHome, 'agents', 'nobody'), { recursive: true });
      await writeFile(join(edgeHome, 'agents', 'nobody', 'agent.yaml'), 'name: nobody\n');
      backend = new ContainerBackend({
        azizHome: edgeHome,
        docker,
        image: IMAGE_TAG,
        labels: LABELS,
        labelFilters: FILTERS,
      });
    });

    afterAll(async () => {
      await rm(edgeHome, { recursive: true, force: true });
    });

    it('lists a known-but-never-started agent as unknown, with empty logs', async () => {
      const agents = await backend.listAgents();
      expect(agents).toEqual([
        { name: 'nobody', containerId: null, state: 'unknown', startedAt: null, restarts: 0 },
      ]);
      await expect(backend.logs('nobody', 10)).resolves.toBe('');
    });

    it('stop is a no-op for an agent with no container; freeze/thaw are a 409', async () => {
      await expect(backend.lifecycle('nobody', { action: 'stop' })).resolves.toEqual({
        name: 'nobody',
        state: 'stopped',
      });
      for (const action of ['freeze', 'thaw'] as const) {
        await expect(backend.lifecycle('nobody', { action })).rejects.toMatchObject({
          status: 409,
        });
      }
    });

    it('reports the real Docker version through health()', async () => {
      const health = await backend.health();
      expect(health.docker.ok).toBe(true);
      expect(health.docker.version).toBeTruthy();
    });
  });
});

/**
 * A REAL {@link DockerClient} against the REAL daemon, with ONE fault injected:
 * `stopContainer` fails for one designated container id, once, with a real
 * {@link DockerApiError}. Every other call — create, start, inspect, list,
 * kill, remove, logs, volumes — is the untouched parent implementation talking
 * to the real daemon.
 *
 * This is fault injection, not a mock: nothing here stands in for Docker, and
 * the daemon really runs the containers this test observes. It exists because
 * "the daemon refuses a stop" (a busy device, a container stuck in `D` state,
 * a plugin error — anything that is not the 304 "already stopped") cannot be
 * provoked on demand from the outside, and it is exactly the case where azizd
 * used to lose an agent: the id stayed in the supervisor's ignore set and the
 * agent was never restarted again, silently.
 */
class StopFailingDockerClient extends DockerClient {
  /** Container id whose next `stop` must fail; cleared after it fired. */
  failStopFor: string | null = null;

  override async stopContainer(id: string, timeoutSeconds = 10): Promise<void> {
    if (this.failStopFor === id) {
      this.failStopFor = null;
      throw new DockerApiError(500, 'cannot stop container: injected failure');
    }
    await super.stopContainer(id, timeoutSeconds);
  }
}

suiteDocker('a failed stop must never leave an agent unsupervised', () => {
  const SUITE_STOPFAIL = 'container-backend-stopfail';
  const FAIL_LABELS: Record<string, string> = {
    [TEST_LABEL]: '1',
    [SUITE_LABEL]: SUITE_STOPFAIL,
  };
  const FAIL_FILTERS = [`${TEST_LABEL}=1`, `${SUITE_LABEL}=${SUITE_STOPFAIL}`];

  const docker = new StopFailingDockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
  let azizHome: string;
  let backend: ContainerBackend;

  /** The live container of `dana`, or null. */
  async function containerId(): Promise<string | null> {
    const found = await docker.listContainers({
      all: true,
      labels: [...FAIL_FILTERS, 'aziz.agent=dana'],
    });
    return found[0]?.Id ?? null;
  }

  /** Bring dana up and return her (real) container id. */
  async function startDana(): Promise<string> {
    await backend.lifecycle('dana', { action: 'start' });
    return waitUntil(
      async () => {
        const id = await containerId();
        if (id === null) return null;
        return (await docker.inspectContainer(id)).State.Running ? id : null;
      },
      { timeoutMs: 120_000, what: 'dana running', intervalMs: 250 },
    );
  }

  /**
   * Kill the container for real and wait for the supervisor to bring it back.
   * This is the only honest proof that supervision is still in effect: the
   * ignore set is private state, but a restart is observable.
   */
  async function expectSupervisionRestarts(id: string, since: number): Promise<void> {
    await docker.killContainer(id);
    await waitUntil(
      async () => {
        const events = (await backend.auditJournal()?.read()) ?? [];
        return events.some(
          (event) =>
            event.type === 'container.restarted' &&
            event.data['containerId'] === id &&
            event.seq > since,
        )
          ? true
          : null;
      },
      { timeoutMs: 90_000, what: `container.restarted for dana (${id})`, intervalMs: 250 },
    );
  }

  /** Highest sequence number currently in azizd's journal. */
  async function journalHead(): Promise<number> {
    const events = (await backend.auditJournal()?.read()) ?? [];
    return events.at(-1)?.seq ?? 0;
  }

  beforeAll(
    async () => {
      await ensureAgentImage();

      azizHome = await mkdtemp(join(tmpdir(), 'aziz-stopfail-'));
      const paths = await ensureAgentLayout(azizHome, 'dana');
      await createIdentityKit({ name: 'dana', firstName: 'Dana', paths });
      const agentYaml = renderAgentYaml({
        name: 'dana',
        role: 'senior-engineer',
        firstName: 'Dana',
        displayName: 'Dana',
        handle: 'dana',
        title: 'senior-engineer',
        email: 'dana@example.invalid',
        timezone: 'Europe/Paris',
        gitName: 'Dana (AZIZ)',
        configDir: '/data/claude-config',
      });
      parseAgentConfig(agentYaml);
      await writeFile(paths.agentYaml, agentYaml, { mode: 0o600 });
      await writeFile(
        paths.voiceMd,
        renderVoiceMd({ firstName: 'Dana', displayName: 'Dana', role: 'senior-engineer' }),
        'utf8',
      );

      backend = new ContainerBackend({
        azizHome,
        docker,
        image: IMAGE_TAG,
        labels: FAIL_LABELS,
        labelFilters: FAIL_FILTERS,
        supervisorIntervalMs: 1_000,
        supervisorBackoffMs: 500,
      });
      await backend.start();
    },
    15 * 60 * 1000,
  );

  afterAll(async () => {
    await backend?.stop().catch(() => undefined);
    for (const container of await docker.listContainers({ all: true, labels: FAIL_FILTERS })) {
      await docker.removeContainer(container.Id, { force: true }).catch(() => undefined);
    }
    for (const volume of await docker.listVolumes(FAIL_FILTERS)) {
      await docker.removeVolume(volume.Name, true).catch(() => undefined);
    }
    await docker.removeVolume(volumeNameFor('dana'), true).catch(() => undefined);
    if (azizHome !== undefined) await rm(azizHome, { recursive: true, force: true });
  }, 180_000);

  it('keeps supervising the container when `stop` fails for real', async () => {
    const id = await startDana();
    const head = await journalHead();

    // The daemon refuses the stop: the admin API must surface the failure...
    docker.failStopFor = id;
    await expect(backend.lifecycle('dana', { action: 'stop' })).rejects.toBeInstanceOf(
      DockerApiError,
    );

    // ...and the container is still there, still running.
    expect(await containerId()).toBe(id);
    expect((await docker.inspectContainer(id)).State.Running).toBe(true);

    // The invariant: a failed stop must NOT have taken the agent out of
    // supervision. Killing it now really brings the supervisor back to work.
    await expectSupervisionRestarts(id, head);
  }, 300_000);

  it('a manual `start` clears the ignore mark even when the agent is already running', async () => {
    const id = await startDana();

    // The state a half-failed stop leaves behind, set through the supervisor's
    // own real API (this is the object azizd actually runs, not a stand-in).
    const supervisor = backend.supervision();
    expect(supervisor).toBeDefined();
    supervisor?.ignore(id);

    // `start` on an already-running agent returns early — and must still have
    // cleared the mark before doing so.
    await expect(backend.lifecycle('dana', { action: 'start' })).resolves.toMatchObject({
      name: 'dana',
      state: 'running',
    });

    const head = await journalHead();
    await expectSupervisionRestarts(id, head);
  }, 300_000);
});

suiteDocker('syncAgentDirToVolume (real containers)', () => {
  const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
  const volumeName = `aziz-test-sync-${Math.random().toString(36).slice(2, 10)}`;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-sync-'));
    await docker.createVolume(volumeName, LABELS);
  }, 300_000);

  afterAll(async () => {
    await docker.removeVolume(volumeName, true).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it('copies a real directory into a real volume', async () => {
    await writeFile(join(dir, 'agent.yaml'), 'name: sync\n');
    await syncAgentDirToVolume(docker, { agentDir: dir, volumeName, labels: LABELS });
    // Read it back through a second container: the only way to see inside a
    // named volume without root on the daemon's storage.
    const created = await docker.createContainer({
      Image: SYNC_IMAGE,
      Cmd: ['cat', '/dst/agent.yaml'],
      Labels: LABELS,
      HostConfig: { Binds: [`${volumeName}:/dst`] },
    });
    await docker.startContainer(created.Id);
    const lines: string[] = [];
    for await (const entry of docker.logs(created.Id, { follow: true })) lines.push(entry.line);
    await docker.removeContainer(created.Id, { force: true });
    expect(lines.join('\n')).toContain('name: sync');
  }, 300_000);

  it('fails loudly (with the container output) when the copy itself fails', async () => {
    // A FILE bound at /src: `tar -C /src` cannot chdir into it, so the helper
    // container really exits non-zero.
    const file = join(dir, 'not-a-directory');
    await writeFile(file, 'x');
    await expect(
      syncAgentDirToVolume(docker, { agentDir: file, volumeName, labels: LABELS }),
    ).rejects.toBeInstanceOf(VolumeSyncError);
  }, 300_000);
});
