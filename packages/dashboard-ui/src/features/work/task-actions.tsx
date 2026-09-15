/**
 * The per-card « ⋯ » menu: advance, block/unblock, reassign, priority, note.
 *
 * Advance and block/unblock are one click each — they are unambiguous, so
 * they act straight from the menu. The three that need a VALUE (an agent, a
 * number, a sentence) open a small Dialog instead of trying to host a form
 * inside a menu: a `<Select>` opened from within a `DropdownMenu` fights it
 * for focus and for the escape key, and a menu item is not a form control.
 *
 * "Avancer" always targets the REAL next status from the transition graph
 * ({@link TASK_FORWARD_STATUS}); it is simply absent for a blocked task,
 * whose only legal move is "Débloquer" back to `ready`.
 */
import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Lock,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  SlidersHorizontal,
  Unlock,
  UserCog,
  XCircle,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  useAddTaskNote,
  useAssignTask,
  useCancelTask,
  useSetTaskPriority,
  useSetTaskStatus,
  useUpdateTask,
} from '@/api/mutations';
import { useTask } from '@/api/queries';
import { TASK_STATUS_LABELS } from '@/lib/format';
import { TASK_FORWARD_STATUS, TASK_UNBLOCK_TARGET } from '@/lib/task';
import type { AgentSummary, CompanyTask } from '@/api/types';
import { Mutating } from '@/features/shell/session';

type OpenDialog = 'none' | 'assign' | 'priority' | 'note' | 'edit' | 'cancel';

export function TaskActions({
  task,
  agents,
}: {
  task: CompanyTask;
  agents: AgentSummary[];
}): JSX.Element {
  const [dialog, setDialog] = useState<OpenDialog>('none');
  const [assignee, setAssignee] = useState(task.assignee ?? '');
  const [priority, setPriority] = useState(String(task.priority));
  const [note, setNote] = useState('');
  const [editTitle, setEditTitle] = useState(task.title);
  const [editDescription, setEditDescription] = useState('');
  const [cancelReason, setCancelReason] = useState('');

  const setStatus = useSetTaskStatus();
  const assign = useAssignTask();
  const setPriorityMutation = useSetTaskPriority();
  const addNote = useAddTaskNote();
  const updateTask = useUpdateTask();
  const cancelTask = useCancelTask();
  // Only fetched once the edit dialog opens: the board's own row has no
  // `description`, so the current one is read from the same admin route the
  // detail sheet uses, and the field is filled in when it arrives.
  const detail = useTask(dialog === 'edit' ? task.id : undefined);

  useEffect(() => {
    if (dialog === 'edit' && detail.data !== undefined) {
      setEditDescription(detail.data.task.description);
    }
  }, [dialog, detail.data]);

  const forward = TASK_FORWARD_STATUS[task.status];
  const isBlocked = task.status === 'blocked';

  const close = (): void => {
    setDialog('none');
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            aria-label={`Actions sur « ${task.title} »`}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {forward !== undefined ? (
            <DropdownMenuItem
              onSelect={() => {
                setStatus.mutate({ taskId: task.id, status: forward });
              }}
            >
              <ArrowRight className="mr-2 h-4 w-4" aria-hidden="true" />
              Avancer → {TASK_STATUS_LABELS[forward] ?? forward}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            onSelect={() => {
              setStatus.mutate({
                taskId: task.id,
                status: isBlocked ? TASK_UNBLOCK_TARGET : 'blocked',
              });
            }}
          >
            {isBlocked ? (
              <Unlock className="mr-2 h-4 w-4" aria-hidden="true" />
            ) : (
              <Lock className="mr-2 h-4 w-4" aria-hidden="true" />
            )}
            {isBlocked ? 'Débloquer' : 'Bloquer'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              setAssignee(task.assignee ?? '');
              setDialog('assign');
            }}
          >
            <UserCog className="mr-2 h-4 w-4" aria-hidden="true" />
            Réassigner…
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              setPriority(String(task.priority));
              setDialog('priority');
            }}
          >
            <SlidersHorizontal className="mr-2 h-4 w-4" aria-hidden="true" />
            Priorité…
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              setNote('');
              setDialog('note');
            }}
          >
            <MessageSquarePlus className="mr-2 h-4 w-4" aria-hidden="true" />
            Note…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              setEditTitle(task.title);
              setEditDescription('');
              setDialog('edit');
            }}
          >
            <Pencil className="mr-2 h-4 w-4" aria-hidden="true" />
            Modifier…
          </DropdownMenuItem>
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => {
              setCancelReason('');
              setDialog('cancel');
            }}
          >
            <XCircle className="mr-2 h-4 w-4" aria-hidden="true" />
            Annuler…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog
        open={dialog === 'assign'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Réassigner</DialogTitle>
            <DialogDescription>
              L’agent doit exister sous <code className="font-mono">$AZIZ_HOME/agents</code> ; il
              n’existe aucune route pour désassigner une tâche.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`assign-${task.id}`}>Agent</Label>
            <Select value={assignee} onValueChange={setAssignee}>
              <SelectTrigger id={`assign-${task.id}`}>
                <SelectValue placeholder="choisir un agent" />
              </SelectTrigger>
              <SelectContent>
                {agents.map((agent) => (
                  <SelectItem key={agent.name} value={agent.name}>
                    {agent.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={assignee.length === 0 || assign.isPending}
                onClick={() => {
                  assign.mutate({ taskId: task.id, agent: assignee }, { onSuccess: close });
                }}
              >
                Réassigner
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog === 'priority'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Priorité</DialogTitle>
            <DialogDescription>
              Poids d’ordonnancement de la tâche — plus il est haut, plus elle passe tôt.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`priority-${task.id}`}>Valeur</Label>
            <Input
              id={`priority-${task.id}`}
              type="number"
              min={0}
              max={100}
              value={priority}
              onChange={(e) => {
                setPriority(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={
                  !Number.isFinite(Number.parseInt(priority, 10)) || setPriorityMutation.isPending
                }
                onClick={() => {
                  const value = Number.parseInt(priority, 10);
                  if (!Number.isFinite(value)) return;
                  setPriorityMutation.mutate(
                    { taskId: task.id, priority: value },
                    { onSuccess: close },
                  );
                }}
              >
                Appliquer
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog === 'note'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Ajouter une note</DialogTitle>
            <DialogDescription>
              La note est écrite dans le dossier de la tâche et visible par l’agent qui la traite.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`note-${task.id}`}>Note</Label>
            <Textarea
              id={`note-${task.id}`}
              rows={4}
              value={note}
              placeholder="ajouter une note courte…"
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={note.trim().length === 0 || addNote.isPending}
                onClick={() => {
                  addNote.mutate(
                    { taskId: task.id, note: note.trim() },
                    {
                      onSuccess: () => {
                        setNote('');
                        close();
                      },
                    },
                  );
                }}
              >
                Ajouter
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog === 'edit'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Modifier la tâche</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`task-edit-title-${task.id}`}>Titre</Label>
              <Input
                id={`task-edit-title-${task.id}`}
                value={editTitle}
                onChange={(e) => {
                  setEditTitle(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`task-edit-description-${task.id}`}>Description</Label>
              <Textarea
                id={`task-edit-description-${task.id}`}
                rows={4}
                value={editDescription}
                disabled={detail.isLoading}
                onChange={(e) => {
                  setEditDescription(e.target.value);
                }}
              />
            </div>
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                disabled={editTitle.trim().length === 0 || updateTask.isPending}
                onClick={() => {
                  updateTask.mutate(
                    { id: task.id, title: editTitle.trim(), description: editDescription },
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

      <Dialog
        open={dialog === 'cancel'}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Annuler la tâche</DialogTitle>
            <DialogDescription>
              Aucun effacement : la tâche passe au statut terminal « annulée » et disparaît des vues
              par défaut. Réversible uniquement par une réouverture explicite.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`task-cancel-reason-${task.id}`}>Raison (optionnel)</Label>
            <Textarea
              id={`task-cancel-reason-${task.id}`}
              rows={2}
              value={cancelReason}
              onChange={(e) => {
                setCancelReason(e.target.value);
              }}
            />
          </div>
          <DialogFooter>
            <Mutating>
              <Button
                type="button"
                variant="destructive"
                disabled={cancelTask.isPending}
                onClick={() => {
                  cancelTask.mutate(
                    {
                      id: task.id,
                      ...(cancelReason.trim().length > 0 ? { reason: cancelReason.trim() } : {}),
                    },
                    { onSuccess: close },
                  );
                }}
              >
                Annuler la tâche
              </Button>
            </Mutating>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
