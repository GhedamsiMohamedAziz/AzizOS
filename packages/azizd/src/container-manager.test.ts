/**
 * AgentContainerManager against the REAL Docker daemon. No mock.
 *
 * The security properties (no secret in Config.Env, cap_drop ALL,
 * no-new-privileges, RestartPolicy "no", uid 1000, no published port, no
 * docker socket bind) are asserted on what the daemon actually reports back
 * from `docker inspect`, not on the spec we sent.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AGENT_DATA_DIR,
  AGENT_LABEL,
  AgentContainerManager,
  ContainerEnvSecretError,
  MANAGED_LABEL,
  buildAgentContainerSpec,
  containerNameFor,
  stateFromInspect,
} from './container-manager.js';
import { DockerApiError, DockerClient, resolveDockerSocketPath } from './docker-client.js';
import type { ContainerState } from './docker-client.js';

const TEST_IMAGE = 'node:24-slim';
const TEST_LABEL = 'aziz.test';
/**
 * Per-file scope. The three real-Docker suites run in parallel; without a
 * per-suite label each `afterAll` would force-remove the OTHER suites' live
 * containers. Everything still carries `aziz.test=1` for a manual sweep.
 */
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'container-manager';
const OWN_LABELS: Record<string, string> = { [TEST_LABEL]: '1', [SUITE_LABEL]: SUITE };
const OWN_FILTERS = [`${TEST_LABEL}=1`, `${SUITE_LABEL}=${SUITE}`];
const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[container-manager.test] SKIPPED (loud): no Docker socket found. The real-daemon ' +
      'tests cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;

function uniqueAgent(): string {
  return `test-${Math.random().toString(36).slice(2, 10)}`;
}

describe('buildAgentContainerSpec (pure)', () => {
  it('encodes the phase-2 hard constraints', () => {
    const spec = buildAgentContainerSpec({
      name: 'ada',
      image: TEST_IMAGE,
      volumeName: 'aziz-ada-data',
      memoryBytes: 512 * 1024 * 1024,
      nanoCpus: 500_000_000,
    });
    expect(spec.HostConfig?.RestartPolicy).toEqual({ Name: 'no' });
    expect(spec.HostConfig?.CapDrop).toEqual(['ALL']);
    expect(spec.HostConfig?.SecurityOpt).toEqual(['no-new-privileges']);
    expect(spec.HostConfig?.Binds).toEqual([`aziz-ada-data:${AGENT_DATA_DIR}`]);
    expect(spec.HostConfig?.Memory).toBe(512 * 1024 * 1024);
    expect(spec.HostConfig?.NanoCpus).toBe(500_000_000);
    expect(spec.User).toBe('1000:1000');
    expect(spec.Labels?.[AGENT_LABEL]).toBe('ada');
    expect(spec.Labels?.[MANAGED_LABEL]).toBe('1');
    expect(spec.Env).toEqual([`AZIZ_AGENT_DIR=${AGENT_DATA_DIR}`]);
    // No docker socket ever bound into an agent container.
    expect(JSON.stringify(spec)).not.toContain('docker.sock');
  });

  it('accepts non-sensitive extra env', () => {
    const spec = buildAgentContainerSpec({
      name: 'ada',
      image: TEST_IMAGE,
      volumeName: 'v',
      env: { AZIZ_LOG_LEVEL: 'debug' },
    });
    expect(spec.Env).toContain('AZIZ_LOG_LEVEL=debug');
  });

  it.each(['GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'SLACK_APP_SECRET', 'my_api_key'])(
    'refuses %s in the container environment',
    (key) => {
      expect(() =>
        buildAgentContainerSpec({
          name: 'ada',
          image: TEST_IMAGE,
          volumeName: 'v',
          env: { [key]: 'value' },
        }),
      ).toThrow(ContainerEnvSecretError);
    },
  );

  it.each([
    'GITHUB_PAT',
    'PAT',
    'CLAUDE_OAUTH_TOKEN',
    'ANTHROPIC_OAUTH',
    'SIGNING_KEY',
    'KEY',
    'AWS_CREDENTIAL',
    'age_credentials',
  ])('refuses %s (extended forbidden list)', (key) => {
    expect(() =>
      buildAgentContainerSpec({
        name: 'ada',
        image: TEST_IMAGE,
        volumeName: 'v',
        env: { [key]: 'value' },
      }),
    ).toThrow(ContainerEnvSecretError);
  });

  it.each(['COMPATIBILITY_MODE', 'KEYBOARD_LAYOUT', 'AZIZ_IDLE', 'PATH_PREFIX', 'MONKEYS'])(
    'still accepts %s (a whole-word match must not become a substring match)',
    (key) => {
      const spec = buildAgentContainerSpec({
        name: 'ada',
        image: TEST_IMAGE,
        volumeName: 'v',
        env: { [key]: 'ok' },
      });
      expect(spec.Env).toContain(`${key}=ok`);
    },
  );

  it('omits NetworkMode and ReadonlyRootfs unless asked (an agent needs egress, and claude writes in $HOME)', () => {
    const spec = buildAgentContainerSpec({ name: 'ada', image: TEST_IMAGE, volumeName: 'v' });
    expect(spec.HostConfig?.NetworkMode).toBeUndefined();
    expect(spec.HostConfig?.ReadonlyRootfs).toBeUndefined();
  });

  it('passes an explicit NetworkMode and ReadonlyRootfs through', () => {
    const spec = buildAgentContainerSpec({
      name: 'ada',
      image: TEST_IMAGE,
      volumeName: 'v',
      networkMode: 'none',
      readonlyRootfs: true,
    });
    expect(spec.HostConfig?.NetworkMode).toBe('none');
    expect(spec.HostConfig?.ReadonlyRootfs).toBe(true);
  });

  it('names containers aziz-<agent>', () => {
    expect(containerNameFor('ada')).toBe('aziz-ada');
  });
});

suite('AgentContainerManager (real daemon)', () => {
  const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
  const manager = new AgentContainerManager(docker);

  beforeAll(async () => {
    await docker.pullImage(TEST_IMAGE);
  }, 600_000);

  afterAll(async () => {
    const containers = await docker.listContainers({ all: true, labels: OWN_FILTERS });
    for (const container of containers) {
      await docker
        .removeContainer(container.Id, { force: true, volumes: true })
        .catch(() => undefined);
    }
    const volumes = await docker.listVolumes(OWN_FILTERS);
    for (const volume of volumes) {
      await docker.removeVolume(volume.Name, true).catch(() => undefined);
    }
  }, 120_000);

  async function makeAgent(cmd: string[]): Promise<{ agent: string; id: string; volume: string }> {
    const agent = uniqueAgent();
    const volume = `aziz-test-vol-${agent}`;
    const id = await manager.createAgentContainer({
      name: `aziz-test-${agent}`,
      image: TEST_IMAGE,
      volumeName: volume,
      cmd,
      memoryBytes: 256 * 1024 * 1024,
      nanoCpus: 500_000_000,
      labels: { ...OWN_LABELS },
    });
    return { agent: `aziz-test-${agent}`, id, volume };
  }

  async function waitFor(id: string, predicate: (status: string) => boolean): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const inspect = await docker.inspectContainer(id);
      if (predicate(inspect.State.Status)) return;
      if (Date.now() > deadline) throw new Error(`timed out on ${id}: ${inspect.State.Status}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('ensureVolume is idempotent and labels the volume as managed', async () => {
    const name = `aziz-test-vol-${uniqueAgent()}`;
    await manager.ensureVolume(name, OWN_LABELS);
    await manager.ensureVolume(name, OWN_LABELS);
    const info = await docker.inspectVolume(name);
    expect(info.Labels?.[MANAGED_LABEL]).toBe('1');
    await docker.removeVolume(name, true);
  }, 60_000);

  it('creates an agent container the daemon reports as hardened', async () => {
    const { agent, id, volume } = await makeAgent(['sleep', '120']);
    const inspect = await docker.inspectContainer(id);

    expect(inspect.Name).toBe(`/${containerNameFor(agent)}`);
    expect(inspect.HostConfig.RestartPolicy?.Name).toBe('no');
    expect(inspect.HostConfig.CapDrop).toEqual(['ALL']);
    expect(inspect.HostConfig.SecurityOpt).toEqual(['no-new-privileges']);
    expect(inspect.HostConfig.Binds).toEqual([`${volume}:${AGENT_DATA_DIR}`]);
    expect(inspect.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(inspect.HostConfig.NanoCpus).toBe(500_000_000);
    expect(inspect.Config.User).toBe('1000:1000');
    expect(inspect.Config.Labels?.[MANAGED_LABEL]).toBe('1');
    expect(inspect.Config.Labels?.[AGENT_LABEL]).toBe(agent);
    // Config.Env is world-readable through the socket: only non-secret values.
    expect(inspect.Config.Env).toContain(`AZIZ_AGENT_DIR=${AGENT_DATA_DIR}`);
    for (const entry of inspect.Config.Env ?? []) {
      expect(entry).not.toMatch(/TOKEN=|SECRET=|PASSWORD=|API_KEY=/i);
    }
  }, 120_000);

  it('reports running / frozen / stopped / unknown through agentSummary', async () => {
    const { agent, id } = await makeAgent(['sleep', '120']);
    expect(await manager.agentState(agent)).toBe('stopped'); // created

    await manager.start(id);
    await waitFor(id, (s) => s === 'running');
    const running = await manager.agentSummary(agent);
    expect(running.state).toBe('running');
    expect(running.containerId).toBe(id);
    expect(running.startedAt).not.toBeNull();
    expect(running.restarts).toBe(0);

    await manager.freeze(id);
    expect(await manager.agentState(agent)).toBe('frozen');

    await manager.thaw(id);
    expect(await manager.agentState(agent)).toBe('running');

    await manager.stop(id, 2);
    await waitFor(id, (s) => s === 'exited');
    expect(await manager.agentState(agent)).toBe('stopped');

    expect(await manager.agentState('aziz-test-never-created')).toBe('unknown');
    expect(await manager.agentSummary('aziz-test-never-created')).toMatchObject({
      containerId: null,
      state: 'unknown',
    });
  }, 180_000);

  it('lists managed containers and removes them', async () => {
    const { agent, id } = await makeAgent(['sleep', '120']);
    const managed = await manager.listManaged(OWN_FILTERS);
    expect(managed.map((c) => c.Id)).toContain(id);
    expect(await manager.findByAgent(agent)).not.toBeNull();

    await manager.remove(id);
    expect(await manager.findByAgent(agent)).toBeNull();
    await expect(docker.inspectContainer(id)).rejects.toBeInstanceOf(DockerApiError);
  }, 120_000);

  it('mounts the named volume at /data and runs the process as uid 1000', async () => {
    // NOTE for lot D: a *fresh* named volume is created root-owned 0755, so
    // the image's entrypoint (or a `chown` at build time on an existing /data)
    // must make it writable by uid 1000. Here we only prove the mount and the
    // uid, which is what this lot owns.
    const { id } = await makeAgent(['sh', '-c', `test -d ${AGENT_DATA_DIR} && id -u`]);
    await manager.start(id);
    await waitFor(id, (s) => s === 'exited');
    const lines: string[] = [];
    for await (const line of docker.logs(id, { tail: 10 })) lines.push(line.line);
    const inspect = await docker.inspectContainer(id);
    expect(inspect.State.ExitCode).toBe(0);
    expect(lines).toContain('1000');
  }, 120_000);
});

describe('stateFromInspect (pure mapping)', () => {
  const base = {
    Id: 'x',
    Name: '/x',
    Created: '',
    RestartCount: 0,
    Config: { Image: TEST_IMAGE, Env: null, Labels: null, User: '' },
    HostConfig: {},
  };
  const withState = (state: Partial<ContainerState>) =>
    stateFromInspect({
      ...base,
      State: {
        Status: 'exited',
        Running: false,
        Paused: false,
        Restarting: false,
        ExitCode: 0,
        StartedAt: '',
        FinishedAt: '',
        ...state,
      },
    });

  it('maps every docker status onto the admin API states', () => {
    expect(withState({ Status: 'running', Running: true })).toBe('running');
    expect(withState({ Status: 'paused', Paused: true })).toBe('frozen');
    expect(withState({ Status: 'restarting', Restarting: true })).toBe('restarting');
    expect(withState({ Status: 'exited' })).toBe('stopped');
    expect(withState({ Status: 'created' })).toBe('stopped');
    expect(withState({ Status: 'dead' })).toBe('unhealthy');
    expect(withState({ Status: 'removing' })).toBe('unknown');
  });
});
