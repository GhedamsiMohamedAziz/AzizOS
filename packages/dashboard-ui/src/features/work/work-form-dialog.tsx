/**
 * « Nouvel objectif / projet / tâche » — one Dialog, three tabs.
 *
 * The three creations are separate routes but one operator gesture, so they
 * share a Dialog rather than three buttons opening three modals. The tab that
 * opens is whichever the caller asked for: the header's three buttons open
 * their own, a column's "+ Tâche" opens the task tab pre-armed to walk the new
 * task into that column.
 *
 * WALKING A TASK INTO A COLUMN — there is no "create directly into status X"
 * route: `POST /api/admin/company/task` always creates in `backlog`. So a task
 * created from, say, "en cours" is created and THEN advanced one legal hop at
 * a time ({@link statusHopsTo}), each hop being the same CAS-guarded
 * transition the card's "Avancer" uses. A hop refused partway (a concurrent
 * transition, an illegal move) stops the chain: the task keeps the status it
 * really reached, and the server's own refusal is what the operator reads.
 */
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useCreateGoal, useCreateProject, useCreateTask, useSetTaskStatus } from '@/api/mutations';
import { TASK_STATUS_LABELS } from '@/lib/format';
import { statusHopsTo } from '@/lib/task';
import type { AgentSummary, CompanyGoal, CompanyProject } from '@/api/types';

export type WorkFormKind = 'goal' | 'project' | 'task';

/** No agent selected — the create route simply omits `assignee`. */
const UNASSIGNED = '__unassigned__';

const DEFAULT_PRIORITY = 30;

export interface WorkFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Tab to show when the dialog opens. */
  initialKind: WorkFormKind;
  /** Column a task created here should end up in. */
  targetStatus: string;
  goals: CompanyGoal[];
  projects: CompanyProject[];
  agents: AgentSummary[];
}

export function WorkFormDialog({
  open,
  onOpenChange,
  initialKind,
  targetStatus,
  goals,
  projects,
  agents,
}: WorkFormDialogProps): JSX.Element {
  const [kind, setKind] = useState<WorkFormKind>(initialKind);

  const [goalTitle, setGoalTitle] = useState('');
  const [goalWhy, setGoalWhy] = useState('');

  const [projectGoalId, setProjectGoalId] = useState('');
  const [projectTitle, setProjectTitle] = useState('');

  const [taskProjectId, setTaskProjectId] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskAssignee, setTaskAssignee] = useState(UNASSIGNED);
  const [taskPriority, setTaskPriority] = useState(String(DEFAULT_PRIORITY));
  /** `<input type="date">` value: `YYYY-MM-DD`, or `''` for no deadline. */
  const [taskDue, setTaskDue] = useState('');

  const createGoal = useCreateGoal();
  const createProject = useCreateProject();
  const createTask = useCreateTask();
  const setTaskStatus = useSetTaskStatus();

  // Re-arm the dialog every time it is opened: the tab the caller asked for,
  // and a sensible default selection for the two <Select>s.
  useEffect(() => {
    if (!open) return;
    setKind(initialKind);
    setProjectGoalId((current) =>
      goals.some((g) => g.id === current) ? current : (goals[0]?.id ?? ''),
    );
    setTaskProjectId((current) =>
      projects.some((p) => p.id === current) ? current : (projects[0]?.id ?? ''),
    );
  }, [open, initialKind, goals, projects]);

  const busy = createGoal.isPending || createProject.isPending || createTask.isPending;

  const submitGoal = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    createGoal.mutate(
      {
        title: goalTitle.trim(),
        ...(goalWhy.trim().length > 0 ? { why: goalWhy.trim() } : {}),
      },
      {
        onSuccess: () => {
          setGoalTitle('');
          setGoalWhy('');
          onOpenChange(false);
        },
      },
    );
  };

  const submitProject = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    createProject.mutate(
      { goalId: projectGoalId, title: projectTitle.trim() },
      {
        onSuccess: () => {
          setProjectTitle('');
          onOpenChange(false);
        },
      },
    );
  };

  const submitTask = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const parsedPriority = Number.parseInt(taskPriority, 10);
    const priority = Number.isFinite(parsedPriority) ? parsedPriority : DEFAULT_PRIORITY;

    void (async () => {
      try {
        const created = await createTask.mutateAsync({
          projectId: taskProjectId,
          title: taskTitle.trim(),
          ...(taskAssignee !== UNASSIGNED ? { assignee: taskAssignee } : {}),
          priority,
          // A bare `YYYY-MM-DD` is what the server normalises to midnight UTC;
          // the field is left out entirely when empty, so "no date" stays the
          // default rather than becoming "today".
          ...(taskDue !== '' ? { dueAt: taskDue } : {}),
        });
        const taskId = created.id;
        if (taskId !== undefined) {
          for (const status of statusHopsTo(targetStatus)) {
            await setTaskStatus.mutateAsync({ taskId, status });
          }
        }
        setTaskTitle('');
        setTaskAssignee(UNASSIGNED);
        setTaskPriority(String(DEFAULT_PRIORITY));
        setTaskDue('');
        onOpenChange(false);
      } catch {
        // Every failure already reached the operator as a toast from the
        // mutation itself; the dialog stays open on whatever it reached.
      }
    })();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Nouvel élément</DialogTitle>
          <DialogDescription>
            Un objectif porte des projets, un projet porte des tâches. Une tâche naît toujours en «
            backlog »
            {targetStatus !== 'backlog'
              ? ` puis est avancée jusqu’à « ${TASK_STATUS_LABELS[targetStatus] ?? targetStatus} ».`
              : '.'}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={kind}
          onValueChange={(next) => {
            setKind(next as WorkFormKind);
          }}
        >
          <TabsList className="w-full">
            <TabsTrigger value="goal" className="flex-1">
              Objectif
            </TabsTrigger>
            <TabsTrigger value="project" className="flex-1">
              Projet
            </TabsTrigger>
            <TabsTrigger value="task" className="flex-1">
              Tâche
            </TabsTrigger>
          </TabsList>

          <TabsContent value="goal" className="mt-4">
            <form onSubmit={submitGoal} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="work-goal-title">Titre</Label>
                <Input
                  id="work-goal-title"
                  value={goalTitle}
                  required
                  autoComplete="off"
                  onChange={(e) => {
                    setGoalTitle(e.target.value);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="work-goal-why">Pourquoi</Label>
                <Textarea
                  id="work-goal-why"
                  value={goalWhy}
                  rows={3}
                  placeholder="la raison d’être de cet objectif"
                  onChange={(e) => {
                    setGoalWhy(e.target.value);
                  }}
                />
              </div>
              <DialogFooter>
                <Button type="submit" disabled={goalTitle.trim().length === 0 || busy}>
                  Créer l’objectif
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="project" className="mt-4">
            {goals.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Aucun objectif actif : créez-en un d’abord.
              </p>
            ) : (
              <form onSubmit={submitProject} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="work-project-goal">Objectif</Label>
                  <Select value={projectGoalId} onValueChange={setProjectGoalId}>
                    <SelectTrigger id="work-project-goal">
                      <SelectValue placeholder="choisir un objectif" />
                    </SelectTrigger>
                    <SelectContent>
                      {goals.map((goal) => (
                        <SelectItem key={goal.id} value={goal.id}>
                          {goal.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="work-project-title">Titre</Label>
                  <Input
                    id="work-project-title"
                    value={projectTitle}
                    required
                    autoComplete="off"
                    onChange={(e) => {
                      setProjectTitle(e.target.value);
                    }}
                  />
                </div>
                <DialogFooter>
                  <Button
                    type="submit"
                    disabled={projectTitle.trim().length === 0 || projectGoalId === '' || busy}
                  >
                    Créer le projet
                  </Button>
                </DialogFooter>
              </form>
            )}
          </TabsContent>

          <TabsContent value="task" className="mt-4">
            {projects.length === 0 ? (
              <p className="text-sm text-muted-foreground">Aucun projet : créez-en un d’abord.</p>
            ) : (
              <form onSubmit={submitTask} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="work-task-project">Projet</Label>
                  <Select value={taskProjectId} onValueChange={setTaskProjectId}>
                    <SelectTrigger id="work-task-project">
                      <SelectValue placeholder="choisir un projet" />
                    </SelectTrigger>
                    <SelectContent>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="work-task-title">Titre</Label>
                  <Input
                    id="work-task-title"
                    value={taskTitle}
                    required
                    autoComplete="off"
                    onChange={(e) => {
                      setTaskTitle(e.target.value);
                    }}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="work-task-assignee">Assigné</Label>
                    <Select value={taskAssignee} onValueChange={setTaskAssignee}>
                      <SelectTrigger id="work-task-assignee">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={UNASSIGNED}>non assigné</SelectItem>
                        {agents.map((agent) => (
                          <SelectItem key={agent.name} value={agent.name}>
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="work-task-priority">Priorité</Label>
                    <Input
                      id="work-task-priority"
                      type="number"
                      min={0}
                      max={100}
                      value={taskPriority}
                      onChange={(e) => {
                        setTaskPriority(e.target.value);
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="work-task-due">Échéance (optionnel)</Label>
                  <Input
                    id="work-task-due"
                    type="date"
                    value={taskDue}
                    onChange={(e) => {
                      setTaskDue(e.target.value);
                    }}
                  />
                </div>
                <DialogFooter>
                  <Button
                    type="submit"
                    disabled={
                      taskTitle.trim().length === 0 ||
                      taskProjectId === '' ||
                      busy ||
                      setTaskStatus.isPending
                    }
                  >
                    Créer la tâche
                  </Button>
                </DialogFooter>
              </form>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
