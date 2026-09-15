/**
 * The board's context strip: the active goals, and the projects hanging off
 * them. Each project names its goal, because a project title on its own
 * ("Dashboard") says nothing about why it exists.
 *
 * Each card carries a « ⋯ » menu: Modifier (title, and — for a goal — why)
 * opens a plain Dialog; Annuler is the product's only "delete" — no route
 * ever removes a row, it moves the goal/project to the terminal `cancelled`
 * status (cascading to open projects/tasks for a goal) — so its Dialog is
 * destructive-styled, asks for an optional reason, spells out the cascade,
 * and for a GOAL additionally requires re-typing the title as strong
 * confirmation before an irreversible-by-default action.
 */
import { useState } from 'react';
import { MoreHorizontal, Pencil, XCircle } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/states';
import { useCancelGoal, useCancelProject, useUpdateGoal, useUpdateProject } from '@/api/mutations';
import type { CompanyGoal, CompanyProject } from '@/api/types';
import { Mutating } from '@/features/shell/session';

type OpenDialog = 'none' | 'edit' | 'cancel';

function GoalActions({ goal }: { goal: CompanyGoal }): JSX.Element {
  const [dialog, setDialog] = useState<OpenDialog>('none');
  const [title, setTitle] = useState(goal.title);
  const [why, setWhy] = useState(goal.why);
  const [reason, setReason] = useState('');
  const [confirmTitle, setConfirmTitle] = useState('');

  const update = useUpdateGoal();
  const cancel = useCancelGoal();
  const close = (): void => setDialog('none');

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={`Actions sur « ${goal.title} »`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() => {
              setTitle(goal.title);
              setWhy(goal.why);
              setDialog('edit');
            }}
          >
            <Pencil className="mr-2 h-4 w-4" aria-hidden="true" />
            Modifier…
          </DropdownMenuItem>
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => {
              setReason('');
              setConfirmTitle('');
              setDialog('cancel');
            }}
          >
            <XCircle className="mr-2 h-4 w-4" aria-hidden="true" />
            Annuler…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog === 'edit'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Modifier l’objectif</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`goal-title-${goal.id}`}>Titre</Label>
              <Input
                id={`goal-title-${goal.id}`}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`goal-why-${goal.id}`}>Pourquoi</Label>
              <Textarea
                id={`goal-why-${goal.id}`}
                rows={3}
                value={why}
                onChange={(e) => {
                  setWhy(e.target.value);
                }}
              />
            </div>
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={title.trim().length === 0 || update.isPending}
                onClick={() => {
                  update.mutate(
                    { id: goal.id, title: title.trim(), why: why.trim() },
                    { onSuccess: close },
                  );
                }}
              >
                Enregistrer
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'cancel'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Annuler l’objectif</DialogTitle>
            <DialogDescription>
              Aucun effacement : l’objectif passe au statut terminal « annulé » et disparaît des
              vues par défaut. Cette action annule EN CASCADE tous ses projets et tâches encore
              ouverts. Réversible uniquement par une réouverture explicite.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`goal-cancel-reason-${goal.id}`}>Raison (optionnel)</Label>
              <Textarea
                id={`goal-cancel-reason-${goal.id}`}
                rows={2}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`goal-cancel-confirm-${goal.id}`}>
                Retapez le titre « {goal.title} » pour confirmer
              </Label>
              <Input
                id={`goal-cancel-confirm-${goal.id}`}
                value={confirmTitle}
                autoComplete="off"
                onChange={(e) => {
                  setConfirmTitle(e.target.value);
                }}
              />
            </div>
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                variant="destructive"
                disabled={confirmTitle !== goal.title || cancel.isPending}
                onClick={() => {
                  cancel.mutate(
                    { id: goal.id, ...(reason.trim().length > 0 ? { reason: reason.trim() } : {}) },
                    { onSuccess: close },
                  );
                }}
              >
                Annuler l’objectif
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ProjectActions({ project }: { project: CompanyProject }): JSX.Element {
  const [dialog, setDialog] = useState<OpenDialog>('none');
  const [title, setTitle] = useState(project.title);
  const [reason, setReason] = useState('');

  const update = useUpdateProject();
  const cancel = useCancelProject();
  const close = (): void => setDialog('none');

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            aria-label={`Actions sur « ${project.title} »`}
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() => {
              setTitle(project.title);
              setDialog('edit');
            }}
          >
            <Pencil className="mr-2 h-4 w-4" aria-hidden="true" />
            Modifier…
          </DropdownMenuItem>
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => {
              setReason('');
              setDialog('cancel');
            }}
          >
            <XCircle className="mr-2 h-4 w-4" aria-hidden="true" />
            Annuler…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog === 'edit'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Modifier le projet</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`project-title-${project.id}`}>Titre</Label>
            <Input
              id={`project-title-${project.id}`}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={title.trim().length === 0 || update.isPending}
                onClick={() => {
                  update.mutate({ id: project.id, title: title.trim() }, { onSuccess: close });
                }}
              >
                Enregistrer
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'cancel'} onOpenChange={(next) => !next && close()}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Annuler le projet</DialogTitle>
            <DialogDescription>
              Aucun effacement : le projet passe au statut terminal « annulé » et disparaît des vues
              par défaut. Cette action annule EN CASCADE toutes ses tâches encore ouvertes.
              Réversible uniquement par une réouverture explicite.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`project-cancel-reason-${project.id}`}>Raison (optionnel)</Label>
            <Textarea
              id={`project-cancel-reason-${project.id}`}
              rows={2}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                variant="destructive"
                disabled={cancel.isPending}
                onClick={() => {
                  cancel.mutate(
                    {
                      id: project.id,
                      ...(reason.trim().length > 0 ? { reason: reason.trim() } : {}),
                    },
                    { onSuccess: close },
                  );
                }}
              >
                Annuler le projet
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function Objectives({
  goals,
  projects,
}: {
  goals: CompanyGoal[];
  projects: CompanyProject[];
}): JSX.Element {
  const goalTitles = new Map(goals.map((g) => [g.id, g.title]));

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">Objectifs actifs</CardTitle>
        </CardHeader>
        <CardContent>
          {goals.length === 0 ? (
            <EmptyState message="Aucun objectif actif." />
          ) : (
            <ul className="space-y-2">
              {goals.map((goal) => (
                <li
                  key={goal.id}
                  className="flex items-center justify-between gap-2 rounded-md border p-2.5 text-sm"
                >
                  <span className="min-w-0 flex-1 break-words font-medium">{goal.title}</span>
                  <Badge variant="outline" className="shrink-0">
                    {goal.status}
                  </Badge>
                  <GoalActions goal={goal} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">Projets</CardTitle>
        </CardHeader>
        <CardContent>
          {projects.length === 0 ? (
            <EmptyState message="Aucun projet." />
          ) : (
            <ul className="space-y-2">
              {projects.map((project) => (
                <li key={project.id} className="rounded-md border p-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 break-words font-medium">{project.title}</span>
                    <Badge variant="outline" className="shrink-0">
                      {project.status}
                    </Badge>
                    <ProjectActions project={project} />
                  </div>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    objectif : {goalTitles.get(project.goalId) ?? '—'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
