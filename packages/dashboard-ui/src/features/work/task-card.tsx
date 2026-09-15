/**
 * One task in a kanban column.
 *
 * The title is LINKIFIED: agents put PR/issue URLs straight into task titles,
 * and `repo · PR #2` is worth more than 60 characters of raw github.com URL.
 * That makes the title text rather than a button (an `<a>` inside a `<button>`
 * is invalid markup and unreachable by keyboard), so opening the detail sheet
 * is its own labelled control next to it.
 */
import { CalendarClock, Link2Off, PanelRightOpen } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { LinkifiedText } from '@/components/linkified-text';
import { TaskActions } from '@/features/work/task-actions';
import { avatarColor, avatarInitial } from '@/lib/avatar';
import { relativeAgo } from '@/lib/format';
import { dueLabel, dueState } from '@/lib/task';
import type { AgentSummary, CompanyTask } from '@/api/types';

export function TaskCard({
  task,
  projectTitle,
  agents,
  onOpen,
}: {
  task: CompanyTask;
  projectTitle: string | undefined;
  agents: AgentSummary[];
  onOpen: (taskId: string) => void;
}): JSX.Element {
  const due = dueState(task.dueAt);
  // `blockedBy` carries only the UNFINISHED blockers (the server filters the
  // settled ones out), so a non-empty list means the work really is waiting.
  const blocking = task.blockedBy.length;

  return (
    <article className="rounded-md border bg-card p-2.5 shadow-sm transition-colors hover:border-foreground/20">
      <div className="flex items-start gap-1">
        {/* The title is TEXT, not a button: it is linkified, and an <a> inside
            a <button> is invalid markup and unusable with a keyboard. Opening
            the detail sheet is its own explicit control beside it. */}
        <p className="min-w-0 flex-1 break-words text-sm font-medium">
          <LinkifiedText text={task.title} />
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          aria-label={`Ouvrir « ${task.title} »`}
          onClick={() => {
            onOpen(task.id);
          }}
        >
          <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
        </Button>
        <TaskActions task={task} agents={agents} />
      </div>

      {projectTitle !== undefined ? (
        <p className="mt-1 truncate text-xs text-muted-foreground" title={projectTitle}>
          {projectTitle}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {task.assignee !== null ? (
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold text-black"
              style={{ backgroundColor: avatarColor(task.assignee) }}
            >
              {avatarInitial(task.assignee)}
            </span>
            <span className="truncate">{task.assignee}</span>
          </span>
        ) : (
          <span>non assignée</span>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className="font-normal tabular-nums">
              p{task.priority}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Priorité {task.priority}</TooltipContent>
        </Tooltip>
        {/* The deadline badge only appears when it has something to SAY: a
            date three weeks out is on the card as plain text via the tooltip,
            not as a coloured warning competing with the late ones. */}
        {due !== 'none' ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge
                variant={due === 'overdue' ? 'destructive' : due === 'soon' ? 'warn' : 'outline'}
                className="font-normal"
              >
                <CalendarClock className="mr-1 h-3 w-3" aria-hidden="true" />
                {dueLabel(task.dueAt)}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>Échéance {task.dueAt}</TooltipContent>
          </Tooltip>
        ) : null}
        {blocking > 0 ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className="font-normal">
                <Link2Off className="mr-1 h-3 w-3" aria-hidden="true" />
                bloquée par {blocking}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>En attente de : {task.blockedBy.join(', ')}</TooltipContent>
          </Tooltip>
        ) : null}
        <span className="ml-auto tabular-nums" title={task.updatedAt}>
          {relativeAgo(task.updatedAt)}
        </span>
      </div>
    </article>
  );
}
