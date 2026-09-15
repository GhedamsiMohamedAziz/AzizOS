/**
 * Domaine « GitHub » : les pull requests ouvertes d'un agent et leur CI.
 *
 * ```
 * GET /api/github/prs?agent
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { readFile } from 'node:fs/promises';

import { loadGitHubAuthFromVault, parseAgentConfig, type AgeFileVault } from '@aziz/core';

import { agentRoot, webAgentPaths } from '../agents.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { openVaultReadOnly, pathExists } from '../server/disk-read.js';
import { writeJson } from '../server/http.js';

export const domain = 'github';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/github/prs', role: 'viewer', handler: 'buildGithubPrs' },
];

/* -------------------------------------------------------------------------
 * `GET /api/github/prs?agent=` -- ISOLATED ADDITION (does not touch any code
 * shared with the admin/company/CLI routes another executor may be editing
 * in this same file at the same time).
 *
 * Read-only view of an agent's open GitHub pull requests plus their CI
 * status, so an operator sees "CI en echec" BEFORE merging by hand (incident:
 * a red PR was merged manually because nothing surfaced its state -- there is
 * no branch protection on this private repo).
 * ------------------------------------------------------------------------- */

/** Repo an agent works against when its `agent.yaml` declares none. */
const DEFAULT_GITHUB_REPO = 'GhedamsiMohamedAziz/aziz';

/** Bounds the whole route (auth + PR list + per-PR checks) to one budget. */
const GITHUB_PRS_TIMEOUT_MS = 10_000;

/** Server-side cache: a poll-happy dashboard must not hammer GitHub's API. */
const GITHUB_PRS_CACHE_TTL_MS = 60_000;

const githubPrsCache = new Map<string, { at: number; data: GithubPrsApiResponse }>();

export interface GithubPrCheck {
  status: 'success' | 'failure' | 'pending' | 'none';
  details: string[];
}

export interface GithubPrItem {
  number: number;
  title: string;
  author: string;
  branch: string;
  url: string;
  draft: boolean;
  mergeable_state: string;
  checks: GithubPrCheck;
  updatedAt: string;
}

export interface GithubPrsApiResponse {
  available: boolean;
  /** Set only when `available` is false -- never a 500, always a reason. */
  reason?: string;
  /**
   * `'missing'` when the agent holds no GitHub credential of its own. It is a
   * distinct signal from a generic `reason` because it is the one failure the
   * operator can fix in one command (`aziz connect github <agent>`), and
   * because the dashboard must never present a borrowed, human identity as
   * the agent's.
   */
  identity?: 'missing';
  /** `owner/repo` this response describes, once resolved. */
  repo?: string;
  prs: GithubPrItem[];
}

/**
 * The repo an agent's PRs are read from: its own `workspace.repos[0]`
 * (`agent.yaml`, `"owner/repo"` form) when it declares one, else the shared
 * default repo used for every agent that has not been pointed at its own.
 */
function resolveAgentGithubRepo(config: ReturnType<typeof parseAgentConfig>): string {
  return config.workspace.repos[0] ?? DEFAULT_GITHUB_REPO;
}

/**
 * The agent's OWN GitHub credential, from its vault, via `@aziz/core`'s
 * `loadGitHubAuthFromVault` -- the exact same path the agent-host runtime
 * uses to inject a token into a spawn.
 *
 * There is deliberately **no fallback**. This route used to run
 * `gh auth token` when the agent's vault was empty, which meant the dashboard
 * showed "leo's PRs" through the founder's own credential: a list the agent
 * itself cannot see, and an API call attributed to a human who did not make
 * it. `null` now means exactly one thing -- this agent has no GitHub identity
 * -- and the route says so (`identity: 'missing'`) instead of borrowing one.
 */
async function resolveGithubToken(
  vault: AgeFileVault | null,
  config: ReturnType<typeof parseAgentConfig>,
): Promise<string | null> {
  if (vault === null) return null;
  try {
    const provider = await loadGitHubAuthFromVault(vault, config.accounts.github);
    if (provider === null) return null;
    return (await provider.getInstallationToken()).token;
  } catch {
    return null;
  }
}

/** Aggregate GitHub check-runs for a PR's head commit into the badge's tri-state. */
function summarizeChecks(
  checkRuns: Array<{ name?: unknown; status?: unknown; conclusion?: unknown }>,
): GithubPrCheck {
  if (checkRuns.length === 0) {
    return { status: 'none', details: [] };
  }
  const details = checkRuns.map((run) => {
    const name = typeof run.name === 'string' ? run.name : 'check';
    const outcome =
      typeof run.conclusion === 'string'
        ? run.conclusion
        : typeof run.status === 'string'
          ? run.status
          : 'inconnu';
    return `${name}: ${outcome}`;
  });
  const FAILING = new Set(['failure', 'cancelled', 'timed_out', 'action_required']);
  const pending = checkRuns.some((run) => run.conclusion === null || run.conclusion === undefined);
  if (pending) return { status: 'pending', details };
  const failing = checkRuns.some(
    (run) => typeof run.conclusion === 'string' && FAILING.has(run.conclusion),
  );
  return { status: failing ? 'failure' : 'success', details };
}

async function githubApiGet(path: string, token: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`https://api.github.com${path}`, {
    signal,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'aziz-dashboard',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub a repondu ${String(response.status)} pour ${path}`);
  }
  return response.json();
}

/**
 * `GET /api/github/prs?agent=` -- every open PR of `agent`'s repo, each with
 * its CI badge. Bounded to {@link GITHUB_PRS_TIMEOUT_MS}, cached
 * {@link GITHUB_PRS_CACHE_TTL_MS} per agent, and NEVER throws: any failure
 * (no auth, no network, GitHub down) becomes `available: false` plus a
 * `reason`, so the route always answers 200.
 */
export async function buildGithubPrs(
  azizHome: string,
  agent: string,
): Promise<GithubPrsApiResponse> {
  const cached = githubPrsCache.get(agent);
  if (cached !== undefined && Date.now() - cached.at < GITHUB_PRS_CACHE_TTL_MS) {
    return cached.data;
  }

  const result = await computeGithubPrs(azizHome, agent);
  githubPrsCache.set(agent, { at: Date.now(), data: result });
  return result;
}

async function computeGithubPrs(azizHome: string, agent: string): Promise<GithubPrsApiResponse> {
  const paths = webAgentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { available: false, reason: `agent "${agent}" introuvable`, prs: [] };
  }

  let config: ReturnType<typeof parseAgentConfig>;
  try {
    config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  } catch (error) {
    return {
      available: false,
      reason: `agent.yaml invalide : ${error instanceof Error ? error.message : String(error)}`,
      prs: [],
    };
  }

  const repo = resolveAgentGithubRepo(config);
  const vault = await openVaultReadOnly(paths);
  const token = await resolveGithubToken(vault, config);
  if (token === null) {
    return {
      available: false,
      identity: 'missing',
      reason:
        "aucune identite GitHub pour cet agent : son coffre n'en contient aucune. " +
        "L'agent ne peut ni pousser ni ouvrir de PR, et le dashboard n'emprunte jamais " +
        "l'identite de la machine. Corrigez avec `aziz connect github <agent> --pat-file -`.",
      repo,
      prs: [],
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, GITHUB_PRS_TIMEOUT_MS);
  try {
    const [owner, repoName] = repo.split('/');
    if (owner === undefined || repoName === undefined) {
      return { available: false, reason: `repo mal forme : "${repo}"`, repo, prs: [] };
    }
    const rawPulls = (await githubApiGet(
      `/repos/${owner}/${repoName}/pulls?state=open&per_page=50`,
      token,
      controller.signal,
    )) as Array<Record<string, unknown>>;

    const prs: GithubPrItem[] = [];
    for (const pull of rawPulls) {
      const head = pull.head as { ref?: unknown; sha?: unknown } | undefined;
      const user = pull.user as { login?: unknown } | undefined;
      const sha = typeof head?.sha === 'string' ? head.sha : undefined;
      let checks: GithubPrCheck = { status: 'none', details: [] };
      if (sha !== undefined) {
        try {
          const checkRunsBody = (await githubApiGet(
            `/repos/${owner}/${repoName}/commits/${sha}/check-runs`,
            token,
            controller.signal,
          )) as { check_runs?: Array<Record<string, unknown>> };
          checks = summarizeChecks(checkRunsBody.check_runs ?? []);
        } catch {
          // A single PR's check-runs call failing must not sink the whole list.
        }
      }
      prs.push({
        number: typeof pull.number === 'number' ? pull.number : 0,
        title: typeof pull.title === 'string' ? pull.title : '',
        author: typeof user?.login === 'string' ? user.login : 'inconnu',
        branch: typeof head?.ref === 'string' ? head.ref : '',
        url: typeof pull.html_url === 'string' ? pull.html_url : '',
        draft: pull.draft === true,
        mergeable_state:
          typeof pull.mergeable_state === 'string' ? pull.mergeable_state : 'unknown',
        checks,
        updatedAt:
          typeof pull.updated_at === 'string' ? pull.updated_at : new Date(0).toISOString(),
      });
    }
    return { available: true, repo, prs };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      repo,
      prs: [],
    };
  } finally {
    clearTimeout(timeout);
  }
}

/* ---- Dispatch ---- */

export function matches(segments: readonly string[], method: string): boolean {
  return (
    method === 'GET' &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'github' &&
    segments[2] === 'prs'
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, url } = ctx;
  const agentParam = url.searchParams.get('agent');
  if (agentParam === null || agentParam.trim() === '') {
    writeJson(res, 400, { error: "parametre 'agent' requis" });
    return;
  }
  try {
    agentRoot(ctx.azizHome, agentParam);
  } catch {
    writeJson(res, 400, { error: `nom d'agent invalide : ${agentParam}` });
    return;
  }
  writeJson(res, 200, await buildGithubPrs(ctx.azizHome, agentParam));
}
