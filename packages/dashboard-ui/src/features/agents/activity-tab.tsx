/**
 * Onglet "Activité" d'un agent : fils de conversation, chronologie et
 * recherche plein texte dans son journal.
 */
import { useEffect, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { EventDetail, EventDetailList } from '@/components/event-detail';
import {
  DateRangeFilter,
  ExportButton,
  FilterBar,
  LoadMore,
  SelectFilter,
} from '@/components/list-controls';
import { QueryState } from '@/components/states';
import { useJournalSearch, useThreads, useTimeline } from '@/api/queries';
import { AgentPrsCard } from '@/features/agents/pr-status-card';
import { ThreadSheet } from '@/features/agents/thread-sheet';
import { relativeAgo, usdText } from '@/lib/format';
import type { ThreadKind, ThreadOutcome } from '@/api/types';

const KIND_LABELS: Record<ThreadKind, string> = {
  slack: 'Slack',
  task: 'Tâche',
  ambient: 'Ambiant',
  retro: 'Rétro',
  other: 'Autre',
};

const OUTCOME_LABELS: Record<ThreadOutcome, string> = {
  done: 'terminé',
  failed: 'échoué',
  rate_limited: 'limité',
  running: 'en cours',
};

/** Both lists page the same way: a growing window, never a page number. */
const PAGE_SIZE = 30;
const SEARCH_PAGE_SIZE = 50;

function outcomeBadge(outcome: ThreadOutcome): JSX.Element {
  switch (outcome) {
    case 'done':
      return <Badge variant="ok">terminé</Badge>;
    case 'failed':
      return <Badge variant="destructive">échoué</Badge>;
    case 'rate_limited':
      return <Badge variant="warn">limité</Badge>;
    case 'running':
      return <Badge variant="outline">en cours</Badge>;
  }
}

function ThreadsSection({
  agent,
  onSelect,
}: {
  agent: string;
  onSelect: (threadId: string) => void;
}): JSX.Element {
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const resetPaging = (): void => {
    setLimit(PAGE_SIZE);
  };
  const query = useThreads(agent, { offset: 0, limit, since, until, kind, status });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Fils de conversation</CardTitle>
        <CardDescription>
          Filtrés et paginés côté serveur : le compteur en bas est le nombre réel de fils qui
          correspondent, pas ce que la table a chargé.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <FilterBar>
          <SelectFilter
            id="threads-kind"
            label="Type"
            anyLabel="tous"
            value={kind}
            options={(Object.keys(KIND_LABELS) as ThreadKind[]).map((value) => ({
              value,
              label: KIND_LABELS[value],
            }))}
            onChange={(value) => {
              setKind(value);
              resetPaging();
            }}
          />
          <SelectFilter
            id="threads-status"
            label="Résultat"
            anyLabel="tous"
            value={status}
            options={(Object.keys(OUTCOME_LABELS) as ThreadOutcome[]).map((value) => ({
              value,
              label: OUTCOME_LABELS[value],
            }))}
            onChange={(value) => {
              setStatus(value);
              resetPaging();
            }}
          />
          <DateRangeFilter
            idPrefix="threads"
            since={since}
            until={until}
            onChange={(next) => {
              setSince(next.since);
              setUntil(next.until);
              resetPaging();
            }}
          />
          <ExportButton
            path="/api/threads"
            filename={`fils-${agent}`}
            testId="threads-export"
            params={{
              agent,
              type: kind.length > 0 ? kind : undefined,
              status: status.length > 0 ? status : undefined,
              since: since.length > 0 ? since : undefined,
              until: until.length > 0 ? until : undefined,
            }}
          />
        </FilterBar>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les fils de conversation"
          emptyMessage="Aucun fil pour ces filtres."
          isEmpty={(d) => d.threads.length === 0}
        >
          {(data) => (
            <div className="space-y-3">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Titre</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Tours</TableHead>
                      <TableHead>Outils</TableHead>
                      <TableHead>Coût</TableHead>
                      <TableHead>Résultat</TableHead>
                      <TableHead>Activité</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.threads.map((t) => (
                      <TableRow
                        key={t.threadId}
                        className="cursor-pointer"
                        data-testid="thread-row"
                        onClick={() => {
                          onSelect(t.threadId);
                        }}
                      >
                        <TableCell className="max-w-xs truncate font-medium">{t.title}</TableCell>
                        <TableCell>
                          <Badge variant="outline">{KIND_LABELS[t.kind]}</Badge>
                        </TableCell>
                        <TableCell className="tabular-nums">{t.turns}</TableCell>
                        <TableCell className="tabular-nums">{t.toolCalls}</TableCell>
                        <TableCell className="tabular-nums">{usdText(t.costUsd)}</TableCell>
                        <TableCell>{outcomeBadge(t.lastOutcome)}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {relativeAgo(t.lastAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <LoadMore
                loaded={data.threads.length}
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
      </CardContent>
    </Card>
  );
}

function TimelineSection({ agent }: { agent: string }): JSX.Element {
  const query = useTimeline(agent);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Chronologie</CardTitle>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire la chronologie"
          emptyMessage="Aucun événement."
          isEmpty={(d) => d.events.length === 0}
        >
          {(data) => (
            <div className="space-y-3">
              <EventDetailList>
                <ul className="space-y-2">
                  {data.events.map((e) => (
                    <li
                      key={e.seq}
                      className="flex items-start justify-between gap-3 border-b pb-2 last:border-0"
                    >
                      <div className="min-w-0 flex-1">
                        <EventDetail type={e.type} data={e.data} />
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {relativeAgo(e.ts)}
                      </span>
                    </li>
                  ))}
                </ul>
              </EventDetailList>
              {data.truncated ? (
                <p className="text-xs text-muted-foreground">Chronologie tronquée.</p>
              ) : null}
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

function SearchSection({ agent }: { agent: string }): JSX.Element {
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [limit, setLimit] = useState(SEARCH_PAGE_SIZE);

  useEffect(() => {
    const id = setTimeout(() => {
      setDebouncedQ(q);
      setLimit(SEARCH_PAGE_SIZE);
    }, 300);
    return () => {
      clearTimeout(id);
    };
  }, [q]);

  const query = useJournalSearch(debouncedQ, agent, {
    offset: 0,
    limit,
    since,
    until,
    type: '',
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Recherche</CardTitle>
        <CardDescription>Recherche plein texte dans le journal de l'agent.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
          }}
          placeholder="Rechercher dans le journal…"
          aria-label="Rechercher dans le journal"
        />
        <FilterBar>
          <DateRangeFilter
            idPrefix="search"
            since={since}
            until={until}
            onChange={(next) => {
              setSince(next.since);
              setUntil(next.until);
              setLimit(SEARCH_PAGE_SIZE);
            }}
          />
          <ExportButton
            path="/api/journal/search"
            filename={`recherche-${agent}`}
            testId="search-export"
            params={{
              agent,
              q: debouncedQ,
              since: since.length > 0 ? since : undefined,
              until: until.length > 0 ? until : undefined,
            }}
          />
        </FilterBar>
        {debouncedQ.trim().length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Saisissez un terme pour lancer la recherche.
          </p>
        ) : (
          <QueryState
            isLoading={query.isLoading}
            error={query.error}
            data={query.data}
            errorLabel="Recherche impossible"
            emptyMessage="Aucun résultat."
            isEmpty={(d) => d.hits.length === 0}
          >
            {(data) => (
              <div className="space-y-3">
                <EventDetailList>
                  <ul className="space-y-2">
                    {data.hits.map((h) => (
                      <li
                        key={`${h.agent}|${String(h.seq)}`}
                        className="flex items-start justify-between gap-3 border-b pb-2 last:border-0"
                      >
                        <div className="min-w-0 flex-1">
                          <EventDetail type={h.type} data={h.data} />
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {relativeAgo(h.ts)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </EventDetailList>
                <LoadMore
                  loaded={data.hits.length}
                  total={data.total}
                  truncated={data.truncated}
                  pending={query.isFetching}
                  onMore={() => {
                    setLimit((current) => current + SEARCH_PAGE_SIZE);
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

export function ActivityTab({ agent }: { agent: string }): JSX.Element {
  const [threadId, setThreadId] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <ThreadsSection agent={agent} onSelect={setThreadId} />
      <AgentPrsCard agent={agent} />
      <TimelineSection agent={agent} />
      <SearchSection agent={agent} />
      <ThreadSheet
        agent={agent}
        threadId={threadId}
        onOpenChange={(open) => {
          if (!open) setThreadId(null);
        }}
      />
    </div>
  );
}
