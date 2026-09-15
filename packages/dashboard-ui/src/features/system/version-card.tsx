/**
 * Version — la version locale, la dernière version connue du dépôt, et le
 * renvoi au RUNBOOK.
 *
 * READ-ONLY BY DESIGN. There is no « Mettre à jour » button: `aziz upgrade`
 * stops and restarts every host including the supervisor, and the process
 * serving this very page is one the operation can make disappear. ADR-0011
 * §11 argues it; the card states the command to type instead.
 *
 * « inconnu » IS A REAL ANSWER. `--check` needs a reachable remote; a machine
 * without network gets `latestTag: null` and a reason. Rendering that as "à
 * jour" would be a lie of exactly the kind this product tries not to tell.
 */
import { ExternalLink } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { QueryState } from '@/components/states';
import { useVersion } from '@/api/queries';
import { usePermissions } from '@/features/shell/session';
import { relativeAgo } from '@/lib/format';

export function VersionCard(): JSX.Element | null {
  const permissions = usePermissions();
  const allowed = permissions.manageBackups === true;
  const query = useVersion(allowed);

  if (!allowed) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Version</CardTitle>
        <CardDescription>
          La mise à jour se fait <strong>au terminal</strong> :{' '}
          <code className="font-mono">aziz upgrade --dry-run</code> puis{' '}
          <code className="font-mono">aziz upgrade</code>. Elle sauvegarde d’abord, migre après le
          build, redémarre les hôtes un par un, et revient en arrière si le build casse.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryState
          isLoading={query.isLoading}
          error={query.error}
          data={query.data}
          errorLabel="Impossible de lire la version"
          emptyMessage="Version indisponible."
        >
          {(data) => (
            <div className="space-y-3 text-sm">
              <div className="flex items-center justify-between gap-3 border-b py-2">
                <span className="text-muted-foreground">Version installée</span>
                <code className="font-mono">{data.localVersion}</code>
              </div>
              <div className="flex items-center justify-between gap-3 border-b py-2">
                <span className="text-muted-foreground">Dernier tag connu</span>
                {data.latestTag === null ? (
                  <Badge variant="outline" title={data.reason ?? 'raison inconnue'}>
                    inconnu
                  </Badge>
                ) : data.upgradeAvailable ? (
                  <Badge variant="destructive">{data.latestTag} disponible</Badge>
                ) : (
                  <Badge variant="ok">à jour ({data.latestTag})</Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Dernière interrogation du dépôt il y a {relativeAgo(data.checkedAt)} (mise en cache
                une heure).
                {data.reason === undefined ? '' : ` ${data.reason}`}
              </p>
              <p className="text-xs text-muted-foreground">
                <ExternalLink className="mr-1 inline h-3 w-3" />
                Procédure complète : RUNBOOK, section « Mise à jour ».
              </p>
            </div>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}
