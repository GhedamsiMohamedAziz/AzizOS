/**
 * The session console's storage contract (lot « Console temps réel »), on real
 * files in a real temporary directory.
 *
 * The three properties that matter are the three that would each be a real
 * incident: a credential must never land in the file, one runaway session must
 * never fill the disk, and a long-lived agent must never accumulate console
 * files forever.
 */

import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildConsoleLine,
  CONSOLE_MASKED_LINE,
  CONSOLE_MAX_RESULT_CHARS,
  maskSecretLine,
  pruneConsoleDir,
  SessionConsoleWriter,
  type ConsoleLine,
} from './console-log.js';
import { looksLikeSecretMaterial } from './events.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-console-log-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readLines(path: string): Promise<ConsoleLine[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ConsoleLine);
}

describe('maskSecretLine', () => {
  it('masque les formes de justificatif que le journal refuse deja', () => {
    for (const secret of [
      'sk-ant-oat01-AAAABBBBCCCCDDDD',
      'sk-ant-api03-AAAABBBBCCCCDDDD',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'xoxb-1234567890-abcdefg',
      'AGE-SECRET-KEY-1QQQQQQQQQQ',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
    ]) {
      expect(maskSecretLine(`prefixe ${secret} suffixe`), secret).toBe(CONSOLE_MASKED_LINE);
      expect(looksLikeSecretMaterial(secret), secret).toBe(true);
    }
  });

  it('laisse passer une ligne anodine, y compris une qui parle de jetons', () => {
    expect(maskSecretLine('le jeton a expire, il faut relancer claude auth')).toBe(
      'le jeton a expire, il faut relancer claude auth',
    );
    expect(maskSecretLine('git status: clean')).toBe('git status: clean');
  });
});

describe('buildConsoleLine', () => {
  it('tronque avant de masquer, pour ne jamais couper le marqueur en deux', () => {
    const line = buildConsoleLine('tool_result', 'y'.repeat(CONSOLE_MAX_RESULT_CHARS * 2));
    expect(line.text.length).toBe(CONSOLE_MAX_RESULT_CHARS + 1);
    expect(line.text.endsWith('…')).toBe(true);
  });

  it('masque un secret meme au-dela de la troncature : tronquer un jeton ne le desamorce pas', () => {
    const line = buildConsoleLine(
      'tool_result',
      `ghp_abcdefghijklmnopqrstuvwxyz0123456789${'z'.repeat(CONSOLE_MAX_RESULT_CHARS * 2)}`,
    );
    expect(line.text).toBe(CONSOLE_MASKED_LINE);
  });

  it('ne tronque que les tool_result : le texte de l’assistant est ce qu’on vient lire', () => {
    const long = 'w'.repeat(CONSOLE_MAX_RESULT_CHARS * 2);
    expect(buildConsoleLine('text', long).text).toBe(long);
  });
});

describe('SessionConsoleWriter', () => {
  it('ecrit une ligne NDJSON par appel, en 0600', async () => {
    const writer = await SessionConsoleWriter.open(dir, 'session-un');
    expect(writer).not.toBeNull();
    writer!.append(buildConsoleLine('text', 'bonjour'));
    writer!.append(buildConsoleLine('tool_use', 'command=ls', { tool: 'Bash' }));
    await writer!.flush();

    const path = join(dir, 'session-un.ndjson');
    const lines = await readLines(path);
    expect(lines.map((l) => l.kind)).toEqual(['text', 'tool_use']);
    expect(lines[1]?.tool).toBe('Bash');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('masque a l’ecriture : un secret n’atteint jamais le disque', async () => {
    const writer = await SessionConsoleWriter.open(dir, 'session-secret');
    writer!.append(
      buildConsoleLine('tool_result', 'export GH=ghp_abcdefghijklmnopqrstuvwxyz0123456789'),
    );
    await writer!.flush();

    const raw = await readFile(join(dir, 'session-secret.ndjson'), 'utf8');
    expect(raw).not.toContain('ghp_');
    expect(raw).toContain('masquée');
  });

  it('s’arrete a la limite d’octets et le dit dans le fichier', async () => {
    const writer = await SessionConsoleWriter.open(dir, 'session-borne', { maxBytes: 400 });
    for (let i = 0; i < 50; i++) {
      writer!.append(buildConsoleLine('text', `ligne ${String(i)} ${'x'.repeat(40)}`));
    }
    await writer!.flush();

    const lines = await readLines(join(dir, 'session-borne.ndjson'));
    // Une console tronquee qui s'arrete sans rien dire est indistinguable
    // d'un agent devenu muet : le dernier enregistrement l'annonce.
    const notice = lines[lines.length - 1];
    expect(notice?.kind).toBe('notice');
    expect(notice?.text).toContain('console tronquée');
    // Et la borne est reellement tenue.
    expect((await stat(join(dir, 'session-borne.ndjson'))).size).toBeLessThan(1000);
  });

  it('refuse un identifiant de session qui n’est pas un simple segment de chemin', async () => {
    expect(await SessionConsoleWriter.open(dir, '../evasion')).toBeNull();
    expect(await SessionConsoleWriter.open(dir, 'a/b')).toBeNull();
    expect(await SessionConsoleWriter.open(dir, '')).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  });

  it('purge les plus anciens fichiers au-dela du plafond, entiers', async () => {
    // Dix sessions, horodatees explicitement pour que « le plus ancien » soit
    // une donnee du test et non une course entre deux ecritures.
    for (let i = 0; i < 10; i++) {
      const path = join(dir, `session-${String(i).padStart(2, '0')}.ndjson`);
      await writeFile(path, `${JSON.stringify(buildConsoleLine('text', String(i)))}\n`);
      const when = new Date(Date.now() - (10 - i) * 60_000);
      await utimes(path, when, when);
    }

    await pruneConsoleDir(dir, 4);

    const left = (await readdir(dir)).sort();
    expect(left).toHaveLength(4);
    // Les quatre plus recents, gardes entiers.
    expect(left).toEqual([
      'session-06.ndjson',
      'session-07.ndjson',
      'session-08.ndjson',
      'session-09.ndjson',
    ]);
    expect((await readLines(join(dir, 'session-09.ndjson')))[0]?.text).toBe('9');
  });

  it('purge a l’ouverture, pour que le plafond tienne sans tache de fond', async () => {
    for (let i = 0; i < 6; i++) {
      const path = join(dir, `vieille-${String(i)}.ndjson`);
      await writeFile(path, '{}\n');
      const when = new Date(Date.now() - (10 - i) * 60_000);
      await utimes(path, when, when);
    }
    const writer = await SessionConsoleWriter.open(dir, 'nouvelle', { maxFiles: 3 });
    writer!.append(buildConsoleLine('text', 'ok'));
    await writer!.flush();

    const left = await readdir(dir);
    // Les trois rescapees de la purge, plus la session qui vient de s'ouvrir.
    expect(left).toHaveLength(4);
    expect(left).toContain('nouvelle.ndjson');
  });
});
