/**
 * Threat model H9, H10bis, M13, M14, B9 — the supply-chain gates, proven
 * against the real files this repository ships.
 *
 * These are not "does the code have an if" tests: the audit case really runs
 * `pnpm audit`, and the pinning cases really parse `.github/workflows/*.yml`,
 * `stack.lock.json` and every `package.json`. A gate that exists only in a
 * commit message is the exact failure this lot was opened to fix.
 */

import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows');

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

describe('portes de chaine d approvisionnement', () => {
  it("`pnpm verify` execute reellement l'audit (H9)", async () => {
    const root = await readJson(join(REPO_ROOT, 'package.json'));
    const scripts = root['scripts'] as Record<string, string>;
    expect(scripts['verify']).toContain('pnpm audit --audit-level=high --prod');
    expect(scripts['audit']).toBe('pnpm audit --audit-level=high --prod');
  });

  it('la CI porte une etape d audit dediee (H9)', async () => {
    const ci = parseYaml(await readFile(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8')) as {
      jobs: Record<string, { steps: { run?: string }[] }>;
    };
    const runs = Object.values(ci.jobs).flatMap((job) =>
      job.steps.map((step) => step.run ?? '').join('\n'),
    );
    expect(runs.some((run) => run.includes('pnpm audit --audit-level=high --prod'))).toBe(true);
  });

  it('aucune advisory haute ou critique sur une dependance de production (H9, H10bis)', async () => {
    // Le vrai `pnpm audit`, sur le vrai arbre installe. Il sort en code 0
    // quand rien n'atteint le seuil ; toute sortie non nulle est un echec
    // que le message rend lisible.
    try {
      await execFileAsync('pnpm', ['audit', '--audit-level=high', '--prod'], {
        cwd: REPO_ROOT,
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      throw new Error(
        `pnpm audit signale une advisory haute ou critique :\n${failure.stdout ?? ''}${failure.stderr ?? ''}`,
        { cause: error },
      );
    }
  }, 300_000);

  it('nodemailer est force a une version corrigee, y compris en transitif (H10bis)', async () => {
    // Les trois advisories du chemin mail entrant sont corrigees en >= 9.1.0.
    const workspace = parseYaml(await readFile(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8')) as {
      overrides?: Record<string, string>;
    };
    const override = workspace.overrides?.['nodemailer'];
    expect(override).toBeDefined();

    const direct = (await readJson(join(REPO_ROOT, 'packages', 'agent-host', 'package.json')))[
      'dependencies'
    ] as Record<string, string>;
    // La MEME version des deux cotes : une seule copie sur disque, une seule
    // version a relire.
    expect(direct['nodemailer']).toBe(override);

    const [major, minor] = String(override).split('.').map(Number);
    expect(major !== undefined && major >= 9).toBe(true);
    if (major === 9) expect(minor !== undefined && minor >= 1).toBe(true);
  });

  it('chaque `uses:` de CI reference un SHA de 40 caracteres (M13)', async () => {
    const files = (await readdir(WORKFLOWS_DIR)).filter(
      (name) => name.endsWith('.yml') || name.endsWith('.yaml'),
    );
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const file of files) {
      const raw = await readFile(join(WORKFLOWS_DIR, file), 'utf8');
      for (const match of raw.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
        const ref = match[1] ?? '';
        // Une action locale (`./…`) n'est pas telechargee : rien a epingler.
        if (ref.startsWith('./')) continue;
        if (!/@[0-9a-f]{40}$/.test(ref)) offenders.push(`${file}: ${ref}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('gitleaks est verifie par empreinte avant d etre execute (M14)', async () => {
    const raw = await readFile(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8');
    expect(raw).toMatch(/GITLEAKS_SHA256:\s*[0-9a-f]{64}/);
    // L'empreinte doit etre VERIFIEE, pas seulement declaree.
    expect(raw).toContain('sha256sum -c');
    // Et l'archive ne doit jamais atterrir sur un chemin previsible de /tmp
    // (CWE-377) : elle vit sous ~/.cache/gitleaks (cache CI cle par version),
    // et c'est ce fichier-la, pas un autre, qui est verifie puis extrait.
    expect(raw).not.toMatch(/curl[^\n]*-o\s+\/tmp\//);
    expect(raw).not.toMatch(/-o\s+\/tmp\//);
    expect(raw).toMatch(
      /sha256sum -c[\s\S]*tar xz[^\n]*\.cache\/gitleaks|sha256sum -c[\s\S]*-f "\$tarball"/,
    );
  });

  it('aucune dependance externe en `^` ou `~` (B9)', async () => {
    const packageDirs = await readdir(join(REPO_ROOT, 'packages'));
    const loose: string[] = [];
    for (const name of ['.', ...packageDirs.map((dir) => join('packages', dir))]) {
      let manifest: Record<string, unknown>;
      try {
        manifest = await readJson(join(REPO_ROOT, name, 'package.json'));
      } catch {
        continue;
      }
      for (const field of ['dependencies', 'devDependencies']) {
        const deps = (manifest[field] ?? {}) as Record<string, string>;
        for (const [dep, range] of Object.entries(deps)) {
          if (range.startsWith('workspace:')) continue;
          if (/^[\^~]/.test(range)) loose.push(`${name}/${field}: ${dep}@${range}`);
        }
      }
    }
    expect(loose).toEqual([]);
  });

  it('@playwright/test est epingle ET declare dans stack.lock.json (B9)', async () => {
    const web = await readJson(join(REPO_ROOT, 'packages', 'web', 'package.json'));
    const dev = web['devDependencies'] as Record<string, string>;
    expect(dev['@playwright/test']).toMatch(/^\d+\.\d+\.\d+$/);

    const lock = await readJson(join(REPO_ROOT, 'stack.lock.json'));
    const entries = lock['dependencies'] as { name: string; version: string }[];
    const entry = entries.find((candidate) => candidate.name === '@playwright/test');
    expect(entry).toBeDefined();
    expect(entry?.version).toBe(dev['@playwright/test']);
  });

  it('stack.lock.json annonce la version reellement installee des deps citees', async () => {
    // Le registre de revue ne couvre pas tout l'arbre (c'est assume, cf.
    // ADR-0002), mais ce qu'il DIT doit etre vrai : une entree qui annonce
    // une version que le workspace n'installe pas est pire qu'une absence.
    const lock = await readJson(join(REPO_ROOT, 'stack.lock.json'));
    const entries = lock['dependencies'] as { name: string; version?: string; kind: string }[];
    const declared = new Map<string, string>();
    const packageDirs = await readdir(join(REPO_ROOT, 'packages'));
    for (const name of ['.', ...packageDirs.map((dir) => join('packages', dir))]) {
      let manifest: Record<string, unknown>;
      try {
        manifest = await readJson(join(REPO_ROOT, name, 'package.json'));
      } catch {
        continue;
      }
      for (const field of ['dependencies', 'devDependencies']) {
        for (const [dep, range] of Object.entries(
          (manifest[field] ?? {}) as Record<string, string>,
        )) {
          if (!range.startsWith('workspace:')) declared.set(dep, range);
        }
      }
    }

    const drifted: string[] = [];
    for (const entry of entries) {
      if (entry.kind !== 'npm' || entry.version === undefined) continue;
      const range = declared.get(entry.name);
      if (range === undefined) continue;
      if (range.replace(/^[\^~]/, '') !== entry.version) {
        drifted.push(`${entry.name}: stack.lock ${entry.version} vs package.json ${range}`);
      }
    }
    expect(drifted).toEqual([]);
  });
});
