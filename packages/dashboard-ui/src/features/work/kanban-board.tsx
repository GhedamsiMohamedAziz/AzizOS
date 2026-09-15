/**
 * The board: backlog · prête · en cours · en revue · bloquée · terminée.
 *
 * "terminée" is fed by `GET /api/company?include=done`, which returns the 50
 * most recently finished tasks. It carries no "+ Tâche" footer: a task is
 * only ever finished by being worked through the transition graph, never by
 * being created there.
 *
 * Each column scrolls on its own so a long "en cours" does not push the whole
 * page down, and carries its own "+ Tâche" footer button, which creates in
 * `backlog` and then walks the task into that column through the real
 * transition graph (see `work-form-dialog.tsx`).
 */
import { Plus } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { TaskCard } from '@/features/work/task-card';
import { TASK_STATUS_LABELS } from '@/lib/format';
import { BOARD_COLUMNS, compareByDue, dueState } from '@/lib/task';
import type { AgentSummary, CompanyApiResponse, CompanyTask } from '@/api/types';

/**
 * Bucket the tasks per column and order each column by DEADLINE
 * ({@link compareByDue}: nearest date first, undated last, then priority).
 *
 * The server hands the board its rows ordered by `updated_at`, which answers
 * "what moved recently" — a useful order for a journal and the wrong one for a
 * column an operator reads top-down to decide what to do next. Sorting here
 * rather than server-side keeps `GET /api/company` one payload for the board,
 * the timeline and the cancelled section, each of which wants its own order.
 */
function groupByStatus(tasks: CompanyTask[]): Map<string, CompanyTask[]> {
  const groups = new Map<string, CompanyTask[]>();
  for (const status of BOARD_COLUMNS) groups.set(status, []);
  for (const task of tasks) {
    const bucket = groups.get(task.status);
    if (bucket === undefined) groups.set(task.status, [task]);
    else bucket.push(task);
  }
  for (const bucket of groups.values()) bucket.sort(compareByDue);
  return groups;
}

export function KanbanBoard({
  company,
  agents,
  onOpenTask,
  onAddTask,
  onlyOverdue = false,
}: {
  company: CompanyApiResponse;
  agents: AgentSummary[];
  onOpenTask: (taskId: string) => void;
  onAddTask: (status: string) => void;
  /** « En retard » filter: keep only the tasks whose deadline has passed. */
  onlyOverdue?: boolean;
}): JSX.Element {
  const groups = groupByStatus(
    onlyOverdue ? company.tasks.filter((t) => dueState(t.dueAt) === 'overdue') : company.tasks,
  );
  const projectTitles = new Map(company.projects.map((p) => [p.id, p.title]));

  return (
    <div className="space-y-3">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-6">
        {BOARD_COLUMNS.map((status) => {
          const tasks = groups.get(status) ?? [];
          return (
            <section
              key={status}
              aria-label={TASK_STATUS_LABELS[status] ?? status}
              className="flex min-w-0 flex-col rounded-lg border bg-muted/30"
            >
              <header className="flex items-center gap-2 border-b px-3 py-2">
                <h3 className="text-sm font-medium">{TASK_STATUS_LABELS[status] ?? status}</h3>
                <Badge variant="outline" className="ml-auto tabular-nums">
                  {tasks.length}
                </Badge>
              </header>
              <ScrollArea className="max-h-[60vh] flex-1">
                <div className="space-y-2 p-2">
                  {tasks.length === 0 ? (
                    <p className="px-1 py-6 text-center text-xs text-muted-foreground">Vide</p>
                  ) : (
                    tasks.map((task) => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        projectTitle={projectTitles.get(task.projectId)}
                        agents={agents}
                        onOpen={onOpenTask}
                      />
                    ))
                  )}
                </div>
              </ScrollArea>
              {status === 'done' ? null : (
                <div className="border-t p-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start text-muted-foreground"
                    onClick={() => {
                      onAddTask(status);
                    }}
                  >
                    <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    Tâche
                  </Button>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
