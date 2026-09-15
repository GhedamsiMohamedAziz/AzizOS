/**
 * Real tests for `aziz dashboard` / `aziz dashboard rotate-token` (M5): a
 * real `DashboardServer` bound to a real port, a real `dashboard.token` file
 * on disk. The only thing stubbed is `process.stdout.isTTY` (a getter on the
 * real stream that a test runner cannot otherwise force either way), and
 * SIGINT is emitted in-process (the same event this command's own Ctrl-C
 * handler listens for) rather than sent as a real OS signal.
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureDashboardToken, registerDashboardCommand } from './dashboard.js';

/**
 * Les 5 s par defaut de vitest ne decrivent plus ce que fait `start()`.
 *
 * Depuis ADR-0018 §3, demarrer un dashboard cree AUSSI son fil de lecture
 * (`worker_threads`) et l'attend avant d'ouvrir le port : un fil de plus a
 * creer et un module de plus a charger, ce qui se compte en centaines de
 * millisecondes sur une machine chargee. C'est un BUDGET, pas une attente :
 * chaque attente de ce fichier porte sur un vrai evenement (une ligne
 * reellement imprimee), jamais sur un delai devine.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-dashboard-'));
  process.env['AZIZ_HOME'] = azizHome;
});

afterEach(async () => {
  delete process.env['AZIZ_HOME'];
  await rm(azizHome, { recursive: true, force: true });
});

function capture(): {
  lines: string[];
  waitFor: (needle: string) => Promise<void>;
  restore: () => void;
} {
  const lines: string[] = [];
  const waiters: { needle: string; resolve: () => void }[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ');
    lines.push(line);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (line.includes(waiters[i]!.needle)) waiters.splice(i, 1)[0]!.resolve();
    }
  });
  return {
    lines,
    /** Résolu quand `needle` a VRAIMENT été imprimé -- pas au bout d'un délai. */
    waitFor: (needle: string) =>
      lines.some((line) => line.includes(needle))
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ needle, resolve })),
    restore: () => spy.mockRestore(),
  };
}

async function withTTY<T>(value: boolean, fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
  try {
    return await fn();
  } finally {
    if (original) {
      Object.defineProperty(process.stdout, 'isTTY', original);
    } else {
      delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  }
}

function program(): Command {
  const cmd = new Command();
  cmd.exitOverride();
  registerDashboardCommand(cmd);
  return cmd;
}

describe('ensureDashboardToken', () => {
  it('mints a 32-hex-char token once and reuses it on a second call', async () => {
    const first = await ensureDashboardToken(azizHome);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    const second = await ensureDashboardToken(azizHome);
    expect(second).toBe(first);
  });
});

describe('aziz dashboard rotate-token (M5)', () => {
  it('regenerates dashboard.token (0600) with a different value and never prints it in a --port URL only', async () => {
    const before = await ensureDashboardToken(azizHome);
    const out = capture();
    try {
      await program().parseAsync(['node', 'aziz', 'dashboard', 'rotate-token']);
    } finally {
      out.restore();
    }

    const path = join(azizHome, 'dashboard.token');
    const after = (await readFile(path, 'utf8')).trim();
    expect(after).toMatch(/^[0-9a-f]{32}$/);
    expect(after).not.toBe(before);

    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);

    const text = out.lines.join('\n');
    expect(text).toContain('Nouveau jeton ecrit');
    expect(text).toContain(path);
    expect(text).toContain(`token=${after}`);
    expect(text).toContain('Redemarrez le service');
  });

  it('does not require a running dashboard: rotates even before the token file exists', async () => {
    const out = capture();
    try {
      await program().parseAsync(['node', 'aziz', 'dashboard', 'rotate-token']);
    } finally {
      out.restore();
    }
    const path = join(azizHome, 'dashboard.token');
    const token = (await readFile(path, 'utf8')).trim();
    expect(token).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('aziz dashboard: TTY-aware token printing (M5)', () => {
  async function runServeAndStop(port: number, tty: boolean): Promise<string[]> {
    return withTTY(tty, async () => {
      const out = capture();
      try {
        const run = program().parseAsync(['node', 'aziz', 'dashboard', '--port', String(port)]);
        // Attendre la DERNIERE ligne que la commande imprime une fois en
        // route, puis envoyer le meme SIGINT qu'un Ctrl-C d'operateur (emis
        // dans le processus, pas un vrai signal OS).
        //
        // Ce fut un `setTimeout(150)`, et ces 150 ms sont devenues fausses des
        // que `start()` a eu un fil de lecture a attendre : le SIGINT partait
        // avant que la commande n'ait fini de demarrer, se perdait, et le test
        // attendait un arret qui n'arrivait jamais. La correction de fond est
        // dans la commande (l'arret y est desormais cable AVANT le demarrage) ;
        // ici, attendre l'evenement plutot qu'une duree est ce qui fait que ce
        // test mesure quelque chose.
        await out.waitFor('Ctrl-C pour arreter.');
        process.emit('SIGINT');
        await run;
        return out.lines;
      } finally {
        out.restore();
      }
    });
  }

  it('prints the full URL with the token when stdout is a TTY', async () => {
    const lines = await runServeAndStop(41601, true);
    const text = lines.join('\n');
    const token = (await readFile(join(azizHome, 'dashboard.token'), 'utf8')).trim();
    expect(text).toContain(`http://127.0.0.1:41601/?token=${token}`);
  });

  it('never prints the token on stdout when stdout is not a TTY (service/log context)', async () => {
    const lines = await runServeAndStop(41602, false);
    const text = lines.join('\n');
    const token = (await readFile(join(azizHome, 'dashboard.token'), 'utf8')).trim();
    expect(text).not.toContain(token);
    expect(text).not.toContain('?token=');
    expect(text).toContain('dashboard.token');
    expect(text).toContain('http://127.0.0.1:41602/');
  });
});
