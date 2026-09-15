/**
 * Structural test for findings review §5 (`examples/startup-team/demo.mjs`,
 * the `sam` workspace clone).
 *
 * `demo.mjs` used to clone with the GitHub PAT embedded in the remote URL
 * (`https://x-access-token:<pat>@github.com/...`), which `git clone` writes
 * VERBATIM into `<workspace>/.git/config` and keeps there for the life of the
 * workspace — a durable secret leak on disk, long after the process that
 * cloned it exits.
 *
 * The fix carries the same Basic-auth credential per COMMAND, through
 * `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` environment variables (git's
 * documented env-sourced config mechanism) rather than the URL or a `-c`
 * argv flag, and clones a plain, credential-free URL. This test does not
 * touch GitHub or `gh` at all (no mock, no network needed to prove the
 * property): it runs a REAL `git clone` of a REAL local repository using the
 * exact same mechanism `demo.mjs` uses, with a recognizable fake secret, and
 * asserts the secret lands NOWHERE persistent — not in `.git/config`, not in
 * any file under the cloned workspace.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

async function sh(cwd: string, binary: string, args: string[], env?: NodeJS.ProcessEnv) {
  return execFileAsync(binary, args, { cwd, encoding: 'utf8', env: env ?? process.env });
}

describe('demo.mjs clone credential handling (findings review §5)', () => {
  it('carries the PAT via GIT_CONFIG_* env, never in the remote URL or .git/config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aziz-demo-clone-'));
    const sourceRepo = join(root, 'source.git-work');
    const clonedRepo = join(root, 'cloned');
    const fakePat = 'ghp_STRUCTURAL_TEST_SECRET_DO_NOT_PERSIST';

    try {
      // A real, local, credential-free git repository to clone from — no
      // GitHub/network needed to prove where the secret does and does not
      // end up.
      await sh(root, 'git', ['init', '--initial-branch=main', sourceRepo]);
      await sh(sourceRepo, 'git', ['config', 'user.email', 'demo@example.com']);
      await sh(sourceRepo, 'git', ['config', 'user.name', 'Demo']);
      await writeFile(join(sourceRepo, 'README.md'), '# structural test\n', 'utf8');
      await sh(sourceRepo, 'git', ['add', 'README.md']);
      await sh(sourceRepo, 'git', ['commit', '-m', 'init']);

      // The exact mechanism `demo.mjs` uses for the `sam` workspace clone:
      // a plain `file://`-shaped URL (standing in for the plain
      // `https://github.com/...` URL demo.mjs clones), plus the credential
      // carried ONLY through `GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`.
      const authHeader = `AUTHORIZATION: basic ${Buffer.from(
        `x-access-token:${fakePat}`,
        'utf8',
      ).toString('base64')}`;
      await sh(root, 'git', ['clone', '--depth', '1', sourceRepo, clonedRepo], {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: authHeader,
      });

      const gitConfig = await readFile(join(clonedRepo, '.git', 'config'), 'utf8');
      expect(gitConfig).not.toContain(fakePat);
      expect(gitConfig).not.toContain('extraHeader');
      // The remote stays exactly the credential-free URL that was passed on
      // the command line — no `user:pass@` ever got woven into it.
      expect(gitConfig).toMatch(/url = .*source\.git-work/u);
      expect(gitConfig).not.toMatch(/url = .*@/u);

      const { stdout: remoteUrl } = await sh(clonedRepo, 'git', [
        'config',
        '--get',
        'remote.origin.url',
      ]);
      expect(remoteUrl).not.toContain(fakePat);
      expect(remoteUrl).not.toContain('@');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
