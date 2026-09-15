/** Claude Code's live session state, read from its statusline cache. */
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { useClaudeStatus } from '@/api/queries';
import { relativeAgo, usdText } from '@/lib/format';

function Meter({
  label,
  pct,
  resetsAt,
}: {
  label: string;
  pct: number;
  resetsAt?: string;
}): JSX.Element {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="tabular-nums">{Math.round(clamped)} %</span>
      </div>
      <Progress value={clamped} aria-label={`${label} : ${String(Math.round(clamped))} %`} />
      {resetsAt !== undefined ? (
        <p className="mt-1 text-xs text-muted-foreground">réinitialisé {relativeAgo(resetsAt)}</p>
      ) : null}
    </div>
  );
}

export function ClaudeCard(): JSX.Element {
  const { data, isLoading } = useClaudeStatus();

  return (
    <Card>
      <CardHeader>
        <CardTitle>Claude Code</CardTitle>
        <CardDescription>
          {data?.available === true
            ? [data.model, data.version].filter(Boolean).join(' · ')
            : 'abonnement partagé'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : data?.available !== true ? (
          <p className="text-sm text-muted-foreground">
            Aucun état disponible — le cache de la barre d’état de Claude Code est vide.
          </p>
        ) : (
          <>
            {data.contextUsedPct !== undefined ? (
              <Meter label="Contexte de session" pct={data.contextUsedPct} />
            ) : null}
            {data.fiveHour ? (
              <Meter
                label="Fenêtre 5 h"
                pct={data.fiveHour.usedPct}
                resetsAt={data.fiveHour.resetsAt}
              />
            ) : null}
            {data.sevenDay ? (
              <Meter
                label="Fenêtre 7 j"
                pct={data.sevenDay.usedPct}
                resetsAt={data.sevenDay.resetsAt}
              />
            ) : null}
            <dl className="grid grid-cols-2 gap-2 text-sm">
              {data.sessionCostUsd !== undefined ? (
                <div>
                  <dt className="text-muted-foreground">Coût de session</dt>
                  <dd className="tabular-nums">{usdText(data.sessionCostUsd)}</dd>
                </div>
              ) : null}
              {data.activeSessions !== undefined ? (
                <div>
                  <dt className="text-muted-foreground">Sessions actives</dt>
                  <dd className="tabular-nums">{data.activeSessions}</dd>
                </div>
              ) : null}
            </dl>
          </>
        )}
      </CardContent>
    </Card>
  );
}
