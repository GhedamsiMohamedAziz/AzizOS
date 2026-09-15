/**
 * Copy an agent's on-disk directory (`$AZIZ_HOME/agents/<name>`) into its
 * named Docker volume (phase 2, integration lot).
 *
 * A named volume cannot be written from the host directly (its mountpoint
 * lives inside the daemon's own storage, and on Docker Desktop inside the
 * Linux VM), so the copy runs through a throwaway container that has BOTH the
 * host directory (read-only bind) and the volume mounted — exactly the
 * `tar | tar` pattern `agent-image.test.ts` proved by hand, extracted here so
 * production code and tests share one implementation.
 *
 * Ownership matters: the agent image runs as the non-root uid 1000, so
 * everything landing in the volume is chown-ed to 1000:1000 or agent-host
 * cannot write `state/`, `workspace/` or `host.pid`.
 *
 * The helper container is unprivileged and short-lived; it never sees the
 * Docker socket.
 */

import { DockerApiError, type DockerClient } from './docker-client.js';

/**
 * Label marking the throwaway copy container. Deliberately NOT
 * `aziz.managed=1`: that label is the supervisor's scan filter, and a
 * short-lived container that exits 0 on purpose would look to it like a dead
 * agent to restart.
 */
export const VOLUME_SYNC_LABEL = 'aziz.role';

/** Tiny image used for the copy. Pinned: a floating tag would change tar's behaviour under us. */
export const SYNC_IMAGE = 'alpine:3.20';

/**
 * `tar` out of the read-only source and into the volume, then fix ownership.
 * `-C` avoids embedding absolute paths; `set -e` makes a failed tar fail the
 * container (non-zero exit code is what this module reports on).
 */
const SYNC_CMD = [
  'sh',
  '-c',
  'set -e; tar -C /src -cf - . | tar -C /dst -xf -; chown -R 1000:1000 /dst',
];

export interface SyncAgentDirOptions {
  /** Absolute path of the agent directory on the host (must be visible to the daemon). */
  agentDir: string;
  /** Name of the (already created) target volume. */
  volumeName: string;
  /** Extra labels for the throwaway container (tests scope their sweep with them). */
  labels?: Record<string, string>;
  /** Override the helper image (defaults to {@link SYNC_IMAGE}). */
  image?: string;
  /** How long to wait for the copy to finish, ms (default 120 s). */
  timeoutMs?: number;
}

/** Raised when the copy container exits non-zero; carries its combined output. */
export class VolumeSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VolumeSyncError';
  }
}

/**
 * Copy `agentDir` into `volumeName`. Idempotent: tar overwrites in place, so
 * re-running before every start keeps the volume in sync with the host
 * directory without ever deleting state the agent wrote itself.
 */
export async function syncAgentDirToVolume(
  docker: DockerClient,
  options: SyncAgentDirOptions,
): Promise<void> {
  const image = options.image ?? SYNC_IMAGE;
  const timeoutMs = options.timeoutMs ?? 120_000;

  try {
    await docker.pullImage(image);
  } catch (error) {
    // Offline (or a registry hiccup) is survivable when the image is already
    // cached locally: let `createContainer` be the one that fails loudly.
    if (!(error instanceof DockerApiError)) throw error;
  }

  const created = await docker.createContainer({
    Image: image,
    Cmd: SYNC_CMD,
    Labels: { [VOLUME_SYNC_LABEL]: 'volume-sync', ...(options.labels ?? {}) },
    HostConfig: {
      Binds: [`${options.agentDir}:/src:ro`, `${options.volumeName}:/dst`],
      RestartPolicy: { Name: 'no' },
      // Least privilege for a container that only untars into a volume:
      // everything dropped, then the three capabilities `chown -R 1000:1000`
      // over root-owned files actually needs (CHOWN to change the owner,
      // DAC_OVERRIDE to traverse/write, FOWNER to act on files it does not
      // own). No new privileges, and no network at all: the copy is purely
      // local, so an egress path would be a gratuitous exfiltration channel
      // for the agent secrets transiting through it.
      CapDrop: ['ALL'],
      CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'],
      SecurityOpt: ['no-new-privileges'],
      NetworkMode: 'none',
    },
  });

  try {
    await docker.startContainer(created.Id);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = (await docker.inspectContainer(created.Id)).State;
      if (!state.Running && state.Status !== 'created') {
        if (state.ExitCode !== 0) {
          const output: string[] = [];
          for await (const line of docker.logs(created.Id, { tail: 50 })) output.push(line.line);
          throw new VolumeSyncError(
            `copie de ${options.agentDir} vers le volume ${options.volumeName} echouee ` +
              `(code ${String(state.ExitCode)}) : ${output.join(' | ')}`,
          );
        }
        return;
      }
      if (Date.now() >= deadline) {
        throw new VolumeSyncError(
          `copie de ${options.agentDir} vers le volume ${options.volumeName} : delai depasse (${String(timeoutMs)} ms)`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    await docker.removeContainer(created.Id, { force: true }).catch(() => undefined);
  }
}
