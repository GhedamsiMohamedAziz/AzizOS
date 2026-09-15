/**
 * The last alerts `aziz watch` emitted, with acknowledgement.
 *
 * The row shows the alert's TITLE; its longer `detail` lives in a tooltip
 * rather than on the line, because a list whose rows wrap to three lines each
 * stops being scannable — and the detail is only ever needed for the one
 * alert being investigated.
 *
 * ACKNOWLEDGEMENT IS NOT DISMISSAL. An acknowledged alert stays in the list
 * (greyed, with who acknowledged it and when); what changes is that it stops
 * counting against `/healthz`, so the fleet badge can go back to green once a
 * human has actually looked. Hiding it would make the record incomplete —
 * `alerts.ndjson` is a journal, not an inbox — which is why the default filter
 * is « toutes » and not « ouvertes ».
 *
 * The « Tout acquitter » button is behind an AlertDialog because it operates
 * on the rows currently LISTED, which is not necessarily what the operator has
 * read: with a severity filter on, it acknowledges exactly that subset, and
 * the dialog says so.
 */
import { useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { QueryState } from '@/components/states';
import { useAckAlerts } from '@/api/mutations';
import { useAgents, useAlerts } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import { Mutating } from '@/features/shell/session';

/** Sentinels: a `<SelectItem>` cannot carry an empty value. */
const ANY_SEVERITY = '__any__';
const ANY_AGENT = '__any__';

const SEVERITIES = ['info', 'warn', 'critical'] as const;

function severityBadge(severity: string): JSX.Element {
  if (severity === 'critical') return <Badge variant="destructive">{severity}</Badge>;
  if (severity === 'warn') return <Badge variant="warn">{severity}</Badge>;
  return <Badge variant="outline">{severity}</Badge>;
}

export function AlertsCard(): JSX.Element {
  const agents = useAgents();
  const [severity, setSeverity] = useState(ANY_SEVERITY);
  const [agent, setAgent] = useState(ANY_AGENT);
  const [state, setState] = useState<'all' | 'open' | 'acked'>('all');
  const [confirmAll, setConfirmAll] = useState(false);

  const query = useAlerts(20, {
    ...(severity === ANY_SEVERITY ? {} : { severity }),
    ...(agent === ANY_AGENT ? {} : { agent }),
    state,
  });
  const ack = useAckAlerts();

  // A server that predates acknowledgement sends no `id`, so there is nothing
  // to acknowledge and the buttons stay out of the way rather than sending a
  // request that would 404.
  const ackableIds = (query.data?.events ?? [])
    .filter((event) => event.acked !== true && typeof event.id === 'string' && event.id.length > 0)
    .map((event) => event.id as string);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Alertes</CardTitle>
        <CardDescription>
          Les 20 dernières alertes correspondant aux filtres, de la plus récente. Acquitter ne
          supprime rien : l’alerte reste au journal, mais cesse de peser sur la santé de la flotte.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="alerts-severity" className="text-xs">
              Sévérité
            </Label>
            <Select value={severity} onValueChange={setSeverity}>
              <SelectTrigger id="alerts-severity" className="h-8 w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY_SEVERITY}>toutes</SelectItem>
                {SEVERITIES.map((entry) => (
                  <SelectItem key={entry} value={entry}>
                    {entry}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="alerts-agent" className="text-xs">
              Agent
            </Label>
            <Select value={agent} onValueChange={setAgent}>
              <SelectTrigger id="alerts-agent" className="h-8 w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY_AGENT}>tous</SelectItem>
                {(agents.data ?? []).map((entry) => (
                  <SelectItem key={entry.name} value={entry.name}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="alerts-state" className="text-xs">
              État
            </Label>
            <Select
              value={state}
              onValueChange={(value) => setState(value as 'all' | 'open' | 'acked')}
            >
              <SelectTrigger id="alerts-state" className="h-8 w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">toutes</SelectItem>
                <SelectItem value="open">non acquittées</SelectItem>
                <SelectItem value="acked">acquittées</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {ackableIds.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="alerts-ack-all"
              disabled={ack.isPending}
              onClick={() => setConfirmAll(true)}
            >
              Tout acquitter ({String(ackableIds.length)})
            </Button>
          ) : null}
        </div>

        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire les alertes"
          emptyMessage="Aucune alerte."
          isEmpty={(data) => data.events.length === 0}
        >
          {(data) => (
            <ul className="space-y-1">
              {data.events.map((event) => {
                const hasDetail = event.detail.length > 0;
                const acked = event.acked === true;
                const row = (
                  // Focusable when it carries a tooltip, so the detail is
                  // reachable with a keyboard and not hover-only.
                  <div
                    tabIndex={hasDetail ? 0 : undefined}
                    data-testid="alert-row"
                    className={`flex flex-wrap items-center gap-2 rounded-sm border-b py-2 text-sm last:border-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring${
                      acked ? ' opacity-60' : ''
                    }`}
                  >
                    {severityBadge(event.severity)}
                    <span className="min-w-0 flex-1 truncate">
                      {event.title.length > 0 ? event.title : event.kind}
                    </span>
                    {event.agent !== null ? (
                      <a
                        className="text-xs text-muted-foreground underline-offset-2 hover:underline"
                        href={`#/agents/${encodeURIComponent(event.agent)}`}
                      >
                        {event.agent}
                      </a>
                    ) : null}
                    <span className="text-xs text-muted-foreground" title={event.ts}>
                      {relativeAgo(event.ts)}
                    </span>
                    {acked ? (
                      <Badge
                        variant="outline"
                        title={
                          event.ackedBy !== undefined
                            ? `par ${event.ackedBy}${event.ackedAt !== undefined ? ` — ${event.ackedAt}` : ''}`
                            : undefined
                        }
                      >
                        acquittée
                      </Badge>
                    ) : typeof event.id === 'string' && event.id.length > 0 ? (
                      <Mutating>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7"
                          data-testid="alert-ack"
                          disabled={ack.isPending}
                          onClick={() => {
                            ack.mutate({ ids: [event.id as string] });
                          }}
                        >
                          Acquitter
                        </Button>
                      </Mutating>
                    ) : null}
                  </div>
                );
                return (
                  <li key={event.id !== undefined && event.id !== '' ? event.id : event.seq}>
                    {hasDetail ? (
                      <Tooltip>
                        <TooltipTrigger asChild>{row}</TooltipTrigger>
                        <TooltipContent className="max-w-sm">{event.detail}</TooltipContent>
                      </Tooltip>
                    ) : (
                      row
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </QueryState>
      </CardContent>

      <AlertDialog
        open={confirmAll}
        onOpenChange={(open) => {
          if (!open) setConfirmAll(false);
        }}
      >
        <AlertDialogContent data-testid="alerts-ack-all-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Acquitter {String(ackableIds.length)} alerte(s) ?</AlertDialogTitle>
            <AlertDialogDescription>
              Cela n’acquitte que les alertes actuellement listées, filtres compris — pas
              l’intégralité du journal. Elles resteront visibles, mais cesseront de compter dans la
              santé de la flotte.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="alerts-ack-all-confirm"
              onClick={() => {
                ack.mutate({ ids: ackableIds });
                setConfirmAll(false);
              }}
            >
              Acquitter
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
