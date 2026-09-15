/**
 * `#/workflows/runs/<id>` — un run, vivant.
 *
 * THE DAG IS THE PAGE. A run is a graph of steps in different states, and a
 * table of eight rows cannot show that `synthese` is waiting because
 * `validation` has not been signed while `cout` finished ten minutes ago.
 * The same {@link WorkflowDag} the definition tab draws is coloured here by
 * each step's status; clicking a node opens the step in a `Sheet`.
 *
 * IT REFRESHES ITSELF, BUT ONLY WHILE THERE IS SOMETHING TO SEE. A run that
 * has reached a terminal status will never change again, so the 5 s poll
 * stops — a finished run left open on a screen is not a request every five
 * seconds forever.
 *
 * APPROVING IN PLACE reuses the EXISTING approval mutation, against the same
 * fleet gate the Approbations page uses (`workflows:fleet`). It is not a
 * second door: the server re-checks who may decide (`to: admin` refuses an
 * operator, `to: user:<id>` refuses everybody else), so what this view
 * decides is only whether to OFFER the buttons.
 */
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Check, RotateCcw, X } from 'lucide-react';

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
import { Progress } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { ErrorState, LoadingRows } from '@/components/states';
import { useCancelWorkflowRun, useResolveApproval, useRetryWorkflowStep } from '@/api/mutations';
import { useWorkflowRun, useWorkflowRunEvents } from '@/api/queries';
import { ageText, relativeAgo, usdText } from '@/lib/format';
import { describeEvent } from '@/lib/describe-event';
import { Mutating, useSession } from '@/features/shell/session';
import type { WorkflowRunApprovalView, WorkflowRunDetail, WorkflowStepRunView } from '@/api/types';
import { WorkflowDag } from './dag';
import { isMissingRoute, StepStatusBadge, RunStatusBadge, UnavailableCard } from './common';
import {
  durationMs,
  instantText,
  isTerminalRun,
  STEP_TYPE_LABELS,
  WORKFLOW_APPROVAL_AGENT,
} from './labels';

/**
 * Whether the signed-in principal may decide an approval addressed to `to`.
 *
 * Mirrors the server's `requiredRoleFor` + `targetUserId`, and mirrors them
 * ONLY to decide whether to render the buttons: the server checks again and
 * is the one that binds. A `slack:`/`mail:` request is carried to a human by
 * an agent, and the dashboard is the fallback door — so `operator` is enough.
 */
function canDecide(to: string, role: string, id: string): boolean {
  if (to === 'admin') return role === 'admin';
  if (to.startsWith('user:')) return to.slice('user:'.length) === id;
  return role === 'admin' || role === 'operator';
}

/** The run's spend against its ceiling — a gauge, because a number is not a limit. */
function BudgetGauge({ run }: { run: WorkflowRunDetail }): JSX.Element {
  const budget = run.budgetUsd ?? 0;
  const pct = budget > 0 ? Math.min(100, Math.round((run.costUsd / budget) * 100)) : 0;
  return (
    <div className="min-w-[12rem] space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-muted-foreground">Coût</span>
        <span className="tabular-nums">
          {usdText(run.costUsd)}
          {budget > 0 ? ` / ${usdText(budget)}` : ''}
        </span>
      </div>
      {budget > 0 ? (
        <Progress value={pct} aria-label={`Budget consommé : ${String(pct)} %`} />
      ) : null}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-3 py-1 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-right">{children}</span>
    </div>
  );
}

/** Approuver / Refuser, in place. Only rendered when the principal may. */
function ApprovalActions({ approval }: { approval: WorkflowRunApprovalView }): JSX.Element | null {
  const me = useSession();
  const resolve = useResolveApproval();
  if (approval.status !== 'pending') return null;
  if (!canDecide(approval.to, me.role, me.id)) {
    return (
      <p className="text-xs text-muted-foreground">
        Cette approbation est adressée à « {approval.to} » : vous ne pouvez pas la décider.
      </p>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        size="sm"
        data-testid="workflow-approve"
        disabled={resolve.isPending}
        onClick={() => {
          resolve.mutate({
            agent: WORKFLOW_APPROVAL_AGENT,
            id: approval.id,
            decision: 'allow',
          });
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
        data-testid="workflow-reject"
        disabled={resolve.isPending}
        onClick={() => {
          resolve.mutate({
            agent: WORKFLOW_APPROVAL_AGENT,
            id: approval.id,
            decision: 'deny',
          });
        }}
      >
        <X className="mr-1 h-4 w-4" aria-hidden="true" />
        Refuser
      </Button>
    </div>
  );
}

/** One step, in the side panel a DAG node opens. */
function StepSheet({
  run,
  step,
  approval,
  onClose,
}: {
  run: WorkflowRunDetail;
  step: WorkflowStepRunView | null;
  approval: WorkflowRunApprovalView | undefined;
  onClose: () => void;
}): JSX.Element {
  const retry = useRetryWorkflowStep();
  return (
    <Sheet
      open={step !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
        {step === null ? null : (
          <>
            <SheetHeader>
              <SheetTitle className="font-mono">{step.id}</SheetTitle>
              <SheetDescription>
                {STEP_TYPE_LABELS[step.type ?? ''] ?? step.type ?? 'étape'}
                {step.agent == null ? '' : ` · ${step.agent}`}
              </SheetDescription>
            </SheetHeader>

            <div className="mt-4 space-y-4">
              <div className="divide-y">
                <Field label="Statut">
                  <StepStatusBadge status={step.status} />
                </Field>
                <Field label="Tentative">{step.attempt}</Field>
                <Field label="Coût">{usdText(step.costUsd)}</Field>
                <Field label="Durée">{ageText(durationMs(step.createdAt, step.updatedAt))}</Field>
                <Field label="Dépend de">
                  {step.needs === undefined || step.needs.length === 0
                    ? '—'
                    : step.needs.join(', ')}
                </Field>
                {step.when == null ? null : (
                  <Field label="Condition">
                    <code className="font-mono text-xs">{step.when}</code>
                  </Field>
                )}
                {step.owner == null ? null : <Field label="Exécutée par">{step.owner}</Field>}
              </div>

              {step.error === null ? null : (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
                >
                  <p className="font-medium">Erreur</p>
                  <p className="break-words text-muted-foreground">{step.error}</p>
                </div>
              )}

              {step.output == null ? null : (
                <section className="space-y-1">
                  <h3 className="text-sm font-medium">Sortie structurée</h3>
                  {step.outputTruncated === true ? (
                    <p className="text-xs text-muted-foreground">
                      Sortie tronquée : seuls les 20 premiers kilo-octets sont affichés.
                    </p>
                  ) : null}
                  <ScrollArea className="max-h-72 rounded-md border">
                    <pre className="p-2 font-mono text-xs" data-testid="workflow-step-output">
                      {step.output}
                    </pre>
                  </ScrollArea>
                </section>
              )}

              {approval === undefined ? null : (
                <section className="space-y-2 rounded-md border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-medium">Approbation</h3>
                    <Badge variant={approval.status === 'pending' ? 'warn' : 'outline'}>
                      {approval.status === 'pending'
                        ? 'en attente'
                        : approval.status === 'approved'
                          ? 'approuvée'
                          : approval.status === 'rejected'
                            ? 'refusée'
                            : 'expirée'}
                    </Badge>
                  </div>
                  <p className="text-sm font-medium">{approval.summary}</p>
                  {approval.body === '' ? null : (
                    <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                      {approval.body}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Destinataire : {approval.to}
                    {approval.expiresAt === null
                      ? ' — sans date limite'
                      : ` — expire le ${instantText(approval.expiresAt)}`}
                    {approval.by === null ? '' : ` — décidée par ${approval.by}`}
                  </p>
                  <ApprovalActions approval={approval} />
                </section>
              )}

              {step.status === 'failed' ? (
                <Mutating>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="workflow-step-retry"
                    disabled={retry.isPending}
                    onClick={() => {
                      // `force` from the start: the operator opened a FAILED
                      // step and clicked Relancer. Making them click twice to
                      // get past `on_failure: fail` would only teach them to
                      // click twice.
                      retry.mutate({ runId: run.id, stepId: step.id, force: true });
                    }}
                  >
                    <RotateCcw className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Relancer cette étape
                  </Button>
                </Mutating>
              ) : null}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** « Annuler le run », behind a confirmation — it is not reversible. */
function CancelButton({ run }: { run: WorkflowRunDetail }): JSX.Element | null {
  const cancel = useCancelWorkflowRun();
  const [open, setOpen] = useState(false);
  if (isTerminalRun(run.status)) return null;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="workflow-run-cancel"
        disabled={cancel.isPending}
        onClick={() => {
          setOpen(true);
        }}
      >
        Annuler le run
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent data-testid="workflow-cancel-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Annuler ce run ?</AlertDialogTitle>
            <AlertDialogDescription>
              Les étapes qui n’ont pas démarré ne s’exécuteront pas. Une tâche déjà créée chez un
              agent reste dans son tableau : l’annulation arrête le workflow, pas le travail déjà
              confié. Un run annulé ne se reprend pas — relancez le workflow pour recommencer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Revenir</AlertDialogCancel>
            <AlertDialogAction
              data-testid="workflow-cancel-confirm"
              onClick={() => {
                setOpen(false);
                cancel.mutate({ runId: run.id });
              }}
            >
              Annuler le run
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** The engine's journal for this run, in French, newest last. */
function RunTimeline({ runId, live }: { runId: string; live: boolean }): JSX.Element {
  const query = useWorkflowRunEvents(runId, live);
  if (query.error !== null && isMissingRoute(query.error)) {
    return (
      <p className="text-sm text-muted-foreground">
        Le journal du moteur n’est pas exposé par ce serveur.
      </p>
    );
  }
  const events = query.data?.events ?? [];
  if (events.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Aucune ligne dans le journal du moteur pour ce run. Le superviseur journalise au moment où
        il ramasse le run ; un run créé à l’instant n’y est pas encore.
      </p>
    );
  }
  return (
    <>
      {query.data?.truncated === true ? (
        <p className="mb-2 text-xs text-muted-foreground">
          Journal tronqué : seules les lignes les plus récentes sont affichées.
        </p>
      ) : null}
      <ol className="space-y-2" data-testid="workflow-run-timeline">
        {events.map((event, index) => {
          const described = describeEvent(event.type, event.data);
          return (
            <li key={index} className="flex flex-wrap items-baseline gap-2 text-sm">
              <span
                className="shrink-0 tabular-nums text-muted-foreground"
                title={instantText(event.ts)}
              >
                {relativeAgo(event.ts)}
              </span>
              <span className="min-w-0 break-words">{described.title}</span>
            </li>
          );
        })}
      </ol>
    </>
  );
}

export function RunDetail(): JSX.Element {
  const { id = '' } = useParams<{ id: string }>();
  const [selected, setSelected] = useState<string | null>(null);
  // The poll is derived from the data the previous render already has: a run
  // whose first response has not landed is watched (there is nothing yet to
  // say it is finished), and the very render that receives a terminal status
  // is the one that stops the timer.
  const [live, setLive] = useState(true);
  const query = useWorkflowRun(id, live);

  const run = query.data;
  const isTerminal = run !== undefined && isTerminalRun(run.status);
  if (live === isTerminal) setLive(!isTerminal);

  const approvalsByStep = useMemo(() => {
    const map = new Map<string, WorkflowRunApprovalView>();
    for (const approval of run?.approvals ?? []) map.set(approval.stepId, approval);
    return map;
  }, [run]);

  if (query.isLoading) return <LoadingRows rows={6} />;
  if (query.error !== null) {
    return isMissingRoute(query.error) ? (
      <UnavailableCard what="Le détail d’un run" />
    ) : (
      <ErrorState error={query.error} label="Impossible de lire ce run" />
    );
  }
  if (run === undefined) return <LoadingRows rows={6} />;

  const step = run.steps.find((candidate) => candidate.id === selected) ?? null;
  const pendingApprovals = (run.approvals ?? []).filter(
    (approval) => approval.status === 'pending',
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button asChild type="button" variant="ghost" size="sm">
          <Link to={`/workflows/${encodeURIComponent(run.workflow)}`}>
            <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
            {run.workflow}
          </Link>
        </Button>
        <h2 className="font-mono text-sm font-semibold">{run.id}</h2>
        <RunStatusBadge status={run.status} />
        <Badge variant="outline">version {run.version}</Badge>
        {run.stale === true ? (
          <Badge variant="warn" data-testid="workflow-run-stale">
            définition modifiée depuis (v{run.currentVersion ?? '?'})
          </Badge>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <BudgetGauge run={run} />
          <Mutating>
            <CancelButton run={run} />
          </Mutating>
        </div>
      </div>

      <Card>
        <CardContent className="grid gap-x-6 gap-y-1 pt-6 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Déclenché par">
            {run.trigger === 'manual'
              ? 'un humain'
              : run.trigger === 'cron'
                ? 'l’horaire'
                : 'un événement'}
          </Field>
          <Field label="Démarré">{instantText(run.createdAt)}</Field>
          <Field label="Terminé">{instantText(run.finishedAt)}</Field>
          <Field label="Durée">{ageText(durationMs(run.createdAt, run.finishedAt))}</Field>
        </CardContent>
      </Card>

      {run.error === null ? null : (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          <p className="font-medium">Ce run s’est arrêté sur une erreur</p>
          <p className="break-words text-muted-foreground">{run.error}</p>
        </div>
      )}

      {pendingApprovals.length === 0 ? null : (
        <Card>
          <CardHeader>
            <CardTitle>En attente d’un humain</CardTitle>
            <CardDescription>
              Ce run est arrêté tant que ces décisions ne sont pas prises.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {pendingApprovals.map((approval) => (
              <div key={approval.id} className="space-y-2 rounded-md border p-3">
                <p className="text-sm">
                  <span className="font-mono text-xs">{approval.stepId}</span> — {approval.summary}
                </p>
                {approval.body === '' ? null : (
                  <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {approval.body}
                  </p>
                )}
                <ApprovalActions approval={approval} />
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Étapes</CardTitle>
          <CardDescription>
            Cliquez sur une étape pour voir ses tentatives, son coût et sa sortie.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <WorkflowDag
            nodes={run.steps.map((entry) => ({
              id: entry.id,
              type: entry.type ?? 'inconnu',
              agent: entry.agent ?? null,
              needs: entry.needs ?? [],
              status: entry.status,
            }))}
            selected={selected}
            onSelect={setSelected}
          />
        </CardContent>
      </Card>

      {(run.waits ?? []).length === 0 ? null : (
        <Card>
          <CardHeader>
            <CardTitle>Attentes en cours</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1 text-sm">
              {(run.waits ?? []).map((wait, index) => (
                <li key={index}>
                  <span className="font-mono text-xs">{wait.stepId}</span> —{' '}
                  {wait.kind === 'until'
                    ? `jusqu’au ${instantText(wait.until)}`
                    : `en attente de l’événement ${wait.event ?? ''}`}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Journal du moteur</CardTitle>
          <CardDescription>
            Ce que le superviseur a inscrit pour ce run, dans l’ordre.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RunTimeline runId={run.id} live={!isTerminal} />
        </CardContent>
      </Card>

      <StepSheet
        run={run}
        step={step}
        approval={step === null ? undefined : approvalsByStep.get(step.id)}
        onClose={() => {
          setSelected(null);
        }}
      />
    </div>
  );
}
