/** The supervisor's last events, described in plain French by `describeEvent`. */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AgentAvatar } from '@/components/agent-avatar';
import { EventDetail, EventDetailList } from '@/components/event-detail';
import { QueryState } from '@/components/states';
import { useWatch } from '@/api/queries';
import { relativeAgo } from '@/lib/format';

export function RecentEvents(): JSX.Element {
  const query = useWatch();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Derniers événements</CardTitle>
        <CardDescription>
          Les 20 derniers événements du superviseur, du plus récent au plus ancien.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire le superviseur"
          emptyMessage="Aucun événement de supervision pour le moment."
          isEmpty={(watch) => watch.events.length === 0}
        >
          {(watch) => (
            <div className="overflow-x-auto">
              <EventDetailList>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-32">Quand</TableHead>
                      <TableHead className="w-40">Agent</TableHead>
                      <TableHead>Détail</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {watch.events.map((event) => (
                      <TableRow key={event.seq}>
                        <TableCell
                          className="whitespace-nowrap text-muted-foreground"
                          title={event.ts}
                        >
                          {relativeAgo(event.ts)}
                        </TableCell>
                        <TableCell className="font-medium">
                          <span className="flex items-center gap-1.5">
                            <AgentAvatar name={event.agent} />
                            {event.agent}
                          </span>
                        </TableCell>
                        <TableCell>
                          <EventDetail type={event.type} data={event.detail} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </EventDetailList>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
