/**
 * The three things every panel of the Workflows page needs: a run badge, a
 * step badge, and the card shown when the SERVER is too old to answer.
 *
 * THE « FONCTION INDISPONIBLE » CARD IS THE POINT OF THIS FILE. Lot 4 added a
 * dozen routes; a bundle in front of a lot-2 dashboard gets a 404 from every
 * one of them, and a 404 is not a failure to report — it is a fact about the
 * server. Rendering it as a red error box would send an operator hunting for
 * a broken installation instead of restarting a service.
 */
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ApiError } from '@/api/client';
import type { StatusKind } from '@/lib/format';
import { RUN_STATUS_KIND, RUN_STATUS_LABELS, STEP_STATUS_KIND, STEP_STATUS_LABELS } from './labels';

type BadgeVariant = 'ok' | 'warn' | 'destructive' | 'outline';

function variantFor(kind: StatusKind | undefined): BadgeVariant {
  return kind === 'ok'
    ? 'ok'
    : kind === 'warn'
      ? 'warn'
      : kind === 'fail'
        ? 'destructive'
        : 'outline';
}

export function RunStatusBadge({ status }: { status: string }): JSX.Element {
  return (
    <Badge variant={variantFor(RUN_STATUS_KIND[status])} data-testid="run-status">
      {RUN_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}

export function StepStatusBadge({ status }: { status: string }): JSX.Element {
  return (
    <Badge variant={variantFor(STEP_STATUS_KIND[status])}>
      {STEP_STATUS_LABELS[status] ?? status}
    </Badge>
  );
}

/** True when this error is « the server does not know this route », not a failure. */
export function isMissingRoute(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * What a panel renders instead of an error when the route is simply absent.
 *
 * It names the version skew rather than the HTTP status: « 404 » tells an
 * operator nothing they can act on, « redémarrez le service » does.
 */
export function UnavailableCard({ what }: { what: string }): JSX.Element {
  return (
    <Card>
      <CardContent className="space-y-1 py-6 text-sm">
        <p className="font-medium">Fonction indisponible sur ce serveur.</p>
        <p className="text-muted-foreground">
          {what} demande une version plus récente du service dashboard. Redémarrez
          <code className="mx-1 rounded bg-muted px-1 font-mono text-xs">aziz dashboard</code>
          après une mise à jour pour l’activer.
        </p>
      </CardContent>
    </Card>
  );
}
