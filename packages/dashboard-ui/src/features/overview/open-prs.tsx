/**
 * "Vue d'ensemble" : toutes les pull requests ouvertes de tous les agents,
 * agrégées par un `useQueries` fan-out sur `GET /api/github/prs?agent=`
 * (une requête par agent du roster). Même but que la carte de l'onglet
 * Activité d'un agent (`pr-status-card.tsx`), mais vue flotte entière : un
 * humain qui regarde uniquement "Vue d'ensemble" doit, lui aussi, voir une PR
 * rouge avant de la fusionner à la main.
 */
import { AlertTriangle } from 'lucide-react';
import { Link } from 'react-router-dom';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AgentAvatar } from '@/components/agent-avatar';
import { EmptyState, LoadingRows } from '@/components/states';
import { useAgents, useGithubPrsMany } from '@/api/queries';
import { PrRow } from '@/features/agents/pr-status-card';
import type { GithubPrItem } from '@/api/types';

/**
 * One real pull request, plus every agent of the fleet that reports it.
 *
 * Several agents routinely share one repository, so the per-agent fan-out
 * returns the SAME pull request once per agent. Listing those separately
 * showed one PR three times, each with its own "CI en échec" banner, and made
 * the fleet look like it had three times the open work it really had.
 */
interface PrGroup {
  pr: GithubPrItem;
  agents: string[];
}

export function OpenPullRequestsCard(): JSX.Element {
  const agentsQuery = useAgents();
  const agentNames = (agentsQuery.data ?? []).map((a) => a.name);
  const prQueries = useGithubPrsMany(agentNames);

  const isLoading = agentsQuery.isLoading || prQueries.some((q) => q.isLoading);

  // `pr.url` IS the repo+number identity ("…/owner/repo/pull/5"): two agents
  // watching one repository return byte-identical URLs for the same PR, and
  // two different repositories can never collide on one.
  const byPr = new Map<string, PrGroup>();
  agentNames.forEach((agent, index) => {
    const data = prQueries[index]?.data;
    if (data?.available !== true) return;
    for (const pr of data.prs) {
      const existing = byPr.get(pr.url);
      if (existing === undefined) {
        byPr.set(pr.url, { pr, agents: [agent] });
        continue;
      }
      existing.agents.push(agent);
      // Agents poll on independent cache clocks; keep the freshest snapshot.
      if (pr.updatedAt > existing.pr.updatedAt) existing.pr = pr;
    }
  });
  const entries = [...byPr.values()].sort((a, b) => (a.pr.updatedAt < b.pr.updatedAt ? 1 : -1));

  const anyFailing = entries.some((e) => e.pr.checks.status === 'failure');

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pull requests</CardTitle>
        <CardDescription>Toutes les PR ouvertes des agents de la flotte.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {anyFailing ? (
          <div
            role="alert"
            className="flex items-center gap-1.5 rounded-md bg-destructive/10 px-3 py-2 text-sm font-medium text-destructive"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Au moins une PR a une CI en échec — ne pas fusionner.
          </div>
        ) : null}
        {isLoading ? (
          <LoadingRows rows={3} />
        ) : entries.length === 0 ? (
          <EmptyState message="Aucune pull request ouverte sur la flotte." />
        ) : (
          <ul className="space-y-3">
            {entries.map(({ agents, pr }) => (
              <li key={pr.url} className="space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {agents.map((agent) => (
                    <Link
                      key={agent}
                      to={`/agents/${encodeURIComponent(agent)}/activite`}
                      className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:underline"
                    >
                      <AgentAvatar name={agent} />
                      {agent}
                    </Link>
                  ))}
                </div>
                <PrRow pr={pr} />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
