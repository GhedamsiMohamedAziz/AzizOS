/**
 * « Rapport de la semaine » (lot « Tâches ++ » §4).
 *
 * A READ of `GET /api/company/report-weekly`, which is the very aggregation
 * `aziz report weekly --json` produces and the `rapport-hebdo` workflow feeds
 * to its `ask` step. The card and the Friday mail therefore cannot disagree
 * about the week — there is one computation, not two.
 *
 * The one action here is « Envoyer par mail », and it does NOT send a mail: it
 * launches the `rapport-hebdo` workflow, which writes the synthesis, asks a
 * human to approve it, and only then sends. The button is hidden below
 * `operator` (`Mutating`) and absent altogether when the workflow is not
 * installed — offering to run a definition that does not exist is offering a
 * 404 in French.
 */
import { Mail } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, QueryState } from '@/components/states';
import { useRunWorkflow } from '@/api/mutations';
import { useWeeklyReport, useWorkflows } from '@/api/queries';
import { Mutating } from '@/features/shell/session';

/** The definition « Envoyer par mail » launches. */
const WEEKLY_WORKFLOW = 'rapport-hebdo';

export function WeeklyReportCard(): JSX.Element | null {
  const report = useWeeklyReport();
  const workflows = useWorkflows();
  const run = useRunWorkflow();

  const installed = (workflows.data ?? []).some((w) => w.name === WEEKLY_WORKFLOW);

  // A dashboard whose server is older than this bundle simply has no such
  // route; the card then renders nothing rather than a permanent error.
  if (report.isError) return null;

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
        <div>
          <CardTitle>Rapport de la semaine</CardTitle>
          <CardDescription>
            Les 7 derniers jours, agrégés depuis les journaux, le ledger et la mémoire — la même
            source que le workflow « {WEEKLY_WORKFLOW} ».
          </CardDescription>
        </div>
        {installed ? (
          <Mutating>
            <Button
              type="button"
              size="sm"
              disabled={run.isPending}
              onClick={() => {
                run.mutate({ name: WEEKLY_WORKFLOW });
              }}
            >
              <Mail className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Envoyer par mail
            </Button>
          </Mutating>
        ) : null}
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={report.isLoading}
          error={report.error}
          data={report.data}
          errorLabel="Rapport indisponible"
          emptyMessage="Aucune donnée."
          rows={3}
        >
          {(data) =>
            data.agents.length === 0 ? (
              <EmptyState message="Aucune activité sur les 7 derniers jours." />
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-2 text-sm">
                  <Badge variant="outline">{data.totals.tasks_done} tâche(s) terminée(s)</Badge>
                  <Badge variant="outline">{data.totals.tasks_created} créée(s)</Badge>
                  <Badge variant={data.totals.tasks_overdue > 0 ? 'destructive' : 'outline'}>
                    {data.totals.tasks_overdue} passée(s) en retard
                  </Badge>
                  <Badge variant="outline">{data.totals.prs_merged} PR fusionnée(s)</Badge>
                  <Badge variant="outline">{data.totals.cost_usd.toFixed(2)} $</Badge>
                </div>
                <ul className="space-y-1 text-sm">
                  {data.agents.map((row) => (
                    <li key={row.agent} className="flex flex-wrap items-baseline gap-2">
                      <span className="font-medium">{row.agent}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {row.tasks_done} terminée(s) · {row.prs_merged} PR ·{' '}
                        {row.cost_usd.toFixed(2)} $
                      </span>
                    </li>
                  ))}
                </ul>
                {data.overdue_open.length > 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {data.overdue_open.length} tâche(s) en retard encore ouverte(s).
                  </p>
                ) : null}
              </div>
            )
          }
        </QueryState>
      </CardContent>
    </Card>
  );
}
