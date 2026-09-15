/**
 * La liste des workflows installés — la première chose qu'un opérateur voit.
 *
 * WHAT THE COLUMNS ANSWER, in the order somebody actually asks them: does it
 * run on its own (état), when (prochain passage), did the last one work
 * (dernier run), and what has it cost this month. A workflow that is off
 * because an operator turned it off and one that is off because the circuit
 * breaker tripped are the SAME boolean on disk, so the badge tells them
 * apart — « désactivé » is a decision, « disjoncté » is an incident.
 *
 * ROLES ARE APPLIED, NOT DECIDED, HERE. `Mutating` hides the run/enable
 * buttons from a viewer and `admin` gates the standing decisions; the server
 * refuses them again either way (`requiredRole`). Hiding a control the
 * principal cannot use beats greying out a screenful of them.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CirclePlay, Power, PowerOff } from 'lucide-react';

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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { useRunWorkflow, useSetWorkflowEnabled } from '@/api/mutations';
import { useWorkflows } from '@/api/queries';
import { relativeAgo, usdText } from '@/lib/format';
import { ADMIN_ONLY_REASON, Mutating, usePermissions } from '@/features/shell/session';
import type { WorkflowSummary } from '@/api/types';
import { NewWorkflowDialog } from './new-workflow-dialog';
import { RunStatusBadge, isMissingRoute, UnavailableCard } from './common';
import { rawTriggerText, relativeUntil, triggerText } from './labels';

/** The triggers of one workflow, in French, whatever shape the server sent. */
function TriggerList({ workflow }: { workflow: WorkflowSummary }): JSX.Element {
  const lines =
    workflow.triggerDetails === undefined
      ? workflow.triggers.map(rawTriggerText)
      : workflow.triggerDetails.map(triggerText);
  return (
    <ul className="space-y-0.5 text-xs text-muted-foreground">
      {lines.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ul>
  );
}

function StateBadge({ workflow }: { workflow: WorkflowSummary }): JSX.Element {
  if (workflow.circuitOpen === true) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="destructive" data-testid="workflow-state">
            disjoncté
          </Badge>
        </TooltipTrigger>
        <TooltipContent>
          Trois runs en échec consécutifs l’ont désactivé automatiquement. Corrigez la définition,
          puis réactivez-le.
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Badge variant={workflow.enabled ? 'ok' : 'outline'} data-testid="workflow-state">
      {workflow.enabled ? 'activé' : 'désactivé'}
    </Badge>
  );
}

/**
 * « Lancer maintenant », behind a confirmation that also collects `vars`.
 *
 * The dialog exists even though a manual run is reversible (`Annuler le
 * run`): starting one spends real money in real agents, and the `vars` a
 * definition declares are exactly the values an operator wants to check
 * before that happens. They are pre-filled with nothing — the engine falls
 * back to the definition's own defaults for anything left blank.
 */
function RunButton({ workflow }: { workflow: WorkflowSummary }): JSX.Element {
  const run = useRunWorkflow();
  const [open, setOpen] = useState(false);
  const [varsText, setVarsText] = useState('');

  /** `clé=valeur` per line — the same shape `aziz workflow run --var` takes. */
  const parsedVars = useMemo(() => {
    const out: Record<string, string> = {};
    for (const line of varsText.split('\n')) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      if (key !== '') out[key] = line.slice(index + 1).trim();
    }
    return out;
  }, [varsText]);

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="workflow-run"
        disabled={run.isPending}
        onClick={() => {
          setOpen(true);
        }}
      >
        <CirclePlay className="mr-1.5 h-4 w-4" aria-hidden="true" />
        Lancer
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent data-testid="workflow-run-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Lancer « {workflow.name} » maintenant ?</AlertDialogTitle>
            <AlertDialogDescription>
              Les étapes s’exécutent dans les agents concernés, sous leur politique et leur budget.
              Le plafond de ce run est de {usdText(workflow.budgetUsd)}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`vars-${workflow.name}`}>Variables (facultatif)</Label>
            <textarea
              id={`vars-${workflow.name}`}
              data-testid="workflow-run-vars"
              rows={3}
              placeholder={'destinataire=aziz@heal.dev'}
              className="w-full rounded-md border bg-background p-2 font-mono text-xs"
              value={varsText}
              onChange={(event) => {
                setVarsText(event.target.value);
              }}
            />
            <p className="text-xs text-muted-foreground">
              Une par ligne, au format <code>clé=valeur</code>. Les variables non renseignées
              gardent la valeur déclarée dans la définition.
            </p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              data-testid="workflow-run-confirm"
              onClick={() => {
                setOpen(false);
                run.mutate({ name: workflow.name, vars: parsedVars });
              }}
            >
              Lancer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Activer / Désactiver — admin only, disabled with a reason for an operator. */
function EnableButton({ workflow }: { workflow: WorkflowSummary }): JSX.Element {
  const setEnabled = useSetWorkflowEnabled();
  const canAdmin = usePermissions().editDenyRules;
  const Icon = workflow.enabled ? PowerOff : Power;
  const button = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      data-testid="workflow-toggle"
      disabled={!canAdmin || setEnabled.isPending}
      onClick={() => {
        setEnabled.mutate({ name: workflow.name, enabled: !workflow.enabled });
      }}
    >
      <Icon className="mr-1.5 h-4 w-4" aria-hidden="true" />
      {workflow.enabled ? 'Désactiver' : 'Activer'}
    </Button>
  );
  if (canAdmin) return button;
  return (
    <Tooltip>
      {/* A disabled button emits no pointer events, so the trigger wraps it. */}
      <TooltipTrigger asChild>
        <span tabIndex={0}>{button}</span>
      </TooltipTrigger>
      <TooltipContent>{ADMIN_ONLY_REASON}</TooltipContent>
    </Tooltip>
  );
}

function WorkflowRow({ workflow }: { workflow: WorkflowSummary }): JSX.Element {
  const last = workflow.lastRun ?? null;
  const next =
    workflow.triggerDetails
      ?.map((trigger) => trigger.nextRunAt)
      .filter((at): at is string => typeof at === 'string')
      .sort()[0] ?? workflow.nextRunAt;

  return (
    <TableRow data-testid="workflow-row" data-workflow={workflow.name}>
      <TableCell className="align-top">
        <Link
          to={`/workflows/${encodeURIComponent(workflow.name)}`}
          className="font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {workflow.name}
        </Link>
        <p className="max-w-md text-xs text-muted-foreground">{workflow.description}</p>
      </TableCell>
      <TableCell className="align-top">
        <StateBadge workflow={workflow} />
      </TableCell>
      <TableCell className="align-top">
        <TriggerList workflow={workflow} />
      </TableCell>
      <TableCell className="align-top text-sm">
        {workflow.enabled && next != null ? (
          <span title={new Date(next).toLocaleString()}>{relativeUntil(next)}</span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell className="align-top">
        {last === null ? (
          <span className="text-sm text-muted-foreground">jamais lancé</span>
        ) : (
          <Link
            to={`/workflows/runs/${encodeURIComponent(last.id)}`}
            className="inline-flex flex-col gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RunStatusBadge status={last.status} />
            <span className="text-xs text-muted-foreground">{relativeAgo(last.createdAt)}</span>
          </Link>
        )}
      </TableCell>
      <TableCell className="align-top text-right text-sm tabular-nums">
        {workflow.cost30dUsd === undefined ? '—' : usdText(workflow.cost30dUsd)}
      </TableCell>
      <TableCell className="align-top">
        <div className="flex flex-wrap justify-end gap-2">
          <Mutating>
            <RunButton workflow={workflow} />
            <EnableButton workflow={workflow} />
          </Mutating>
          <Button asChild type="button" size="sm" variant="ghost">
            <Link to={`/workflows/${encodeURIComponent(workflow.name)}`}>Ouvrir</Link>
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

export function WorkflowList(): JSX.Element {
  const query = useWorkflows();

  if (query.isLoading) return <LoadingRows rows={5} />;
  if (query.error !== null) {
    return isMissingRoute(query.error) ? (
      <UnavailableCard what="La liste des workflows" />
    ) : (
      <ErrorState error={query.error} label="Impossible de lire les workflows" />
    );
  }

  const workflows = query.data ?? [];

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle>Workflows</CardTitle>
          <CardDescription>
            Ce que la flotte fait toute seule : chaque définition, son déclencheur, son dernier
            résultat et son coût sur 30 jours.
          </CardDescription>
        </div>
        <Mutating>
          <NewWorkflowDialog />
        </Mutating>
      </CardHeader>
      <CardContent>
        {workflows.length === 0 ? (
          <EmptyState message="Aucun workflow installé. Importez un exemple pour commencer." />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nom</TableHead>
                  <TableHead>État</TableHead>
                  <TableHead>Déclencheurs</TableHead>
                  <TableHead>Prochain passage</TableHead>
                  <TableHead>Dernier run</TableHead>
                  <TableHead className="text-right">Coût 30 j</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workflows.map((workflow) => (
                  <WorkflowRow key={workflow.name} workflow={workflow} />
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
