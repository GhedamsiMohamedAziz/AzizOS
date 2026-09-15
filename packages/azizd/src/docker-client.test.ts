/**
 * Docker Engine client, tested against the REAL local daemon. No mock, ever
 * (project rule): the suite skips loudly when no Docker socket is present.
 *
 * Every artifact is named `aziz-test-*` and labelled `aziz.test=1`; `afterAll`
 * force-removes them all so a failed run leaves nothing behind.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DockerApiError,
  DockerClient,
  DockerSocketError,
  resolveDockerSocketPath,
  type DockerLogLine,
} from './docker-client.js';

const TEST_IMAGE = 'node:24-slim';
const TEST_LABEL = 'aziz.test';
/**
 * Per-file scope. The three real-Docker suites run in parallel; without a
 * per-suite label each `afterAll` would force-remove the OTHER suites' live
 * containers. Everything still carries `aziz.test=1` for a manual sweep.
 */
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'docker-client';
const OWN_LABELS: Record<string, string> = { [TEST_LABEL]: '1', [SUITE_LABEL]: SUITE };
const OWN_FILTERS = [`${TEST_LABEL}=1`, `${SUITE_LABEL}=${SUITE}`];
const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[docker-client.test] SKIPPED (loud): no Docker socket found (DOCKER_HOST / ' +
      '/var/run/docker.sock / ~/.docker/run/docker.sock). The real-daemon tests ' +
      'cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;

function uniqueName(kind: string): string {
  return `aziz-test-${kind}-${Math.random().toString(36).slice(2, 10)}`;
}

suite('DockerClient (real daemon)', () => {
  // When SOCKET is null the suite is skipped; the placeholder path only keeps
  // the (still-executed) collection phase from throwing.
  const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });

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

  /** Create a labelled test container running `sh -c script`. */
  async function makeContainer(script: string, kind = 'c'): Promise<string> {
    const created = await docker.createContainer(
      {
        Image: TEST_IMAGE,
        Cmd: ['sh', '-c', script],
        Tty: false,
        Labels: { ...OWN_LABELS },
        HostConfig: { RestartPolicy: { Name: 'no' } },
      },
      uniqueName(kind),
    );
    return created.Id;
  }

  async function waitFor(id: string, predicate: (status: string) => boolean): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const inspect = await docker.inspectContainer(id);
      if (predicate(inspect.State.Status)) return;
      if (Date.now() > deadline)
        throw new Error(`timed out waiting on ${id}: ${inspect.State.Status}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('pings the daemon and reports a version', async () => {
    expect((await docker.ping()).trim()).toBe('OK');
    const version = await docker.version();
    expect(version.Version).toMatch(/\d+\./);
    expect(version.ApiVersion).toMatch(/\d+\.\d+/);
  }, 30_000);

  it('creates, starts, inspects, stops and removes a container', async () => {
    const id = await makeContainer('sleep 120', 'lifecycle');
    const created = await docker.inspectContainer(id);
    expect(created.State.Status).toBe('created');
    expect(created.Config.Labels?.[TEST_LABEL]).toBe('1');

    await docker.startContainer(id);
    await waitFor(id, (status) => status === 'running');
    const running = await docker.inspectContainer(id);
    expect(running.State.Running).toBe(true);
    expect(running.HostConfig.RestartPolicy?.Name).toBe('no');

    const listed = await docker.listContainers({ all: true, labels: OWN_FILTERS });
    expect(listed.some((c) => c.Id === id)).toBe(true);

    await docker.stopContainer(id, 2);
    await waitFor(id, (status) => status === 'exited');

    await docker.removeContainer(id);
    await expect(docker.inspectContainer(id)).rejects.toBeInstanceOf(DockerApiError);
  }, 120_000);

  it('pauses a container (freeze) and unpauses it (thaw)', async () => {
    const id = await makeContainer('sleep 120', 'pause');
    await docker.startContainer(id);
    await waitFor(id, (status) => status === 'running');

    await docker.pauseContainer(id);
    const paused = await docker.inspectContainer(id);
    expect(paused.State.Paused).toBe(true);
    expect(paused.State.Status).toBe('paused');

    await docker.unpauseContainer(id);
    const resumed = await docker.inspectContainer(id);
    expect(resumed.State.Paused).toBe(false);
    expect(resumed.State.Running).toBe(true);

    await docker.killContainer(id);
    await waitFor(id, (status) => status === 'exited');
    await docker.removeContainer(id, { force: true });
  }, 120_000);

  it('demultiplexes stdout and stderr from the framed log stream', async () => {
    const id = await makeContainer(
      "echo out-one; echo err-one 1>&2; echo out-two; echo err-two 1>&2; printf 'no-newline-tail'",
      'logs',
    );
    await docker.startContainer(id);
    await waitFor(id, (status) => status === 'exited');

    const lines: DockerLogLine[] = [];
    for await (const line of docker.logs(id, { tail: 100 })) lines.push(line);

    const stdout = lines.filter((l) => l.stream === 'stdout').map((l) => l.line);
    const stderr = lines.filter((l) => l.stream === 'stderr').map((l) => l.line);
    expect(stdout).toEqual(['out-one', 'out-two', 'no-newline-tail']);
    expect(stderr).toEqual(['err-one', 'err-two']);

    await docker.removeContainer(id, { force: true });
  }, 120_000);

  it('follows logs and stops cleanly when the consumer breaks out', async () => {
    const id = await makeContainer(
      'for i in 1 2 3 4 5 6 7 8 9; do echo tick-$i; sleep 1; done',
      'follow',
    );
    await docker.startContainer(id);

    const seen: string[] = [];
    for await (const line of docker.logs(id, { follow: true })) {
      seen.push(line.line);
      if (seen.length === 2) break;
    }
    expect(seen).toEqual(['tick-1', 'tick-2']);

    await docker.killContainer(id);
    await docker.removeContainer(id, { force: true });
  }, 120_000);

  it('creates, inspects, lists and removes a named volume', async () => {
    const name = uniqueName('vol');
    const created = await docker.createVolume(name, OWN_LABELS);
    expect(created.Name).toBe(name);
    expect((await docker.inspectVolume(name)).Labels?.[TEST_LABEL]).toBe('1');
    const volumes = await docker.listVolumes(OWN_FILTERS);
    expect(volumes.map((v) => v.Name)).toContain(name);
    await docker.removeVolume(name);
    await expect(docker.inspectVolume(name)).rejects.toBeInstanceOf(DockerApiError);
  }, 60_000);

  it('turns HTTP failures into a typed DockerApiError', async () => {
    const error = await docker
      .inspectContainer('aziz-test-does-not-exist')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DockerApiError);
    expect((error as DockerApiError).statusCode).toBe(404);
    expect((error as DockerApiError).message).toContain('404');
  }, 30_000);

  it('fails a pull of a nonexistent image with a DockerApiError', async () => {
    await expect(docker.pullImage('aziz-test-nonexistent-image:0.0.0')).rejects.toBeInstanceOf(
      DockerApiError,
    );
  }, 120_000);
});

describe('resolveDockerSocketPath', () => {
  it('accepts an existing unix:// DOCKER_HOST', () => {
    if (SOCKET === null) return;
    expect(resolveDockerSocketPath({ DOCKER_HOST: `unix://${SOCKET}` })).toBe(SOCKET);
  });

  it('returns null for a unix:// DOCKER_HOST that does not exist', () => {
    expect(
      resolveDockerSocketPath({ DOCKER_HOST: 'unix:///nope/aziz-test-missing.sock' }),
    ).toBeNull();
  });

  it('refuses a non-unix DOCKER_HOST', () => {
    expect(() => resolveDockerSocketPath({ DOCKER_HOST: 'tcp://127.0.0.1:2375' })).toThrow(
      DockerSocketError,
    );
  });
});
