/** One row per agent: host state, config validity, journal freshness, suspension. */
import { Link } from 'react-router-dom';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { QueryState } from '@/components/states';
import { useAgents } from '@/api/queries';
import { ageText, relativeAgo } from '@/lib/format';
import type { AgentSummary, JournalVerifyStatus } from '@/api/types';

function verifyBadge(verify: JournalVerifyStatus): JSX.Element {
  switch (verify.status) {
    case 'ok':
      return <Badge variant="ok">chaîne vérifiée</Badge>;
    case 'empty':
      return <Badge variant="outline">journal vide</Badge>;
    case 'broken':
      return <Badge variant="destructive">rompue au seq {verify.brokenAtSeq}</Badge>;
    case 'unverifiable':
      return (
        <Badge variant="warn" title={verify.reason}>
          non vérifiable
        </Badge>
      );
  }
}

function configBadge(config: AgentSummary['config']): JSX.Element {
  if (config === 'valide') return <Badge variant="ok">valide</Badge>;
  if (config === 'invalide') return <Badge variant="destructive">invalide</Badge>;
  return <Badge variant="outline">absente</Badge>;
}

export function FleetHealth(): JSX.Element {
  const query = useAgents();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Santé de la flotte</CardTitle>
        <CardDescription>Un agent par ligne, rafraîchi toutes les 10 secondes.</CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire le roster"
          emptyMessage="Aucun agent sous $AZIZ_HOME/agents."
          isEmpty={(agents) => agents.length === 0}
        >
          {(agents) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Agent</TableHead>
                    <TableHead>Hôte</TableHead>
                    <TableHead>Configuration</TableHead>
                    <TableHead>Journal</TableHead>
                    <TableHead>Battement</TableHead>
                    <TableHead>Chaîne</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {agents.map((agent) => (
                    <TableRow key={agent.name}>
                      <TableCell className="font-medium">
                        <Link
                          to={`/agents/${encodeURIComponent(agent.name)}`}
                          className="underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {agent.name}
                        </Link>
                        {agent.suspended !== null ? (
                          <Badge
                            variant="warn"
                            className="ml-2"
                            title={`suspendu depuis ${relativeAgo(agent.suspended.since)}, reprise ${relativeAgo(agent.suspended.resumeAt)}`}
                          >
                            suspendu
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        {agent.host.alive ? (
                          <Badge variant="ok">
                            vivant
                            {agent.host.pid !== null ? ` · pid ${String(agent.host.pid)}` : ''}
                          </Badge>
                        ) : (
                          <Badge variant="outline">arrêté</Badge>
                        )}
                      </TableCell>
                      <TableCell>{configBadge(agent.config)}</TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {ageText(agent.lastJournalEventAgeMs)}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {ageText(agent.heartbeatAgeMs)}
                      </TableCell>
                      <TableCell>{verifyBadge(agent.verify)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
