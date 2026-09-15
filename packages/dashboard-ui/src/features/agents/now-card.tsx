/**
 * « En ce moment » — the one card that answers "what is this agent doing right
 * now", at the top of its Aperçu.
 *
 * The information already existed, scattered across four screens: the current
 * task on Travail, the cost on Coûts, the last message in the journal, the
 * suspension on the roster. Answering the question meant four navigations, so
 * in practice nobody asked it. This card is the assembly, and nothing else —
 * every figure here is read straight off the same sources those pages use.
 *
 * WHEN THE HOST IS DOWN, THE CARD CHANGES JOB. It stops reporting activity and
 * starts explaining the absence: the last `host.stopped` / `host.fatal` /
 * `watch.restart.failed` in the journal, and the Déployer button, promoted to
 * the top of the page. That button reuses the SAME confirmation as the one in
 * the header (`ConfirmedAction`), because a second, subtly different deploy
 * dialog is exactly how two code paths drift apart.
 *
 * TOLERANT OF AN OLDER SERVER: `/api/agents/<name>/now` simply 404s there, and
 * the card renders nothing rather than an error box — the rest of the Aperçu
 * is unaffected.
 */
import { Rocket } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LoadingRows } from '@/components/states';
import { useAgentNow } from '@/api/queries';
import { useDeployAgent } from '@/api/mutations';
import { ageText, relativeAgo, TASK_STATUS_LABELS, usdText } from '@/lib/format';
import { ConfirmedAction } from '@/features/agents/agent-actions';
import type { AgentNowMessage } from '@/api/types';
import { Mutating } from '@/features/shell/session';

function MessageLine({
  label,
  message,
}: {
  label: string;
  message: AgentNowMessage | null;
}): JSX.Element {
  return (
    <div className="space-y-0.5">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      {message === null ? (
        <p className="text-sm text-muted-foreground">—</p>
      ) : (
        <>
          <p className="text-sm" title={message.preview}>
            {message.preview.length > 0 ? message.preview : '(sans texte)'}
          </p>
          <p className="text-xs text-muted-foreground" title={message.ts}>
            {relativeAgo(message.ts)}
            {/* The journal records channel IDs and this card shows one: the
                server deliberately makes no Slack API call to resolve a name
                on a page that refreshes every ten seconds. */}
            {message.channelId !== null ? ` · canal ${message.channelId}` : ''}
          </p>
        </>
      )}
    </div>
  );
}

export function AgentNowCard({ agent }: { agent: string }): JSX.Element | null {
  const query = useAgentNow(agent);
  const deploy = useDeployAgent();

  if (query.isLoading) return <LoadingRows rows={3} />;
  // A 404 here means "this server predates the route"; anything else means a
  // transient failure the 10 s poll will retry. Neither deserves an error box
  // above an otherwise working page.
  if (query.error !== null || query.data === undefined) return null;

  const data = query.data;
  const down = !data.host.alive && data.suspended === null;

  return (
    <Card data-testid="agent-now" className="sm:col-span-2 xl:col-span-3">
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div>
          <CardTitle className="text-base">En ce moment</CardTitle>
          <CardDescription>
            {data.host.alive
              ? `Hôte vivant · battement ${ageText(data.heartbeatAgeMs)}`
              : data.suspended !== null
                ? `Suspendu (limite d’abonnement) · reprise ${relativeAgo(data.suspended.resumeAt)}`
                : 'Hôte arrêté — cet agent ne fait rien.'}
          </CardDescription>
        </div>
        {down ? (
          /* Deliberately NOT labelled just « Déployer »: the page header
             already carries a button by that name, and two controls with the
             same accessible name on one screen is a real ambiguity for a
             screen reader — and for anyone scanning the page. This one names
             what it acts on, which is also what the card is about. */
          <Mutating>
            <ConfirmedAction
              label="Déployer l’hôte"
              icon={<Rocket className="mr-2 h-4 w-4" />}
              variant="default"
              pending={deploy.isPending}
              title={`Déployer ${agent} ?`}
              description="Un nouveau processus hôte va démarrer et l’agent recommencera à traiter sa file."
              confirmLabel="Déployer"
              onConfirm={() => {
                deploy.mutate(agent);
              }}
            />
          </Mutating>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {down && data.stopCause !== null ? (
          <div
            className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
            data-testid="agent-now-stop-cause"
          >
            <p className="font-medium">Cause de l’arrêt</p>
            <p className="text-muted-foreground">
              <code className="font-mono text-xs">{data.stopCause.type}</code>
              {data.stopCause.detail.length > 0 ? ` — ${data.stopCause.detail}` : ''} ·{' '}
              <span title={data.stopCause.ts}>{relativeAgo(data.stopCause.ts)}</span>
            </p>
          </div>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="space-y-0.5">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Tâche courante
            </p>
            {data.currentTask === null ? (
              <p className="text-sm text-muted-foreground">Aucune tâche assignée en cours.</p>
            ) : (
              <>
                <a
                  className="text-sm underline-offset-2 hover:underline"
                  href="#/work"
                  title={data.currentTask.title}
                >
                  {data.currentTask.title}
                </a>
                <p className="text-xs">
                  <Badge variant="outline">
                    {TASK_STATUS_LABELS[data.currentTask.status] ?? data.currentTask.status}
                  </Badge>{' '}
                  <span className="text-muted-foreground" title={data.currentTask.updatedAt}>
                    {relativeAgo(data.currentTask.updatedAt)}
                  </span>
                </p>
              </>
            )}
          </div>

          <MessageLine label="Dernier message reçu" message={data.lastIn} />
          <MessageLine label="Dernier message envoyé" message={data.lastOut} />

          <div className="space-y-0.5">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Dépense
            </p>
            {data.spend.available ? (
              <p className="text-sm tabular-nums">
                {usdText(data.spend.dayUsd)} aujourd’hui · {usdText(data.spend.monthUsd)} ce mois
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                Registre indisponible (company.sqlite absent).
              </p>
            )}
          </div>
        </div>

        {data.lastError !== null ? (
          <div className="rounded-md border border-warn/40 bg-warn/10 p-3 text-sm">
            <p className="font-medium">Dernière erreur (24 h)</p>
            <p className="text-muted-foreground">
              <code className="font-mono text-xs">{data.lastError.type}</code>
              {data.lastError.detail.length > 0 ? ` — ${data.lastError.detail}` : ''} ·{' '}
              <span title={data.lastError.ts}>{relativeAgo(data.lastError.ts)}</span>
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
