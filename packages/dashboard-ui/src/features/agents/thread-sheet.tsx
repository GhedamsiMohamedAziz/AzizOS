/**
 * Panneau latéral détaillant un fil de conversation : totaux, itérations
 * Claude (chacune repliable) et la chronologie complète des événements.
 *
 * Chaque liste d'événements est enveloppée dans {@link EventDetailList} : un
 * seul bouton « JSON brut » par liste, et non un `{ }` par ligne — sur un fil
 * de cent événements, c'était cent boutons identiques collés aux titres
 * (constat du 2026-09-14).
 */
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { Badge } from '@/components/ui/badge';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { EventDetail, EventDetailList } from '@/components/event-detail';
import { QueryState } from '@/components/states';
import { useThreadDetail } from '@/api/queries';
import { relativeAgo, shortId, usdText } from '@/lib/format';
import type { ThreadDetail as ThreadDetailData, ThreadEvent, ThreadOutcome } from '@/api/types';

function outcomeBadge(outcome: ThreadOutcome): JSX.Element {
  switch (outcome) {
    case 'done':
      return <Badge variant="ok">terminé</Badge>;
    case 'failed':
      return <Badge variant="destructive">échoué</Badge>;
    case 'rate_limited':
      return <Badge variant="warn">limité</Badge>;
    case 'running':
      return <Badge variant="outline">en cours</Badge>;
  }
}

function ThreadBody({ detail }: { detail: ThreadDetailData }): JSX.Element {
  const eventsBySeq = new Map(detail.events.map((e) => [e.seq, e]));

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <p className="text-muted-foreground">Tours</p>
          <p className="tabular-nums font-medium">{detail.totals.turns}</p>
        </div>
        <div>
          <p className="text-muted-foreground">Outils</p>
          <p className="tabular-nums font-medium">{detail.totals.toolCalls}</p>
        </div>
        <div>
          <p className="text-muted-foreground">Coût</p>
          <p className="tabular-nums font-medium">{usdText(detail.totals.costUsd)}</p>
        </div>
        <div>
          <p className="text-muted-foreground">Approbations</p>
          <p className="tabular-nums font-medium">
            {detail.totals.approvals.granted} accordées · {detail.totals.approvals.denied} refusées
            {' · '}
            {detail.totals.approvals.expired} expirées
          </p>
        </div>
      </div>

      {detail.iterations.length === 0 ? (
        <p className="text-sm text-muted-foreground">Aucune itération.</p>
      ) : (
        <Accordion type="multiple">
          {detail.iterations.map((iter, i) => {
            const events = iter.events
              .map((seq) => eventsBySeq.get(seq))
              .filter((e): e is ThreadEvent => e !== undefined);
            return (
              <AccordionItem
                key={iter.sessionId ?? `iter-${String(i)}`}
                value={`iter-${String(i)}`}
              >
                <AccordionTrigger>
                  <div className="flex flex-1 flex-wrap items-center justify-between gap-2 pr-4 text-left">
                    <span>Session {i + 1}</span>
                    <div className="flex items-center gap-2">
                      {outcomeBadge(iter.outcome)}
                      <span className="text-xs text-muted-foreground">{usdText(iter.costUsd)}</span>
                      <span className="text-xs text-muted-foreground">{iter.toolCalls} outils</span>
                      <span className="text-xs text-muted-foreground">
                        {relativeAgo(iter.startedAt)}
                      </span>
                    </div>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  {events.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Aucun événement.</p>
                  ) : (
                    <EventDetailList>
                      <ul className="space-y-2">
                        {events.map((e) => (
                          <li key={e.seq} className="border-b pb-2 last:border-0">
                            <EventDetail type={e.type} data={e.data} />
                          </li>
                        ))}
                      </ul>
                    </EventDetailList>
                  )}
                </AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      )}

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Chronologie complète</h3>
        {detail.events.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucun événement.</p>
        ) : (
          <EventDetailList>
            <ul className="space-y-2">
              {detail.events.map((e) => (
                <li key={e.seq} className="border-b pb-2 last:border-0">
                  <EventDetail type={e.type} data={e.data} />
                </li>
              ))}
            </ul>
          </EventDetailList>
        )}
      </div>
    </div>
  );
}

export function ThreadSheet({
  agent,
  threadId,
  onOpenChange,
}: {
  agent: string;
  threadId: string | null;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const query = useThreadDetail(agent, threadId ?? undefined);

  return (
    <Sheet open={threadId !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{threadId !== null ? shortId(threadId) : 'Fil de conversation'}</SheetTitle>
          <SheetDescription>Détail du fil et de ses itérations Claude.</SheetDescription>
        </SheetHeader>
        <div className="mt-4">
          <QueryState
            isLoading={query.isLoading}
            error={query.error}
            data={query.data}
            errorLabel="Impossible de lire le fil"
            emptyMessage="Aucune donnée pour ce fil."
          >
            {(data) => <ThreadBody detail={data} />}
          </QueryState>
        </div>
      </SheetContent>
    </Sheet>
  );
}
