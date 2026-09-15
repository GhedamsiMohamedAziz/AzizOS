/**
 * Travail — the company OS: objectives, projects, and the task board.
 *
 * One `GET /api/company` feeds the whole page (goals, projects, open tasks),
 * polled every 10 s; the roster comes along for the reassign/create selects.
 * Every write is a mutation that invalidates `company`, so the board is never
 * updated optimistically — what it shows is what the database actually
 * accepted.
 */
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlarmClock, Plus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, QueryState } from '@/components/states';
import { useAgents, useCompany } from '@/api/queries';
import { CancelledSection } from '@/features/work/cancelled-section';
import { KanbanBoard } from '@/features/work/kanban-board';
import { Objectives } from '@/features/work/objectives';
import { TaskSheet } from '@/features/work/task-sheet';
import { WorkTimeline } from '@/features/work/timeline';
import { WorkFormDialog, type WorkFormKind } from '@/features/work/work-form-dialog';
import { dueState } from '@/lib/task';
import { useCanMutate } from '@/features/shell/session';

export function WorkPage(): JSX.Element {
  const company = useCompany();
  const agents = useAgents();

  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const canMutate = useCanMutate();
  const [formOpen, setFormOpen] = useState(false);
  const [formKind, setFormKind] = useState<WorkFormKind>('goal');
  const [formStatus, setFormStatus] = useState('backlog');
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  // `#/work` and `#/work/timeline` are two routes rather than one tab state:
  // an operator sends a colleague a link to the timeline, and a link has to
  // land on the timeline.
  const showTimeline = useLocation().pathname.endsWith('/timeline');

  const openForm = (kind: WorkFormKind, status = 'backlog'): void => {
    setFormKind(kind);
    setFormStatus(status);
    setFormOpen(true);
  };

  const data = company.data;
  const openTasks = data?.tasks ?? [];
  const overdueCount = openTasks.filter(
    (t) => t.status !== 'done' && dueState(t.dueAt) === 'overdue',
  ).length;
  const openTask = data?.tasks.find((t) => t.id === openTaskId);
  const projectTitle =
    openTask !== undefined
      ? data?.projects.find((p) => p.id === openTask.projectId)?.title
      : undefined;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:space-y-0">
          <div>
            <CardTitle>Travail</CardTitle>
            <CardDescription>
              {data === undefined
                ? 'Objectifs, projets et tâches ouvertes.'
                : // `data.tasks` now also carries the recently finished tasks the
                  // "Terminées" column renders, so "ouverte(s)" must exclude them.
                  `${String(data.goals.length)} objectif(s) actif(s) · ${String(
                    data.tasks.filter((t) => t.status !== 'done').length,
                  )} tâche(s) ouverte(s)`}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant={showTimeline ? 'outline' : 'default'} size="sm" asChild>
              <Link to="/work">Tableau</Link>
            </Button>
            <Button type="button" variant={showTimeline ? 'default' : 'outline'} size="sm" asChild>
              <Link to="/work/timeline">Timeline</Link>
            </Button>
            {/* The filter is a TOGGLE and it says how many: an operator asking
                "what is late" wants the count before the click. */}
            <Button
              type="button"
              size="sm"
              variant={onlyOverdue ? 'destructive' : 'outline'}
              aria-pressed={onlyOverdue}
              onClick={() => {
                setOnlyOverdue((current) => !current);
              }}
            >
              <AlarmClock className="mr-1 h-4 w-4" aria-hidden="true" />
              En retard ({overdueCount})
            </Button>
          </div>
          {/* The three entry points into `WorkFormDialog`, and the only way
              to reach it: hiding them hides the whole creation flow. */}
          <div className="flex flex-wrap gap-2" hidden={!canMutate}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                openForm('goal');
              }}
            >
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Objectif
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                openForm('project');
              }}
            >
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Projet
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                openForm('task');
              }}
            >
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
              Tâche
            </Button>
          </div>
        </CardHeader>
      </Card>

      <QueryState
        isLoading={company.isLoading}
        error={company.error}
        data={company.data}
        errorLabel="Impossible de lire la base entreprise"
        emptyMessage="Aucune donnée entreprise."
        rows={6}
      >
        {(payload) =>
          !payload.available ? (
            <Card>
              <CardContent className="pt-6">
                <EmptyState message="Indisponible : company.sqlite est absent de $AZIZ_HOME." />
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {showTimeline ? (
                <WorkTimeline onOpenTask={setOpenTaskId} />
              ) : (
                <>
                  <Objectives goals={payload.goals} projects={payload.projects} />
                  <KanbanBoard
                    company={payload}
                    agents={agents.data ?? []}
                    onOpenTask={setOpenTaskId}
                    onAddTask={(status) => {
                      openForm('task', status);
                    }}
                    onlyOverdue={onlyOverdue}
                  />
                  <CancelledSection />
                </>
              )}
            </div>
          )
        }
      </QueryState>

      <WorkFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        initialKind={formKind}
        targetStatus={formStatus}
        goals={data?.goals ?? []}
        projects={data?.projects ?? []}
        agents={agents.data ?? []}
      />

      <TaskSheet
        taskId={openTaskId}
        task={openTask}
        projectTitle={projectTitle}
        tasks={openTasks}
        onOpenTask={setOpenTaskId}
        onOpenChange={(open) => {
          if (!open) setOpenTaskId(null);
        }}
      />
    </div>
  );
}
