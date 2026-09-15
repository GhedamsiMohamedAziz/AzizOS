/**
 * `aziz memory list|search|forget|pin|unpin|stats|consolidate|export` -- and
 * the shared implementation behind the dashboard's memory manager
 * (`GET /api/memory`, `POST /api/admin/memory/{forget,pin,unpin,consolidate}`),
 * mémoire v2 §8.
 *
 * Same shape as `skills.ts` and `policy.ts`: plain functions with no CLI/HTTP
 * concern baked in. `packages/cli/src/admin-actions.ts` wires them into
 * `AdminActions` for the dashboard, and {@link registerMemoryCommand} wires
 * them into `aziz memory *` -- exactly one implementation of each.
 *
 * ## Addressing the team memory
 *
 * Every subcommand takes an agent name in the same position, and the literal
 * `team` addresses the SHARED `$AZIZ_HOME/memory/team.sqlite` instead
 * (`aziz memory list team`, `aziz memory forget team process-revue`). One
 * spelling, one code path: the target is resolved to a database path and
 * everything downstream is identical. `team` is not a valid agent directory
 * for any other command, so nothing is shadowed.
 *
 * ## Why the CLI writes to a file a live host may hold
 *
 * `SqliteMemoryBackend` sets a busy timeout (`applySqlitePragmas`), which is
 * exactly the overlap this creates: a human unpinning a note while the agent
 * is mid-turn waits milliseconds, it does not fail. The alternative -- routing
 * every pin through the host socket -- would make memory administration
 * impossible on a stopped agent, which is when it is most often needed.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { MemoryScope } from '@aziz/core';
import { MEMORY_SCOPES, SqliteMemoryBackend } from '@aziz/memory';
import type {
  AdminConsolidateMemoryResult,
  AdminMemoryEntry,
  AdminMemoryMutationParams,
  AdminMemoryMutationResult,
  AdminMemoryQuery,
  AdminMemoryResult,
} from '@aziz/web';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

/** The literal that addresses the shared team memory instead of an agent's own. */
export const TEAM_TARGET = 'team';

/** Default and hard cap for a memory listing -- mirrors the dashboard's journal defaults. */
const DEFAULT_MEMORY_LIMIT = 20;
const MAX_MEMORY_LIMIT = 200;

/** Default per-scope cap applied by `aziz memory consolidate` (mirrors `agent.yaml`'s default). */
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 200;

/** True when `value` names a real memory scope; the CLI/HTTP boundary check. */
export function isMemoryScope(value: string): value is MemoryScope {
  return (MEMORY_SCOPES as readonly string[]).includes(value);
}

/**
 * Resolve `target` to the SQLite file it addresses: `team` to the shared
 * `$AZIZ_HOME/memory/team.sqlite`, anything else to that agent's
 * `state/memory.sqlite`.
 */
export function memoryDbPath(azizHome: string, target: string): string {
  if (target === TEAM_TARGET) {
    return join(azizHome, 'memory', 'team.sqlite');
  }
  return join(agentPaths(azizHome, target).stateDir, 'memory.sqlite');
}

/**
 * Open the memory `target` addresses, creating nothing that does not already
 * exist EXCEPT the shared team directory -- which is legitimately created on
 * first use, by whichever side gets there first (a host starting, or a human
 * writing the company's first note).
 *
 * @returns The open backend, or `null` when an agent has no memory file yet
 *   (never a throw: "this agent has learned nothing" is an empty list, not an
 *   error).
 */
async function openMemory(
  azizHome: string,
  target: string,
  create = false,
): Promise<SqliteMemoryBackend | null> {
  const path = memoryDbPath(azizHome, target);
  if (target === TEAM_TARGET) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    return new SqliteMemoryBackend(path);
  }
  if (!(await pathExists(path))) {
    // Reads must NOT conjure a database: "this agent has learned nothing" is
    // an empty list. A WRITE legitimately creates the first one -- the same
    // thing the host does on its own first note -- but only for an agent that
    // actually exists on disk, so a typo can never create a memory for a
    // ghost.
    if (!create) return null;
    if (!(await pathExists(agentPaths(azizHome, target).agentYaml))) return null;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  }
  return new SqliteMemoryBackend(path);
}

/** Run `body` against `target`'s memory, always closing the connection. */
async function withMemory<T>(
  azizHome: string,
  target: string,
  fallback: T,
  body: (memory: SqliteMemoryBackend) => T | Promise<T>,
  create = false,
): Promise<T> {
  const memory = await openMemory(azizHome, target, create);
  if (memory === null) {
    return fallback;
  }
  try {
    return await body(memory);
  } finally {
    memory.close();
  }
}

function toAdminEntry(entry: {
  scope: string;
  key: string;
  content: string;
  updatedAt: string;
  createdAt?: string | undefined;
  lastRecalledAt?: string | null | undefined;
  recallCount?: number | undefined;
  source?: string | undefined;
  pinned?: boolean | undefined;
}): AdminMemoryEntry {
  return {
    scope: entry.scope,
    key: entry.key,
    content: entry.content,
    updatedAt: entry.updatedAt,
    createdAt: entry.createdAt,
    lastRecalledAt: entry.lastRecalledAt,
    recallCount: entry.recallCount,
    source: entry.source,
    pinned: entry.pinned,
  };
}

/**
 * Read one memory: a ranked search when `q` is set, a listing otherwise, plus
 * the per-scope stats the dashboard shows beside the table.
 *
 * A `scope` of `'team'` redirects the whole read to the shared database --
 * team rows only ever live there, so filtering the agent's own memory by that
 * scope would always return nothing.
 */
export async function readMemory(
  azizHome: string,
  agent: string,
  query: AdminMemoryQuery,
): Promise<AdminMemoryResult> {
  const target = query.scope === TEAM_TARGET ? TEAM_TARGET : agent;
  const scope = query.scope !== undefined && isMemoryScope(query.scope) ? query.scope : undefined;
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_MEMORY_LIMIT), MAX_MEMORY_LIMIT);
  return withMemory<AdminMemoryResult>(azizHome, target, { entries: [], stats: [] }, (memory) => {
    const q = query.q;
    const entries =
      q !== undefined && q.trim() !== ''
        ? memory.search({ query: q, scope, limit })
        : memory.list({ scope, limit });
    const ordered =
      query.sort === 'recalled' && (q === undefined || q.trim() === '')
        ? [...entries].sort((a, b) => (b.recallCount ?? 0) - (a.recallCount ?? 0))
        : entries;
    return { entries: ordered.map(toAdminEntry), stats: memory.stats() };
  });
}

/** Delete one note. Refuses a pinned one -- unpinning is the deliberate step. */
export async function forgetMemoryEntry(
  azizHome: string,
  params: AdminMemoryMutationParams,
): Promise<AdminMemoryMutationResult> {
  if (!isMemoryScope(params.scope)) {
    return { ok: false, error: `scope inconnu : ${params.scope}` };
  }
  const target = params.scope === TEAM_TARGET ? TEAM_TARGET : params.agent;
  const scope = params.scope;
  return withMemory<AdminMemoryMutationResult>(
    azizHome,
    target,
    { ok: false, error: 'aucune memoire pour cet agent' },
    async (memory) => {
      const result = await memory.forget(scope, params.key);
      return result.ok ? { ok: true } : { ok: false, error: result.reason ?? 'echec' };
    },
  );
}

/**
 * Create or replace ONE note by hand (lot « P1 produit » §4).
 *
 * `source` defaults to `'system'` because the only caller that reaches here
 * without a host is a human: what an operator types is not something the
 * agent learned, and `source` exists precisely to keep the two apart in the
 * digest and in the retro.
 *
 * Unlike every read in this module, this creates the agent's `memory.sqlite`
 * when it does not exist yet -- writing the first note is exactly when it
 * should be created -- but only for an agent that already has an
 * `agent.yaml`, so a mistyped name is refused rather than silently given a
 * memory of its own.
 */
export async function upsertMemoryEntry(
  azizHome: string,
  params: {
    agent: string;
    scope: string;
    key: string;
    content: string;
    source?: 'agent' | 'retro' | 'system' | undefined;
  },
): Promise<AdminMemoryMutationResult> {
  if (!isMemoryScope(params.scope)) {
    return { ok: false, error: `scope inconnu : ${params.scope}` };
  }
  const key = params.key.trim();
  if (key === '') {
    return { ok: false, error: 'cle requise' };
  }
  if (params.content.trim() === '') {
    return { ok: false, error: 'contenu requis' };
  }
  const target = params.scope === TEAM_TARGET ? TEAM_TARGET : params.agent;
  const scope = params.scope;
  return withMemory<AdminMemoryMutationResult>(
    azizHome,
    target,
    { ok: false, error: `agent "${params.agent}" introuvable` },
    async (memory) => {
      await memory.note(scope, key, params.content, params.source ?? 'system');
      return { ok: true };
    },
    true,
  );
}

/** Pin or unpin one note. The human-only decision an agent cannot override. */
export async function setMemoryEntryPinned(
  azizHome: string,
  params: AdminMemoryMutationParams & { pinned: boolean },
): Promise<AdminMemoryMutationResult> {
  if (!isMemoryScope(params.scope)) {
    return { ok: false, error: `scope inconnu : ${params.scope}` };
  }
  const target = params.scope === TEAM_TARGET ? TEAM_TARGET : params.agent;
  const scope = params.scope;
  return withMemory<AdminMemoryMutationResult>(
    azizHome,
    target,
    { ok: false, error: 'aucune memoire pour cet agent' },
    async (memory) => {
      const changed = await memory.setPinned(scope, params.key, params.pinned);
      return changed ? { ok: true } : { ok: false, error: 'introuvable' };
    },
  );
}

/**
 * Run the deterministic consolidation pass (duplicates, then the per-scope
 * cap) -- the same one the nightly retro runs, so a human can trigger it
 * without waiting for 3am or restarting the host.
 */
export async function consolidateMemory(
  azizHome: string,
  agent: string,
  maxEntriesPerScope = DEFAULT_MAX_ENTRIES_PER_SCOPE,
): Promise<AdminConsolidateMemoryResult> {
  return withMemory<AdminConsolidateMemoryResult>(
    azizHome,
    agent,
    { ok: false, error: 'aucune memoire pour cet agent' },
    (memory) => ({ ok: true, reports: memory.consolidate(maxEntriesPerScope) }),
  );
}

/** Every note, for `aziz memory export --json`. */
export async function exportMemory(
  azizHome: string,
  agent: string,
): Promise<{ entries: AdminMemoryEntry[] }> {
  return withMemory(azizHome, agent, { entries: [] }, (memory) => ({
    entries: memory.exportAll().map(toAdminEntry),
  }));
}

/** One table line: scope, key, recalls, last recall, pin marker, content. */
function formatEntry(entry: AdminMemoryEntry): string {
  const pin = entry.pinned === true ? '*' : ' ';
  const recalls = String(entry.recallCount ?? 0);
  const last = entry.lastRecalledAt ?? '-';
  return `${pin} [${entry.scope}] ${entry.key}  rappels=${recalls}  dernier=${last}\n    ${entry.content}`;
}

function scopeOption(value: string): string {
  if (!isMemoryScope(value)) {
    throw new Error(`scope inconnu : ${value} (attendu: ${MEMORY_SCOPES.join(', ')})`);
  }
  return value;
}

export function registerMemoryCommand(program: Command): void {
  const memory = program
    .command('memory')
    .description(
      "Memoire d'un agent (ou memoire d'equipe partagee : passer \"team\" comme nom d'agent)",
    );

  memory
    .command('list')
    .description('Lister les notes, epinglees en tete')
    .argument('<agent>', 'nom de l\'agent, ou "team" pour la memoire d\'equipe')
    .option('--scope <scope>', `restreindre a un scope (${MEMORY_SCOPES.join(', ')})`, scopeOption)
    .option('--limit <n>', 'nombre maximum de notes', (v) => Number.parseInt(v, 10))
    .option('--json', 'sortie JSON machine-readable')
    .action(async (agent: string, opts: { scope?: string; limit?: number; json?: boolean }) => {
      const result = await readMemory(resolveAzizHome(), agent, {
        scope: opts.scope,
        limit: opts.limit,
      });
      if (opts.json === true) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.entries.length === 0) {
        console.log('(aucune note)');
        return;
      }
      for (const entry of result.entries) {
        console.log(formatEntry(entry));
      }
    });

  memory
    .command('search')
    .description('Rechercher dans la memoire (bm25 + recence + rappels, epinglees en tete)')
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .argument('<query>', 'termes recherches')
    .option('--scope <scope>', `restreindre a un scope (${MEMORY_SCOPES.join(', ')})`, scopeOption)
    .option('--limit <n>', 'nombre maximum de notes', (v) => Number.parseInt(v, 10))
    .option('--json', 'sortie JSON machine-readable')
    .action(
      async (
        agent: string,
        query: string,
        opts: { scope?: string; limit?: number; json?: boolean },
      ) => {
        const result = await readMemory(resolveAzizHome(), agent, {
          q: query,
          scope: opts.scope,
          limit: opts.limit,
        });
        if (opts.json === true) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        if (result.entries.length === 0) {
          console.log('(aucune note correspondante)');
          return;
        }
        for (const entry of result.entries) {
          console.log(formatEntry(entry));
        }
      },
    );

  memory
    .command('note')
    .description(
      'Ecrire (ou remplacer) une note a la main -- source "system", comme depuis le dashboard',
    )
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .argument('<scope>', MEMORY_SCOPES.join(' | '))
    .argument('<key>', 'cle de la note')
    .argument('<content>', 'contenu de la note')
    .action(async (agent: string, scope: string, key: string, content: string) => {
      const result = await upsertMemoryEntry(resolveAzizHome(), { agent, scope, key, content });
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`note "${scope}/${key}" ecrite`);
    });

  memory
    .command('forget')
    .description('Supprimer definitivement une note (impossible si elle est epinglee)')
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .argument('<scope>', MEMORY_SCOPES.join(' | '))
    .argument('<key>', 'cle de la note')
    .action(async (agent: string, scope: string, key: string) => {
      const result = await forgetMemoryEntry(resolveAzizHome(), { agent, scope, key });
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`note "${scope}/${key}" oubliee`);
    });

  for (const [name, pinned, done] of [
    ['pin', true, 'epinglee'],
    ['unpin', false, 'desepinglee'],
  ] as const) {
    memory
      .command(name)
      .description(
        pinned
          ? "Epingler une note : elle passe en tete du digest et l'agent ne peut plus l'oublier"
          : "Desepingler une note : l'agent peut de nouveau l'oublier et la consolidation l'evincer",
      )
      .argument('<agent>', 'nom de l\'agent, ou "team"')
      .argument('<scope>', MEMORY_SCOPES.join(' | '))
      .argument('<key>', 'cle de la note')
      .action(async (agent: string, scope: string, key: string) => {
        const result = await setMemoryEntryPinned(resolveAzizHome(), {
          agent,
          scope,
          key,
          pinned,
        });
        if (!result.ok) {
          console.log(`echec : ${result.error ?? 'raison inconnue'}`);
          process.exitCode = 1;
          return;
        }
        console.log(`note "${scope}/${key}" ${done}`);
      });
  }

  memory
    .command('stats')
    .description('Compteurs par scope : nombre de notes, epinglees, derniere mise a jour')
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .option('--json', 'sortie JSON machine-readable')
    .action(async (agent: string, opts: { json?: boolean }) => {
      const result = await readMemory(resolveAzizHome(), agent, { limit: 1 });
      const stats = result.stats ?? [];
      if (opts.json === true) {
        console.log(JSON.stringify(stats, null, 2));
        return;
      }
      if (stats.length === 0) {
        console.log('(memoire vide)');
        return;
      }
      for (const row of stats) {
        console.log(
          `${row.scope}  notes=${String(row.count)}  epinglees=${String(row.pinned)}  maj=${row.lastUpdatedAt ?? '-'}`,
        );
      }
    });

  memory
    .command('consolidate')
    .description('Fusionner les doublons et evincer au-dela du plafond par scope')
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .option('--max-per-scope <n>', 'plafond par scope', (v) => Number.parseInt(v, 10))
    .action(async (agent: string, opts: { maxPerScope?: number }) => {
      const result = await consolidateMemory(resolveAzizHome(), agent, opts.maxPerScope);
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      for (const report of result.reports ?? []) {
        console.log(
          `${report.scope}  doublons=${String(report.duplicatesRemoved)}  evincees=${String(report.evicted)}  restantes=${String(report.remaining)}`,
        );
      }
    });

  memory
    .command('export')
    .description('Exporter toute la memoire')
    .argument('<agent>', 'nom de l\'agent, ou "team"')
    .option('--json', 'sortie JSON (defaut)')
    .action(async (agent: string) => {
      const result = await exportMemory(resolveAzizHome(), agent);
      console.log(JSON.stringify(result, null, 2));
    });
}
