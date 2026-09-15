/**
 * Onglet Activité : état CI des pull requests ouvertes de l'agent
 * (`GET /api/github/prs?agent=`). Un humain qui fusionne une PR rouge à la
 * main depuis GitHub n'a aujourd'hui aucun signal ici -- ce composant est ce
 * signal : badge CI, lien vers la PR, et bannière rouge explicite sur les
 * PR en échec.
 */
import { AlertTriangle, ExternalLink } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, LoadingRows } from '@/components/states';
import { useGithubPrs } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import type { GithubPrCheck, GithubPrItem } from '@/api/types';

export function ChecksBadge({ checks }: { checks: GithubPrCheck }): JSX.Element {
  switch (checks.status) {
    case 'success':
      return <Badge variant="ok">CI verte</Badge>;
    case 'failure':
      return <Badge variant="destructive">CI en échec</Badge>;
    case 'pending':
      return <Badge variant="warn">CI en cours</Badge>;
    case 'none':
      return <Badge variant="outline">aucune CI</Badge>;
  }
}

export function PrRow({ pr }: { pr: GithubPrItem }): JSX.Element {
  return (
    <li className="space-y-1.5 border-b pb-3 last:border-0 last:pb-0">
      {pr.checks.status === 'failure' ? (
        <div
          role="alert"
          className="flex items-center gap-1.5 rounded-md bg-destructive/10 px-2 py-1 text-xs font-medium text-destructive"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          CI en échec — ne pas fusionner
        </div>
      ) : null}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium hover:underline"
          >
            #{pr.number} {pr.title}
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
          </a>
          <p className="text-xs text-muted-foreground">
            {pr.author} · {pr.branch}
            {pr.draft ? ' · brouillon' : ''}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <ChecksBadge checks={pr.checks} />
          <span className="text-xs text-muted-foreground">{relativeAgo(pr.updatedAt)}</span>
        </div>
      </div>
    </li>
  );
}

export function AgentPrsCard({ agent }: { agent: string }): JSX.Element {
  const query = useGithubPrs(agent);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pull requests</CardTitle>
        <CardDescription>
          {query.data?.repo !== undefined
            ? `PR ouvertes sur ${query.data.repo}.`
            : 'PR ouvertes sur le dépôt GitHub de cet agent.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isLoading ? (
          <LoadingRows rows={2} />
        ) : query.data === undefined || query.data.available !== true ? (
          <EmptyState message={query.data?.reason ?? 'État GitHub indisponible pour cet agent.'} />
        ) : query.data.prs.length === 0 ? (
          <EmptyState message="Aucune pull request ouverte." />
        ) : (
          <ul className="space-y-3">
            {query.data.prs.map((pr) => (
              <PrRow key={pr.number} pr={pr} />
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
