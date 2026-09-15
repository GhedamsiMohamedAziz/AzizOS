/**
 * Coûts — what the fleet spent, and what it is allowed to spend.
 *
 * Both reads open `company.sqlite` READ-ONLY and out of the WAL, so a figure
 * here can trail a write that is still in flight by a few seconds. That is
 * stated on the page rather than hidden: an operator comparing this screen
 * with a running session needs to know why the two can differ.
 */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { EmptyState, QueryState } from '@/components/states';
import { useBudgets, useCosts } from '@/api/queries';
import { Budgets } from '@/features/costs/budgets';
import { CostsBreakdown } from '@/features/costs/costs-breakdown';
import { CostsChart } from '@/features/costs/costs-chart';
import { usdText } from '@/lib/format';

const WAL_NOTE = 'Lecture instantanée hors WAL : peut être en retard sur les écritures en cours.';

export function CostsPage(): JSX.Element {
  const costs = useCosts();
  const budgets = useBudgets();

  return (
    <div className="space-y-4">
      <QueryState
        isLoading={costs.isLoading}
        error={costs.error}
        data={costs.data}
        errorLabel="Impossible de lire le registre des dépenses"
        emptyMessage="Aucune dépense enregistrée."
        rows={5}
      >
        {(data) => (
          <div className="space-y-4">
            <div className="grid gap-4 lg:grid-cols-3">
              <Card className="lg:col-span-2">
                <CardHeader>
                  <CardTitle>
                    Dépense par jour
                    <span className="ml-3 text-base font-normal text-muted-foreground tabular-nums">
                      total {usdText(data.grandTotalUsd)}
                    </span>
                  </CardTitle>
                  <CardDescription>{WAL_NOTE}</CardDescription>
                </CardHeader>
                <CardContent>
                  {!data.available ? (
                    <EmptyState message="Aucun registre : company.sqlite est absent." />
                  ) : data.totals.length === 0 ? (
                    <EmptyState message="Aucune dépense enregistrée pour l’instant." />
                  ) : (
                    <CostsChart totals={data.totals} />
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Répartition</CardTitle>
                  <CardDescription>Cumul par agent, toutes journées confondues.</CardDescription>
                </CardHeader>
                <CardContent>
                  {data.totals.length === 0 ? (
                    <EmptyState message="Aucune dépense." />
                  ) : (
                    <CostsBreakdown totals={data.totals} />
                  )}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle>Détail</CardTitle>
                <CardDescription>Une ligne par agent et par jour.</CardDescription>
              </CardHeader>
              <CardContent>
                {data.totals.length === 0 ? (
                  <EmptyState message="Aucune dépense enregistrée." />
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Agent</TableHead>
                          <TableHead>Jour</TableHead>
                          <TableHead className="text-right">Montant</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {data.totals.map((row) => (
                          <TableRow key={`${row.agent}|${row.day}`}>
                            <TableCell className="font-medium">{row.agent}</TableCell>
                            <TableCell className="tabular-nums text-muted-foreground">
                              {row.day}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {usdText(row.usd)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </QueryState>

      <Card>
        <CardHeader>
          <CardTitle>Budgets</CardTitle>
          <CardDescription>
            Déclaré (<code className="font-mono">agent.yaml</code>) : informatif. Appliqué (table{' '}
            <code className="font-mono">budgets</code>) : contraignant — le tour est refusé quand le
            jour ou le mois est épuisé. {WAL_NOTE}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <QueryState
            isLoading={budgets.isLoading}
            error={budgets.error}
            data={budgets.data}
            errorLabel="Impossible de lire les budgets"
            emptyMessage="Aucun budget."
            rows={3}
          >
            {(data) =>
              !data.available ? (
                <EmptyState message="Registre indisponible : company.sqlite est absent." />
              ) : data.agents.length === 0 ? (
                <EmptyState message="Aucun agent avec un budget déclaré." />
              ) : (
                <Budgets agents={data.agents} />
              )
            }
          </QueryState>
        </CardContent>
      </Card>
    </div>
  );
}
