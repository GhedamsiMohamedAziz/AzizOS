/**
 * Threat model H7: `$AZIZ_HOME` is the root of trust, and it was taken
 * verbatim from the environment.
 *
 * Every case below is a REAL directory in a real temporary tree — no mock, no
 * fake `fs`. The property under test is the one the whole product depends on:
 * a root that anyone else can read, replace or point elsewhere is refused
 * loudly, before a single vault, key or journal is opened.
 */

import { lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertSecureAzizHome, InsecureAzizHomeError } from './aziz-home.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aziz-home-test-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('assertSecureAzizHome', () => {
  it('accepte un repertoire 0700 possede par le compte courant', () => {
    const home = join(root, 'ok');
    mkdirSync(home, { mode: 0o700 });
    // `realpathSync`, so on macOS `/var/...` comes back as `/private/var/...`.
    expect(assertSecureAzizHome(home)).toBe(realpathSync(home));
  });

  it('cree la racine en 0700 quand elle est absente', () => {
    const home = join(root, 'neuf');
    assertSecureAzizHome(home);
    expect(lstatSync(home).mode & 0o777).toBe(0o700);
  });

  it('refuse un chemin relatif', () => {
    expect(() => assertSecureAzizHome('.aziz')).toThrow(InsecureAzizHomeError);
    expect(() => assertSecureAzizHome('.aziz')).toThrow(/relatif/);
  });

  it('refuse un mode 0755 et dit comment le corriger', () => {
    const home = join(root, 'large');
    mkdirSync(home, { mode: 0o755 });
    let message = '';
    try {
      assertSecureAzizHome(home);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('0755');
    expect(message).toContain(`chmod 700 ${home}`);
  });

  it('refuse un lien symbolique, meme vers un repertoire correct', () => {
    const target = join(root, 'cible');
    mkdirSync(target, { mode: 0o700 });
    const link = join(root, 'lien');
    symlinkSync(target, link);
    expect(() => assertSecureAzizHome(link)).toThrow(/liens symboliques/);
  });

  it("refuse ce qui n'est pas un repertoire", () => {
    const file = join(root, 'fichier');
    writeFileSync(file, 'x', { mode: 0o600 });
    expect(() => assertSecureAzizHome(file)).toThrow(/repertoire/);
  });

  it('rend un chemin canonique (M9 : les regles deny sont bati par concatenation)', () => {
    const home = join(root, 'canon');
    mkdirSync(home, { mode: 0o700 });
    const noisy = `${home}/./`;
    expect(assertSecureAzizHome(noisy)).toBe(assertSecureAzizHome(home));
  });
});
