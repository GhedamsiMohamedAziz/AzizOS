/**
 * La table des runs — celle de l'onglet « Runs » d'un workflow, et celle de
 * l'onglet « Runs » global de la page.
 *
 * ONE COMPONENT, TWO PLACES: the only difference between "the runs of
 * rapport-hebdo" and "every run" is a `name` filter, and two tables would
 * have drifted on the first column added.
 *
 * « CHARGER PLUS », NOT PAGE NUMBERS, like every other list in this dashboard:
 * runs are read newest-first and a new one can appear at the top between two
 * polls, so a "page 3" would mean something different every ten seconds. The
 * window grows and the offset stays at 0.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DateRangeFilter, FilterBar, LoadMore, SelectFilter } from '@/components/list-controls';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { useWorkflowRuns } from '@/api/queries';
import { relativeAgo, usdText } from '@/lib/format';
import { isMissingRoute, RunStatusBadge, UnavailableCard } from './common';
import { durationMs, RUN_STATUS_LABELS } from './labels';
import { ageText } from '@/lib/format';

/** The page size, and the amount « Charger plus » adds each time. */
const PAGE = 25;

const STATUS_OPTIONS = Object.entries(RUN_STATUS_LABELS).map(([value, label]) => ({
  value,
  label,
}));

export function RunsTable({
  workflow = '',
  /** Hides the workflow column when every row belongs to the same one. */
  showWorkflow = true,
}: {
  workflow?: string;
  showWorkflow?: boolean;
}): JSX.Element {
  const [limit, setLimit] = useState(PAGE);
  const [status, setStatus] = useState('');
  const [since, setSince] = useState('');

  const query = useWorkflowRuns({ name: workflow, status, since, limit });

  if (query.isLoading) return <LoadingRows rows={5} />;
  if (query.error !== null) {
    return isMissingRoute(query.error) ? (
      <UnavailableCard what="L’historique des runs" />
    ) : (
      <ErrorState error={query.error} label="Impossible de lire les runs" />
    );
  }

  const data = query.data;
  const runs = data?.runs ?? [];

  return (
    <div className="space-y-3">
      <FilterBar>
        <SelectFilter
          id="run-status"
          label="Statut"
          value={status}
          anyLabel="Tous"
          options={STATUS_OPTIONS}
          onChange={(next) => {
            setStatus(next);
            setLimit(PAGE);
          }}
        />
        <DateRangeFilter
          idPrefix="run"
          since={since}
          until=""
          onChange={(next) => {
            setSince(next.since);
            setLimit(PAGE);
          }}
        />
      </FilterBar>

      {runs.length === 0 ? (
        <EmptyState message="Aucun run ne correspond à ces filtres." />
      ) : (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  {showWorkflow ? <TableHead>Workflow</TableHead> : null}
                  <TableHead>Statut</TableHead>
                  <TableHead>Déclenché par</TableHead>
                  <TableHead>Démarré</TableHead>
                  <TableHead>Durée</TableHead>
                  <TableHead className="text-right">Coût</TableHead>
                  <TableHead>Version</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.map((run) => (
                  <TableRow key={run.id} data-testid="workflow-run-row" data-run={run.id}>
                    {showWorkflow ? (
                      <TableCell>
                        <Link
                          to={`/workflows/runs/${encodeURIComponent(run.id)}`}
                          className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {run.workflow}
                        </Link>
                      </TableCell>
                    ) : null}
                    <TableCell>
                      <Link
                        to={`/workflows/runs/${encodeURIComponent(run.id)}`}
                        className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <RunStatusBadge status={run.status} />
                      </Link>
                    </TableCell>
                    <TableCell className="text-sm">
                      {run.trigger === 'manual'
                        ? 'un humain'
                        : run.trigger === 'cron'
                          ? 'l’horaire'
                          : 'un événement'}
                    </TableCell>
                    <TableCell className="text-sm" title={new Date(run.createdAt).toLocaleString()}>
                      {relativeAgo(run.createdAt)}
                    </TableCell>
                    <TableCell className="text-sm tabular-nums">
                      {ageText(durationMs(run.createdAt, run.finishedAt))}
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {usdText(run.costUsd)}
                    </TableCell>
                    <TableCell className="text-sm tabular-nums text-muted-foreground">
                      v{run.version}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <LoadMore
            loaded={runs.length}
            total={data?.total}
            truncated={data?.truncated ?? false}
            pending={query.isFetching}
            onMore={() => {
              setLimit((current) => current + PAGE);
            }}
          />
        </>
      )}
    </div>
  );
}
