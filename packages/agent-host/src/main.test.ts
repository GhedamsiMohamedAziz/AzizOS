/**
 * Real test: a real temp file, real timers (no fake clock), real `fs` writes.
 * Covers the heartbeat channel mode was missing entirely.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InsecureAzizHomeError, readLock, writeLock } from '@aziz/core';

import { azizHomeDenyRules } from './claude-settings.js';
import { agentDirLayout } from './host-config.js';
import { claimHostPidFile, resolveAzizHome, startHeartbeat } from './main.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-heartbeat-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(5);
  }
}

describe('startHeartbeat', () => {
  it('writes the file immediately, then again on every interval', async () => {
    const path = join(dir, 'heartbeat');
    const timer = startHeartbeat(path, 25);
    try {
      expect(
        await waitFor(
          () =>
            stat(path).then(
              () => true,
              () => false,
            ),
          1000,
        ),
      ).toBe(true);
      const first = await stat(path);
      const firstText = await readFile(path, 'utf8');
      expect(Number.isNaN(Date.parse(firstText.trim()))).toBe(false);

      expect(await waitFor(async () => (await stat(path)).mtimeMs > first.mtimeMs, 2000)).toBe(
        true,
      );
    } finally {
      clearInterval(timer);
    }
  });

  it('returns an unref-able timer that stops writing once cleared', async () => {
    const path = join(dir, 'heartbeat');
    const timer = startHeartbeat(path, 20);
    timer.unref();
    expect(
      await waitFor(
        () =>
          stat(path).then(
            () => true,
            () => false,
          ),
        1000,
      ),
    ).toBe(true);
    clearInterval(timer);

    // A write scheduled just before clearInterval may still be in flight
    // (writeHeartbeat is async): let it land for a full interval BEFORE
    // taking the baseline, then require quiescence over several intervals.
    // Seen live on CI: a 1ms mtime drift from exactly that race.
    await sleep(40);
    const afterClear = await stat(path);
    await sleep(100);
    expect((await stat(path)).mtimeMs).toBe(afterClear.mtimeMs);
  });
});

function pathReadable(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

describe('claimHostPidFile', () => {
  // Incident 2026-09-07, course 2 : un `unlink` inconditionnel de `host.pid` à
  // l'arrêt effaçait le pidfile du SURVIVANT quand deux hôtes s'étaient
  // brièvement disputé le même agent. La correction d'alors comparait le
  // CONTENU du fichier à son propre pid ; celle-ci compare un JETON, parce que
  // deux hôtes successifs peuvent porter le même numéro de pid et que
  // `clearPidFileIfOwnedBySelf` se serait alors trompé de fichier.

  it("laisse le pidfile tranquille quand un successeur l'a repris", async () => {
    const layout = agentDirLayout(dir);
    const lock = await claimHostPidFile(layout);

    // Le successeur : même pid (c'est ce process), autre jeton.
    await writeLock(layout.hostPid, process.pid);

    await lock.release();

    expect(await pathReadable(layout.hostPid)).toBe(true);
    expect((await readLock(layout.hostPid))?.alive).toBe(true);
  });

  it('efface le pidfile quand il porte encore son propre jeton', async () => {
    const layout = agentDirLayout(dir);
    const lock = await claimHostPidFile(layout);
    expect((await readLock(layout.hostPid))?.record.pid).toBe(process.pid);

    await lock.release();

    expect(await pathReadable(layout.hostPid)).toBe(false);
  });

  it('tolere un pidfile deja disparu (ENOENT)', async () => {
    const layout = agentDirLayout(dir);
    const lock = await claimHostPidFile(layout);
    await rm(layout.hostPid, { force: true });

    await expect(lock.release()).resolves.toBeUndefined();
  });
});

/**
 * M9: `azizHomeDenyRules` builds its rules by pure string interpolation on
 * `$AZIZ_HOME`, so a non-canonical value (a trailing slash, a `./`, or --
 * the common case in practice -- a symlinked ancestor segment such as
 * macOS's `/tmp` -> `/private/tmp`) produces `deny` rules anchored on a
 * path the Claude CLI's own permission matching never sees once the real
 * filesystem path is resolved, silently un-sealing `company.sqlite`,
 * `dashboard.token`, `users.json`, the `*-hmac.key` files and every other
 * path `azizHomeDenyRules` exists to seal. `main.ts` used to read
 * `process.env['AZIZ_HOME']` raw; `resolveAzizHome` (backed by
 * `@aziz/core`'s `assertSecureAzizHome`, the same function the CLI's own
 * `resolveAzizHome` and `azizd`'s already run over this variable) fixes
 * that at the source.
 */
describe('resolveAzizHome', () => {
  it('returns undefined when $AZIZ_HOME is unset or blank -- unchanged behaviour', () => {
    expect(resolveAzizHome({})).toBeUndefined();
    expect(resolveAzizHome({ AZIZ_HOME: '   ' })).toBeUndefined();
  });

  it('throws when $AZIZ_HOME is itself a symlink', async () => {
    const realHome = join(dir, 'real-home-symlinked');
    await mkdir(realHome, { recursive: true, mode: 0o700 });
    const link = join(dir, 'home-link');
    await symlink(realHome, link);

    expect(() => resolveAzizHome({ AZIZ_HOME: link })).toThrow(InsecureAzizHomeError);
  });

  it('canonicalises a real directory reached through a symlinked ANCESTOR segment, and the deny rules built from it match the canonical path, not the raw one', async () => {
    // `real-home` is a plain, private (0700) directory -- never itself a
    // symlink. `alias` is a symlink to `dir` (an intermediate/ancestor path
    // segment, not the final component), so `alias/real-home` reaches the
    // very same directory without failing `assertSecureAzizHome`'s "no
    // symlinks" check on the final path -- exactly the shape of macOS's
    // `/tmp` -> `/private/tmp`, which is the case that motivated this fix.
    const realHome = join(dir, 'real-home');
    await mkdir(realHome, { recursive: true, mode: 0o700 });
    const alias = join(dir, 'alias');
    await symlink(dir, alias);
    const rawAzizHome = join(alias, 'real-home');

    const canonical = await realpath(realHome);
    // The raw path really does differ from the canonical one -- otherwise
    // this test would not be exercising anything.
    expect(rawAzizHome).not.toBe(canonical);

    const resolved = resolveAzizHome({ AZIZ_HOME: rawAzizHome });
    expect(resolved).toBe(canonical);

    const rules = azizHomeDenyRules(resolved as string);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.every((rule) => rule.includes(canonical))).toBe(true);
    expect(rules.some((rule) => rule.includes(rawAzizHome))).toBe(false);
  });
});
