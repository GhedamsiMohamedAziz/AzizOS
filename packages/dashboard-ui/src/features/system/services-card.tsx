/**
 * The two long-running services behind this dashboard.
 *
 * THE DASHBOARD'S OWN PID IS NOT EXPOSED, and this card says so rather than
 * inventing a number: the server publishes no route carrying it, and the
 * single-instance guarantee lives in a lock DIRECTORY (`dashboard.lock` under
 * `$AZIZ_HOME`, whose atomic creation is the lock) that only the machine's
 * filesystem can answer for. What the page can state truthfully is that this
 * very response was served — hence "actif" — and where the lock is.
 *
 * The supervisor's pid, by contrast, IS on the wire (`/api/watch`), so it is
 * shown.
 */
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useWatch } from '@/api/queries';

function ServiceRow({
  name,
  detail,
  badge,
}: {
  name: string;
  detail: React.ReactNode;
  badge: JSX.Element;
}): JSX.Element {
  return (
    <div className="flex items-start justify-between gap-3 border-b py-2.5 last:border-0">
      <div className="min-w-0">
        <p className="text-sm font-medium">{name}</p>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      <div className="shrink-0">{badge}</div>
    </div>
  );
}

export function ServicesCard(): JSX.Element {
  const watch = useWatch();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Services</CardTitle>
        <CardDescription>Les processus qui font tourner la flotte.</CardDescription>
      </CardHeader>
      <CardContent>
        <ServiceRow
          name="Tableau de bord"
          detail={
            <>
              verrou d’instance : <code className="font-mono">$AZIZ_HOME/dashboard.lock</code> — le
              pid du serveur n’est exposé par aucune route.
            </>
          }
          badge={<Badge variant="ok">actif</Badge>}
        />
        <ServiceRow
          name="Superviseur (aziz watch)"
          detail={
            watch.data === undefined
              ? 'lecture de /api/watch…'
              : !watch.data.launched
                ? 'aucun watch-audit.ndjson : jamais lancé'
                : watch.data.supervisor.alive
                  ? 'surveille les hôtes et les redémarre'
                  : 'le pid ne répond plus'
          }
          badge={
            watch.isLoading ? (
              <Skeleton className="h-5 w-24" />
            ) : watch.error ? (
              <Badge variant="destructive">illisible</Badge>
            ) : watch.data?.launched !== true ? (
              <Badge variant="outline">jamais lancé</Badge>
            ) : watch.data.supervisor.alive ? (
              <Badge variant="ok">
                actif
                {watch.data.supervisor.pid !== null
                  ? ` · pid ${String(watch.data.supervisor.pid)}`
                  : ''}
              </Badge>
            ) : (
              <Badge variant="destructive">arrêté</Badge>
            )
          }
        />
      </CardContent>
    </Card>
  );
}
