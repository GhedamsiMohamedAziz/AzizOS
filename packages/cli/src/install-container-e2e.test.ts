/**
 * Proves the NON-ASSISTE quickstart criterion for real (phase 6, lot C,
 * revision 2 point 8): a genuinely fresh `ubuntu:24.04` container, with
 * nothing preinstalled beyond the base image, goes through
 *
 *   ./install.sh -> aziz --version -> aziz init -> aziz agent create
 *   (--template pm) -> aziz doctor
 *
 * -- the exact commands `docs/QUICKSTART.md` tells a stranger to type. No
 * mock, ever (project rule): the suite skips loudly when no Docker socket is
 * reachable, and every step below is the real `install.sh` running the real
 * `pnpm install` / `pnpm build` inside the real container against the real
 * npm registry.
 *
 * No Docker-in-Docker: this test drives the *host's* Docker daemon (the one
 * `docker` on the test runner's PATH talks to) to start ONE sibling
 * container. Nothing runs `docker` (or touches a Docker socket) from
 * *inside* that container -- it only ever runs `apt-get`, `node`, `pnpm` and
 * `aziz`.
 *
 * The container is seeded from a git-aware snapshot of the repo, not a raw
 * `cp -r` of the live worktree: `git ls-files --cached --others
 * --exclude-standard` lists every tracked file plus every untracked file
 * `.gitignore` does not exclude, which already keeps out `.git/`,
 * `node_modules/`, `dist/`, `coverage/` -- exactly what a naive worktree
 * copy would drag in. This intentionally differs from a literal
 * `git archive HEAD`: this lot's own deliverables (this file included) are
 * not committed yet at the time this suite first needs to turn green, and a
 * strict `HEAD` archive would omit them. Once committed, `git ls-files`'s
 * output for a clean tree is identical to `git archive HEAD`'s, so the two
 * converge -- this is the strictly more general form, not a weaker one.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDockerSocketPath } from '@aziz/azizd';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
// packages/cli/src -> repo root
const REPO_ROOT = join(HERE, '..', '..', '..');

const ROOT_VERSION = (
  JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;

const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[install-container-e2e.test] SKIPPED (loud): no Docker socket found (DOCKER_HOST / ' +
      '/var/run/docker.sock / ~/.docker/run/docker.sock). The real container ' +
      'install test cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;

const TEST_LABEL = 'aziz.test';
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'install-container-e2e';
const OWN_LABEL_ARGS = ['--label', `${TEST_LABEL}=1`, '--label', `${SUITE_LABEL}=${SUITE}`];

function uniqueName(kind: string): string {
  return `aziz-test-${kind}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Make sure `image` is on the machine, and say so LOUDLY when it is not.
 *
 * A missing image turns the next `docker run` into a silent multi-minute pull
 * with no output attributable to this suite -- the hook then looks hung, and
 * on a slow link it really does blow its budget. Doing the pull explicitly
 * (a) puts the wait where a reader can see it, and (b) makes the hook's own
 * timeout describe the pull rather than an unexplained stall.
 */
function ensureImage(image: string): void {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    return;
  } catch {
    console.warn(
      `[install-container-e2e.test] l'image ${image} n'est pas presente : ` +
        'telechargement en cours (plusieurs minutes sur un lien lent). ' +
        `Pour l'eviter la prochaine fois : docker pull ${image}`,
    );
  }
  execFileSync('docker', ['pull', image], { stdio: 'inherit' });
}

/**
 * Snapshot the repo (see file doc comment) into `destDir`, a plain host
 * directory -- not the live worktree, and not `.git` or any build output.
 */
function snapshotRepoInto(destDir: string): void {
  execFileSync(
    'bash',
    [
      '-c',
      'git ls-files -z --cached --others --exclude-standard | ' +
        `tar --null -T - -cf - | tar -C ${JSON.stringify(destDir)} -xf -`,
    ],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );
}

suite('install.sh in a real, fresh Ubuntu 24.04 container', () => {
  const volumeName = uniqueName('installvol');
  const containerName = uniqueName('install');
  let srcDir: string;

  beforeAll(
    () => {
      // Both images this hook needs, pulled up front and out loud rather than
      // implicitly (and invisibly) by the `docker run`s below.
      ensureImage('alpine');
      ensureImage('ubuntu:24.04');

      srcDir = mkdtempSync(join(tmpdir(), 'aziz-install-e2e-src-'));
      snapshotRepoInto(srcDir);

      execFileSync('docker', ['volume', 'create', ...OWN_LABEL_ARGS, volumeName], {
        stdio: 'inherit',
      });
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          ...OWN_LABEL_ARGS,
          '-v',
          `${srcDir}:/src:ro`,
          '-v',
          `${volumeName}:/dst`,
          'alpine',
          'sh',
          '-c',
          'tar -C /src -cf - . | tar -C /dst -xf -',
        ],
        { stdio: 'inherit' },
      );

      // A genuinely fresh Ubuntu 24.04: nothing preinstalled beyond the base
      // image (no Node, no pnpm, no git). `install.sh` itself is what proves
      // Node/pnpm bootstrap works for a stranger.
      execFileSync(
        'docker',
        [
          'run',
          '-d',
          '--name',
          containerName,
          ...OWN_LABEL_ARGS,
          '-v',
          `${volumeName}:/repo`,
          'ubuntu:24.04',
          'sleep',
          'infinity',
        ],
        { stdio: 'inherit' },
      );
    },
    // A cold `docker pull` of two images plus the repo snapshot copy. 5
    // minutes covers a warm machine comfortably and a cold pull on a slow
    // link; the `ensureImage` warnings above say which of the two is running.
    5 * 60 * 1000,
  );

  afterAll(
    () => {
      execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
      execFileSync('docker', ['volume', 'rm', '-f', volumeName], { stdio: 'ignore' });
      if (srcDir !== undefined) rmSync(srcDir, { recursive: true, force: true });
    },
    // Vitest's default hook timeout is 10 s, and this teardown regularly
    // needs more: the volume holds a full `node_modules` + `dist` of the
    // whole workspace (over a gigabyte of small files), and `docker volume
    // rm` deletes it synchronously inside the VM. Blowing the default left
    // the suite reported as FAILED after a green test, AND leaked the
    // container and volume for the next run to trip over. 3 minutes is the
    // measured worst case with room to spare -- not a workaround, the cleanup
    // genuinely takes that long.
    3 * 60 * 1000,
  );

  it(
    'proves the NON-ASSISTE quickstart: install.sh -> --version -> init -> agent create -> doctor',
    () => {
      const script = `
set -euo pipefail
export HOME=/root
export DEBIAN_FRONTEND=noninteractive

echo '--- apt-get update/install (base tools only, no Node preinstalled) ---'
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl git openssh-client

echo '--- NodeSource: Node 24 ---'
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs
node --version

echo '--- ./install.sh (real, from the stranger POV) ---'
cd /repo
chmod +x install.sh
./install.sh

export PATH="$HOME/.local/bin:$PATH"

echo '--- aziz --version ---'
aziz --version

echo '--- aziz init ---'
export AZIZ_HOME=/root/.aziz
aziz init

echo '--- aziz agent create smoke --template pm ---'
aziz agent create smoke --template pm --first-name Test --email t@e.dev

echo '--- aziz doctor smoke (expect exit 0: conversation profile, no gh required) ---'
aziz doctor smoke

echo AZIZ_E2E_OK
`;
      const output = execFileSync('docker', ['exec', containerName, 'bash', '-c', script], {
        encoding: 'utf8',
      });
      console.log(output);

      expect(output).toContain('AZIZ_E2E_OK');
      // Item 2's proof: `aziz --version` matches the repo root's package.json.
      expect(output).toContain(`\n${ROOT_VERSION}\n`);
      // Item 4's proof: a conversation-profile agent (--template pm) never
      // requires GitHub, and `aziz doctor` exits 0 for it (checked above by
      // `set -e`: a non-zero exit from `aziz doctor smoke` would already
      // have failed this `execFileSync` before reaching AZIZ_E2E_OK). The
      // container has no `claude` CLI installed (out of install.sh's scope)
      // so doctor's PATH check does print one [FAIL] line -- but that check
      // does not gate a conversation profile's verdict (only an execution
      // profile's canExecute does), which is exactly the "no gh requirement"
      // property this test proves: the GitHub check is a WARN, not a FAIL.
      expect(output).toContain('profil: conversation');
      expect(output).toContain(
        '[WARN] Aucune identite GitHub -- normal pour un profil conversation',
      );
      expect(output).toContain('Verdict : profil conversation -- pas de garde execution');
    },
    // Cold apt-get + NodeSource + a full `pnpm install`/`pnpm build` of the
    // whole workspace against the real npm registry, with no warm cache:
    // measured at ~3-4 minutes on a clean container. 10 minutes leaves
    // headroom for a slower CI runner or a cold Docker image pull.
    10 * 60 * 1000,
  );
});
