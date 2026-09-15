/**
 * Bannière d'onboarding "Vue d'ensemble" (portage du front pré-React, PR #4
 * : `GET /api/setup-status`).
 *
 * Affichée uniquement tant que le checklist n'est pas complet — une fois
 * `complete: true`, l'état "vide" du composant est de ne rien rendre du
 * tout, ce qui est exactement ce que "rien à configurer" veut dire ici.
 * Masquable via un petit lien, mémorisé dans `localStorage` (par navigateur,
 * jamais synchronisé côté serveur).
 */
import { ArrowRight, CheckCircle2, Circle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useAgents, useSetupStatus } from '@/api/queries';
import { cn } from '@/lib/utils';

const HIDE_STORAGE_KEY = 'aziz.setupChecklist.hidden';

function readHidden(): boolean {
  try {
    return window.localStorage.getItem(HIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

interface Step {
  id: string;
  label: string;
  done: boolean;
  description: string;
  action: React.ReactNode;
}

function StepRow({ step }: { step: Step }): JSX.Element {
  return (
    <li className="flex items-start gap-3 border-b pb-3 last:border-0 last:pb-0">
      {step.done ? (
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-ok" aria-hidden="true" />
      ) : (
        <Circle className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">
        <p className={cn('text-sm font-medium', step.done && 'text-muted-foreground line-through')}>
          {step.label}
        </p>
        {!step.done ? (
          <>
            <p className="mt-0.5 text-sm text-muted-foreground">{step.description}</p>
            <div className="mt-1.5">{step.action}</div>
          </>
        ) : null}
      </div>
    </li>
  );
}

export function SetupChecklist(): JSX.Element | null {
  const [hidden, setHidden] = useState(readHidden);
  const status = useSetupStatus();
  const agents = useAgents();

  if (hidden) return null;
  if (status.isLoading) {
    return (
      <Card>
        <CardContent className="pt-6">
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    );
  }
  // Server unreachable, or every step already done: nothing to configure —
  // the empty state here IS not rendering the banner at all.
  if (status.error || status.data === undefined || status.data.complete) {
    return null;
  }

  const firstAgent = agents.data?.[0]?.name;
  const data = status.data;

  const steps: Step[] = [
    {
      id: 'agentCreated',
      label: 'Créer un agent',
      done: data.agentCreated,
      description: "Aucun agent n'est encore enregistré dans la flotte.",
      action: (
        <Button asChild size="sm" variant="outline">
          <Link to="/agents">
            Créer un agent <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
          </Link>
        </Button>
      ),
    },
    {
      id: 'slackConnected',
      label: 'Connecter Slack',
      done: data.slackConnected,
      description: "Aucun agent n'a de jeton Slack dans son coffre.",
      action:
        firstAgent !== undefined ? (
          <Button asChild size="sm" variant="outline">
            <Link to={`/agents/${encodeURIComponent(firstAgent)}/configuration`}>
              Ouvrir la configuration <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
            </Link>
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">
            Ou : <code>aziz connect slack &lt;agent&gt;</code>
          </p>
        ),
    },
    {
      id: 'githubConnected',
      label: 'Connecter GitHub',
      done: data.githubConnected,
      description: "Aucun agent n'a d'identité GitHub dans son coffre.",
      action:
        firstAgent !== undefined ? (
          <Button asChild size="sm" variant="outline">
            <Link to={`/agents/${encodeURIComponent(firstAgent)}/configuration`}>
              Ouvrir la configuration <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
            </Link>
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">
            Ou : <code>aziz connect github &lt;agent&gt;</code>
          </p>
        ),
    },
    {
      id: 'firstTaskAssigned',
      label: 'Assigner une première tâche',
      done: data.firstTaskAssigned,
      description: "Aucune tâche n'a encore été assignée à un agent.",
      action: (
        <Button asChild size="sm" variant="outline">
          <Link to="/work">
            Ouvrir Travail <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
          </Link>
        </Button>
      ),
    },
  ];

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between space-y-0">
        <div>
          <CardTitle>Mise en route</CardTitle>
          <CardDescription>Quelques étapes pour finaliser la configuration.</CardDescription>
        </div>
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-4 hover:underline"
          onClick={() => {
            setHidden(true);
            try {
              window.localStorage.setItem(HIDE_STORAGE_KEY, '1');
            } catch {
              // Not persisted this time; the banner just reappears next load.
            }
          }}
        >
          Masquer
        </button>
      </CardHeader>
      <CardContent>
        <ul className="space-y-3">
          {steps.map((step) => (
            <StepRow key={step.id} step={step} />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
