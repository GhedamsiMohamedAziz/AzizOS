/**
 * Every approval already decided, newest first — filtered, paged and
 * exportable (lot « P2/P3 » §2).
 *
 * WHAT CHANGED, and why it mattered. The table used to show one column of
 * interest: "Outil", whose value was `Bash` on virtually every row. That
 * answers none of the questions this history is opened for — "what did I
 * approve at 3am?", "did anyone let a `rm -rf` through?" — so the COMMAND is
 * now the column that carries the row, folded past three lines because a
 * command line is occasionally a paragraph.
 *
 * The command is bounded and redacted at the source (`@aziz/agent-host`'s
 * `inputPreview`): values under a secret-shaped key never reach the journal at
 * all, and the export truncates further still. A row journaled before that
 * shipped simply has no command, and says so rather than showing an empty cell.
 *
 * "Quand" shows the RELATIVE time (that is what an operator reads at a glance)
 * with the exact timestamp in a tooltip — the precise instant is what matters
 * when correlating with a journal, so it must be one hover away, not lost.
 */
import { useState } from 'react';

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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CollapsibleText } from '@/components/collapsible-text';
import { DateRangeFilter, ExportButton, FilterBar, SelectFilter } from '@/components/list-controls';
import { LoadMore } from '@/components/list-controls';
import { QueryState } from '@/components/states';
import { useAgents, useApprovalsHistory } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import type { ApprovalHistoryEntry } from '@/api/types';

const PAGE_SIZE = 50;

const OUTCOME_LABELS: Record<ApprovalHistoryEntry['outcome'], string> = {
  granted: 'accordée',
  denied: 'refusée',
  expired: 'expirée',
  pending: 'en attente',
};

const OUTCOME_OPTIONS = (Object.keys(OUTCOME_LABELS) as ApprovalHistoryEntry['outcome'][]).map(
  (outcome) => ({ value: outcome, label: OUTCOME_LABELS[outcome] }),
);

function outcomeBadge(outcome: ApprovalHistoryEntry['outcome']): JSX.Element {
  switch (outcome) {
    case 'granted':
      return <Badge variant="ok">{OUTCOME_LABELS.granted}</Badge>;
    case 'denied':
      return <Badge variant="destructive">{OUTCOME_LABELS.denied}</Badge>;
    case 'expired':
      return <Badge variant="warn">{OUTCOME_LABELS.expired}</Badge>;
    case 'pending':
      return <Badge variant="outline">{OUTCOME_LABELS.pending}</Badge>;
  }
}

/** An exact timestamp, or the raw string when it will not parse. */
function exactTime(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : iso;
}

export function ApprovalsHistory(): JSX.Element {
  const agents = useAgents();
  const [agent, setAgent] = useState('');
  const [status, setStatus] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  const resetPaging = (): void => {
    setLimit(PAGE_SIZE);
  };

  const query = useApprovalsHistory({ offset: 0, limit, since, until, agent, status });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Historique</CardTitle>
        <CardDescription>
          Les décisions d’approbation, de la plus récente — avec la commande exacte qui a été
          soumise.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <FilterBar>
          <SelectFilter
            id="approvals-agent"
            label="Agent"
            anyLabel="tous"
            value={agent}
            options={(agents.data ?? []).map((entry) => ({
              value: entry.name,
              label: entry.name,
            }))}
            onChange={(value) => {
              setAgent(value);
              resetPaging();
            }}
          />
          <SelectFilter
            id="approvals-status"
            label="Issue"
            anyLabel="toutes"
            value={status}
            options={OUTCOME_OPTIONS}
            onChange={(value) => {
              setStatus(value);
              resetPaging();
            }}
          />
          <DateRangeFilter
            idPrefix="approvals"
            since={since}
            until={until}
            onChange={(next) => {
              setSince(next.since);
              setUntil(next.until);
              resetPaging();
            }}
          />
          <ExportButton
            path="/api/approvals/history"
            filename="approbations"
            testId="approvals-export"
            params={{
              agent: agent.length > 0 ? agent : undefined,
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
          errorLabel="Impossible de lire l’historique"
          emptyMessage="Aucun historique d’approbation."
          isEmpty={(data) => data.entries.length === 0}
        >
          {(data) => (
            <div className="space-y-3">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-32">Quand</TableHead>
                      <TableHead className="w-32">Agent</TableHead>
                      <TableHead className="w-28">Outil</TableHead>
                      <TableHead>Commande</TableHead>
                      <TableHead className="w-28">Issue</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.entries.map((entry) => (
                      <TableRow key={`${entry.agent}|${entry.id}`} data-testid="approval-row">
                        <TableCell className="whitespace-nowrap text-muted-foreground">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>{relativeAgo(entry.requestedAt)}</span>
                            </TooltipTrigger>
                            <TooltipContent>{exactTime(entry.requestedAt)}</TooltipContent>
                          </Tooltip>
                        </TableCell>
                        <TableCell className="font-medium">{entry.agent}</TableCell>
                        <TableCell className="font-mono text-xs">{entry.tool}</TableCell>
                        <TableCell className="max-w-xl">
                          {entry.command !== undefined ? (
                            <CollapsibleText
                              text={entry.command}
                              testId="approval-command"
                              className="font-mono text-xs"
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              commande non journalisée (demande antérieure)
                            </span>
                          )}
                          {entry.reason !== undefined ? (
                            <p className="mt-1 text-xs text-muted-foreground">{entry.reason}</p>
                          ) : null}
                        </TableCell>
                        <TableCell>{outcomeBadge(entry.outcome)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <LoadMore
                loaded={data.entries.length}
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
