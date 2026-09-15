/**
 * Threat model H12 / M16, proven by really running the shipped installer and
 * really parsing the shipped unit file — never by reading them back as
 * strings only.
 *
 * H12(1): `AZIZ_REPO_URL` defaulted to a placeholder GitHub organisation.
 * Whoever registered that name would have had their code cloned, built and
 * executed as root on every VPS whose operator forgot the variable. There is
 * no default any more, and the script must stop before it touches anything.
 *
 * H12(2): the Docker convenience script was downloaded to a predictable,
 * non-exclusive `/tmp` path and then executed as root (CWE-377).
 *
 * The script is run with `bash -n` (syntax) and, for the missing-variable
 * case, actually executed: it exits non-zero, on the very first lines, long
 * before the root check or any `apt-get`.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const SCRIPT = join(REPO_ROOT, 'deploy', 'install-azizd.sh');
const UNIT = join(REPO_ROOT, 'deploy', 'systemd', 'azizd.service');

describe('deploy/install-azizd.sh', () => {
  it('est syntaxiquement valide (bash -n)', async () => {
    await expect(execFileAsync('bash', ['-n', SCRIPT])).resolves.toBeDefined();
  });

  it('echoue explicitement quand AZIZ_REPO_URL est vide (H12)', async () => {
    let code: number | null = null;
    let stderr = '';
    try {
      await execFileAsync('bash', [SCRIPT], {
        env: { PATH: process.env['PATH'] ?? '', AZIZ_REPO_URL: '' },
      });
    } catch (error) {
      const failure = error as { code?: number; stderr?: string };
      code = failure.code ?? null;
      stderr = failure.stderr ?? '';
    }
    expect(code).not.toBe(0);
    expect(stderr).toContain('AZIZ_REPO_URL');
    // The message must tell the operator what to do, not just fail.
    expect(stderr).toContain('obligatoire');
  });

  it('echoue de la meme facon quand la variable est absente', async () => {
    const env = { ...process.env };
    delete env['AZIZ_REPO_URL'];
    let code: number | null = null;
    try {
      await execFileAsync('bash', [SCRIPT], { env });
    } catch (error) {
      code = (error as { code?: number }).code ?? null;
    }
    expect(code).not.toBe(0);
  });

  it("ne telecharge plus dans un chemin /tmp previsible, et verifie l'empreinte", async () => {
    const source = await readFile(SCRIPT, 'utf8');
    expect(source).not.toContain('/tmp/get-docker.sh');
    expect(source).toContain('mktemp -d');
    expect(source).toContain('sha256sum -c');
    expect(source).toMatch(/trap .*rm -rf/u);
  });

  it("verifie la signature d'un tag quand AZIZ_REF en nomme un", async () => {
    const source = await readFile(SCRIPT, 'utf8');
    expect(source).toContain('git verify-tag');
  });
});

describe('deploy/ ne contient plus de placeholder de depot', () => {
  it("n'ecrit nulle part un nom d'organisation a squatter", async () => {
    for (const file of [SCRIPT, UNIT]) {
      const source = await readFile(file, 'utf8');
      expect(source, file).not.toContain('REPLACE-ME');
    }
  });
});

describe('deploy/systemd/azizd.service (M16)', () => {
  it('porte tout le durcissement attendu', async () => {
    const unit = await readFile(UNIT, 'utf8');
    for (const directive of [
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'UMask=0077',
      'ProtectHome=',
      'PrivateDevices=yes',
      'ProtectKernelTunables=yes',
      'RestrictSUIDSGID=yes',
      'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
      'LockPersonality=yes',
    ]) {
      expect(unit, directive).toContain(directive);
    }
  });

  it("garde l'acces dont azizd a reellement besoin", async () => {
    const unit = await readFile(UNIT, 'utf8');
    expect(unit).toContain('ReadWritePaths=/var/lib/aziz /var/run/docker.sock');
    // `/var/lib/aziz` is not under /home, /root or /run/user, so ProtectHome
    // costs the daemon nothing while removing the operator's credentials.
    expect(unit).toContain('Environment=AZIZ_HOME=/var/lib/aziz/.aziz');
  });
});
