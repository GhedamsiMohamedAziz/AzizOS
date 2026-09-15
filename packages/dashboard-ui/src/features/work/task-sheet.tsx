/**
 * The task detail panel.
 *
 * TWO SOURCES, ON PURPOSE. Status/project/assignee/priority/age already come
 * with the board (`GET /api/company`), so the sheet paints immediately from
 * the card that was clicked. Ancestry (the goal, its *why*, the project) and
 * the notes only exist behind `GET /api/admin/company/task?id=`, which is an
 * admin route — so they arrive second, and their absence degrades to a clear
 * message instead of an empty section.
 *
 * LIENS is derived, not stored: every http(s) URL mentioned in the title or
 * in any note, deduplicated, in first-seen order, each labelled GitHub-aware
 * (`repo · PR #2`). It is where the PR an agent opened actually surfaces.
 */
import { useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { ExternalLinkAnchor, LinkifiedText } from '@/components/linkified-text';
import { EmptyState, ErrorState, LoadingRows } from '@/components/states';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useAddTaskNote, useBlockTask, useSetTaskDue, useUnblockTask } from '@/api/mutations';
import { useTask } from '@/api/queries';
import { relativeAgo, TASK_STATUS_KIND, TASK_STATUS_LABELS } from '@/lib/format';
import { describeUrl, extractUrls, URL_KIND_LABELS } from '@/lib/links';
import { dueLabel, dueState } from '@/lib/task';
import type { AdminTaskDependencyView, AdminTaskDetailResult, CompanyTask } from '@/api/types';
import { Mutating } from '@/features/shell/session';

function statusBadge(status: string): JSX.Element {
  const kind = TASK_STATUS_KIND[status] ?? 'off';
  const variant =
    kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : kind === 'fail' ? 'destructive' : 'outline';
  return <Badge variant={variant}>{TASK_STATUS_LABELS[status] ?? status}</Badge>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-right">{children}</span>
    </div>
  );
}

function TaskLinks({ urls }: { urls: string[] }): JSX.Element {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Liens</h3>
      <ul className="space-y-1.5">
        {urls.map((url) => {
          const described = describeUrl(url);
          return (
            <li key={url} className="flex items-center gap-2 text-sm">
              <Badge variant={described.kind === 'pull' ? 'ok' : 'outline'} className="shrink-0">
                {URL_KIND_LABELS[described.kind]}
              </Badge>
              <ExternalLinkAnchor url={url} label={described.label} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The deadline editor: one date field and one « Retirer ».
 *
 * A date is a value, so it is a field rather than a menu item -- the same
 * reasoning that keeps « Priorité… » out of the card's dropdown and in its own
 * dialog. Clearing is its own button because an empty date input is
 * indistinguishable from one the operator has not filled in yet.
 */
function TaskDueEditor({ taskId, dueAt }: { taskId: string; dueAt: string | null }): JSX.Element {
  const [value, setValue] = useState(dueAt === null ? '' : dueAt.slice(0, 10));
  const setDue = useSetTaskDue();
  const state = dueState(dueAt);

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Échéance</h3>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-40 flex-1 space-y-1.5">
          <label htmlFor={`task-due-${taskId}`} className="sr-only">
            Échéance
          </label>
          <Input
            id={`task-due-${taskId}`}
            type="date"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
            }}
          />
        </div>
        <Mutating>
          <Button
            type="button"
            size="sm"
            disabled={value === '' || setDue.isPending}
            onClick={() => {
              setDue.mutate({ taskId, dueAt: value });
            }}
          >
            Enregistrer
          </Button>
        </Mutating>
        <Mutating>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={dueAt === null || setDue.isPending}
            onClick={() => {
              setValue('');
              setDue.mutate({ taskId, dueAt: null });
            }}
          >
            Retirer
          </Button>
        </Mutating>
      </div>
      {state !== 'none' ? (
        <p className="text-xs text-muted-foreground">
          <Badge
            variant={state === 'overdue' ? 'destructive' : state === 'soon' ? 'warn' : 'outline'}
          >
            {dueLabel(dueAt)}
          </Badge>
        </p>
      ) : null}
    </section>
  );
}

/**
 * The dependency editor (lot « Tâches ++ » §2).
 *
 * MULTI-SELECT, not one-at-a-time: declaring "this waits on those three" is a
 * single planning decision, and three round-trips through a Select would be
 * three chances to get interrupted halfway. Each edge is still its own server
 * call -- the engine validates the DAG one edge at a time, and an edge refused
 * for closing a cycle must not silently take the others down with it.
 *
 * Every declared dependency is a BUTTON that opens that task's own sheet:
 * "bloquée par …" is only useful if you can go and look at what it is.
 */
function TaskDependencies({
  taskId,
  blockedBy,
  blocks,
  candidates,
  onOpenTask,
}: {
  taskId: string;
  blockedBy: AdminTaskDependencyView[];
  blocks: AdminTaskDependencyView[];
  candidates: CompanyTask[];
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const [selected, setSelected] = useState<string[]>([]);
  const block = useBlockTask();
  const unblock = useUnblockTask();

  const declared = new Set(blockedBy.map((dep) => dep.taskId));
  const available = candidates.filter((task) => task.id !== taskId && !declared.has(task.id));

  const addSelected = (): void => {
    for (const id of selected) {
      block.mutate({ taskId, blockedBy: id });
    }
    setSelected([]);
  };

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Dépendances</h3>

      {blockedBy.length === 0 ? (
        <p className="text-sm text-muted-foreground">Cette tâche n’attend rien.</p>
      ) : (
        <ul className="space-y-1.5">
          {blockedBy.map((dep) => (
            <li key={dep.taskId} className="flex items-center gap-2 text-sm">
              <Badge variant={dep.pending ? 'warn' : 'ok'} className="shrink-0">
                {TASK_STATUS_LABELS[dep.status] ?? dep.status}
              </Badge>
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left underline-offset-2 hover:underline"
                onClick={() => {
                  onOpenTask(dep.taskId);
                }}
              >
                {dep.title}
              </button>
              <Mutating>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={unblock.isPending}
                  aria-label={`Retirer la dépendance « ${dep.title} »`}
                  onClick={() => {
                    unblock.mutate({ taskId, blockedBy: dep.taskId });
                  }}
                >
                  Retirer
                </Button>
              </Mutating>
            </li>
          ))}
        </ul>
      )}

      {blocks.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Bloque :{' '}
          {blocks.map((dep, index) => (
            <span key={dep.taskId}>
              {index > 0 ? ', ' : ''}
              <button
                type="button"
                className="underline-offset-2 hover:underline"
                onClick={() => {
                  onOpenTask(dep.taskId);
                }}
              >
                {dep.title}
              </button>
            </span>
          ))}
        </p>
      ) : null}

      <Mutating>
        <div className="space-y-2 rounded-md border p-2">
          <p className="text-xs text-muted-foreground">
            Bloquer cette tâche par une ou plusieurs autres :
          </p>
          {available.length === 0 ? (
            <p className="text-sm text-muted-foreground">Aucune autre tâche disponible.</p>
          ) : (
            <ScrollArea className="max-h-40">
              <ul className="space-y-1 pr-2">
                {available.map((task) => (
                  <li key={task.id}>
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={selected.includes(task.id)}
                        onChange={(event) => {
                          setSelected((current) =>
                            event.target.checked
                              ? [...current, task.id]
                              : current.filter((id) => id !== task.id),
                          );
                        }}
                      />
                      <span className="min-w-0 break-words">{task.title}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          )}
          <Button
            type="button"
            size="sm"
            disabled={selected.length === 0 || block.isPending}
            onClick={addSelected}
          >
            Ajouter {selected.length > 0 ? `(${String(selected.length)})` : ''}
          </Button>
        </div>
      </Mutating>
    </section>
  );
}

function TaskDetailBody({
  taskId,
  detail,
  candidates,
  onOpenTask,
}: {
  taskId: string;
  detail: AdminTaskDetailResult;
  candidates: CompanyTask[];
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const [note, setNote] = useState('');
  const addNote = useAddTaskNote();
  const urls = extractUrls([detail.task.title, ...detail.notes.map((n) => n.note)]);

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="text-sm font-medium">Ascendance</h3>
        <div className="rounded-md border p-3">
          <Field label="Objectif">{detail.ancestry.goal.title}</Field>
          {detail.ancestry.goal.why.length > 0 ? (
            <Field label="Pourquoi">{detail.ancestry.goal.why}</Field>
          ) : null}
          <Field label="Projet">{detail.ancestry.project.title}</Field>
        </div>
      </section>

      <TaskDueEditor taskId={taskId} dueAt={detail.task.dueAt} />

      <TaskDependencies
        taskId={taskId}
        blockedBy={detail.blockedBy ?? []}
        blocks={detail.blocks ?? []}
        candidates={candidates}
        onOpenTask={onOpenTask}
      />

      {urls.length > 0 ? <TaskLinks urls={urls} /> : null}

      <section className="space-y-2">
        <h3 className="text-sm font-medium">Notes</h3>
        {detail.notes.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucune note.</p>
        ) : (
          <ul className="space-y-2">
            {detail.notes.map((entry) => (
              <li key={entry.id} className="rounded-md border p-2.5">
                <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{entry.author}</span>
                  <span title={entry.ts}>{relativeAgo(entry.ts)}</span>
                </div>
                <p className="mt-1 break-words text-sm">
                  <LinkifiedText text={entry.note} />
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Separator />

      <Mutating>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            addNote.mutate(
              { taskId, note: note.trim() },
              {
                onSuccess: () => {
                  setNote('');
                },
              },
            );
          }}
        >
          <label htmlFor="task-sheet-note" className="text-sm font-medium">
            Ajouter une note
          </label>
          <Textarea
            id="task-sheet-note"
            rows={3}
            value={note}
            placeholder="ajouter une note…"
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
          <Button type="submit" size="sm" disabled={note.trim().length === 0 || addNote.isPending}>
            Ajouter la note
          </Button>
        </form>
      </Mutating>
    </div>
  );
}

export function TaskSheet({
  taskId,
  task,
  projectTitle,
  tasks,
  onOpenTask,
  onOpenChange,
}: {
  taskId: string | null;
  /** The board's own row for this task, when it is still on the board. */
  task: CompanyTask | undefined;
  projectTitle: string | undefined;
  /** Every task on the board — what the dependency picker offers. */
  tasks: CompanyTask[];
  /** Follow a dependency link: the sheet re-targets itself at that task. */
  onOpenTask: (taskId: string) => void;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const query = useTask(taskId ?? undefined);

  return (
    <Sheet open={taskId !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className="pr-8 break-words">
            {task !== undefined ? <LinkifiedText text={task.title} /> : 'Tâche'}
          </SheetTitle>
          <SheetDescription>Détail de la tâche, son ascendance et ses notes.</SheetDescription>
        </SheetHeader>

        {task !== undefined ? (
          <div className="mt-4 rounded-md border p-3">
            <Field label="Statut">{statusBadge(task.status)}</Field>
            <Field label="Projet">{projectTitle ?? '—'}</Field>
            <Field label="Assigné">{task.assignee ?? 'non assignée'}</Field>
            <Field label="Priorité">
              <span className="tabular-nums">{task.priority}</span>
            </Field>
            <Field label="Échéance">
              {task.dueAt === null ? (
                '—'
              ) : (
                <span title={task.dueAt}>{task.dueAt.slice(0, 10)}</span>
              )}
            </Field>
            <Field label="Âge">
              <span title={task.updatedAt}>{relativeAgo(task.updatedAt)}</span>
            </Field>
          </div>
        ) : null}

        <div className="mt-4">
          {taskId === null ? null : query.isLoading ? (
            <LoadingRows rows={4} />
          ) : query.error ? (
            <ErrorState
              error={query.error}
              label="Ascendance et notes indisponibles (route d’administration)"
            />
          ) : query.data === undefined ? (
            <EmptyState message="Aucun détail pour cette tâche." />
          ) : (
            // `key` on the task id: following a dependency link re-targets
            // this same sheet at another task, and the deadline field and the
            // dependency checkboxes are local state that must NOT survive that
            // jump.
            <TaskDetailBody
              key={taskId}
              taskId={taskId}
              detail={query.data}
              candidates={tasks}
              onOpenTask={onOpenTask}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
