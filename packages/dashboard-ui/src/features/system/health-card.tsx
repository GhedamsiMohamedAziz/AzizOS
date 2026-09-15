/**
 * `GET /healthz` — the one unauthenticated route.
 *
 * A **503 here is a valid, complete answer**, not a failure: it is what the
 * server sends when the fleet is `down`, body and all (see `useHealth`'s
 * `acceptStatus`). So this card renders the payload identically at 200 and at
 * 503, and only a real transport failure falls through to the error state.
 */
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { QueryState } from '@/components/states';
import { useHealth } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import type { HealthzResponse } from '@/api/types';

function statusBadge(status: HealthzResponse['status']): JSX.Element {
  switch (status) {
    case 'ok':
      return <Badge variant="ok">ok</Badge>;
    case 'degraded':
      return <Badge variant="warn">dégradée</Badge>;
    case 'down':
      return <Badge variant="destructive">à l’arrêt</Badge>;
  }
}

function Counter({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="rounded-md border p-2.5">
      <p className="text-lg font-semibold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

export function HealthCard(): JSX.Element {
  const query = useHealth();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Santé</CardTitle>
        <CardDescription>
          <code className="font-mono">/healthz</code> — la seule route non authentifiée ; elle
          répond 503 lorsque la flotte est à l’arrêt, avec la même charge utile.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de joindre /healthz"
          emptyMessage="Aucune donnée de santé."
        >
          {(health) => (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                {statusBadge(health.status)}
                <span className="text-sm text-muted-foreground">
                  superviseur {health.supervisor.alive ? 'actif' : 'arrêté'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <Counter
                  label="actifs"
                  value={`${String(health.agents.alive)}/${String(health.agents.total)}`}
                />
                <Counter label="suspendus" value={String(health.agents.suspended)} />
                <Counter label="dégradés" value={String(health.agents.unhealthy)} />
              </div>
              {health.lastAlert !== undefined ? (
                <p className="text-sm text-muted-foreground">
                  dernière alerte : {health.lastAlert.kind} ({health.lastAlert.severity}) ·{' '}
                  {relativeAgo(health.lastAlert.ts)}
                </p>
              ) : null}
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
