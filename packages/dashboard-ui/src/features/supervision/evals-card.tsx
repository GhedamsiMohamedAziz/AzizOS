/**
 * The last evaluation suites that ran, newest first.
 *
 * The cost is shown to four decimals rather than the usual two: an eval suite
 * routinely costs a fraction of a cent, and rounding it to `0.00 $` would
 * make the column useless.
 */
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
import { useEvals } from '@/api/queries';

export function EvalsCard(): JSX.Element {
  const query = useEvals();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Évaluations récentes</CardTitle>
        <CardDescription>Les 20 derniers rapports de suite, du plus récent.</CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les évaluations"
          emptyMessage="Aucune évaluation récente."
          isEmpty={(reports) => reports.length === 0}
        >
          {(reports) => (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-32">Date</TableHead>
                    <TableHead>Agent</TableHead>
                    <TableHead>Suite</TableHead>
                    <TableHead className="w-24">Score</TableHead>
                    <TableHead className="w-28 text-right">Coût</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {reports.map((report) => (
                    <TableRow key={`${report.date}|${report.agent}|${report.suite}`}>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {report.date}
                      </TableCell>
                      <TableCell className="font-medium">{report.agent}</TableCell>
                      <TableCell>{report.suite}</TableCell>
                      <TableCell>
                        <Badge variant={report.score === report.total ? 'ok' : 'warn'}>
                          {report.score}/{report.total}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {report.costUsd.toFixed(4)} $
                      </TableCell>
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
