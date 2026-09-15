/**
 * Agent runtime image, tested against the REAL local Docker daemon (phase 2,
 * lot D). No mock, ever (project rule): the suite skips loudly when no
 * Docker socket is present. Builds the real image via the real
 * `scripts/build-agent-image.sh`, prepares a real agent directory with the
 * real `@aziz/cli` identity/template functions, copies it into a real named
 * volume through a throwaway alpine+tar container, and starts the real
 * `aziz-agent:dev` image against it — exactly the shape an operator would
 * produce with `aziz agent create` + `aziz connect claude --config-dir`.
 *
 * The build can take minutes on a cold Docker cache, hence the long
 * `beforeAll` timeout; the `aziz-agent:dev` tag is reused across runs so a
 * warm cache makes this fast.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIdentityKit, ensureAgentLayout, renderAgentYaml, renderVoiceMd } from '@aziz/cli';
import { parseAgentConfig } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AGENT_IMAGE_TAG, ensureAgentImage } from './agent-image-build.js';
import { resolveDockerSocketPath } from './docker-client.js';

/**
 * Le meme budget que `packages/cli/src/cli.test.ts`. Chaque `it` ci-dessous
 * fait un vrai `docker exec` ou un vrai `docker inspect` : en suite complete,
 * le demon Docker sert aussi les autres suites reelles et une seule de ces
 * commandes peut depasser les 5 s par defaut de vitest. Rien n'est affaibli —
 * les assertions sont les memes, seul le delai avant abandon change.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 15 * 60 * 1000 });

const IMAGE_TAG = AGENT_IMAGE_TAG;
const TEST_LABEL = 'aziz.test';
/** Distinguishes this suite's containers/volumes from other real-Docker suites' `afterAll` sweep. */
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'agent-image';
const OWN_LABEL_ARGS = ['--label', `${TEST_LABEL}=1`, '--label', `${SUITE_LABEL}=${SUITE}`];

const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[agent-image.test] SKIPPED (loud): no Docker socket found (DOCKER_HOST / ' +
      '/var/run/docker.sock / ~/.docker/run/docker.sock). The real agent-image ' +
      'build/run test cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;

function uniqueName(kind: string): string {
  return `aziz-test-${kind}-${Math.random().toString(36).slice(2, 10)}`;
}

function dockerExec(container: string, args: string[]): string {
  return execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' });
}

/**
 * Supprimer les conteneurs et volumes que CETTE suite a laisses derriere elle
 * lors d'un run precedent interrompu. Le filtre porte sur les deux etiquettes,
 * donc une autre suite reelle qui tourne en parallele n'est jamais touchee.
 */
function sweepOwnLeftovers(): void {
  const filters = [
    '--filter',
    `label=${TEST_LABEL}=1`,
    '--filter',
    `label=${SUITE_LABEL}=${SUITE}`,
  ];
  const ids = (kind: 'ps' | 'volume'): string[] =>
    execFileSync(
      'docker',
      kind === 'ps' ? ['ps', '-aq', ...filters] : ['volume', 'ls', '-q', ...filters],
      { encoding: 'utf8' },
    )
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  for (const id of ids('ps')) {
    execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
  }
  for (const id of ids('volume')) {
    execFileSync('docker', ['volume', 'rm', '-f', id], { stdio: 'ignore' });
  }
}

async function waitFor(
  check: () => boolean,
  { timeoutMs, intervalMs = 500 }: { timeoutMs: number; intervalMs?: number },
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() >= deadline) {
      throw new Error(`condition not met within ${String(timeoutMs)}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

suite('agent runtime image (real docker)', () => {
  const volumeName = uniqueName('imgvol');
  const containerName = uniqueName('agentimg');
  let azizHome: string;
  let agentDir: string;

  beforeAll(
    async () => {
      // (a) build the real image via the real build script — mais une seule
      // fois par etat des sources, et sous un verrou machine. Reconstruire
      // sans condition ici coutait un `pnpm install` complet DEPUIS LE RESEAU
      // a chaque modification du depot (`COPY . .` invalide, 529 paquets), et
      // c'est ce qui depassait les dix minutes du hook quand les treize autres
      // fichiers de test se disputaient la machine en meme temps. Voir
      // `agent-image-build.ts`.
      await ensureAgentImage();

      // Un run precedent tue au milieu de son `beforeAll` (Ctrl-C, timeout
      // global) laisse ses conteneurs et ses volumes derriere lui : ils
      // continuent de tourner, consomment le demon et faussent le run suivant.
      // On balaie CE QUI EST A CETTE SUITE, avant de creer les notres.
      sweepOwnLeftovers();

      // (b) a real agent directory, produced by the exact functions
      // `aziz agent create` / `aziz connect claude --config-dir` use — no
      // hand-rolled fixture. `configDir` is set to the container's fixed
      // `/data/claude-config` up front (plan phase-2 rev. 2 §6: "mode
      // conteneur -> accounts.claude obligatoire"); the image's ENTRYPOINT is
      // pinned to the bare `node /app/dist/main.js` process (task
      // requirement), so nothing rewrites agent.yaml at container start —
      // whoever prepares the volume (here: this test, in production: the CLI's
      // container deploy path) must set it correctly beforehand.
      azizHome = mkdtempSync(join(tmpdir(), 'aziz-agent-image-test-'));
      const name = 'imgtest';
      const paths = await ensureAgentLayout(azizHome, name);
      await createIdentityKit({ name, firstName: 'Img', paths });
      const agentYaml = renderAgentYaml({
        name,
        role: 'senior-engineer',
        firstName: 'Img',
        displayName: 'Img',
        handle: name,
        title: 'senior-engineer',
        email: 'imgtest@example.invalid',
        timezone: 'Europe/Paris',
        gitName: 'Img (AZIZ)',
        configDir: '/data/claude-config',
      });
      parseAgentConfig(agentYaml);
      await writeFile(paths.agentYaml, agentYaml, { mode: 0o600 });
      await writeFile(
        paths.voiceMd,
        renderVoiceMd({ firstName: 'Img', displayName: 'Img', role: 'senior-engineer' }),
        'utf8',
      );
      agentDir = paths.root;

      // (b, cont'd) real named volume, real utility container (alpine + tar)
      // copying the real agent directory into it. `docker run` pulls `alpine`
      // itself if it isn't cached locally — no pre-seeding, no mock.
      execFileSync('docker', ['volume', 'create', ...OWN_LABEL_ARGS, volumeName], {
        stdio: 'ignore',
      });
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          ...OWN_LABEL_ARGS,
          '-v',
          `${agentDir}:/src:ro`,
          '-v',
          `${volumeName}:/dst`,
          'alpine',
          'sh',
          '-c',
          // uid 1000 owns everything: the image's non-root `aziz` user must be
          // able to write state/ and workspace/ under this volume once
          // mounted (see agent.Dockerfile's own chown-before-VOLUME note for
          // the equivalent first-mount case).
          'tar -C /src -cf - . | tar -C /dst -xf - && chown -R 1000:1000 /dst',
        ],
        { stdio: 'inherit' },
      );

      // (c) start the real agent container: same security posture azizd's
      // container-manager.ts enforces for every agent (CapDrop ALL,
      // no-new-privileges, RestartPolicy no, uid 1000, single /data volume,
      // no published port). `-i` keeps stdin open: this agent has no Slack
      // tokens in its vault, so agent-host runs in chat mode and reads stdin
      // in a loop — without an open stdin, Docker hands it an immediate EOF
      // and the process exits 0 right away (verified empirically). This is a
      // real gap in `ContainerSpec`/`buildAgentContainerSpec` today (neither
      // exposes `OpenStdin`), worth fixing before a real `aziz up --container`
      // ever starts a chat-mode agent; flagged here rather than patched, since
      // fixing it belongs with whichever lot wires that command.
      execFileSync(
        'docker',
        [
          'run',
          '-d',
          '-i',
          '--name',
          containerName,
          ...OWN_LABEL_ARGS,
          '--user',
          '1000:1000',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges',
          '--restart',
          'no',
          '-v',
          `${volumeName}:/data`,
          IMAGE_TAG,
        ],
        { stdio: 'inherit' },
      );

      // Precondition de tous les tests ci-dessous : l'hote a fini de demarrer.
      //
      // Le signal est la LIGNE `host.started` du journal, plus la presence de
      // `/data/state/host.pid` : depuis `locks.ts`, le pidfile est ecrit au tout
      // premier instant du processus (`claimHostPidFile`), donc il dit « le
      // processus existe », plus « il a fini de demarrer ». Attendre l'un puis
      // affirmer sur l'autre est une course.
      await waitFor(
        () => {
          try {
            return dockerExec(containerName, ['cat', '/data/state/audit.ndjson']).includes(
              '"host.started"',
            );
          } catch {
            return false;
          }
        },
        { timeoutMs: 30_000 },
      );
    },
    // Pas de delai local : celui du fichier (15 min) s'applique. Les 10 min
    // codees ici etaient EXACTEMENT ce qui expirait, parce qu'elles couvraient
    // une construction concurrente devenue une attente. Le verrou supprime
    // l'attente, et le delai du fichier laisse la marge d'une construction a
    // froid qui suit vraiment celle du voisin.
  );

  afterAll(() => {
    execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
    execFileSync('docker', ['volume', 'rm', '-f', volumeName], { stdio: 'ignore' });
    rmSync(azizHome, { recursive: true, force: true });
  });

  it('starts and writes a /data/state/host.pid naming a real pid', () => {
    // Le pidfile est un verrou JSON (`locks.ts`) depuis ce lot, plus un entier
    // nu : ce qu'on verifie est le pid qu'il DESIGNE, pas la forme du fichier.
    const raw = dockerExec(containerName, ['cat', '/data/state/host.pid']).trim();
    const record = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    expect(typeof record.pid).toBe('number');
    expect(record.pid).toBeGreaterThan(0);
    expect(typeof record.startedAt).toBe('string');
  });

  it('journals a host.started event in /data/state/audit.ndjson', () => {
    const raw = dockerExec(containerName, ['cat', '/data/state/audit.ndjson']);
    const events = raw
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; agent: string });
    expect(events.some((event) => event.type === 'host.started' && event.agent === 'imgtest')).toBe(
      true,
    );
  });

  it('runs the image as the non-root uid 1000 "aziz" user', () => {
    const id = dockerExec(containerName, ['id', '-u']).trim();
    expect(id).toBe('1000');
  }, 30_000);

  it(
    'stays up 10s with no Claude/Slack login: no mock session, no crash, ' +
      'just a live chat-mode process (the most robust check available ' +
      'without an interactive `claude setup-token` on this machine)',
    async () => {
      // Le point du test est la DUREE de survie : dix secondes doivent
      // reellement s'ecouler. Mais on ne dort pas dix secondes en aveugle — on
      // sonde l'etat REEL du conteneur pendant ce temps, ce qui echoue tout de
      // suite (et dit quand) si le processus meurt a la seconde deux, au lieu
      // de rendre un verdict opaque a la fin.
      const until = Date.now() + 10_000;
      let running = '';
      while (Date.now() < until) {
        running = execFileSync('docker', [
          'inspect',
          containerName,
          '--format',
          '{{.State.Running}}',
        ])
          .toString()
          .trim();
        expect(running).toBe('true');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(running).toBe('true');
    },
  );

  it('reports healthy via the image HEALTHCHECK (test -f /data/state/host.pid)', async () => {
    await waitFor(
      () => {
        const status = execFileSync('docker', [
          'inspect',
          containerName,
          '--format',
          '{{.State.Health.Status}}',
        ])
          .toString()
          .trim();
        return status === 'healthy';
      },
      { timeoutMs: 60_000, intervalMs: 2_000 },
    );
  }, 70_000);

  it('exposes no port at all', () => {
    const ports = execFileSync('docker', [
      'inspect',
      containerName,
      '--format',
      '{{json .NetworkSettings.Ports}}',
    ])
      .toString()
      .trim();
    expect(JSON.parse(ports) as unknown).toEqual({});
  });
});
