/**
 * "En ce moment, par agent" — the card that fills the left column of the
 * Vue d'ensemble (lot « P2/P3 » §4).
 *
 * That column held the Claude status card and then a lot of white space, while
 * the question a human opens this page with — *who is doing what right now?* —
 * was only answerable by walking the Travail board agent by agent. So each
 * agent gets a line: its live/stopped dot, the tasks it currently holds in
 * `in_progress` or `review`, and when it last did anything.
 *
 * NO DEADLINE COLUMN, deliberately. `Company`'s task model has no due date
 * (see `CompanyApiResponse['tasks']`: id, project, title, status, assignee,
 * priority, updatedAt — and nothing else), so a "prochaine échéance" here
 * would be invented. The honest substitute is the LAST ACTIVITY, which the
 * roster already knows, and which answers the follow-up question — "is anyone
 * stuck?" — that a deadline would have been used for anyway.
 */
import { Link } from 'react-router-dom';

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AgentAvatar } from '@/components/agent-avatar';
import { EmptyState, LoadingRows } from '@/components/states';
import { useAgents, useCompany } from '@/api/queries';
import { relativeAgo } from '@/lib/format';
import { cn } from '@/lib/utils';

/** The statuses that mean "this agent is holding this task right now". */
const ACTIVE_STATUSES = new Set(['in_progress', 'review']);

/** `lastJournalEventAgeMs` rendered as a relative instant, or a plain dash. */
function lastActivityText(ageMs: number | null): string {
  if (ageMs === null) return 'aucune activité';
  return relativeAgo(new Date(Date.now() - ageMs).toISOString());
}

export function AgentWorkload(): JSX.Element {
  const agents = useAgents();
  const company = useCompany();

  const byAssignee = new Map<string, { id: string; title: string; status: string }[]>();
  for (const task of company.data?.tasks ?? []) {
    if (task.assignee === null || !ACTIVE_STATUSES.has(task.status)) continue;
    const list = byAssignee.get(task.assignee) ?? [];
    list.push({ id: task.id, title: task.title, status: task.status });
    byAssignee.set(task.assignee, list);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>En cours par agent</CardTitle>
        <CardDescription>
          Les tâches que chaque agent tient actuellement, et sa dernière activité journalisée.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {agents.isLoading ? (
          <LoadingRows rows={4} />
        ) : (agents.data ?? []).length === 0 ? (
          <EmptyState message="Aucun agent sur le roster." />
        ) : (
          <ul className="space-y-3">
            {(agents.data ?? []).map((agent) => {
              const tasks = byAssignee.get(agent.name) ?? [];
              return (
                <li key={agent.name} className="border-b pb-3 last:border-0 last:pb-0">
                  <div className="flex items-center gap-2">
                    <AgentAvatar name={agent.name} />
                    <Link
                      to={`/agents/${encodeURIComponent(agent.name)}/apercu`}
                      className="text-sm font-medium hover:underline"
                    >
                      {agent.name}
                    </Link>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-2 w-2 shrink-0 rounded-full',
                        agent.host.alive ? 'bg-ok' : 'bg-muted-foreground',
                      )}
                    />
                    <span className="ml-auto text-xs text-muted-foreground">
                      {lastActivityText(agent.lastJournalEventAgeMs)}
                    </span>
                  </div>
                  {tasks.length === 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">Aucune tâche en cours.</p>
                  ) : (
                    <ul className="mt-1 space-y-1">
                      {tasks.map((task) => (
                        <li key={task.id} className="flex items-start gap-2 text-xs">
                          <Badge variant="outline" className="shrink-0 font-normal">
                            {task.status === 'review' ? 'revue' : 'en cours'}
                          </Badge>
                          <span className="min-w-0 flex-1 truncate" title={task.title}>
                            {task.title}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
