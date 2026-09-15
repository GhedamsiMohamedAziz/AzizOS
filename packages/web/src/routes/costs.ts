/**
 * Domaine « couts & budgets » : ce qui a ete depense, ce qui est declare dans
 * `agent.yaml`, ce qui est reellement applique par `company.sqlite`, et la
 * seule route qui ecrit ces plafonds.
 *
 * ```
 * GET  /api/costs                              le grand livre agrege par agent et par jour
 * GET  /api/budgets                            plafonds declares + plafonds appliques + reste
 * POST /api/admin/budget[/sync|/unset]         ecrit la table `budgets`
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { readFile } from 'node:fs/promises';

import { parseAgentConfig } from '@aziz/core';

import { listAgentNames, webAgentPaths } from '../agents.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';
import { isReadOverloadError, type BudgetRow, type ReadStore } from '../server/read-store.js';

export const domain = 'costs';

/**
 * The `POST /api/admin/budget[/…]` actions (lot « P1 produit » §1). `set`
 * writes explicit caps, `sync` copies `agent.yaml`'s declared ones, `unset`
 * removes the row -- exactly the three `aziz budget` subcommands that mutate.
 */
const BUDGET_ADMIN_ACTIONS: readonly string[] = ['set', 'sync', 'unset'];

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/costs', role: 'viewer', handler: 'buildCosts' },
  { method: 'GET', path: '/api/budgets', role: 'viewer', handler: 'buildBudgets' },
  { method: 'POST', path: '/api/admin/budget', role: 'operator', handler: 'handleBudgetAction' },
  {
    method: 'POST',
    path: '/api/admin/budget/<action>',
    role: 'operator',
    handler: 'handleBudgetAction',
  },
];

export interface CostsApiResponse {
  available: boolean;
  totals: Array<{ agent: string; day: string; usd: number }>;
  grandTotalUsd: number;
}

export interface BudgetsApiResponse {
  /** Whether `company.sqlite` (the spend ledger) could be read at all. */
  available: boolean;
  agents: Array<{
    agent: string;
    hasCap: boolean;
    /** Additive (lot « P1 produit » §1): `agent.yaml`'s declared per-task cap. */
    taskCapUsd: number | null;
    dayCapUsd: number | null;
    monthCapUsd: number | null;
    daySpentUsd: number;
    monthSpentUsd: number;
    /**
     * What is ACTUALLY enforced by the agent-host (feature blitz, iteration
     * 2): read from `company.sqlite`'s own `budgets` table, populated only
     * by `aziz budget set`/`sync` -- a distinct store from the `declared`
     * figures above, which come from `agent.yaml` and are not, by
     * themselves, enforced.
     */
    enforced: {
      hasRow: boolean;
      /** Additive: the ENFORCED per-task cap, i.e. the `budgets` row's own value. */
      taskCapUsd: number | null;
      dayCapUsd: number | null;
      monthCapUsd: number | null;
      dayRemainingUsd: number | null;
      monthRemainingUsd: number | null;
    };
  }>;
}

/**
 * Start of the UTC calendar day/month containing `now`, as ISO-8601 strings
 * comparable lexically against `spend.ts` values (both are ISO-8601 UTC).
 * Mirrors `packages/company/src/company.ts`'s `startOfUtcDay`/
 * `startOfUtcMonth` EXACTLY: `Company.spentToday`/`spentThisMonth` sum spend
 * since the start of the FIXED UTC calendar day/month containing "now" --
 * never a sliding 24h/30-day window. Only the AGGREGATION WINDOW is shared
 * with `Company.remaining()` this way -- see {@link buildBudgets} for why
 * the caps themselves are a separate concern, not something this dashboard
 * can claim to mirror.
 *
 * Exporte : `routes/agents.ts`'s « maintenant » card sums the same two
 * windows for one agent, and the two must never drift apart.
 */
export function startOfUtcDayIso(now: number): string {
  return `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
}
export function startOfUtcMonthIso(now: number): string {
  return `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;
}

/**
 * Les lignes de `spend` viennent du {@link ReadStore} — c'est-à-dire du worker
 * de lecture, jamais d'un `DatabaseSync` ouvert dans cette boucle
 * d'événements (`server/read-store.ts` dit pourquoi). Ce qui reste ici est
 * l'agrégation, qui ne coûte rien.
 *
 * Une lecture qui ÉCHOUE (base écrite par un AZIZ plus ancien, page attrapée
 * au milieu d'une écriture) rend « disponible mais vide ». Une lecture qui
 * n'arrive pas à temps est un {@link ReadTimeoutError} et remonte : « occupée »
 * n'est pas « vide », et afficher 0 $ ici montrerait un total faux qu'un
 * lecteur ne peut pas distinguer d'un vrai.
 */
export async function buildCosts(reads: ReadStore): Promise<CostsApiResponse> {
  let read: Awaited<ReturnType<ReadStore['spend']>>;
  try {
    read = await reads.spend();
  } catch (error) {
    if (isReadOverloadError(error)) throw error;
    return { available: true, totals: [], grandTotalUsd: 0 };
  }
  if (!read.available) return { available: false, totals: [], grandTotalUsd: 0 };
  const totals = new Map<string, { agent: string; day: string; usd: number }>();
  let grandTotalUsd = 0;
  for (const row of read.spend) {
    const day = row.ts.slice(0, 10);
    const key = `${row.agent}\u0000${day}`;
    const existing = totals.get(key);
    if (existing === undefined) {
      totals.set(key, { agent: row.agent, day, usd: row.usd });
    } else {
      existing.usd += row.usd;
    }
    grandTotalUsd += row.usd;
  }
  return {
    available: true,
    totals: [...totals.values()].sort(
      (a, b) => a.agent.localeCompare(b.agent) || a.day.localeCompare(b.day),
    ),
    grandTotalUsd,
  };
}

/**
 * Per-agent budget caps come from `agent.yaml`'s `limits.budget_usd`
 * (`parseAgentConfig`, reused rather than re-parsed by hand): a v2
 * `agent.yaml` always carries this block, so a parse failure (missing or
 * malformed file) is the only way an agent shows up here with no cap --
 * surfaced as `hasCap: false` ("sans plafond"). Real spend is read from
 * `company.sqlite`'s `spend` table, the exact same source and open-mode as
 * {@link buildCosts}, aggregated over the fixed UTC day/month windows above.
 *
 * IMPORTANT -- these `dayCapUsd`/`monthCapUsd`/`hasCap` figures are
 * DECLARED, not necessarily ENFORCED: they are exactly what `agent.yaml`
 * says. What the agent-host actually applies at runtime (feature blitz,
 * iteration 2) is `Company.remaining()` (`packages/company/src/company.ts`),
 * which reads `company.sqlite`'s OWN `budgets` table -- a distinct store,
 * populated only by `aziz budget set`/`aziz budget sync`. That table is
 * surfaced separately below as each agent's `enforced` block
 * (`hasRow`/`dayCapUsd`/`monthCapUsd`/`dayRemainingUsd`/`monthRemainingUsd`):
 * when `enforced.hasRow` is `false`, nothing bounds that agent's day/month
 * spend regardless of what `agent.yaml` declares.
 */
export async function buildBudgets(
  azizHome: string,
  reads: ReadStore,
  now: number,
): Promise<BudgetsApiResponse> {
  const names = await listAgentNames(azizHome);
  const caps = new Map<string, { task: number; day: number; month: number } | null>();
  for (const name of names) {
    const paths = webAgentPaths(azizHome, name);
    try {
      const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      caps.set(name, {
        task: config.limits.budget_usd.per_task,
        day: config.limits.budget_usd.per_day,
        month: config.limits.budget_usd.per_month,
      });
    } catch {
      caps.set(name, null);
    }
  }

  const spentDay = new Map<string, number>();
  const spentMonth = new Map<string, number>();
  const budgetRows = new Map<string, BudgetRow>();
  let available: boolean;
  try {
    const read = await reads.budgets();
    available = read.available;
    const dayStart = startOfUtcDayIso(now);
    const monthStart = startOfUtcMonthIso(now);
    for (const row of read.spend) {
      if (row.ts >= dayStart) spentDay.set(row.agent, (spentDay.get(row.agent) ?? 0) + row.usd);
      if (row.ts >= monthStart) {
        spentMonth.set(row.agent, (spentMonth.get(row.agent) ?? 0) + row.usd);
      }
    }
    // Les plafonds APPLIQUÉS : une table distincte, alimentée seulement par
    // `aziz budget set`/`sync`, jamais par `agent.yaml`.
    for (const row of read.budgets) budgetRows.set(row.agent, row);
  } catch (error) {
    if (isReadOverloadError(error)) throw error;
    // Écriture concurrente ou lecture corrompue : dépense nulle, comme
    // `buildCosts`.
    available = true;
  }

  const agents = [...caps.entries()]
    .map(([agent, cap]) => {
      const row = budgetRows.get(agent) ?? null;
      const daySpent = spentDay.get(agent) ?? 0;
      const monthSpent = spentMonth.get(agent) ?? 0;
      return {
        agent,
        hasCap: cap !== null,
        // Additive (lot « P1 produit » §1): the per-task cap is what the
        // editor needs to seed its third field. An older bundle ignores it.
        taskCapUsd: cap?.task ?? null,
        dayCapUsd: cap?.day ?? null,
        monthCapUsd: cap?.month ?? null,
        daySpentUsd: daySpent,
        monthSpentUsd: monthSpent,
        enforced: {
          hasRow: row !== null,
          taskCapUsd: row?.per_task_usd ?? null,
          dayCapUsd: row?.per_day_usd ?? null,
          monthCapUsd: row?.per_month_usd ?? null,
          dayRemainingUsd: row === null ? null : Math.max(0, row.per_day_usd - daySpent),
          monthRemainingUsd: row === null ? null : Math.max(0, row.per_month_usd - monthSpent),
        },
      };
    })
    .sort((a, b) => a.agent.localeCompare(b.agent));

  return { available, agents };
}

/* ---- Dispatch ---- */

function isCosts(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'costs';
}

function isBudgets(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'budgets';
}

function isAdminBudget(s: readonly string[]): boolean {
  return s.length >= 3 && s.length <= 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'budget';
}

export function matches(segments: readonly string[], method: string): boolean {
  return isCosts(segments, method) || isBudgets(segments, method) || isAdminBudget(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (isCosts(segments, method)) {
    writeJson(res, 200, await buildCosts(ctx.reads));
    return;
  }

  if (isBudgets(segments, method)) {
    writeJson(res, 200, await buildBudgets(ctx.azizHome, ctx.reads, ctx.now));
    return;
  }

  const action = segments[3] ?? 'set';
  if (ctx.admin === undefined || !BUDGET_ADMIN_ACTIONS.includes(action)) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await handleBudgetAction(ctx, ctx.admin, action);
}

/**
 * `POST /api/admin/budget[/sync|/unset]` -- the ENFORCED caps
 * (`company.sqlite`'s `budgets` table), never `agent.yaml`'s declared ones.
 *
 * All three go through `AdminActions`, i.e. through `aziz budget`'s own
 * functions: the dashboard has no second way to write that table, which is
 * exactly the mistake that would let the page and the CLI drift apart on
 * what a cap means.
 */
async function handleBudgetAction(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  action: string,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : '';
  if (agent.trim() === '') {
    await ctx.auditRefused(`budget.${action}`, 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    let result;
    if (action === 'sync') {
      result = await admin.syncBudget(agent);
    } else if (action === 'unset') {
      result = await admin.unsetBudget(agent);
    } else {
      const perTaskUsd = typeof b['perTaskUsd'] === 'number' ? b['perTaskUsd'] : Number.NaN;
      const perDayUsd = typeof b['perDayUsd'] === 'number' ? b['perDayUsd'] : Number.NaN;
      const perMonthUsd = typeof b['perMonthUsd'] === 'number' ? b['perMonthUsd'] : Number.NaN;
      if (
        !Number.isFinite(perTaskUsd) ||
        !Number.isFinite(perDayUsd) ||
        !Number.isFinite(perMonthUsd)
      ) {
        await ctx.auditRefused('budget.set', agent, 'perTaskUsd, perDayUsd et perMonthUsd requis');
        writeJson(res, 400, { error: 'perTaskUsd, perDayUsd et perMonthUsd requis' });
        return;
      }
      result = await admin.setBudget({ agent, perTaskUsd, perDayUsd, perMonthUsd });
    }
    if (result.ok) {
      // Caps are governance, not secrets: journaled in clear, same rule the
      // policy audit entries already follow.
      await ctx.auditAdmin(`admin.budget.${action}`, agent, {
        perTaskUsd: result.perTaskUsd ?? null,
        perDayUsd: result.perDayUsd ?? null,
        perMonthUsd: result.perMonthUsd ?? null,
      });
    } else {
      await ctx.auditRefused(`budget.${action}`, agent, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused(`budget.${action}`, agent, message);
    writeJson(res, 400, { error: message });
  }
}
