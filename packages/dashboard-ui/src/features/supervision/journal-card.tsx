/**
 * The raw journal of one agent: pick an agent, narrow by event type and by
 * time window, page through it, export what you filtered.
 *
 * FILTERING MOVED TO THE SERVER (lot « P2/P3 » §2). The card used to fetch the
 * last fifty entries and filter them in the browser, which made the type
 * filter a lie: "aucun événement de ce type" really meant "none in the last
 * fifty", and there was no way to reach the fifty-first. `type`, `since`,
 * `until`, `offset` and `limit` now all travel to the route, so the count at
 * the bottom is the real number of matching entries and "Charger plus"
 * eventually reaches rotated archives.
 *
 * The type list is still built from what the fetched page CONTAINS, not from a
 * hard-coded enum: the journal's vocabulary grows with the host, and a stale
 * list would silently hide new event types.
 */
import { useEffect, useMemo, useState } from 'react';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { EventDetail, EventDetailList } from '@/components/event-detail';
import { DateRangeFilter, ExportButton, FilterBar, LoadMore } from '@/components/list-controls';
import { EmptyState, QueryState } from '@/components/states';
import { useAgents, useJournal } from '@/api/queries';
import { relativeAgo } from '@/lib/format';

/** Sentinel for "no type filter" — a `<SelectItem>` cannot carry an empty value. */
const ALL_TYPES = '__all__';

const PAGE_SIZE = 50;

export function JournalCard(): JSX.Element {
  const agents = useAgents();
  const [agent, setAgent] = useState('');
  const [type, setType] = useState(ALL_TYPES);
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  // Land on the first agent as soon as the roster arrives, so the panel is
  // never an empty control waiting for a click it does not explain.
  const firstAgent = agents.data?.[0]?.name;
  useEffect(() => {
    if (agent === '' && firstAgent !== undefined) setAgent(firstAgent);
  }, [agent, firstAgent]);

  const filters = {
    offset: 0,
    limit,
    since,
    until,
    type: type === ALL_TYPES ? '' : type,
  };
  const query = useJournal(agent === '' ? undefined : agent, filters);

  // Every filter change invalidates how far we had paged.
  const resetPaging = (): void => {
    setLimit(PAGE_SIZE);
  };

  const types = useMemo(() => {
    const seen = new Set((query.data?.events ?? []).map((event) => event.type));
    return [...seen].sort();
  }, [query.data]);

  // A type that no longer appears would filter everything away with no way
  // back — but only fall back when the page is NON-EMPTY: on an empty result
  // (which a narrow date window legitimately produces) resetting the type
  // would silently undo the operator's filter.
  useEffect(() => {
    if (type !== ALL_TYPES && types.length > 0 && !types.includes(type)) setType(ALL_TYPES);
  }, [type, types]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Journal</CardTitle>
        <CardDescription>
          Le journal d’un agent, du plus récent — filtré et paginé côté serveur, archives comprises.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <FilterBar>
          <div className="grid gap-1.5">
            <Label htmlFor="journal-agent" className="text-xs">
              Agent
            </Label>
            <Select
              value={agent}
              onValueChange={(value) => {
                setAgent(value);
                resetPaging();
              }}
            >
              <SelectTrigger id="journal-agent" className="h-8 w-44">
                <SelectValue placeholder="choisir un agent" />
              </SelectTrigger>
              <SelectContent>
                {(agents.data ?? []).map((entry) => (
                  <SelectItem key={entry.name} value={entry.name}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="journal-type" className="text-xs">
              Type
            </Label>
            <Select
              value={type}
              onValueChange={(value) => {
                setType(value);
                resetPaging();
              }}
            >
              <SelectTrigger id="journal-type" className="h-8 w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_TYPES}>tous</SelectItem>
                {types.map((entry) => (
                  <SelectItem key={entry} value={entry}>
                    {entry}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DateRangeFilter
            idPrefix="journal"
            since={since}
            until={until}
            onChange={(next) => {
              setSince(next.since);
              setUntil(next.until);
              resetPaging();
            }}
          />
          <ExportButton
            path={`/api/journal/${encodeURIComponent(agent)}`}
            filename={`journal-${agent}`}
            testId="journal-export"
            params={{
              since: since.length > 0 ? since : undefined,
              until: until.length > 0 ? until : undefined,
              type: type !== ALL_TYPES ? type : undefined,
            }}
          />
        </FilterBar>

        {agent === '' ? (
          <EmptyState message="Aucun agent sous $AZIZ_HOME/agents." />
        ) : (
          <QueryState
            isLoading={query.isLoading}
            error={query.error}
            data={query.data}
            errorLabel="Impossible de lire le journal"
            emptyMessage="Aucun événement pour ces filtres."
            isEmpty={(data) => data.events.length === 0}
          >
            {(data) => (
              <div className="space-y-3">
                <div className="overflow-x-auto">
                  <EventDetailList>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-16">Seq</TableHead>
                          <TableHead className="w-32">Quand</TableHead>
                          <TableHead className="w-56">Type</TableHead>
                          <TableHead className="w-20 text-right">Taille</TableHead>
                          <TableHead>Aperçu</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.events.map((event) => (
                          <TableRow key={event.seq}>
                            <TableCell className="tabular-nums text-muted-foreground">
                              {event.seq}
                            </TableCell>
                            <TableCell
                              className="whitespace-nowrap text-muted-foreground"
                              title={event.ts}
                            >
                              {relativeAgo(event.ts)}
                            </TableCell>
                            <TableCell className="font-mono text-xs">{event.type}</TableCell>
                            <TableCell className="text-right tabular-nums text-muted-foreground">
                              {event.sizeBytes} o
                            </TableCell>
                            <TableCell>
                              <EventDetail type={event.type} data={event.preview} />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </EventDetailList>
                </div>
                <LoadMore
                  loaded={data.events.length}
                  total={data.total}
                  truncated={data.truncated}
                  pending={query.isFetching}
                  onMore={() => {
                    setLimit((current) => current + PAGE_SIZE);
                  }}
                />
              </div>
            )}
          </QueryState>
        )}
      </CardContent>
    </Card>
  );
}
