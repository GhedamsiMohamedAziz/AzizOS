/**
 * The decisions an agent is currently blocked on.
 *
 * THE TTL IS THE POINT. An unanswered approval is DENIED when it expires, so
 * the remaining time is not decoration: it is the deadline after which the
 * agent gets a refusal it never asked for. Hence a live, per-second ring —
 * green, then amber under five minutes, then red under one — computed from
 * `requestedAt + timeoutMs` rather than from the polled `ttlMs`, so it ticks
 * smoothly between two 10 s polls instead of jumping backwards on each one.
 *
 * THE CONTENT IS SHOWN, NOT JUST THE ENVELOPE (modèle de menaces H5). An
 * approval used to say "mail to X, subject Y" and nothing about the body, or
 * "note in team memory under key K" and nothing about the note. `preview`
 * carries that content — bounded and secret-masked by the host, and absent
 * from the audit trail on purpose — and it is rendered unfolded, above the
 * fold, because a preview behind a toggle is not a preview.
 *
 * THE TOOL INPUT STAYS EXACT JSON. Everywhere else in this dashboard an event
 * payload is turned into a French sentence and the raw JSON hides behind a
 * toggle. Not here: this is the operator authorising a REAL command against a
 * real machine, and a prettified summary of `{"command": "rm -rf ~/x"}` would
 * be a security hazard. The exact `JSON.stringify(input, null, 2)` is what
 * they approve, in a collapsible block so it does not drown the reason.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, ShieldCheck, X } from 'lucide-react';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { QueryState } from '@/components/states';
import { useResolveApproval } from '@/api/mutations';
import { useApprovals } from '@/api/queries';
import { ageText } from '@/lib/format';
import type { ApprovalHostView, ApprovalRequest } from '@/api/types';
import { useCanMutate } from '@/features/shell/session';

/** Under a minute left: the decision is about to be made for the operator. */
const URGENT_MS = 60_000;
/** Under five minutes: worth noticing, not yet critical. */
const WARN_MS = 5 * 60_000;

/** A now that advances once a second, shared by every ring on the page. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, []);
  return now;
}

/**
 * Milliseconds left, from the request's own timestamps.
 *
 * `requestedAt + timeoutMs` is stable across polls (the dashboard and the
 * host are the same machine, same clock); `ttlMs` is only the fallback for a
 * timestamp that will not parse.
 */
function remainingMs(request: ApprovalRequest & { ttlMs: number }, now: number): number {
  const requestedAt = Date.parse(request.requestedAt);
  if (Number.isFinite(requestedAt) && request.timeoutMs > 0) {
    return Math.max(0, requestedAt + request.timeoutMs - now);
  }
  return Math.max(0, request.ttlMs);
}

function TtlRing({ remaining, total }: { remaining: number; total: number }): JSX.Element {
  const ratio = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
  const degrees = Math.round(ratio * 360);
  const color =
    remaining < URGENT_MS
      ? 'hsl(var(--destructive))'
      : remaining < WARN_MS
        ? 'hsl(var(--warn))'
        : 'hsl(var(--ok))';
  return (
    <span
      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full"
      style={{
        background: `conic-gradient(${color} ${String(degrees)}deg, hsl(var(--muted)) ${String(degrees)}deg 360deg)`,
      }}
      role="timer"
      aria-label={`expire dans ${ageText(remaining)}`}
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-full bg-card text-xs font-medium tabular-nums">
        {ageText(remaining)}
      </span>
    </span>
  );
}

/**
 * The one line that turns a fleet approval into something an operator can
 * decide with context (plan lot 4, point 2).
 *
 * A workflow approval's `input` already names the workflow, the run and the
 * step — the Approbations page has been rendering them as JSON since lot 3.
 * What it could not do is take you to the run: this link does, and only for
 * the approvals that HAVE one. Every field is read defensively because
 * `input` is `unknown` by contract, and an approval whose shape a future
 * server changes must still render its buttons.
 */
function WorkflowLink({ request }: { request: ApprovalRequest }): JSX.Element | null {
  if (request.tool !== 'workflow') return null;
  const input = request.input as Record<string, unknown> | null | undefined;
  const run = typeof input?.['run'] === 'string' ? input['run'] : null;
  const workflow = typeof input?.['workflow'] === 'string' ? input['workflow'] : null;
  const step = typeof input?.['etape'] === 'string' ? input['etape'] : null;
  const summary = typeof input?.['description'] === 'string' ? input['description'] : null;
  if (run === null) return null;
  return (
    <div className="space-y-1 rounded-md border bg-muted/40 p-2">
      {summary === null ? null : <p className="break-words text-sm font-medium">{summary}</p>}
      <p className="text-xs text-muted-foreground">
        {workflow ?? 'workflow'}
        {step === null ? '' : ` · étape ${step}`}
      </p>
      <Link
        to={`/workflows/runs/${encodeURIComponent(run)}`}
        data-testid="approval-run-link"
        className="text-xs underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Voir le run et son graphe
      </Link>
    </div>
  );
}

function ApprovalCard({
  agent,
  request,
  now,
}: {
  agent: string;
  request: ApprovalRequest & { ttlMs: number };
  now: number;
}): JSX.Element {
  const resolve = useResolveApproval();
  const canMutate = useCanMutate();
  const remaining = remainingMs(request, now);
  const total = request.timeoutMs > 0 ? request.timeoutMs : request.ttlMs;

  // A cyclic or otherwise unserialisable input must still be SHOWN — refusing
  // to render it would hide from the operator the very thing they authorise.
  let inputJson: string;
  try {
    inputJson = JSON.stringify(request.input, null, 2) ?? '(entrée vide)';
  } catch {
    inputJson = '(entrée non sérialisable)';
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-3 space-y-0 pb-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm font-semibold" title={request.tool}>
            {request.tool}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{agent}</Badge>
            <Badge variant="warn">en attente</Badge>
          </div>
        </div>
        <TtlRing remaining={remaining} total={total} />
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="break-words text-sm">{request.reason.length > 0 ? request.reason : '—'}</p>
        {/* CE QUE L'ON APPROUVE, pas seulement l'enveloppe (modèle de menaces
            H5). Avant, un `mail_send` ne montrait que destinataire et objet et
            un `memory_note team` que sa clé : la barrière censée arrêter une
            exfiltration était aveugle à ce qui sortait. Déplié par défaut —
            un aperçu que l'opérateur doit cliquer pour voir n'est pas un
            aperçu. Rendu en `pre`, donc jamais interprété comme du balisage. */}
        {request.preview === undefined || request.preview === '' ? null : (
          <div className="space-y-1">
            <p className="text-xs font-medium">Contenu soumis à approbation</p>
            <pre
              data-testid="approval-preview"
              className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2 font-mono text-xs"
            >
              {request.preview}
            </pre>
          </div>
        )}
        <WorkflowLink request={request} />
        <p className="text-xs text-muted-foreground">
          Expire le {new Date(now + remaining).toLocaleString()} — un délai dépassé vaut REFUS.
        </p>
        <Accordion type="single" collapsible>
          <AccordionItem value="input" className="border-b-0">
            <AccordionTrigger className="py-2">
              Entrée complète de l’outil {request.tool}
            </AccordionTrigger>
            <AccordionContent>
              <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
                {inputJson}
              </pre>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </CardContent>
      {/* Resolving an approval is a mutation: a viewer reads the queue, it
          does not answer it. */}
      <CardFooter className="justify-end gap-2" hidden={!canMutate}>
        <Button
          type="button"
          size="sm"
          disabled={resolve.isPending}
          onClick={() => {
            resolve.mutate({ agent, id: request.id, decision: 'allow' });
          }}
        >
          <Check className="mr-1 h-4 w-4" aria-hidden="true" />
          Approuver
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-destructive/50 text-destructive hover:bg-destructive hover:text-destructive-foreground"
          disabled={resolve.isPending}
          onClick={() => {
            resolve.mutate({ agent, id: request.id, decision: 'deny' });
          }}
        >
          <X className="mr-1 h-4 w-4" aria-hidden="true" />
          Refuser
        </Button>
      </CardFooter>
    </Card>
  );
}

/** A host that could not be asked at all: shown, never hidden. */
function HostProblemCard({ host }: { host: ApprovalHostView }): JSX.Element {
  return (
    <Card>
      <CardHeader className="pb-3">
        <p className="font-mono text-sm font-semibold">{host.agent}</p>
      </CardHeader>
      <CardContent>
        {host.status === 'stopped' ? (
          <Badge variant="outline">hôte arrêté</Badge>
        ) : (
          <p className="text-sm text-muted-foreground">{host.error ?? 'erreur'}</p>
        )}
      </CardContent>
    </Card>
  );
}

export function PendingApprovals(): JSX.Element {
  const query = useApprovals();
  const now = useNow();

  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      errorLabel="Impossible de lire les approbations"
      emptyMessage="Aucun hôte à interroger."
      isEmpty={(hosts) => hosts.length === 0}
      rows={3}
    >
      {(hosts) => {
        const pendingTotal = hosts.reduce((sum, host) => sum + host.pending.length, 0);
        const problems = hosts.filter((host) => host.status !== 'ok');

        if (pendingTotal === 0 && problems.length === 0) {
          return (
            <Card>
              <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
                <ShieldCheck className="h-12 w-12 text-ok" aria-hidden="true" />
                <p className="text-lg font-medium">Tout est à jour.</p>
                <p className="max-w-sm text-sm text-muted-foreground">
                  Aucune décision en attente — les demandes des agents apparaissent ici
                  automatiquement.
                </p>
              </CardContent>
            </Card>
          );
        }

        return (
          <div className="grid gap-4 xl:grid-cols-2">
            {hosts.flatMap((host) =>
              host.status === 'ok'
                ? host.pending.map((request) => (
                    <ApprovalCard
                      key={`${host.agent}|${request.id}`}
                      agent={host.agent}
                      request={request}
                      now={now}
                    />
                  ))
                : [<HostProblemCard key={host.agent} host={host} />],
            )}
          </div>
        );
      }}
    </QueryState>
  );
}
