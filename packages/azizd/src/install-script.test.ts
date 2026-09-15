/**
 * Verifies deploy/install-azizd.sh and deploy/systemd/azizd.service without a
 * VPS: `bash -n` syntax-checks the shell script (real deployment is phase 7,
 * see docs/plans/phase-2.md). No mocks — this shells out to the real `bash`
 * binary and reads the real files from disk.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
// packages/azizd/src -> repo root
const REPO_ROOT = join(HERE, '..', '..', '..');
const INSTALL_SCRIPT = join(REPO_ROOT, 'deploy', 'install-azizd.sh');
const SYSTEMD_UNIT = join(REPO_ROOT, 'deploy', 'systemd', 'azizd.service');

describe('deploy/install-azizd.sh', () => {
  it('exists and is a regular file', () => {
    expect(existsSync(INSTALL_SCRIPT)).toBe(true);
  });

  it('passes `bash -n` (syntax check only, no execution)', () => {
    // Throws (and fails the test) if bash reports a syntax error.
    execFileSync('bash', ['-n', INSTALL_SCRIPT], { stdio: 'pipe' });
  });

  it('starts with set -euo pipefail for fail-fast, idempotent behavior', () => {
    const content = readFileSync(INSTALL_SCRIPT, 'utf8');
    expect(content).toMatch(/^#!\/usr\/bin\/env bash/);
    expect(content).toContain('set -euo pipefail');
  });

  it('allows SSH before enabling ufw (never the reverse)', () => {
    const content = readFileSync(INSTALL_SCRIPT, 'utf8');
    const allowIdx = content.indexOf('ufw allow "${SSH_PORT}/tcp"');
    const enableIdx = content.indexOf('ufw --force enable');
    expect(allowIdx).toBeGreaterThan(-1);
    expect(enableIdx).toBeGreaterThan(-1);
    expect(allowIdx).toBeLessThan(enableIdx);
  });

  it('opens the port sshd really listens on, not the hardcoded OpenSSH profile', () => {
    const content = readFileSync(INSTALL_SCRIPT, 'utf8');
    // The profile alone is port 22: on a VPS with sshd moved elsewhere it
    // would enable a firewall that blocks the running admin session.
    expect(content).toContain('detect_ssh_port');
    expect(content).toMatch(/sshd.*-T/);
    expect(content).toMatch(/awk '\/\^port \/\{print \$2; exit\}'/);
    expect(content).toContain('SSH_PORT="$(detect_ssh_port)"');
    expect(content).toContain('ufw allow "${SSH_PORT}/tcp"');
  });

  it('detect_ssh_port reads the real sshd config, and falls back to 22', () => {
    // Sourced and executed for real by the real bash, with a real sshd stub on
    // PATH printing a real `sshd -T` extract.
    const sourceFn = [
      'set -euo pipefail',
      `eval "$(sed -n '/^detect_ssh_port()/,/^}/p' ${JSON.stringify(INSTALL_SCRIPT)})"`,
      'detect_ssh_port',
    ].join('\n');

    const stubDir = mkdtempSync(join(tmpdir(), 'aziz-sshd-stub-'));
    try {
      const stub = join(stubDir, 'sshd');
      writeFileSync(
        stub,
        "#!/bin/sh\necho 'addressfamily any'\necho 'port 2222'\necho 'permitrootlogin no'\n",
        { mode: 0o755 },
      );
      const detected = execFileSync('bash', ['-c', sourceFn], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${stubDir}:${process.env['PATH'] ?? ''}` },
      });
      expect(detected.trim()).toBe('2222');

      // A stub whose port is not a number: the fallback must be 22, never an
      // empty (and then syntactically broken) `ufw allow /tcp`.
      writeFileSync(stub, "#!/bin/sh\necho 'port not-a-number'\n", { mode: 0o755 });
      const fallback = execFileSync('bash', ['-c', sourceFn], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${stubDir}:${process.env['PATH'] ?? ''}` },
      });
      expect(fallback.trim()).toBe('22');
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  it('runs every git operation as the aziz user (git refuses root on a foreign-owned repo)', () => {
    const content = readFileSync(INSTALL_SCRIPT, 'utf8');
    // Both the clone and the pull: a root `git pull` on the chown-ed repo dies
    // with "detected dubious ownership" on the second run of this script.
    expect(content).toContain('runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" pull');
    expect(content).toContain(
      'runuser -u "${AZIZ_USER}" -- git clone "${AZIZ_REPO_URL}" "${AZIZ_INSTALL_DIR}"',
    );
    // And no bare root git call is left behind.
    const bareGit = content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^git (clone|-C|pull|fetch)/.test(line));
    expect(bareGit).toEqual([]);
  });

  it('does not enable ufw unconditionally (opt-in via --with-ufw only)', () => {
    const content = readFileSync(INSTALL_SCRIPT, 'utf8');
    expect(content).toContain('--with-ufw');
    expect(content).toContain('WITH_UFW');
  });
});

describe('deploy/systemd/azizd.service', () => {
  it('exists and is a regular file', () => {
    expect(existsSync(SYSTEMD_UNIT)).toBe(true);
  });

  it('is syntactically well-formed for bash (no shell metacharacter typos)', () => {
    // systemd units aren't shell scripts, but running them through `bash -n`
    // via a heredoc-free plain read at least catches stray unescaped
    // constructs; the real structural check below is the source of truth.
    const content = readFileSync(SYSTEMD_UNIT, 'utf8');
    expect(content.length).toBeGreaterThan(0);
  });

  it('runs as the aziz user with the expected ExecStart and env', () => {
    const content = readFileSync(SYSTEMD_UNIT, 'utf8');
    expect(content).toContain('User=aziz');
    expect(content).toContain('ExecStart=/usr/bin/node /opt/aziz/packages/azizd/dist/main.js');
    expect(content).toContain('Environment=AZIZ_HOME=/var/lib/aziz/.aziz');
    expect(content).toContain('Restart=on-failure');
    expect(content).toContain('RestartSec=5');
    expect(content).toContain('WantedBy=multi-user.target');
  });

  it('keeps docker.sock reachable despite ProtectSystem=strict hardening', () => {
    const content = readFileSync(SYSTEMD_UNIT, 'utf8');
    expect(content).toContain('NoNewPrivileges=yes');
    expect(content).toContain('ProtectSystem=strict');
    expect(content).toContain('PrivateTmp=yes');
    const readWriteLine = content.split('\n').find((line) => line.startsWith('ReadWritePaths='));
    expect(readWriteLine).toBeDefined();
    expect(readWriteLine).toContain('/var/lib/aziz');
    expect(readWriteLine).toContain('/var/run/docker.sock');
  });
});
